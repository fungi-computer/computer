import {
  ComputerFileTooLargeError,
  ComputerFileUploadError,
} from "@fungi.computer/computer-contract";

/** How long a file may take to arrive, and how much of it may be held. */
export type UploadReceiptLimits = Readonly<{
  /** Longest silence between two pieces of a file. */
  idleMs: number;
  /** Longest a whole file may take. */
  totalMs: number;
  /** Memory one Computer may hold for arriving and not yet written files. */
  heldBytes: number;
  /** Files are held in blocks of this size, and counted by the block. */
  blockBytes: number;
  /** A file up to this size may use the isolate's reserve. */
  smallBytes: number;
  /** Memory of the isolate that larger files leave free. */
  reserveBytes: number;
}>;

/** One Computer's memory, and the files it can still give up. */
export type Holder = { held: number; readonly droppable: Set<Upload> };

export type Upload = {
  readonly holder: Holder;
  readonly started: number;
  size: number;
  room: number;
  dropped: boolean;
  /** Ends the wait for the sender's next piece. */
  wake?: () => void;
  readonly blocks: Uint8Array[];
};

/** What every Computer of one isolate holds together. */
export type UploadHeap = {
  held: number;
  readonly heldBytes: number;
  readonly holders: Set<Holder>;
};

const uploadReceiptLimits: UploadReceiptLimits = {
  idleMs: 30_000,
  totalMs: 10 * 60_000,
  // Above the largest file a host takes over HTTP (100 MiB).
  heldBytes: 104 * 1024 * 1024,
  blockBytes: 256 * 1024,
  // Above a chat picture, so another Team's big files never refuse one.
  smallBytes: 1024 * 1024,
  reserveBytes: 8 * 1024 * 1024,
};

// Computers share an isolate, and its memory, across Teams.
const isolateUploads: UploadHeap = {
  held: 0,
  heldBytes: 136 * 1024 * 1024,
  holders: new Set(),
};

/** Gives back an upload's memory and forgets it. */
function release(isolate: UploadHeap, upload: Upload) {
  upload.holder.droppable.delete(upload);
  giveBack(isolate, upload, upload.room);
  upload.blocks.length = 0;
}

/** Uncounts `bytes` of what an upload holds. */
function giveBack(isolate: UploadHeap, upload: Upload, bytes: number) {
  const { holder } = upload;
  upload.room -= bytes;
  holder.held -= bytes;
  isolate.held -= bytes;
  if (holder.held === 0) isolate.holders.delete(holder);
}

/**
 * The upload to give up when the isolate is full: the slowest one nobody has
 * started reading, for the Computer that holds the most.
 */
function slowestOfLargest(isolate: UploadHeap): Upload | undefined {
  let largest: Holder | undefined;
  for (const holder of isolate.holders)
    if (holder.droppable.size > 0 && holder.held > (largest?.held ?? 0))
      largest = holder;
  const now = Date.now();
  const rate = (upload: Upload) =>
    upload.size / Math.max(1, now - upload.started);
  let slowest: Upload | undefined;
  for (const upload of largest?.droppable ?? [])
    if (slowest === undefined || rate(upload) < rate(slowest)) slowest = upload;
  return slowest;
}

/**
 * Takes a whole file off the network before its writer gets it. A writer
 * holds the Computer's one file lane, so it must never wait on a sender.
 */
export function createUploadReceipts(
  limits: UploadReceiptLimits = uploadReceiptLimits,
  isolate: UploadHeap = isolateUploads,
) {
  const holder: Holder = { held: 0, droppable: new Set() };
  /** Counts one more block for `upload`, dropping others to make the room. */
  const grow = (upload: Upload) => {
    const { blockBytes } = limits;
    if (holder.held + blockBytes > limits.heldBytes)
      throw new ComputerFileUploadError("busy");
    const ceiling =
      upload.room + blockBytes > limits.smallBytes
        ? isolate.heldBytes - limits.reserveBytes
        : isolate.heldBytes;
    while (isolate.held + blockBytes > ceiling) {
      const victim = slowestOfLargest(isolate);
      if (victim === undefined || victim === upload)
        throw new ComputerFileUploadError("busy");
      victim.dropped = true;
      release(isolate, victim);
      victim.wake?.();
    }
    upload.room += blockBytes;
    holder.held += blockBytes;
    isolate.held += blockBytes;
    isolate.holders.add(holder);
    upload.blocks.push(new Uint8Array(blockBytes));
  };
  // Copies, not the sender's pieces: many tiny ones would cost far more
  // memory than the bytes they carry.
  const keep = (upload: Upload, piece: Uint8Array) => {
    if (upload.size + piece.byteLength > limits.heldBytes)
      throw new ComputerFileTooLargeError();
    for (let taken = 0; taken < piece.byteLength;) {
      if (upload.size === upload.room) grow(upload);
      const free = upload.room - upload.size;
      const part = piece.subarray(taken, taken + free);
      upload.blocks.at(-1)?.set(part, limits.blockBytes - free);
      taken += part.byteLength;
      upload.size += part.byteLength;
    }
  };
  return async function received<T>(
    source: ReadableStream<Uint8Array>,
    write: (content: ReadableStream<Uint8Array>) => Promise<T>,
  ): Promise<T> {
    const reader = source.getReader();
    const upload: Upload = {
      holder,
      started: Date.now(),
      size: 0,
      room: 0,
      dropped: false,
      blocks: [],
    };
    holder.droppable.add(upload);
    const end = upload.started + limits.totalMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      for (;;) {
        const wait = Math.min(limits.idleMs, end - Date.now());
        const next = await Promise.race([
          reader.read(),
          new Promise<"stopped">((resolve) => {
            upload.wake = () => {
              resolve("stopped");
            };
            timer = setTimeout(upload.wake, Math.max(0, wait));
          }),
        ]);
        clearTimeout(timer);
        if (upload.dropped) throw new ComputerFileUploadError("busy");
        if (next === "stopped" || Date.now() > end)
          throw new ComputerFileUploadError("stalled");
        if (next.done) break;
        keep(upload, next.value);
      }
      // It can still be given up until its writer asks for the first block:
      // that writer may wait without bound behind other work.
      const { blocks, size } = upload;
      let sent = 0;
      return await write(
        new ReadableStream(
          {
            pull(controller) {
              if (upload.dropped) {
                controller.error(new ComputerFileUploadError("busy"));
                return;
              }
              holder.droppable.delete(upload);
              const block = blocks.shift();
              if (block === undefined) {
                controller.close();
                return;
              }
              const part = block.subarray(0, size - sent);
              sent += part.byteLength;
              controller.enqueue(part);
              // Counted while held: the reader has this block now.
              giveBack(isolate, upload, block.byteLength);
            },
          },
          // Nothing is read ahead of the writer.
          { highWaterMark: 0 },
        ),
      );
    } finally {
      clearTimeout(timer);
      release(isolate, upload);
      // Not awaited: a sender that went quiet may never answer the cancel.
      void reader.cancel().then(undefined, (cause: unknown) => {
        console.warn("Computer upload cancel failed", cause);
      });
    }
  };
}

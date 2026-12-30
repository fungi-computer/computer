import { SQLiteWorkspaceProvider } from "@fungi.computer/cloudflare-computer";
import {
  ComputerFileRangeError,
  ComputerFileTooLargeError,
  type ComputerFileByteReadInput,
} from "@fungi.computer/computer-contract";
import { answerWithin, NoAnswerError } from "@fungi.computer/cairn/deadline";

/** Only explicitly showing reads share this short freshness observation. */
const pullWaitMs = 3_000;

type DisplayObservation = {
  stop: AbortController;
  ready: Promise<void>;
  answered: () => void;
  result: Error | null | undefined;
  /** This observation's own pull has ended. */
  ended: boolean;
  readers: number;
};

/** A read with no saved version to answer with; its message is the person's line. */
export class NoSavedVersionError extends NoAnswerError {
  constructor(line: string) {
    super("The Computer", pullWaitMs, line);
    this.message = line;
  }
}

/** One owned observation, not one timed-out scan per picture or window. */
export class DisplayFileReadPulls {
  readonly #pending = new Map<string, DisplayObservation>();

  stopped(id: string): void {
    const observation = this.#pending.get(id);
    this.#pending.delete(id);
    observation?.stop.abort(
      new Error("The Computer stopped before its latest files could be read"),
    );
  }

  /** A real pull, including one owned by another operation, answered. */
  answered(id: string): void {
    const observation = this.#pending.get(id);
    if (observation === undefined) return;
    observation.result = null;
    observation.answered();
  }

  async read(
    id: string,
    pull: (statusSignal: AbortSignal, workSignal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<Error | null> {
    signal?.throwIfAborted();
    let observation = this.#pending.get(id);
    // Join only a pull that has answered nothing yet, or has failed so far (its
    // readers are marked). After an answer or an end the files may have changed.
    if (observation?.ended === true || observation?.result === null)
      observation = undefined;
    if (observation === undefined) {
      const available = Promise.withResolvers<undefined>();
      const current: DisplayObservation = {
        stop: new AbortController(),
        ready: Promise.resolve(),
        answered: () => {
          available.resolve(undefined);
        },
        result: undefined,
        ended: false,
        readers: 0,
      };
      this.#pending.set(id, current);
      current.ready = answerWithin(
        {
          service: "The Computer",
          ms: pullWaitMs,
          signal: current.stop.signal,
          note: "Showing its saved version where available; try again for the latest file.",
        },
        async (statusSignal) => {
          const work = pull(statusSignal, current.stop.signal).then(
            () => {
              current.ended = true;
              current.result = null;
              available.resolve(undefined);
            },
            (cause: unknown) => {
              current.ended = true;
              current.result ??=
                cause instanceof Error ? cause : new Error(String(cause));
              available.resolve(undefined);
            },
          );
          await Promise.race([work, available.promise]);
        },
      ).catch((cause: unknown) => {
        current.result ??=
          cause instanceof Error ? cause : new Error(String(cause));
      });
      observation = current;
    }
    const current = observation;
    current.readers++;
    try {
      await answerWithin(
        {
          service: "The Computer",
          ms: pullWaitMs,
          signal,
        },
        () => current.ready,
      );
      signal?.throwIfAborted();
      return current.result ?? null;
    } catch (cause) {
      signal?.throwIfAborted();
      const failure = cause instanceof Error ? cause : new Error(String(cause));
      return current.result ?? failure;
    } finally {
      current.readers--;
      if (signal?.aborted && current.readers === 0) {
        current.stop.abort(signal.reason);
        if (this.#pending.get(id) === current) this.#pending.delete(id);
      }
    }
  }
}

/**
 * One synchronous saved snapshot. No guest or file FIFO is held across an
 * await; a simultaneous write cannot mix the old stat with the new bytes.
 */
export function readSavedFile(
  provider: SQLiteWorkspaceProvider,
  input: ComputerFileByteReadInput,
  maximumBytes: number,
  unknown: Error | null,
  accept: () => void,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  accept();
  let stat;
  try {
    stat = provider.statSync(input.path);
  } catch (cause) {
    if (unknown instanceof NoSavedVersionError) throw unknown;
    if (unknown instanceof NoAnswerError)
      throw new NoSavedVersionError("Couldn’t reach your Computer. Try again.");
    throw unknown ?? cause;
  }
  if (!stat.isFile()) throw new Error("Computer path is not a file");
  const offset = input.byteOffset ?? 0;
  if (offset > stat.size)
    throw unknown ?? new ComputerFileRangeError(stat.size);
  const length = Math.min(
    input.byteLength ?? stat.size - offset,
    stat.size - offset,
  );
  if (length > maximumBytes) throw new ComputerFileTooLargeError();
  const bytes = new Uint8Array(
    provider.readRangeSync(input.path, offset, length),
  );
  return {
    offset,
    total: stat.size,
    length: bytes.byteLength,
    savedCopy: unknown !== null,
    body: new Blob([bytes]).stream(),
  };
}

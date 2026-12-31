/* global ReadableStream, Response, setInterval, clearInterval */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createUploadReceipts } from "../dist/upload-receipts.js";

const limits = {
  idleMs: 50,
  totalMs: 200,
  heldBytes: 10,
  blockBytes: 1,
  smallBytes: 0,
  reserveBytes: 0,
};
const bytes = (length) => new Uint8Array(length).fill(7);

/** Sends `first`, then nothing, or one byte every `everyMs`. */
function slow(first, everyMs) {
  let timer;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes(first));
      if (everyMs !== undefined)
        timer = setInterval(() => controller.enqueue(bytes(1)), everyMs);
    },
    cancel() {
      clearInterval(timer);
    },
  });
}
const whole = (length) => new Response(bytes(length)).body;
const collect = async (content) =>
  new Uint8Array(await new Response(content).arrayBuffer());

test("gives a writer every byte once the file has arrived", async () => {
  const received = createUploadReceipts(limits);
  assert.deepEqual(await received(whole(10), collect), bytes(10));
});

test("gives up a file that goes quiet, and one that only trickles", async () => {
  const received = createUploadReceipts({ ...limits, heldBytes: 1_000 });
  for (const source of [slow(3), slow(3, 10)])
    await assert.rejects(
      received(source, () => assert.fail("never written")),
      { name: "ComputerFileUploadError", reason: "stalled" },
    );
});

test("bounds one file, and all files held at once", async () => {
  const received = createUploadReceipts(limits);
  await assert.rejects(received(whole(11), collect), {
    name: "ComputerFileTooLargeError",
  });
  let finish;
  const writing = received(
    whole(8),
    () => new Promise((resolve) => (finish = resolve)),
  );
  while (finish === undefined) await delay(1);
  await assert.rejects(received(whole(3), collect), {
    name: "ComputerFileUploadError",
    reason: "busy",
  });
  finish();
  await writing;
  assert.equal((await received(whole(10), collect)).byteLength, 10);
});

const isolateOf = (heldBytes) => ({ held: 0, heldBytes, holders: new Set() });
const busy = { name: "ComputerFileUploadError", reason: "busy" };
/**
 * A write that started reading and stopped after one byte: it can no longer
 * be dropped, and holds the rest until `finish` is called.
 */
async function writing(received, length) {
  let finish;
  const done = received(whole(length), async (content) => {
    const reader = content.getReader();
    await reader.read();
    await new Promise((resolve) => (finish = resolve));
  });
  while (finish === undefined) await delay(1);
  return async () => {
    finish();
    await done;
  };
}

test("gives back a file's memory as it is read, whatever the write does next", async () => {
  const isolate = isolateOf(16);
  const received = createUploadReceipts(limits, isolate);
  let read;
  // The file is stored, then the write waits on a machine that never answers.
  void received(whole(10), async (content) => {
    read = await collect(content);
    await Promise.withResolvers().promise;
  });
  while (read === undefined) await delay(1);
  assert.deepEqual(read, bytes(10));
  assert.equal(isolate.held, 0);
});

test("drops a queued upload of a frozen Computer for another Computer's file", async (t) => {
  // Victim selection compares bytes per elapsed time, not just file size.
  t.mock.method(Date, "now", () => 1_000);
  const isolate = isolateOf(16);
  const rules = { ...limits, heldBytes: 16 };
  const frozen = createUploadReceipts(rules, isolate);
  let thaw;
  const lane = new Promise((resolve) => (thaw = resolve));
  // Both files arrived and wait for a file lane that does not move.
  const queued = [10, 6].map((length) =>
    frozen(whole(length), async (content) => {
      await lane;
      return (await collect(content)).byteLength;
    }),
  );
  const settled = Promise.allSettled(queued);
  while (isolate.held < 16) await delay(1);
  const other = createUploadReceipts(rules, isolate);
  assert.deepEqual(await other(whole(1), collect), bytes(1));
  thaw();
  const outcomes = await settled;
  assert.deepEqual(
    outcomes.map(({ value, reason }) => value ?? reason.reason).sort(),
    [10, "busy"].sort(),
  );
  assert.equal(isolate.held, 0);
});

test("frees a stalled share of the isolate", async () => {
  const isolate = isolateOf(16);
  const computer = createUploadReceipts(limits, isolate);
  await assert.rejects(
    computer(slow(10), () => assert.fail("never written")),
    { reason: "stalled" },
  );
  assert.equal(isolate.held, 0);
});

test("drops the slowest upload of the Computer holding the most when full", async () => {
  const isolate = isolateOf(16);
  const computer = () =>
    createUploadReceipts({ ...limits, idleMs: 200, totalMs: 500 }, isolate);
  // One Team's two Computers fill the isolate and trickle, so neither stalls.
  const [first, second] = [computer(), computer()];
  const never = () => assert.fail("never written");
  const trickles = [slow(1, 40), slow(8, 40)];
  const dropped = assert.rejects(first(trickles[0], never), busy);
  const kept = first(trickles[1], never);
  const other = second(slow(7, 40), never);
  const rest = [kept, other].map((upload) => upload.catch((cause) => cause));
  await delay(10);
  assert.deepEqual(await computer()(whole(1), collect), bytes(1));
  await dropped;
  assert.deepEqual(await computer()(whole(9), collect), bytes(9));
  for (const cause of await Promise.all(rest))
    assert.match(cause.name, /^ComputerFile/);
  assert.equal(isolate.held, 0);
});

test("keeps room for small files while big ones hold the isolate", async () => {
  const isolate = isolateOf(16);
  const rules = { ...limits, heldBytes: 16, smallBytes: 3, reserveBytes: 4 };
  const computer = () => createUploadReceipts(rules, isolate);
  // Written files cannot be dropped, so only the reserve can serve others.
  const finish = [await writing(computer(), 11), await writing(computer(), 3)];
  await assert.rejects(computer()(whole(4), collect), busy);
  assert.deepEqual(await computer()(whole(2), collect), bytes(2));
  for (const done of finish) await done();
  assert.equal(isolate.held, 0);
});

test("keeps every byte of a file that arrives in small pieces", async () => {
  const received = createUploadReceipts(
    { ...limits, heldBytes: 64, blockBytes: 8 },
    isolateOf(64),
  );
  const sent = Uint8Array.from({ length: 21 }, (_value, index) => index);
  const pieces = new ReadableStream({
    start(controller) {
      for (let at = 0; at < sent.length; at += 3)
        controller.enqueue(sent.slice(at, at + 3));
      controller.close();
    },
  });
  assert.deepEqual(await received(pieces, collect), sent);
});

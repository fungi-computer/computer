import assert from "node:assert/strict";
import console from "node:console";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { tsImport } from "tsx/esm/api";

const { TerminalSync, rememberRuntimeId } = await tsImport(
  "../src/terminal-sync.ts",
  import.meta.url,
);

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const saves = [];
  const pending = [];
  const sync = new TerminalSync(
    async () => {
      saves.push(Date.now());
    },
    (work) => pending.push(work),
  );
  return {
    sync,
    saves,
    pending,
    async advance(ms) {
      t.mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

test("last terminal detach saves once and ends all periodic work", async (t) => {
  const { sync, saves, pending, advance } = fixture(t);
  const first = sync.attach();
  const second = sync.attach();
  first.traffic();
  first.detach();
  assert.equal(saves.length, 0);
  second.detach();
  second.detach();
  await Promise.all(pending);
  assert.equal(saves.length, 1);
  await advance(120_000);
  assert.equal(saves.length, 1);
});

test("an idle attached terminal saves at most once per minute", async (t) => {
  const { sync, saves, advance } = fixture(t);
  const terminal = sync.attach();
  await advance(59_999);
  assert.equal(saves.length, 0);
  await advance(1);
  assert.equal(saves.length, 1);
  await advance(59_999);
  assert.equal(saves.length, 1);
  await advance(1);
  assert.equal(saves.length, 2);
  terminal.detach();
});

test("quiet traffic saves after two seconds; continuous typing saves within three", async (t) => {
  const { sync, saves, advance } = fixture(t);
  const terminal = sync.attach();
  terminal.traffic();
  await advance(1_999);
  assert.equal(saves.length, 0);
  await advance(1);
  assert.deepEqual(saves, [3_000]);
  for (let count = 0; count < 6; count++) {
    terminal.traffic();
    await advance(500);
  }
  assert.deepEqual(saves, [3_000, 6_000]);
  terminal.detach();
});

test("detach during a save takes one fresh snapshot after it settles", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const gate = Promise.withResolvers();
  const pending = [];
  let guest = "before close",
    durable,
    calls = 0;
  const sync = new TerminalSync(
    async () => {
      calls++;
      const snapshot = guest;
      if (calls === 1) await gate.promise;
      durable = snapshot;
    },
    (work) => pending.push(work),
  );
  const terminal = sync.attach();
  terminal.traffic();
  t.mock.timers.tick(2_000);
  guest = "last edit";
  terminal.detach();
  gate.resolve();
  await setImmediate();
  await Promise.all(pending);
  assert.equal(durable, "last edit");
  assert.equal(calls, 2);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(calls, 2);
});

test("a rebuilt Computer learns a running platform container's runtime from the ledger", () => {
  const ids = new Map();
  const container = { kind: "platform-container" };
  rememberRuntimeId(ids, "platform", { kind: "on-box-vm" }, "vm-runtime");
  rememberRuntimeId(ids, "platform", container, undefined);
  assert.equal(ids.size, 0);
  rememberRuntimeId(ids, "platform", container, "ledger-runtime");
  assert.equal(ids.get("platform"), "ledger-runtime");
  rememberRuntimeId(ids, "platform", container, "other-runtime");
  assert.equal(ids.get("platform"), "ledger-runtime");
});

test("a save that throws before it starts is logged once and a later save still runs", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const logged = t.mock.method(console, "error", () => undefined);
  const pending = [];
  let calls = 0;
  const sync = new TerminalSync(
    async () =>
      await (() => {
        calls += 1;
        if (calls === 1) throw new Error("ledger unreadable");
      })(),
    (work) => pending.push(work),
  );
  const attached = sync.attach();
  attached.traffic();
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(logged.mock.callCount(), 1);
  attached.traffic();
  t.mock.timers.tick(3_000);
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(logged.mock.callCount(), 1);
  attached.detach();
  await Promise.allSettled(pending);
});

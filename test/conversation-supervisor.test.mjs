import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import { clearTimeout } from "node:timers";
import test from "node:test";
import { correlationKey } from "@fungi.computer/cairn";
import { ConversationCleanupError } from "../container/conversation-kernel.mjs";
import { ConversationSupervisor } from "../container/conversation-supervisor.mjs";
const input = (sessionId, command = "true", overrides = {}) => ({
  version: 1,
  requestId: correlationKey(),
  sessionId,
  generation: 1,
  turn: 1,
  action: "run",
  command,
  ...overrides,
});
const lifecycle = (sessionId, action, overrides = {}) => {
  const request = input(sessionId, "true", { action, ...overrides });
  delete request.command;
  return request;
};
const emptyResult = {
  kind: "result",
  exitCode: 0,
  stdout: "",
  stderr: "",
  truncated: false,
  timedOut: false,
};
function fixture(t) {
  const removed = [];
  const kernel = {
    budget: { slots: 2 },
    create: async () => undefined,
    remove: async (slot) => {
      removed.push(slot);
    },
    execute: async (_slot, request) => {
      const child = spawn(process.execPath, ["-e", "", request.command], {
        stdio: "ignore",
      });
      const [exitCode] = await once(child, "exit");
      return { ...emptyResult, exitCode };
    },
  };
  const supervisor = new ConversationSupervisor(kernel);
  t.after(() => {
    for (const timer of supervisor.timers.values()) clearTimeout(timer);
  });
  return {
    supervisor,
    kernel,
    removed,
    ask: (value) => supervisor.handle(JSON.stringify(value)),
  };
}
test("a zero-character command is denied without stopping any room", async (t) => {
  const f = fixture(t);
  await f.ask(input("neighbour"));
  assert.deepEqual(await f.ask(input("visitor", "echo a\u0000b")), {
    kind: "refused",
    code: "denied",
  });
  assert.equal(f.supervisor.session("visitor"), undefined);
  assert.equal((await f.ask(input("neighbour"))).freshRoom, false);
});
test("a failed command start clears only its room", async (t) => {
  const f = fixture(t);
  await f.ask(input("neighbour"));
  f.kernel.execute = async (_slot, request) => {
    if (request.command === "missing bootstrap")
      throw new Error("Bootstrap missing");
    return emptyResult;
  };
  assert.deepEqual(await f.ask(input("visitor", "missing bootstrap")), {
    kind: "refused",
    code: "unavailable",
  });
  assert.deepEqual(f.removed, [1]);
  assert.equal((await f.ask(input("neighbour"))).freshRoom, false);
});
test("uncertain cleanup quarantines its slot, never another visitor's door", async (t) => {
  const f = fixture(t);
  await f.ask(input("neighbour"));
  f.kernel.execute = async (slot) => {
    if (slot === 1)
      throw new ConversationCleanupError(new Error("cgroup did not empty"));
    return emptyResult;
  };
  f.kernel.remove = async (slot) => {
    if (slot === 1) throw new Error("still populated");
  };
  assert.deepEqual(await f.ask(input("visitor")), {
    kind: "refused",
    code: "unavailable",
  });
  assert.equal(f.supervisor.session("visitor").broken, true);
  assert.equal((await f.ask(input("neighbour"))).freshRoom, false);
  assert.equal((await f.ask(input("third"))).kind, "result");
  assert.equal(f.supervisor.session("third").slot, 0);
  assert.equal(f.supervisor.session("visitor").slot, 1);
});
test("sixty full control-character outputs never take another visitor's tools", async (t) => {
  const f = fixture(t);
  await f.ask(input("neighbour"));
  f.kernel.execute = async () => ({
    ...emptyResult,
    stdout: "\u0001".repeat(262000),
  });
  for (let n = 0; n < 60; n++)
    assert.equal((await f.ask(input("noisy"))).kind, "result", "run " + n);
  assert.equal((await f.ask(input("neighbour"))).freshRoom, false);
  assert.equal(f.supervisor.pending, 0);
  assert.equal(f.supervisor.rooms.size, 2);
});
test("no receipt, fingerprint or output is remembered between runs", async (t) => {
  const f = fixture(t);
  let runs = 0;
  f.kernel.execute = async () => ({ ...emptyResult, stdout: String(++runs) });
  const request = input("visitor");
  assert.equal((await f.ask(request)).stdout, "1");
  assert.equal((await f.ask({ ...request, command: "different" })).stdout, "2");
});
test("slot/generation state stays bounded when closed rooms are replaced", async (t) => {
  const f = fixture(t);
  f.kernel.execute = async () => emptyResult;
  for (let n = 0; n < 45; n++) {
    const name = "visitor-" + n;
    await f.ask(input(name));
    await f.ask(lifecycle(name, "finish"));
    assert.deepEqual(await f.ask(lifecycle(name, "close")), { kind: "ok" });
    assert.deepEqual(await f.ask(input(name)), {
      kind: "refused",
      code: "closed",
    });
    assert.ok(f.supervisor.rooms.size <= 2);
  }
  assert.equal(f.supervisor.timers.size, 0);
});
test("a higher generation clears the old home and fences old requests", async (t) => {
  const f = fixture(t);
  f.kernel.execute = async () => emptyResult;
  await f.ask(input("visitor"));
  assert.equal(
    (await f.ask(input("visitor", "true", { generation: 2 }))).freshRoom,
    true,
  );
  assert.deepEqual(f.removed, [0]);
  assert.deepEqual(await f.ask(input("visitor")), {
    kind: "refused",
    code: "closed",
  });
});
test("finish for an older turn does not cancel the answering turn", async (t) => {
  const f = fixture(t);
  f.kernel.execute = async () => emptyResult;
  await f.ask(input("visitor"));
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.kernel.execute = async (_slot, _input, signal) => {
    started.resolve(signal);
    await finish.promise;
    return emptyResult;
  };
  const running = f.ask(input("visitor", "true", { turn: 2 }));
  const signal = await started.promise;
  const oldFinish = f.ask(lifecycle("visitor", "finish"));
  assert.equal(signal.aborted, false);
  finish.resolve();
  assert.equal((await running).kind, "result");
  await oldFinish;
});

test("35-minute idle cleanup remains local and kills/removes its room", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = fixture(t);
  f.kernel.execute = async () => emptyResult;
  await f.ask(input("idle"));
  const { conversationUserLimits } =
    await import("@fungi.computer/computer-contract");
  t.mock.timers.tick(conversationUserLimits.idleMs + 1);
  await f.supervisor.queues.get("idle");
  assert.deepEqual(f.removed, [0]);
  assert.equal(f.supervisor.session("idle").closed, true);
});
test("a higher generation cancels the old run without sealing the new one", async (t) => {
  const f = fixture(t);
  const started = Promise.withResolvers();
  let runs = 0;
  f.kernel.execute = async (_slot, _input, signal) => {
    if (++runs === 1) {
      started.resolve();
      await new Promise((resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        }),
      );
    }
    return emptyResult;
  };
  const old = f.ask(input("visitor"));
  await started.promise;
  const next = f.ask(input("visitor", "true", { generation: 2 }));
  assert.deepEqual(await old, { kind: "refused", code: "closed" });
  assert.equal((await next).freshRoom, true);
});

test("a queued old close never kills the slot's new visitor", async (t) => {
  const f = fixture(t);
  f.kernel.budget.slots = 1;
  await f.ask(input("old"));
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let removals = 0;
  f.kernel.remove = async () => {
    if (++removals === 1) {
      started.resolve();
      await release.promise;
    }
  };
  const next = f.ask(input("new"));
  await started.promise;
  const close = f.ask(lifecycle("old", "close"));
  release.resolve();
  assert.equal((await next).kind, "result");
  assert.deepEqual(await close, { kind: "ok" });
  assert.equal(removals, 1);
});

test("an escaped typed cleanup failure quarantines only its scheduled room", async (t) => {
  const f = fixture(t);
  await f.ask(input("visitor"));
  await f.ask(input("neighbour"));
  const result = await f.supervisor.schedule("visitor", async () => {
    throw new ConversationCleanupError(new Error("uncertain cleanup"));
  });
  assert.deepEqual(result, { kind: "refused", code: "unavailable" });
  assert.equal(f.supervisor.session("visitor").broken, true);
  assert.equal(f.supervisor.session("visitor").closed, true);
  assert.equal((await f.ask(input("neighbour"))).freshRoom, false);
});

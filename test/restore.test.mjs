/* global Request, Response, ReadableStream, AbortController, setTimeout */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { before, test } from "node:test";
import {
  guestWorkspaceFixture,
  settle,
  text,
  instructions,
  storeBytes,
} from "./guest-workspace.fixture.mjs";

const { emptyGuest, ready } = guestWorkspaceFixture({
  extraExports:
    'export { SystemTrustContainerBackend } from "./dist/container-system-trust.js";\n' +
    'export { CloudflareContainerBackend } from "@fungi.computer/cloudflare-computer/backends/container";\n',
});
let RuntimeRecovery, PendingPulls, ComputerRuntimeUsage, unpaidEndReason;
before(async () => {
  ({ RuntimeRecovery, PendingPulls, ComputerRuntimeUsage, unpaidEndReason } =
    await ready());
});

test("our wait for a backend that never connects ends; its late answer cannot run the abandoned push", async (t) => {
  const f = await emptyGuest(t);
  f.releaseAll();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = assert.rejects(f.workspace.push("container"), {
    name: "NoAnswerError",
  });
  await settle();
  t.mock.timers.tick(120_000);
  await waiting;
  f.connect();
  await settle();
  assert.throws(() => f.guestText("/workspace/AGENTS.md"), { code: "ENOENT" });
  await f.workspace.push("container");
  assert.equal(f.guestText("/workspace/AGENTS.md"), instructions);
});

test("closing the Workspace ends a frozen pull and its queue; neither can reconnect afterwards", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  const timers = t.mock.method(globalThis, "setTimeout");
  const syncWaits = () =>
    timers.mock.calls.filter((call) => call.arguments[1] === 120_000).length;
  f.freeze();
  const first = f.workspace.pull("container").catch((cause) => cause);
  await settle();
  const queued = f.workspace.pull("container").catch((cause) => cause);
  await f.workspace.close();
  for (const outcome of await Promise.all([first, queued]))
    assert.match(outcome.message, /Workspace connection closed/u);
  const beforeLateProgress = syncWaits();
  f.resume();
  await settle();
  assert.equal(
    syncWaits(),
    beforeLateProgress,
    "late progress must not re-arm a closed sync",
  );
  assert.equal(f.connections(), 1);
  assert.equal(f.guestText("/workspace/AGENTS.md"), instructions);
});

for (const outcome of ["cancelled", "replaced"]) {
  test(`a ${outcome} guest check cannot change another runtime's liveness`, async (t) => {
    let held = false;
    const entered = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const f = await emptyGuest(t, {
      watermarks: async () => {
        if (!held) return;
        entered.resolve();
        await answer.promise;
      },
    });
    f.connect();
    f.releaseAll();
    await f.workspace.push("container");
    const recovery = new RuntimeRecovery(f.storage);
    recovery.started({
      backing: { kind: "platform-container" },
      runtimeId: "r1",
    });
    held = true;
    const controller = new AbortController();
    const checking = f.computer.check({ signal: controller.signal });
    await entered.promise;
    if (outcome === "cancelled") {
      const stopped = new Error("owner stopped");
      controller.abort(stopped);
      await assert.rejects(checking, stopped);
      assert.equal(
        await f.storage.get("computer:unresponsive:container"),
        undefined,
      );
      answer.resolve();
    } else {
      recovery.started({
        backing: { kind: "platform-container" },
        runtimeId: "r2",
      });
      await f.storage.put("computer:unresponsive:container", "r2");
      answer.resolve();
      await checking;
      assert.equal(
        await f.storage.get("computer:unresponsive:container"),
        "r2",
      );
    }
  });
}

for (const stage of ["spawn", "events"]) {
  test(`our command readiness wait ends when ${stage} never answers, without replay or file loss`, async (t) => {
    let calls = 0;
    const f = await emptyGuest(t, {
      shell: {
        exec: () => {
          calls++;
          return stage === "spawn"
            ? new Promise(() => undefined)
            : Promise.resolve({ id: "quiet", events: new ReadableStream() });
        },
      },
    });
    f.connect();
    f.releaseAll();
    await f.workspace.push("container");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const waiting = assert.rejects(
      f.workspace.runtime
        .exec("true", { backend: "container", timeoutMs: 10_000 })
        .then((handle) => handle.result()),
      /Your Computer does not answer/u,
    );
    await settle();
    t.mock.timers.tick(30_000);
    await waiting;
    assert.equal(calls, 1, "an uncertain command must not be replayed");
    assert.equal(f.guestText("/workspace/AGENTS.md"), instructions);
  });
}

for (const stage of ["spawn", "events", "dispose"]) {
  test(`intercepted HTTPS trust setup ends when its ${stage} call never answers`, async (t) => {
    const {
      SystemTrustContainerBackend,
      CloudflareContainerBackend,
      answerWithin,
    } = await ready();
    const closed = [];
    t.mock.method(
      CloudflareContainerBackend.prototype,
      "connect",
      async () => ({
        close: async () => {
          closed.push(true);
        },
        rpc: {
          shell: {
            exec: () =>
              stage === "spawn"
                ? new Promise(() => undefined)
                : Promise.resolve({
                    id: "trust",
                    events: new ReadableStream({
                      start(controller) {
                        if (stage === "events") return;
                        controller.enqueue({ name: "exit", code: 0 });
                        controller.close();
                      },
                    }),
                  }),
            disposeExec: () =>
              stage === "dispose"
                ? new Promise(() => undefined)
                : Promise.resolve(),
          },
        },
      }),
    );
    const backend = new SystemTrustContainerBackend(
      {
        answerWithin,
        container: () => undefined,
        workspace: { binding: "proof", id: "proof" },
        egress: { mode: "http-gateway" },
      },
      { delete: async () => undefined },
    );
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const waiting = assert.rejects(
      backend.connect(),
      /Your Computer does not answer/u,
    );
    await settle();
    t.mock.timers.tick(30_000);
    await waiting;
    assert.deepEqual(closed, [true]);
  });
}

test("SSH's platform upgrade answer ends on our side after successful command readiness", async (t) => {
  const entered = Promise.withResolvers();
  const f = await emptyGuest(t, {
    portFetch: () => {
      entered.resolve();
      return new Promise(() => undefined);
    },
    shell: {
      exec: async () => ({
        id: "ssh-ready",
        events: new ReadableStream({
          start(controller) {
            controller.enqueue({ name: "exit", code: 0 });
            controller.close();
          },
        }),
      }),
    },
  });
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const upgrade = f.computer.sshAfterAcceptance(
    new Request("https://computer.test/ssh", {
      headers: { Upgrade: "websocket" },
    }),
    () => undefined,
  );
  await entered.promise;
  t.mock.timers.tick(30_000);
  const response = await upgrade;
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /Your Computer does not answer/u);
  assert.equal(f.guestText("/workspace/AGENTS.md"), instructions);
});

test("a failed pull leaves an ordinary read as before: the saved file, and no such file for an unseen one", async (t) => {
  let failing = false;
  const f = await emptyGuest(t, {
    scan: () => {
      if (failing) throw new Error("proof scan unavailable");
    },
  });
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  failing = true;
  const answer = await f.computer.read("/workspace/AGENTS.md");
  assert.equal(answer.savedCopy, false);
  assert.equal(await text(answer), instructions);
  await assert.rejects(f.computer.read("/workspace/not-saved.txt"), {
    code: "ENOENT",
  });
  assert.ok(f.lines.some((line) => line.includes("workspace.pull")));
});

test("default reads retain the restore they start and discover the restarted guest's new file", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  await f.restartEmpty();
  f.pausePush();
  const first = await f.computer.read("/workspace/AGENTS.md");
  assert.equal(await text(first), instructions);
  f.releaseAll();
  await f.workspace.settled("container");
  f.guestWrite("/guest-new.txt", "new in the restarted guest\n");
  const reads = [];
  // A refused read rejects the test with its own cause.
  for (let attempt = 0; attempt < 3; attempt++)
    reads.push(await text(await f.computer.read("/guest-new.txt")));
  assert.deepEqual(reads, Array(3).fill("new in the restarted guest\n"));
});

test("a default read waits beyond the display budget for the person's newer lines", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.guestWrite("/workspace/AGENTS.md", "line 1\nline 2 by the person\n");
  f.freeze();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let answered = false;
  const read = f.computer.read("/workspace/AGENTS.md").then((value) => {
    answered = true;
    return value;
  });
  await settle();
  t.mock.timers.tick(3_500);
  await settle();
  assert.equal(
    answered,
    false,
    "a forgotten caller must wait, not receive bytes that could erase newer work",
  );
  f.resume();
  const answer = await read;
  assert.equal(answer.savedCopy, false);
  assert.equal(await text(answer), "line 1\nline 2 by the person\n");
});

test("queued display reads share the first wait even behind a hanging default read", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.freeze();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let defaultAnswered = false;
  const ordinary = f.computer.read("/workspace/AGENTS.md").then(() => {
    defaultAnswered = true;
  });
  await settle();
  const first = Array.from({ length: 7 }, () =>
    f.computer.display("/workspace/AGENTS.md"),
  );
  await settle();
  t.mock.timers.tick(3_000);
  await settle();
  for (const answer of await Promise.all(first)) {
    assert.equal(answer.savedCopy, true);
    assert.equal(await text(answer), instructions);
  }
  const laterAnswers = [];
  const later = Array.from({ length: 40 }, () =>
    f.computer.display("/workspace/AGENTS.md").then((value) => {
      laterAnswers.push(value);
    }),
  );
  await settle();
  try {
    assert.equal(
      laterAnswers.length,
      40,
      "queued pictures and a second window share the wait already paid by this Computer",
    );
    assert.equal(
      defaultAnswered,
      false,
      "showing reads must not shorten default reads",
    );
  } finally {
    f.resume();
    t.mock.timers.tick(3_000);
    await Promise.all(later);
    await ordinary;
    await settle();
  }
});

test("seven display reads leave a hanging pull after three seconds with marked saved bytes", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.freeze();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const answers = [];
  const reads = Array.from({ length: 7 }, () =>
    f.computer
      .display("/workspace/AGENTS.md")
      .then((value) => answers.push(value)),
  );
  await settle();
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(
    answers.length,
    7,
    "no read may hold the file queue behind its pull",
  );
  for (const answer of answers) {
    assert.equal(answer.savedCopy, true);
    assert.equal(await text(answer), instructions);
  }
  await Promise.all(reads);
});

test("repeated display reads finish without accumulating and later reads bypass the held pull", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.fs.writeFile("/workspace/later.txt", "a later saved file");
  await f.workspace.push("container");
  f.freeze();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let unfinished = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const reads = Array.from({ length: 7 }, async () => {
      unfinished++;
      try {
        return await f.computer.display("/workspace/AGENTS.md");
      } finally {
        unfinished--;
      }
    });
    await settle();
    t.mock.timers.tick(3_000);
    await settle();
    assert.equal(unfinished, 0, "Retry must not accumulate owner reads");
    for (const answer of await Promise.all(reads)) {
      assert.equal(answer.savedCopy, true);
      assert.equal(await text(answer), instructions);
    }
  }
  const later = f.computer.display("/workspace/later.txt");
  await settle();
  t.mock.timers.tick(3_000);
  await settle();
  const answer = await later;
  assert.equal(answer.savedCopy, true);
  assert.equal(await text(answer), "a later saved file");
});

test("pull A ends, pull B hangs: a later showing read is marked as saved", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.freeze();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const read = async () => {
    const answer = f.computer.display("/workspace/AGENTS.md");
    await settle();
    t.mock.timers.tick(3_000);
    await settle();
    return await answer;
  };
  assert.equal((await read()).savedCopy, true);
  f.computer.pulled();
  t.mock.timers.tick(4_000);
  assert.equal((await read()).savedCopy, true);
});

test("the plain byte stream refuses the showing purpose, since it carries no mark", async (t) => {
  const f = await emptyGuest(t);
  await assert.rejects(
    f.computer.readFile({ path: "/workspace/AGENTS.md", purpose: "display" }),
    { name: "ZodError" },
  );
});

test("a publication read never takes a saved copy, even as a showing read", async (t) => {
  let failing = false;
  const f = await emptyGuest(t, {
    scan: () => {
      if (failing) throw new Error("proof scan unavailable");
    },
  });
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  failing = true;
  await assert.rejects(f.computer.showAndPublish("/workspace/AGENTS.md"), {
    name: "ComputerFileFreshnessError",
  });
});

test("a showing read after a pull has ended asks the Computer again", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  const first = await f.computer.display("/workspace/AGENTS.md");
  assert.equal(first.savedCopy, false);
  f.guestWrite("/workspace/AGENTS.md", "line 1\nwritten a moment later\n");
  const next = await f.computer.display("/workspace/AGENTS.md");
  assert.equal(await text(next), "line 1\nwritten a moment later\n");
  assert.equal(next.savedCopy, false);
});

test("stopping the Computer releases waiting display reads immediately", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.freeze();
  const answers = [];
  const reads = Array.from({ length: 7 }, () =>
    f.computer
      .display("/workspace/AGENTS.md")
      .then((value) => answers.push(value)),
  );
  await settle();
  f.computer.stopped();
  await settle();
  assert.equal(answers.length, 7);
  for (const answer of answers) assert.equal(answer.savedCopy, true);
  await Promise.all(reads);
});

test("a cancelled display read releases its wait without waiting for the guest", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.freeze();
  const controller = new AbortController();
  let ended = false;
  const read = assert
    .rejects(f.computer.display("/workspace/AGENTS.md", controller.signal), {
      name: "AbortError",
    })
    .then(() => {
      ended = true;
    });
  await settle();
  controller.abort();
  await settle();
  assert.equal(
    ended,
    true,
    "the reader must not retain its caller until the pull ends",
  );
  await read;
});

test("a timed-out display read refuses uncertain absence and a late pull cannot overwrite newer saved bytes", async (t) => {
  let hold = false;
  let lateScansReturned = 0;
  const late = Promise.withResolvers();
  t.after(() => late.resolve());
  const f = await emptyGuest(t, {
    scan: async () => {
      if (hold) {
        await late.promise;
        lateScansReturned++;
      }
    },
  });
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.guestWrite("/workspace/AGENTS.md", "older guest work awaiting pull");
  assert.equal(
    f.guestText("/workspace/AGENTS.md"),
    "older guest work awaiting pull",
  );
  hold = true;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let failure;
  const absent = f.computer
    .display("/workspace/not-saved.png")
    .catch((cause) => {
      failure = cause;
    });
  const saved = f.computer.display("/workspace/AGENTS.md");
  await settle();
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(
    failure?.name,
    "NoAnswerError",
    "unknown is not a definite missing file",
  );
  assert.equal((await saved).savedCopy, true);
  await f.workspace.fs.writeFile("/workspace/AGENTS.md", "newer saved work");
  late.resolve();
  await settle();
  assert.ok(lateScansReturned > 0, "the held guest really answered late");
  assert.equal(
    await f.workspace.fs.readFile("/workspace/AGENTS.md", "utf8"),
    "newer saved work",
  );
  await absent;
});

test("a showing read with no saved version says the Computer cannot be reached", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  f.freeze();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const refused = assert.rejects(
    f.computer.display("/workspace/not-saved.png"),
    { message: "Couldn’t reach your Computer. Try again." },
  );
  await settle();
  t.mock.timers.tick(3_000);
  await refused;
  f.resume();
});

test("a showing read with no saved version during a restore says the Computer is waking", async (t) => {
  // Start the fake clock before the read starts its background restore, so
  // closing it never hands a real timer to the mock clock's clearTimeout.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  await f.restartEmpty();
  f.pausePush();
  assert.equal(
    await text(await f.computer.read("/workspace/AGENTS.md")),
    instructions,
  );
  const refused = assert.rejects(
    f.computer.display("/workspace/not-saved.png"),
    { message: "Your Computer is waking. Try again in a moment." },
  );
  await settle();
  t.mock.timers.tick(3_000);
  await refused;
  f.releaseAll();
});

test("publication refuses a hosted page's unsaved bytes without changing ordinary reads", async (t) => {
  let unsavedFiles;
  const f = await emptyGuest(t, {
    leftBehind: () =>
      unsavedFiles === undefined
        ? undefined
        : { unsavedFiles, unplacedFiles: { paths: [], total: 0 } },
  });
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  unsavedFiles = { paths: ["/workspace/AGENTS.md"], total: 1 };
  await assert.rejects(
    async () => {
      await text(await f.computer.readCurrent("/workspace/AGENTS.md"));
    },
    {
      name: "ComputerFileFreshnessError",
      reason: "unsaved",
    },
  );
  const ordinary = await f.computer.read("/workspace/AGENTS.md");
  assert.equal(await text(ordinary), instructions);
  assert.equal(ordinary.savedCopy, false);
  assert.equal("freshness" in ordinary, false);
});

for (const state of ["sleeping", "never started"]) {
  test(`publication uses saved files while the hosted Computer is ${state}`, async (t) => {
    const f = await emptyGuest(t);
    if (state === "sleeping") {
      f.connect();
      f.releaseAll();
      await f.workspace.push("container");
    }
    f.computer.containerRunning = async () => false;
    const saved = await f.computer.readCurrent("/workspace/AGENTS.md");
    assert.equal(await text(saved), instructions);
    assert.equal(saved.current, true);
    const listing = await f.computer.call("list", {
      path: "/workspace",
      requireCurrent: true,
    });
    assert.equal(listing.current, true);
    const ordinary = await f.computer.read("/workspace/AGENTS.md");
    assert.equal(await text(ordinary), instructions);
    assert.equal(ordinary.savedCopy, false);

    // Starting the hosted machine refills its discarded disk with these bytes.
    f.connect();
    f.releaseAll();
    await f.workspace.push("container");
    f.computer.containerRunning = async () => true;
    assert.equal(
      await text(await f.computer.readCurrent("/workspace/AGENTS.md")),
      instructions,
    );
  });
}

for (const online of [true, false]) {
  test(`attached-folder refusal explains waiting before detaching, online: ${online}`, async (t) => {
    const f = await emptyGuest(t, { local: true });
    const member = f.computer.attachedBackends()[0];
    f.computer.attachedBackends = () => [{ ...member, hostLabel: "Ada's Mac" }];
    f.computer.localConnections.online = () => online;
    await assert.rejects(
      f.computer.readCurrent("/workspace/AGENTS.md"),
      (error) => {
        assert.equal(error.name, "ComputerFileFreshnessError");
        // An Agent may repeat this to a visitor: no machine or folder name.
        assert.equal(
          error.message,
          "Publishing can't check files while a folder on a member's machine is attached to this Computer. Only the member who linked that folder can detach it. To publish now, wait until your latest changes show in the Computer's Files, have that member detach the folder, then publish again.",
        );
        return true;
      },
    );
  });
}

test("worker bytes ignore unused ignore rules while visibility listings still check them", async (t) => {
  let unsavedFiles;
  const f = await emptyGuest(t, {
    leftBehind: () =>
      unsavedFiles === undefined
        ? undefined
        : { unsavedFiles, unplacedFiles: { paths: [], total: 0 } },
  });
  const worker =
    "export default { fetch() { return new Response('hello'); } };";
  await f.workspace.fs.writeFile("/workspace/worker.js", worker);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  unsavedFiles = { paths: ["/workspace/.gitignore"], total: 1 };
  const direct = await f.computer.call("list", {
    path: "/workspace",
    entry: "worker.js",
    includeIgnored: true,
    requireCurrent: true,
  });
  assert.equal(direct.current, true);
  const bytes = await f.computer.readCurrent("/workspace/worker.js");
  assert.equal(bytes.current, true);
  assert.equal(await text(bytes), worker);
  await assert.rejects(
    f.computer.call("list", {
      path: "/workspace",
      requireCurrent: true,
    }),
    { name: "ComputerFileFreshnessError", reason: "unsaved" },
  );
});

test("publication refuses a failed hosted listing even when a later byte pull succeeds", async (t) => {
  let fail = false;
  const f = await emptyGuest(t, {
    scan: () => {
      if (fail) throw new Error("guest pull failed");
    },
  });
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  fail = true;
  const before = f.lines.length;
  await assert.rejects(
    f.computer.call("list", { path: "/workspace", requireCurrent: true }),
    { name: "ComputerFileFreshnessError", reason: "pull_failed" },
  );
  fail = false;
  // An operator can see why, without any path or the failure's own words.
  const logged = f.lines
    .slice(before)
    .filter((line) => line.includes('"publication.pull"'));
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], /workspace\/|AGENTS|guest pull failed/u);
  const page = await f.computer.readCurrent("/workspace/AGENTS.md");
  assert.equal(await text(page), instructions);
  assert.equal(page.current, true);
});

/** The answer, or a failure once the read has waited as long as the screen does. */
const soon = (promise) =>
  Promise.race([
    promise,
    new Promise((_resolve, reject) =>
      setTimeout(
        () => reject(new Error("the read is still waiting")),
        10_000,
      ).unref(),
    ),
  ]);

for (const operation of ["list", "bytes"]) {
  test(`publication ${operation} waiting for restore does not queue ordinary reads`, async (t) => {
    const f = await emptyGuest(t);
    const restore = f.workspace.push("container");
    f.connect();
    await settle();
    const publication =
      operation === "list"
        ? f.computer.call("list", {
            path: "/workspace",
            requireCurrent: true,
          })
        : f.computer.readCurrent("/workspace/AGENTS.md").then(text);
    try {
      await settle();
      const ordinary = await soon(f.computer.read("/workspace/AGENTS.md"));
      assert.equal(await text(ordinary), instructions);
      assert.ok(f.workspace.restoring("container"));
    } finally {
      f.releaseAll();
      await restore;
      await publication;
    }
  });
}

for (const [when, asked] of [
  ["asked while the Computer connects", "before"],
  ["asked during the transfer", "during"],
]) {
  test(`the instructions read, ${when}, answers from the Workspace`, async (t) => {
    const f = await emptyGuest(t);
    const restore = f.workspace.push("container");
    let read;
    if (asked === "before") {
      read = f.computer.read("/workspace/AGENTS.md");
      await settle();
    }
    f.connect();
    await settle();
    read ??= f.computer.read("/workspace/AGENTS.md");
    const file = await soon(read);
    assert.equal(await text(file), instructions);
    assert.equal(file.savedCopy, false);
    assert.ok(f.workspace.restoring("container"), "the restore still runs");
    assert.equal(f.computer.busy(), true, "so the Computer may not idle out");

    // A command waits its turn behind the restore and then runs, unasked again.
    const command = f.workspace.push("container");
    f.releaseAll();
    await restore;
    await command;
    assert.equal(f.guestText("/workspace/AGENTS.md"), instructions);
    assert.equal(f.workspace.restoring("container"), null);
    assert.equal(f.computer.busy(), false);
    const last = f.restores.at(-1);
    assert.equal(last.phase, "finished");
    assert.equal(last.doneBytes, last.totalBytes);
    assert.ok(last.totalBytes >= storeBytes);
    const events = f.lines.filter((line) => line.includes("computer_restore_"));
    assert.ok(events.some((line) => line.includes("computer_restore_started")));
    assert.ok(
      events.some((line) => line.includes("computer_restore_finished")),
    );
    assert.ok(events.every((line) => !/AGENTS|large-|workspace\//u.test(line)));
  });
}

test("a save behind a slow restore outlasts 30s while bytes move", async (t) => {
  const f = await emptyGuest(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const restore = f.workspace.push("container");
  f.connect();
  await settle();
  let outcome;
  const save = f.computer.save().then(
    () => (outcome = "saved"),
    (cause) => (outcome = cause.message),
  );
  await settle();
  for (let step = 0; step < 4; step++) {
    t.mock.timers.tick(25_000);
    f.release();
    await settle();
    assert.equal(outcome, undefined, `after ${(step + 1) * 25}s`);
  }
  f.releaseAll();
  await restore;
  await save;
  assert.equal(outcome, "saved");
});

test("a restore that stops moving is named, logged and offers Restart", async (t) => {
  const f = await emptyGuest(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const restore = f.workspace.push("container");
  const failed = assert.rejects(restore, {
    name: "WorkspaceRestoreStalledError",
    message: "restoring files to the Computer made no progress for 120s",
  });
  f.connect();
  await settle();
  const save = assert.rejects(f.computer.save(), {
    name: "WorkspaceSaveTimedOutError",
  });
  await settle();
  t.mock.timers.tick(30_000);
  await save;
  assert.equal((await f.computer.runtime()).unresponsive, undefined);
  t.mock.timers.tick(90_000);
  await failed;
  await settle();
  assert.equal((await f.computer.runtime()).unresponsive, true);
  assert.ok(f.lines.some((line) => line.includes("computer_restore_stalled")));
  assert.equal(f.workspace.restoring("container"), null);
});

const agentFile = "/workspace/AGENTS.md";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const writes = {
  "an editor Save": (computer) =>
    computer.replaceFileIfUnchanged({
      path: agentFile,
      expectedContent: instructions,
      content: "v2",
    }),
  "an upload": (computer) =>
    computer.writeFile({ path: agentFile }, new Response("v2").body),
  "the Agent's write tool": (computer) =>
    computer.call("write", { path: agentFile, content: "v2" }),
};
for (const [name, write] of Object.entries(writes))
  for (const readFirst of [false, true]) {
    test(`${name}${readFirst ? " after a read" : ""}, mid-restore, survives restore, save, stop and wake`, async (t) => {
      const f = await emptyGuest(t);
      const restore = f.workspace.push("container");
      f.connect();
      await settle();
      if (readFirst)
        assert.equal(
          await text(await soon(f.computer.read(agentFile))),
          instructions,
        );
      const written = write(f.computer);
      await settle();
      f.releaseAll();
      await restore;
      await soon(written);
      const saved = async () =>
        sha256(await text(await f.computer.read(agentFile)));
      assert.equal(await saved(), sha256("v2"), "after the restore");
      await f.computer.save();
      assert.equal(await saved(), sha256("v2"), "after the stop's save");
      assert.equal(sha256(f.guestText(agentFile)), sha256("v2"));
      await f.wake();
      assert.equal(await saved(), sha256("v2"), "after the wake");
      assert.equal(sha256(f.guestText(agentFile)), sha256("v2"));
    });
  }

test("a write waiting for the restore does not hold reads behind it", async (t) => {
  const f = await emptyGuest(t);
  const restore = f.workspace.push("container");
  const created = f.computer.writeFile(
    { path: "/workspace/new.txt", exclusive: true },
    new Response("new").body,
  );
  await settle();
  f.connect();
  await settle();
  const file = await soon(f.computer.read(agentFile));
  assert.equal(await text(file), instructions);
  f.releaseAll();
  await restore;
  await soon(created);
});

test("a member's own machine is read before a file is created, as before", async (t) => {
  const f = await emptyGuest(t, {
    local: true,
    seed: (fs) => {
      fs.mkdirSync("/workspace", { recursive: true });
      fs.writeFileSync("/workspace/mine.txt", "the member's own work");
    },
  });
  const push = f.workspace.push("local-mac");
  f.connect();
  await settle();
  const refused = assert.rejects(
    f.computer.writeFile(
      { path: "/workspace/mine.txt", exclusive: true },
      new Response("from the Hub").body,
    ),
  );
  await settle();
  f.releaseAll();
  await push;
  await refused;
  assert.equal(f.restores.length, 0);
});

// The same file changed on both sides, the Hub's change not yet sent. An attached
// folder's round pushes and then pulls; many Hub actions pull with no push.
for (const [local, where, kept] of [
  [true, "a member's own machine", "the member's edit"],
  [false, "a running Computer", "the Hub's write"],
]) {
  for (const [window, during] of [
    ["between a round's push and its pull", true],
    ["before a pull that has no push", false],
  ]) {
    test(`a file changed on both sides of ${where}, ${window}, keeps ${kept}`, async (t) => {
      let meanwhile;
      // A member's machine goes through the Computer's own choice of rules.
      const f = await emptyGuest(t, {
        local,
        wired: local,
        scan: () => meanwhile?.(),
      });
      const backend = local ? "local-mac" : "container";
      f.connect();
      f.releaseAll();
      await f.workspace.push(backend);
      await f.workspace.pull(backend);
      f.guestWrite(agentFile, "the member's edit");
      const write = () =>
        f.workspace.fs.writeFile(agentFile, "the Hub's write");
      if (during) {
        await f.workspace.push(backend);
        // The Hub's write lands while the folder is being asked what changed.
        meanwhile = write;
      } else {
        await write();
      }
      await f.workspace.pull(backend);
      meanwhile = undefined;
      await f.workspace.push(backend);
      assert.equal(f.guestText(agentFile), kept);
      assert.equal(await text(await f.computer.read(agentFile)), kept);
    });
  }
}

const minute = 60_000;

test("a guest that applies a full push for 125s is not taken for stalled", async (t) => {
  const applying = Promise.withResolvers();
  const applied = Promise.withResolvers();
  const f = await emptyGuest(t, {
    applied: () => {
      applying.resolve();
      return applied.promise;
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const restore = f.workspace.push("container");
  f.connect();
  f.releaseAll();
  await applying.promise;
  let outcome;
  const save = f.computer.save().then(
    () => (outcome = "saved"),
    (cause) => (outcome = cause.message),
  );
  await settle();
  for (let passed = 0; passed < 125_000; passed += 25_000) {
    t.mock.timers.tick(25_000);
    await settle();
  }
  assert.equal(outcome, undefined, "the save behind it still waits");
  applied.resolve();
  await restore;
  await save;
  assert.equal(outcome, "saved");
});

test("the size limit does not cut short the wait for a push of many entries", async (t) => {
  const applying = Promise.withResolvers();
  const applied = Promise.withResolvers();
  const f = await emptyGuest(t, {
    applied: () => {
      applying.resolve();
      return applied.promise;
    },
  });
  // 20ms each: enough that the guest may take longer than the 10 minutes.
  for (let entry = 0; entry < 20_000; entry++)
    await f.workspace.fs.mkdir(`/workspace/entry-${entry}`);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let outcome = "running";
  const restore = f.workspace.push("container").then(
    () => (outcome = "pushed"),
    (cause) => (outcome = cause.message),
  );
  f.connect();
  f.releaseAll();
  await applying.promise;
  for (let passed = 0; passed < 12 * minute; passed += minute) {
    t.mock.timers.tick(minute);
    await settle();
  }
  assert.equal(outcome, "running");
  applied.resolve();
  await restore;
  assert.equal(outcome, "pushed");
});

test("a restore that only trickles ends at the limit its size allows", async (t) => {
  const f = await emptyGuest(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let ended;
  const restore = f.workspace.push("container").catch((cause) => {
    ended = cause.message;
  });
  f.connect();
  await settle();
  // 10 minutes, and 1s for each 512 KiB.
  const limit = 10 * minute + (storeBytes / (512 * 1024)) * 1000;
  let passed = 0;
  // One chunk each 119s: never stalled, and never through.
  while (ended === undefined && passed < 3 * limit) {
    t.mock.timers.tick(119_000);
    passed += 119_000;
    f.release();
    await settle();
  }
  await restore;
  assert.match(ended, /took longer than \d+ minutes/u);
  assert.ok(passed <= limit + 119_000, `ended after ${passed}ms`);
});

test("a planned stop's save keeps one 30s bound while bytes move", async (t) => {
  const f = await emptyGuest(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const restore = f.workspace.push("container");
  f.connect();
  await settle();
  const save = assert.rejects(f.computer.save({ planned: true }), {
    name: "WorkspaceSaveTimedOutError",
  });
  await settle();
  t.mock.timers.tick(15_000);
  f.release();
  await settle();
  t.mock.timers.tick(15_000);
  await save;
  f.releaseAll();
  await restore;
});

for (const local of [false, true]) {
  const where = local ? "a member's own machine" : "a running Computer";
  test(`a pull ${where} never answers ends, and the next one is served`, async (t) => {
    const f = await emptyGuest(t, { local });
    const backend = local ? "local-mac" : "container";
    f.connect();
    f.releaseAll();
    await f.workspace.push(backend);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    f.freeze();
    let outcome;
    f.workspace.pull(backend).catch((cause) => (outcome = cause.message));
    await settle();
    // Either may be walking its folder: at least 5 minutes.
    t.mock.timers.tick(299_000);
    await settle();
    assert.equal(outcome, undefined);
    t.mock.timers.tick(1_000 + (storeBytes / (512 * 1024)) * 1000 + 10_000);
    await settle();
    assert.match(outcome, /made no progress for \d+s/u);
    f.freeze(false);
    f.connect();
    await soon(f.workspace.pull(backend));
    assert.equal(f.restores.length > 0, !local);
  });
}

for (const lost of ["the connection drops", "nothing more is heard"]) {
  test(`an Agent write behind a read survives when the guest took the push and ${lost}`, async (t) => {
    const drops = lost === "the connection drops";
    let pushes = 0;
    const f = await emptyGuest(t, {
      // A dropped connection is retried once, so it is dropped twice.
      applied: () => {
        pushes++;
        if (drops && pushes <= 2) throw new Error("WebSocket connection lost");
        if (!drops && pushes === 1) return Promise.withResolvers().promise;
        return undefined;
      },
    });
    if (!drops)
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const restore = f.workspace.push("container").catch((cause) => cause);
    f.connect();
    await settle();
    const read = f.computer.read(agentFile);
    await settle();
    const write = f.computer.call("write", { path: agentFile, content: "v2" });
    await settle();
    f.releaseAll();
    await settle(400);
    if (!drops) {
      t.mock.timers.tick(60 * minute);
      await settle(200);
    }
    await restore;
    await read;
    await write;
    await f.computer.save();
    assert.equal(await text(await f.computer.read(agentFile)), "v2");
    assert.equal(f.guestText(agentFile), "v2");
  });
}

test("a save of a frozen hosted Computer gives up in half a minute", async (t) => {
  const f = await emptyGuest(t);
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f.freeze();
  let outcome;
  f.computer.save().then(
    () => (outcome = "saved"),
    (cause) => (outcome = cause.message),
  );
  await settle(100);
  for (let second = 0; second < 40; second++) {
    t.mock.timers.tick(1000);
    await settle(2);
  }
  assert.match(outcome ?? "still waiting", /did not|no progress|timed out/iu);
});

for (const local of [false, true]) {
  const where = local ? "a member's machine" : "a running Computer";
  test(`${where} that scans its folder silently for 125s is not dropped`, async (t) => {
    let scanning;
    const f = await emptyGuest(t, { local, scan: () => scanning });
    const backend = local ? "local-mac" : "container";
    f.connect();
    f.releaseAll();
    await f.workspace.push(backend);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const scanned = Promise.withResolvers();
    scanning = scanned.promise;
    let outcome;
    const pull = f.workspace.pull(backend).then(
      () => (outcome = "pulled"),
      (cause) => (outcome = cause.message),
    );
    await settle();
    t.mock.timers.tick(125_000);
    await settle();
    assert.equal(outcome, undefined);
    scanned.resolve();
    await pull;
    assert.equal(outcome, "pulled");
  });
}

for (const lost of ["a failed restore", "a restarted guest"]) {
  test(`publication after ${lost} never restores inside the file queue`, async (t) => {
    const f = await emptyGuest(t);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    f.releaseAll();
    const filled = f.workspace.push("container");
    f.connect();
    await filled;
    f.loseGuest();
    let failed;
    if (lost === "a failed restore") {
      // What was owed to the empty guest stops moving part of the way.
      failed = assert.rejects(f.workspace.pull("container"));
      await settle(200);
      f.release();
      f.release();
      await settle(200);
    }
    let answer;
    const publication = f.computer.readCurrent(agentFile).then(
      () => (answer = { name: "published" }),
      (cause) => (answer = cause),
    );
    await settle();
    if (failed !== undefined) {
      // The restore it waited for stalls; its own pull then begins another.
      t.mock.timers.tick(120_000);
      await failed;
    }
    await settle(200);
    let read;
    const ordinary = f.computer
      .read(agentFile)
      .then(async (file) => (read = await text(file)));
    await settle(200);
    try {
      assert.ok(f.workspace.restoring("container"), "the pull restores again");
      assert.equal(read, instructions, "an ordinary read is not queued");
      assert.equal(answer?.name, "ComputerFileFreshnessError");
      assert.match(answer.message, /still putting its saved files back/u);
    } finally {
      f.releaseAll();
      await publication;
      await ordinary;
    }
  });
}

/** A running Computer, filled and pulled, whose guest reports `unsaved`. */
async function filled(t, unsaved = () => undefined) {
  const f = await emptyGuest(t, {
    leftBehind: () => {
      const unsavedFiles = unsaved();
      return unsavedFiles === undefined
        ? undefined
        : { unsavedFiles, unplacedFiles: { paths: [], total: 0 } };
    },
  });
  await f.workspace.fs.mkdir("/workspace/site", { recursive: true });
  await f.workspace.fs.writeFile("/workspace/site/index.html", "old page");
  f.connect();
  f.releaseAll();
  await f.workspace.push("container");
  return f;
}
const page = "/workspace/site/index.html";

test("a publication refused while awake is still refused once the Computer sleeps", async (t) => {
  const f = await filled(t, () => ({ paths: [page], total: 1 }));
  await assert.rejects(f.computer.readCurrent(page), { reason: "unsaved" });
  f.computer.containerRunning = async () => false;
  for (const publication of [
    () => f.computer.readCurrent(page),
    () =>
      f.computer.call("list", {
        path: "/workspace/site",
        requireCurrent: true,
      }),
  ])
    await assert.rejects(publication(), {
      name: "ComputerFileFreshnessError",
      reason: "unsaved",
      message:
        "The Computer stopped with changes to these files that it had not saved, so its saved copies may be older. Start the Computer and check the files.",
    });
  // Files the stop did not lose still publish, and the Computer stays asleep.
  const other = await f.computer.readCurrent("/workspace/AGENTS.md");
  assert.equal(await text(other), instructions);
});

test("a sleeping Computer whose command's files never came back refuses, until it has started again", async (t) => {
  const f = await filled(t);
  new PendingPulls(f.storage).save({
    backend: "container",
    runtimeId: "r1",
    attempt: 1,
    notBefore: 0,
  });
  f.computer.containerRunning = async () => false;
  await assert.rejects(f.computer.readCurrent(page), {
    name: "ComputerFileFreshnessError",
    message:
      "The Computer stopped before the files its last command wrote were copied back, so its saved copies may be older. Start the Computer, check the files, then publish again.",
  });
  // The next runtime is filled from the Workspace and its owner is told.
  new PendingPulls(f.storage).runtimeStarted("container", "r2");
  assert.equal(await text(await f.computer.readCurrent(page)), "old page");
});

const vm = { kind: "on-box-vm", hostId: "host-a" };
const container = { kind: "platform-container" };
const endedMessage =
  "The Computer ended before its latest changes were saved, so its saved files may be older than what it wrote. Start the Computer, check the files, then publish again.";

/** A Computer asleep on `backing`, whose runtime `r1` this Computer saw start. */
async function asleepAfter(t, backing) {
  const f = await filled(t);
  f.computer.attachedBackends = () => [backing];
  f.computer.containerRunning = async () => false;
  const recovery = new RuntimeRecovery(f.storage);
  recovery.started({ backing, runtimeId: "r1" });
  const usage = new ComputerRuntimeUsage(f.storage.sql, 1);
  return {
    f,
    recovery,
    exited: (reason, code) =>
      usage.recordExit(backing, {
        runtimeId: "r1",
        reason,
        ...(code && { code }),
        exitedAt: 1,
      }),
  };
}

const refusesEnded = async (f) => {
  for (const publication of [
    () => f.computer.readCurrent(page),
    () =>
      f.computer.call("list", {
        path: "/workspace/site",
        requireCurrent: true,
      }),
  ])
    await assert.rejects(publication(), {
      name: "ComputerFileFreshnessError",
      message: endedMessage,
    });
};

test("a Computer killed while a background build wrote files is not counted current", async (t) => {
  // No pull, list or pending copy ever heard of what the build wrote.
  const { f, exited } = await asleepAfter(t, vm);
  exited("killed", "computer_out_of_memory");
  await refusesEnded(f);
});

for (const backing of [vm, container])
  test(`a Computer on ${backing.kind} ended after its save failed is not counted current`, async (t) => {
    const { f, recovery } = await asleepAfter(t, backing);
    recovery.recordStop(
      backing,
      "r1",
      "save-failed",
      backing.kind === "on-box-vm" ? "destroyed" : unpaidEndReason,
      unpaidEndReason,
    );
    await refusesEnded(f);
  });

for (const outcome of ["saved", "unsaved-by-choice"])
  test(`a Computer stopped as ${outcome} still publishes while asleep`, async (t) => {
    const { f, recovery, exited } = await asleepAfter(t, vm);
    if (outcome === "saved") recovery.saved(vm, "r1");
    recovery.recordStop(vm, "r1", outcome, "destroyed");
    exited("destroyed");
    assert.equal(await text(await f.computer.readCurrent(page)), "old page");
  });

test("a container that went silent with no record of a stop is not counted current", async (t) => {
  const { f } = await asleepAfter(t, container);
  await refusesEnded(f);
});

test("a container ended for a suspended Team after its save failed is not counted current", async (t) => {
  const { f, recovery } = await asleepAfter(t, container);
  // A forced stop records its own reason only for an unpaid Team.
  recovery.recordStop(container, "r1", "save-failed", "suspended");
  await refusesEnded(f);
});

const restartGrant = () => ({
  computerId: "proof",
  actions: new Set(["stop", "start"]),
  expiresAt: Date.now() + 60_000,
});

/** A container host whose identity outlives an exit and not a destroy. */
function containerHost(f, healthy, discard) {
  let runtimeId = "r1";
  f.computer.getWorkspaceContainer = (host) => ({
    status: async () => ({ running: runtimeId !== null, runtimeId, healthy }),
    discardForRestart: () =>
      discard(host, () => {
        runtimeId = null;
      }),
  });
}

for (const [when, discard] of [
  ["was acknowledged without ending", async () => true],
  [
    "failed",
    async () => {
      throw new Error("save failed");
    },
  ],
])
  test(`a container whose Restart ${when} is left with no saved stop`, async (t) => {
    const f = await filled(t);
    new RuntimeRecovery(f.storage).started({
      backing: container,
      runtimeId: "r1",
    });
    await f.storage.put("computer:unresponsive:container", "r1");
    containerHost(f, false, discard);
    await f.computer.restart(restartGrant(), "r1", {}).catch((cause) => {
      assert.equal(
        cause.message,
        when === "failed"
          ? "save failed"
          : "Restart did not end the old Computer. It has not been replaced.",
      );
    });
    f.computer.containerRunning = async () => false;
    await refusesEnded(f);
  });

for (const result of [
  "ended",
  "acknowledged-only",
  "identity-unknown",
  "answer-lost",
]) {
  test(`confirmed unsaved Restart reaches the VM host without a guest answer: ${result}`, async (t) => {
    let guestCalls = 0;
    const f = await emptyGuest(t, {
      watermarks: () => {
        guestCalls++;
        return new Promise(() => undefined);
      },
    });
    const backing = { kind: "on-box-vm", hostId: "lab" };
    const recovery = new RuntimeRecovery(f.storage);
    recovery.started({ backing, runtimeId: "r1" });
    recovery.refuseRestart(backing, "r1");
    await f.storage.put("computer:unresponsive:vm-lab", "r1");
    f.computer.attachedBackends = () => [backing];
    let running = true;
    let hostStops = 0;
    const state = async () => ({
      running,
      runtimeId:
        running && !(result === "identity-unknown" && hostStops > 0)
          ? "r1"
          : null,
      healthy: true,
    });
    f.computer.onBoxVmHost = () => ({
      state,
      status: state,
      discardForRestart: async (id, beforeStop) => {
        assert.equal(id, "r1");
        beforeStop();
        hostStops++;
        if (result === "acknowledged-only" || result === "identity-unknown")
          return true;
        running = false;
        if (result === "answer-lost") throw new Error("host answer lost");
        return true;
      },
    });
    if (result === "identity-unknown")
      t.mock.timers.enable({ apis: ["setTimeout"] });
    const restart = f.computer.restart(restartGrant(), "r1", {
      withoutSaving: true,
    });
    if (result === "identity-unknown") {
      const refused = assert.rejects(restart, { name: "NoAnswerError" });
      await settle();
      t.mock.timers.tick(60_000);
      await refused;
      assert.equal(running, true);
    } else if (result === "acknowledged-only") {
      await assert.rejects(restart, {
        name: "ComputerRestartNotEndedError",
        message:
          "Restart did not end the old Computer. It has not been replaced.",
      });
      assert.equal(running, true);
    } else {
      assert.equal(await restart, true);
      assert.equal(running, false);
    }
    assert.equal(hostStops, 1);
    assert.equal(
      guestCalls,
      0,
      "giving up unsaved changes cannot wait on the guest",
    );
    assert.equal(
      await new Response(
        await f.workspace.fs.readFile("/workspace/AGENTS.md"),
      ).text(),
      instructions,
      "the owner's saved files remain",
    );
  });
}

for (const [when, healthy, options] of [
  ["saved its files", true, {}],
  ["was never healthy", false, {}],
  ["gave up its unsaved changes", true, { withoutSaving: true }],
])
  test(`a container whose owner restarted it, which ${when}, still publishes while asleep`, async (t) => {
    const f = await filled(t);
    const recovery = new RuntimeRecovery(f.storage);
    recovery.started({ backing: container, runtimeId: "r1" });
    if (options.withoutSaving) recovery.refuseRestart(container, "r1");
    // Only a runtime that stopped answering is offered a Restart.
    await f.storage.put("computer:unresponsive:container", "r1");
    containerHost(f, healthy, async (host, destroyed) => {
      if (healthy) (await host.saveWorkspace("r1"))[Symbol.dispose]();
      destroyed();
      return true;
    });
    assert.equal(await f.computer.restart(restartGrant(), "r1", options), true);
    f.computer.containerRunning = async () => false;
    assert.equal(await text(await f.computer.readCurrent(page)), "old page");
  });

test("the publication lookup stays off the ordinary list input", async (t) => {
  const f = await filled(t);
  await assert.rejects(
    f.computer.call("list", { path: "/workspace", entry: "site" }),
  );
});

test("owner Restart waits for an unnamed VM boot before confirming the old runtime ended", async (t) => {
  const f = await emptyGuest(t);
  const backing = { kind: "on-box-vm", hostId: "lab" };
  const recovery = new RuntimeRecovery(f.storage);
  recovery.started({ backing, runtimeId: "r1" });
  recovery.refuseRestart(backing, "r1");
  await f.storage.put("computer:unresponsive:vm-lab", "r1");
  f.computer.attachedBackends = () => [backing];
  let discarded = false;
  let named = false;
  let settled = false;
  const state = async () => ({
    running: true,
    runtimeId: discarded ? (named ? "r2" : null) : "r1",
    healthy: true,
  });
  f.computer.onBoxVmHost = () => ({
    state,
    status: state,
    discardForRestart: async (id, beforeStop) => {
      assert.equal(id, "r1");
      beforeStop();
      discarded = true;
      return true;
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = f.computer
    .restart(restartGrant(), "r1", { withoutSaving: true })
    .then(
      (value) => {
        settled = true;
        return { value };
      },
      (cause) => {
        settled = true;
        return { cause };
      },
    );
  try {
    await settle();
    assert.equal(discarded, true);
    assert.equal(
      settled,
      false,
      "an unnamed live boot is not a failed Restart",
    );
    named = true;
    t.mock.timers.tick(100);
    await settle();
    assert.deepEqual(await result, { value: true });
  } finally {
    named = true;
    t.mock.timers.tick(60_000);
    await result;
  }
});

for (const outcome of ["moving", "stalled"]) {
  test(
    "ordinary Restart waits for a " +
      outcome +
      " terminal save only under the existing save deadline",
    async (t) => {
      let held;
      const f = await emptyGuest(t, { scan: () => held?.promise });
      f.connect();
      f.releaseAll();
      await f.computer.save();
      const recovery = new RuntimeRecovery(f.storage);
      recovery.started({ backing: container, runtimeId: "r1" });
      await f.storage.put("computer:unresponsive:container", "r1");
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      held = Promise.withResolvers();
      f.guestWrite("/workspace/terminal.txt", "typed before Restart");
      const saving = f.computer.save().then(
        () => "saved",
        (cause) => cause,
      );
      await settle(40);
      let destroyed = 0;
      containerHost(f, true, async (host, ended) => {
        const checkpoint = await host.saveWorkspace("r1");
        try {
          checkpoint.assertHeld();
          destroyed++;
          ended();
          return true;
        } finally {
          checkpoint[Symbol.dispose]();
        }
      });
      let answered = false;
      const restart = f.computer.restart(restartGrant(), "r1").then(
        (value) => {
          answered = true;
          return value;
        },
        (cause) => {
          answered = true;
          return cause;
        },
      );
      try {
        await settle(40);
        assert.equal(answered, false);
        assert.equal(destroyed, 0);
        now += outcome === "moving" ? 20_000 : 30_000;
        t.mock.timers.tick(outcome === "moving" ? 20_000 : 30_000);
        await settle(40);
        if (outcome === "moving") {
          assert.equal(answered, false);
          held.resolve();
          held = undefined;
          assert.equal(await saving, "saved");
          assert.equal(await restart, true);
          assert.equal(
            await new Response(
              await f.workspace.fs.readFile("/workspace/terminal.txt"),
            ).text(),
            "typed before Restart",
          );
        } else {
          assert.equal((await saving).name, "WorkspaceSaveTimedOutError");
          assert.equal((await restart).name, "ComputerRestartSaveFailedError");
          assert.equal(destroyed, 0);
          assert.equal(
            await f.computer.restart(restartGrant(), "r1", {
              withoutSaving: true,
            }),
            true,
          );
        }
        assert.equal(destroyed, 1);
      } finally {
        held?.resolve();
        await Promise.allSettled([saving, restart]);
      }
    },
  );
}

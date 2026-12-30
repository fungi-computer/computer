/* global console, Response, TransformStream, TextDecoder, process, setTimeout */
// A Computer whose guest is empty is filled from its Workspace before anything
// runs there. These drive the real Computer object, Workspace, sync driver and
// SQLite filesystem over a transport this file lets through one chunk at a time.
// RESTORE_PROOF_BYTES=2147483648 runs them with a 2 GB store.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setImmediate } from "node:timers";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { build } from "esbuild";
import { fromNodeSqlite } from "@fungi.computer/watchdog/node-sqlite";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const vendor = resolve(root, "forks/cloudflare-computer/vendor");
const storeBytes = Number(process.env.RESTORE_PROOF_BYTES ?? 32 * 1024 * 1024);
const fileBytes = 8 * 1024 * 1024;
const instructions = "Be brief.\n";
let directory, ComputerDO, LocalWorkspaceBackend, Workspace, guestSide;
let RuntimeRecovery, PendingPulls, readUnsavedFiles;
let ComputerRuntimeUsage, unpaidEndReason;

before(async () => {
  await mkdir(resolve(root, ".botanical"), { recursive: true });
  directory = await mkdtemp(resolve(root, ".botanical/restore-"));
  const output = resolve(directory, "computer.mjs");
  // The guest's end of the sync protocol, from the vendored source.
  const guestOutput = resolve(directory, "guest.mjs");
  await build({
    stdin: {
      contents:
        'export { Database, initializeSchema, SQLiteWorkspaceProvider } from "./dofs/src/index.ts";\n' +
        'export { SQLiteTestStorage } from "./dofs/src/testing.ts";\n' +
        'export { createSyncServer } from "./rpc/src/server.ts";\n',
      resolveDir: vendor,
    },
    alias: { "@cloudflare/dofs": resolve(vendor, "dofs/src/index.ts") },
    outfile: guestOutput,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  guestSide = await import(pathToFileURL(guestOutput));
  await build({
    stdin: {
      contents:
        'export { ComputerDO } from "./dist/index.js";\n' +
        'export { LocalWorkspaceBackend } from "./dist/local-backend.js";\n' +
        'export { Workspace } from "@fungi.computer/cloudflare-computer";\n' +
        'export { RuntimeRecovery } from "./dist/runtime-recovery.js";\n' +
        'export { PendingPulls } from "./dist/pull-pending.js";\n' +
        'export { readUnsavedFiles } from "./dist/unsaved-files.js";\n' +
        'export { ComputerRuntimeUsage } from "./dist/fleet/runtime-usage.js";\n' +
        'export { unpaidEndReason } from "./dist/runtime-recovery.js";\n',
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    },
    outfile: output,
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    plugins: [
      {
        name: "worker-entrypoints",
        setup(builder) {
          builder.onResolve({ filter: /^cloudflare:/ }, ({ path }) => ({
            path,
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents:
              "export class RpcTarget {} export class WorkerEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {}; export const exports = {}; export function connect() {}",
          }));
        },
      },
    ],
  });
  ({
    ComputerDO,
    LocalWorkspaceBackend,
    Workspace,
    RuntimeRecovery,
    PendingPulls,
    readUnsavedFiles,
    ComputerRuntimeUsage,
    unpaidEndReason,
  } = await import(pathToFileURL(output)));
});
after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const settle = async (turns = 20) => {
  for (let turn = 0; turn < turns; turn++)
    await new Promise((resume) => setImmediate(resume));
};

/**
 * A Computer over an empty guest that takes what the test lets through. With
 * `local`, the guest is a member's own machine instead. `applied` delays the
 * guest's answer to a push, as writing what it was given would. With `wired`,
 * the Workspace is the one the Computer builds for itself.
 */
async function emptyGuest(
  t,
  { local = false, wired = false, seed, applied, scan, leftBehind } = {},
) {
  const backendId = local ? "local-mac" : "container";
  const {
    Database,
    initializeSchema,
    SQLiteWorkspaceProvider,
    SQLiteTestStorage,
    createSyncServer,
  } = guestSide;
  let guest, server;
  const emptied = () => {
    guest = new Database(new SQLiteTestStorage());
    initializeSchema(guest, () => 1000);
    server = createSyncServer(guest, {
      beforeFetch: async () => leftBehind?.(),
    });
  };
  emptied();
  seed?.(new SQLiteWorkspaceProvider(guest));

  // Every chunk waits for a turn until the whole transfer is let go.
  let allowed = 0;
  let open = false;
  const waiting = [];
  const turn = () =>
    open || allowed-- > 0
      ? Promise.resolve()
      : new Promise((pass) => waiting.push(pass));
  const release = () => {
    const pass = waiting.shift();
    if (pass) pass();
    else allowed++;
  };
  const releaseAll = () => {
    open = true;
    for (const pass of waiting.splice(0)) pass();
  };
  const connecting = Promise.withResolvers();
  // A frozen guest, or a laptop on a dead link: asked, it never answers.
  let frozen = false;
  const rpc = {
    fetchChanges: async (input) => {
      if (frozen) return Promise.withResolvers().promise;
      await scan?.();
      return server.fetchChanges(input);
    },
    fetchObjects: (hashes) => server.fetchObjects(hashes),
    hasObjects: (hashes) => server.hasObjects(hashes),
    watermarks: () => server.watermarks(),
    push: async (input) => {
      const answer = await server.push(input);
      await applied?.();
      return answer;
    },
    pushObjects: (stream) =>
      server.pushObjects(
        stream.pipeThrough(
          new TransformStream({
            async transform(chunk, controller) {
              await turn();
              controller.enqueue(chunk);
            },
          }),
        ),
      ),
  };

  const database = new DatabaseSync(":memory:");
  const sqlite = fromNodeSqlite(database);
  const stored = new Map();
  const storage = {
    ...sqlite,
    sql: sqlite.sql,
    transactionSync: (body) => sqlite.transactionSync(body),
    get: async (key) => stored.get(key),
    put: async (key, value) => void stored.set(key, value),
    delete: async (key) => stored.delete(key),
    setAlarm: async () => undefined,
    getAlarm: async () => null,
    deleteAlarm: async () => undefined,
  };
  const lines = [];
  for (const level of ["log", "error"])
    t.mock.method(console, level, (line) => void lines.push(String(line)));

  let workspace;
  class Proof extends ComputerDO {
    attachedBackends() {
      return local
        ? [{ kind: "local", deviceId: "mac" }]
        : [{ kind: "platform-container" }];
    }
    containerRunning() {
      return Promise.resolve(true);
    }
    getWorkspaceContainer() {
      return { status: async () => ({ running: true, runtimeId: "r1" }) };
    }
    workspace() {
      return workspace ?? super.workspace();
    }
    readCurrent(path) {
      return this.readFileAfterAcceptance(
        { path, requireCurrent: true },
        () => undefined,
      );
    }
    read(path) {
      return this.readFileAfterAcceptance({ path }, () => undefined);
    }
    save(options) {
      return this.saveTerminalWorkspace(
        { kind: "platform-container" },
        undefined,
        options,
      );
    }
    busy() {
      return this.hasRunningProcesses("container", 0);
    }
    onRestore(restore) {
      this.restored(restore);
    }
    runtime() {
      return this.storedRuntimeState("r1", "container");
    }
  }
  const ctx = {
    id: { name: "proof", toString: () => "proof" },
    storage,
    waitUntil: () => undefined,
    exports: {},
  };
  const computer = new Proof(ctx, {});
  ctx.container = { running: true };
  if (local) computer.localConnections.online = () => true;
  const restores = [];
  const connect = async () => {
    await connecting.promise;
    return {
      runtimeId: "r1",
      sync: "remote",
      rpc: { sync: rpc, shell: {} },
      close: async () => undefined,
    };
  };
  if (wired) t.mock.method(LocalWorkspaceBackend.prototype, "connect", connect);
  workspace = wired
    ? computer.workspace()
    : new Workspace({
        storage,
        // Looked up on each call, so that a test's clock is the Workspace's too.
        now: () => Date.now(),
        restorable: () => !local,
        backends: [{ id: backendId, type: "container", connect }],
        onRestore: (restore) => {
          restores.push(restore);
          computer.onRestore(restore);
        },
        // What the Computer's own `onPulled` records about a hosted runtime.
        onPulled: ({ unsavedFiles }) => {
          if (!local)
            new RuntimeRecovery(storage).leftUnsaved(
              backendId,
              "r1",
              readUnsavedFiles(unsavedFiles),
            );
        },
      });
  t.after(async () => {
    releaseAll();
    await workspace.close();
    database.close();
  });

  await workspace.ready();
  await workspace.fs.mkdir("/workspace", { recursive: true });
  await workspace.fs.writeFile("/workspace/AGENTS.md", instructions);
  const block = new Uint8Array(fileBytes);
  for (let file = 0; file * fileBytes < storeBytes; file++) {
    // Every piece differs, so nothing is stored or sent once for two.
    const marks = new DataView(block.buffer);
    for (let at = 0; at < fileBytes; at += 4096)
      marks.setUint32(at, file * fileBytes + at + 1);
    await workspace.fs.writeFile(`/workspace/large-${file}`, block);
  }
  return {
    computer,
    workspace,
    storage,
    restores,
    lines,
    release,
    releaseAll,
    connect: () => connecting.resolve(),
    freeze: (value = true) => (frozen = value),
    /** The guest daemon restarts empty inside a live Computer; chunks wait. */
    loseGuest: () => {
      emptied();
      open = false;
      allowed = 0;
    },
    /** The stopped Computer wakes: a fresh guest, filled from the Workspace. */
    wake: async () => {
      await workspace.close();
      emptied();
      await workspace.push(backendId);
    },
    guestFiles: () => new SQLiteWorkspaceProvider(guest),
    guestText: (path) =>
      new TextDecoder().decode(
        new SQLiteWorkspaceProvider(guest).readFileSync(path),
      ),
    guestWrite: (path, content) =>
      new SQLiteWorkspaceProvider(guest).writeFileSync(path, content),
  };
}

const text = async (file) => new Response(file.body).text();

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
  await assert.rejects(
    f.computer.call("list", { path: "/workspace", requireCurrent: true }),
    { name: "ComputerFileFreshnessError", reason: "pull_failed" },
  );
  fail = false;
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

test("the publication lookup stays off the ordinary list input", async (t) => {
  const f = await filled(t);
  await assert.rejects(
    f.computer.call("list", { path: "/workspace", entry: "site" }),
  );
});

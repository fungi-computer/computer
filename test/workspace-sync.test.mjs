import { setImmediate } from "node:timers";
import { answerWithin } from "@fungi.computer/cairn/deadline";
import { setTimeout as sleep } from "node:timers/promises";
/* global console, ReadableStream, TextEncoder, EventTarget, Event */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test, before, after } from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { resolve } from "node:path";
import { build } from "esbuild";
import { tsImport } from "tsx/esm/api";
import {
  newWebSocketRpcSession,
  RpcStub,
  RpcTarget,
} from "@fungi.computer/capnweb";
import { computerTransportBackend } from "../dist/transport-backend.js";
import { createWorkspaceFilesPort } from "../dist/files.js";
import { fromNodeSqlite } from "@fungi.computer/watchdog/node-sqlite";
import { attachedBackendId } from "../dist/computer-backends.js";
import { PendingPulls, PullPendingTracker } from "../dist/pull-pending.js";
import { RuntimeRecovery } from "../dist/runtime-recovery.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
let directory, Workspace;
before(async () => {
  await mkdir(resolve(root, ".botanical"), { recursive: true });
  directory = await mkdtemp(resolve(root, ".botanical/workspace-sync-"));
  const output = resolve(directory, "workspace.mjs");
  // Only Worker entrypoint classes are replaced; Workspace runtime, SQLite
  // filesystem, sync cursors and reconnect policy are the installed library.
  await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          "../node_modules/@fungi.computer/cloudflare-computer/dist/index.js",
          import.meta.url,
        ),
      ),
    ],
    outfile: output,
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "worker-entrypoints",
        setup(builder) {
          builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "workers",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents:
              "export class RpcTarget {} export class WorkerEntrypoint {}",
          }));
        },
      },
    ],
  });
  ({ Workspace } = await import(pathToFileURL(output)));
});
after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("Local and hosted search roots and entries have the same visibility", async (t) => {
  // Load the real Local adapter through the maintained TS runner, so Computer's
  // ordinary unit tier does not require an unrelated prebuilt Local dist tree.
  const { createPrivateInvocationFilesPort } = await tsImport(
    "../../../runtimes/local/src/private-invocation-files.ts",
    import.meta.url,
  );
  const db = new DatabaseSync(":memory:");
  const workspace = new Workspace({
    answerWithin,
    storage: {
      sql: {
        exec(query, ...bindings) {
          const rows = db.prepare(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
    },
  });
  const localRoot = await mkdtemp(resolve(directory, "local-visibility-"));
  try {
    // The hosted Agent root is the guest's /workspace; Local's is its folder.
    await workspace.fs.mkdir("/workspace");
    for (const path of [
      ".git",
      ".git/nested",
      "src",
      "src/.git",
      "build",
      "build/sub",
    ]) {
      await workspace.fs.mkdir(`/workspace/${path}`);
      await mkdir(resolve(localRoot, path));
    }
    for (const [path, content] of [
      [".gitignore", "build/\n*.log\n"],
      [".git/config", "needle"],
      [".git/nested/config", "needle"],
      ["src/.git/config", "needle"],
      ["build/hidden.txt", "needle"],
      ["build/sub/hidden.txt", "needle"],
      ["build/.gitignore", "!hidden.txt\n!sub/\n"],
      ["hidden.log", "needle"],
      ["visible.txt", "needle"],
      [".gitlike", "needle"],
    ]) {
      await workspace.fs.writeFile(`/workspace/${path}`, content);
      await writeFile(resolve(localRoot, path), content);
    }
    const adapters = [
      ["Local", await createPrivateInvocationFilesPort(localRoot)],
      [
        "hosted",
        createWorkspaceFilesPort(workspace, {
          replaceFileIfUnchanged: () => {
            throw new Error("Search must not write");
          },
        }),
      ],
    ];
    // One case set and fixture for BOTH real adapters, not matching fake ports.
    const cases = [
      ...[".git", ".git/nested", "src/.git", "build", "build/sub"].flatMap(
        (path) => [
          ["list", { path, limit: 100 }],
          ["glob", { path, pattern: "**/*", limit: 100 }],
          [
            "grep",
            {
              path,
              pattern: "needle",
              regex: false,
              ignoreCase: false,
              limit: 100,
            },
          ],
        ],
      ),
      ...[
        ".git/config",
        "src/.git/config",
        "build/hidden.txt",
        "hidden.log",
      ].flatMap((path) => [
        ["list", { path, limit: 100 }],
        ["glob", { path, pattern: "**/*", limit: 100 }],
        [
          "grep",
          {
            path,
            pattern: "needle",
            regex: false,
            ignoreCase: false,
            limit: 100,
          },
        ],
      ]),
    ];
    const context = {
      executionId: "search-visibility-parity",
      deadlineAt: null,
      signal: new globalThis.AbortController().signal,
    };
    for (const [adapter, port] of adapters) {
      for (const [operation, input] of cases) {
        await t.test(`${adapter} ${operation} ${input.path}`, async () => {
          assert.deepEqual(await port[operation](input, context), {
            path: input.path,
            results: [],
            truncated: null,
          });
          if (adapter === "hosted") {
            // All principals share these REST methods, with their existing wire.
            const restInput =
              operation === "list" ? { ...input, offset: 0 } : input;
            assert.deepEqual(
              await port.rest[operation](restInput),
              operation === "list"
                ? { path: input.path, entries: [], nextOffset: null }
                : { path: input.path, matches: [], truncated: false },
            );
          }
        });
      }
      await t.test(
        `${adapter} visible entries and exact hidden reads remain available`,
        async () => {
          const output = await port.glob(
            { path: ".", pattern: "**/*.txt", limit: 100 },
            context,
          );
          assert.deepEqual(
            output.results
              .map((entry) => entry.path.replace(/^\/(workspace\/)?/, ""))
              .sort(),
            ["visible.txt"],
          );
          assert.deepEqual(
            (await port.list({ path: ".", limit: 100 }, context)).results
              .map((entry) => entry.path.replace(/^\/(workspace\/)?/, ""))
              .sort(),
            [".gitignore", ".gitlike", "src", "visible.txt"],
          );
          for (const path of [
            ".git/config",
            "build/hidden.txt",
            "hidden.log",
          ]) {
            // Both adapters resolve the same relative path to the same file.
            assert.equal(
              (await port.read({ path, offset: 0, limit: 100 }, context))
                .content,
              "needle",
            );
          }
        },
      );
    }
  } finally {
    await workspace.close();
    db.close();
  }
});

test("Agent and shared REST search skip Git metadata and gitignored files with unchanged wire shapes", async () => {
  const db = new DatabaseSync(":memory:");
  const workspace = new Workspace({
    answerWithin,
    storage: {
      sql: {
        exec(query, ...bindings) {
          const rows = db.prepare(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
    },
  });
  try {
    for (const path of ["/.git", "/build", "/src", "/src/.git"]) {
      await workspace.fs.mkdir(path);
    }
    for (const [path, content] of [
      ["/.gitignore", "build/\n*.log\n"],
      ["/.git/config", "needle"],
      ["/build/hidden.txt", "needle"],
      ["/build/.gitignore", "!hidden.txt\n"],
      ["/hidden.log", "needle"],
      ["/visible.txt", "needle"],
      ["/src/.gitignore", "!keep.log\n"],
      ["/src/keep.log", "needle"],
      ["/src/hidden.log", "needle"],
      ["/src/.git/config", "needle"],
    ]) {
      await workspace.fs.writeFile(path, content);
    }
    const port = createWorkspaceFilesPort(workspace, {
      replaceFileIfUnchanged: () => {
        throw new Error("Search must not write");
      },
    });
    const expected = ["/src/keep.log", "/visible.txt"];
    assert.deepEqual(
      (await port.glob({ path: "/", pattern: "**/*", limit: 100 })).results
        .filter(
          (entry) =>
            entry.type === "file" && !entry.path.endsWith(".gitignore"),
        )
        .map((entry) => entry.path),
      expected,
    );
    const grep = {
      path: "/",
      pattern: "needle",
      regex: false,
      ignoreCase: false,
      limit: 100,
    };
    assert.deepEqual(
      (await port.grep(grep)).results.map((entry) => entry.path),
      expected,
    );
    assert.deepEqual(
      (await port.list({ path: "/", limit: 100 })).results.map(
        (entry) => entry.path,
      ),
      ["/.gitignore", "/src", "/visible.txt"],
    );
    assert.equal((await port.grep({ ...grep, limit: 1 })).truncated, "limit");
    assert.deepEqual(
      (await port.grep({ ...grep, limit: 1 })).results.map(
        (entry) => entry.path,
      ),
      ["/src/keep.log"],
    );
    assert.deepEqual(
      (await port.grep({ ...grep, include: "**/*.log" })).results.map(
        (entry) => entry.path,
      ),
      ["/src/keep.log"],
    );
    assert.deepEqual(
      (await port.rest.grep(grep)).matches.map((entry) => entry.path),
      expected,
    );
    assert.deepEqual(
      (await port.rest.glob({ path: "/", pattern: "**/*.log", limit: 100 }))
        .matches,
      ["/src/keep.log"],
    );
    const first = await port.rest.list({ path: "/", limit: 1, offset: 0 });
    assert.deepEqual(
      first.entries.map((entry) => entry.name),
      [".gitignore"],
    );
    assert.equal(first.nextOffset, 1);
    const second = await port.rest.list({
      path: "/",
      limit: 1,
      offset: first.nextOffset,
    });
    assert.deepEqual(
      second.entries.map((entry) => entry.name),
      ["src"],
    );
    assert.equal(second.nextOffset, 2);
    const last = await port.rest.list({
      path: "/",
      limit: 1,
      offset: second.nextOffset,
    });
    assert.deepEqual(
      last.entries.map((entry) => entry.name),
      ["visible.txt"],
    );
    assert.equal(last.nextOffset, null);
    assert.equal(
      (await port.read({ path: "/.git/config", offset: 0, limit: 100 }))
        .content,
      "needle",
    );
    // Rules are captured per invocation, not cached across workspace edits.
    await workspace.fs.writeFile("/.gitignore", "build/\n*.log\nvisible.txt\n");
    assert.deepEqual(
      (await port.grep(grep)).results.map((entry) => entry.path),
      ["/src/keep.log"],
    );
    await workspace.fs.writeFile("/.gitignore", "x".repeat(128 * 1024 + 1));
    await assert.rejects(
      port.glob({ path: "/", pattern: "**/*", limit: 100 }),
      /ignore rules exceed the search byte bound/,
    );
  } finally {
    await workspace.close();
    db.close();
  }
});

function stream(values) {
  return new ReadableStream({
    start(controller) {
      for (const value of values) controller.enqueue(value);
      controller.close();
    },
  });
}

async function socketFailure() {
  // Produce the error through the installed Cap’n Web transport, rather than
  // inventing a transport diagnostic in the Workspace fixture.
  class FailedSocket extends EventTarget {
    readyState = 1;
    send() {
      return undefined;
    }
    close() {
      return undefined;
    }
  }
  const socket = new FailedSocket();
  using rpc = newWebSocketRpcSession(socket);
  const call = rpc.sync.fetchChanges({});
  socket.dispatchEvent(new Event("error"));
  try {
    await call;
  } catch (cause) {
    return cause;
  }
  throw new Error("The failed WebSocket unexpectedly returned a sync response");
}

async function runCommand({
  error = "WebSocket connection failed.",
  persistent = false,
  replaced = false,
  dispatchFailure = false,
  db = new DatabaseSync(":memory:"),
  failures = 1,
  options = {},
  after: afterCommand,
} = {}) {
  const failure =
    error === "WebSocket connection failed."
      ? await socketFailure()
      : new Error(error);
  const storage = {
    sql: {
      exec(query, ...bindings) {
        const rows = db.prepare(query).all(...bindings);
        return { toArray: () => rows };
      },
    },
  };
  const bytes = new TextEncoder().encode("pushed revision\n");
  const hash = new Uint8Array(createHash("sha256").update(bytes).digest());
  let connections = 0,
    commands = 0,
    pulls = 0;
  let pushed = { rev: 0, path: null };
  const backend = {
    id: "vm",
    type: "sync-regression",
    async connect() {
      connections++;
      let disconnected;
      const closed = new Promise((resolve) => {
        disconnected = resolve;
      });
      const fail = () => {
        // Real container/local backends settle closed on the socket error.
        if (error === "WebSocket connection failed.") disconnected();
        throw failure;
      };
      return {
        closed,
        sync: "remote",
        runtimeId:
          replaced && connections > 1
            ? "replacement-runtime"
            : "original-runtime",
        close: async () => undefined,
        rpc: {
          sync: {
            watermarks: async () => ({
              currentRev: 0,
              pushRev: pushed.rev,
              fetchCursor: pushed,
            }),
            async push({ senderRev, changes }) {
              for await (const entry of changes)
                pushed = { rev: entry.rev, path: entry.path };
              pushed = { rev: senderRev, path: null };
              return { rev: 0, appliedPushCursor: pushed };
            },
            async fetchChanges() {
              pulls++;
              if (persistent || pulls <= failures) fail();
              return {
                openFilesFlushed: true,
                currentCursor: { rev: 1, path: null },
                appliedPushCursor: pushed,
                stream: stream([
                  {
                    kind: "file",
                    rev: 1,
                    path: "/workspace/pushed.txt",
                    mode: 420,
                    mtime: 1,
                    size: bytes.length,
                    chunks: [{ hash, size: bytes.length }],
                  },
                ]),
              };
            },
            hasObjects: async (hashes) => hashes,
            fetchObjects: () => stream([{ hash, bytes }]),
            pushObjects: async () => undefined,
            readEntry: async () => null,
          },
          shell: {
            async exec() {
              commands++;
              if (dispatchFailure) fail();
              return {
                id: "push",
                events: stream([{ id: "push", seq: 1, name: "exit", code: 0 }]),
              };
            },
            getExec: async () => {
              throw new Error("Unexpected getExec");
            },
            killExec: async () => undefined,
            disposeExec: async () => undefined,
          },
        },
      };
    },
  };
  const open = (extra) =>
    new Workspace({
      answerWithin,
      storage,
      backends: [computerTransportBackend(backend)],
      defaultBackend: "vm",
      ...extra,
    });
  const workspace = open(options);
  try {
    await workspace.fs.mkdir("/workspace", { recursive: true });
    let result, failure;
    try {
      using command = await workspace.runtime.exec("git push", {
        backend: "vm",
        encoding: "utf8",
      });
      result = await command.result();
    } catch (cause) {
      failure = cause;
    }
    let content = null;
    try {
      content = await workspace.fs.readFile("/workspace/pushed.txt", "utf8");
    } catch (cause) {
      if (cause.code !== "ENOENT") throw cause;
    }
    await afterCommand?.({ workspace, open, db });
    return { result, failure, content, connections, commands, pulls };
  } finally {
    await workspace.close();
    db.close();
  }
}

test("post-push WebSocket failure reconnects and persists files without replaying the push", async () => {
  const proof = await runCommand();
  assert.equal(
    proof.result.sync.status,
    "complete",
    JSON.stringify(proof.result.sync),
  );
  assert.equal(proof.result.exitCode, 0);
  assert.equal(proof.content, "pushed revision\n");
  assert.equal(proof.commands, 1);
  assert.equal(proof.connections, 2);
  assert.equal(proof.pulls, 2);
});
test("a persistently broken sync stays pending after the existing one reconnect bound", async () => {
  const proof = await runCommand({ persistent: true });
  assert.equal(proof.result.sync.status, "pending");
  assert.match(proof.result.sync.error, /after 1 reconnect retry/);
  assert.equal(proof.connections, 2);
  assert.equal(proof.commands, 1);
  assert.equal(proof.content, null);
});
test("a domain failure is retained without reconnecting", async () => {
  const proof = await runCommand({ error: "Sync permission denied" });
  assert.equal(proof.result.sync.status, "pending");
  assert.equal(proof.result.sync.error, "Sync permission denied");
  assert.equal(proof.connections, 1);
  assert.equal(proof.commands, 1);
});
test("post-command sync refuses a replacement runtime", async () => {
  const proof = await runCommand({ replaced: true });
  assert.equal(proof.result.sync.status, "pending");
  assert.match(proof.result.sync.error, /runtime/);
  assert.equal(proof.content, null);
  assert.equal(proof.commands, 1);
});
test("an uncertain dispatch failure never replays the command", async () => {
  const proof = await runCommand({ dispatchFailure: true });
  assert.match(proof.failure.message, /may have started and was not replayed/);
  assert.equal(proof.commands, 1);
  assert.equal(proof.content, null);
});

test("provider preserves binary views, ranged I/O and encoded reads", async () => {
  const db = new DatabaseSync(":memory:");
  const workspace = new Workspace({
    answerWithin,
    storage: {
      sql: {
        exec(query, ...bindings) {
          const rows = db.prepare(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
    },
  });
  try {
    const provider = workspace.provider();
    const view = new Uint8Array([99, 0, 127, 255, 99]).subarray(1, 4);
    await provider.writeFile("/bytes", view);
    assert.deepEqual([...provider.readFileSync("/bytes")], [0, 127, 255]);
    assert.equal(provider.readFileSync("/bytes", "hex"), "007fff");
    assert.equal(
      await provider.readFile("/bytes", { encoding: "base64" }),
      "AH//",
    );
    assert.deepEqual([...provider.readRangeSync("/bytes", 1, 2)], [127, 255]);
    assert.equal(provider.writeRangeSync("/bytes", new Uint8Array([1]), 1), 1);
    assert.deepEqual([...provider.readFileSync("/bytes")], [0, 1, 255]);
    provider.writeFileRangesSync("/bytes", new Uint8Array([0, 1, 255]), [
      { start: 0, end: 3 },
    ]);
    const fd = provider.openSync("/bytes", "r+");
    const target = new Uint8Array(5);
    assert.equal(provider.readSync(fd, target, 1, 3, 0), 3);
    assert.deepEqual([...target], [0, 0, 1, 255, 0]);
    assert.equal(provider.writeSync(fd, new Uint8Array([9, 8, 7]), 1, 1, 2), 1);
    provider.closeSync(fd);
    assert.deepEqual([...provider.readFileSync("/bytes")], [0, 1, 8]);
    provider.writeFileSync("/text", "héllo", "utf8");
    assert.equal(provider.readFileSync("/text", "utf-8"), "héllo");
    provider.openWriteBufferSync("/text");
    provider.writeRangeSync("/text", "H", 0);
    assert.equal(provider.readFileSync("/text", "utf8"), "Héllo");
    provider.releaseWriteBufferSync("/text");
    assert.equal(await provider.readFile("/text", "utf8"), "Héllo");
  } finally {
    await workspace.close();
    db.close();
  }
});

test("every completed pull tells the host what the backend left out", async (t) => {
  const db = new DatabaseSync(":memory:");
  const cursor = { rev: 0, path: null };
  const left = { paths: ["/workspace/disk.img"], total: 1 };
  let unsavedFiles = left;
  let unplacedFiles;
  const pulls = [];
  const workspace = new Workspace({
    answerWithin,
    storage: {
      sql: {
        exec(query, ...bindings) {
          const rows = db.prepare(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
    },
    onPulled: (pull) => pulls.push(pull),
    backends: [
      {
        id: "vm",
        type: "snapshot-fixture",
        connect: async () => ({
          sync: "remote",
          runtimeId: "runtime-one",
          close: async () => undefined,
          rpc: {
            sync: {
              watermarks: async () => ({
                currentRev: 0,
                pushRev: 0,
                fetchCursor: cursor,
              }),
              fetchChanges: async () => ({
                currentCursor: cursor,
                appliedPushCursor: cursor,
                stream: stream([]),
                unsavedFiles,
                unplacedFiles,
              }),
            },
            shell: {},
          },
        }),
      },
    ],
  });
  t.after(async () => {
    await workspace.close();
    db.close();
  });
  await workspace.pull("vm");
  unsavedFiles = undefined;
  unplacedFiles = left;
  await workspace.pull("vm");
  const pull = { backend: "vm", runtimeId: "runtime-one" };
  assert.deepEqual(pulls, [
    { ...pull, unsavedFiles: left, unplacedFiles: undefined },
    { ...pull, unsavedFiles: undefined, unplacedFiles: left },
  ]);
});

test("Workspace requests open-file confirmation only for a teardown checkpoint", async (t) => {
  const db = new DatabaseSync(":memory:");
  const requests = [];
  let confirmed = false;
  let barrierConfirmed = false;
  let writesBlocked = false;
  class Barrier extends RpcTarget {
    [Symbol.dispose]() {
      writesBlocked = false;
    }
  }
  const cursor = { rev: 0, path: null };
  const workspace = new Workspace({
    answerWithin,
    storage: {
      sql: {
        exec(query, ...bindings) {
          const rows = db.prepare(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
    },
    backends: [
      {
        id: "checkpoint",
        type: "snapshot-fixture",
        connect: async () => ({
          sync: "remote",
          runtimeId: "checkpoint-runtime",
          close: async () => undefined,
          rpc: {
            sync: {
              watermarks: async () => ({
                currentRev: 0,
                pushRev: 0,
                fetchCursor: cursor,
              }),
              fetchChanges: async (input) => {
                requests.push(input.flushOpenFiles);
                const snapshot = {
                  currentCursor: cursor,
                  appliedPushCursor: cursor,
                  stream: stream([]),
                };
                if (confirmed) snapshot.openFilesFlushed = true;
                if (input.holdWrites && barrierConfirmed) {
                  writesBlocked = true;
                  snapshot.writeBarrier = new RpcStub(new Barrier());
                }
                return snapshot;
              },
            },
            shell: {},
          },
        }),
      },
    ],
  });
  t.after(async () => {
    await workspace.close();
    db.close();
  });
  await workspace.pull("checkpoint");
  assert.deepEqual(requests, [undefined]);
  await assert.rejects(
    workspace.pull("checkpoint", { flushOpenFiles: true }),
    /could not confirm.*open files.*saved/u,
  );
  assert.deepEqual(requests, [undefined, true]);
  confirmed = true;
  await workspace.pull("checkpoint", { flushOpenFiles: true });
  assert.deepEqual(requests, [undefined, true, true]);
  const controller = new globalThis.AbortController();
  await assert.rejects(
    workspace.blockWrites("checkpoint", controller.signal),
    /did not confirm.*writes are paused/,
  );
  barrierConfirmed = true;
  const barrier = await workspace.blockWrites("checkpoint", controller.signal);
  assert.equal(writesBlocked, true);
  barrier.assertHeld();
  barrier[Symbol.dispose]();
  assert.equal(writesBlocked, false);
});

for (const [operation, stage] of [
  ["push", "response"],
  ["pull", "response"],
  ["pull", "entry stream"],
]) {
  test(`an aborted ${operation} ${stage} releases the backend sync queue and cannot later move its cursor`, async (t) => {
    const db = new DatabaseSync(":memory:");
    const entered = Promise.withResolvers();
    const hung = Promise.withResolvers();
    const cursor = { rev: 0, path: null };
    const fetches = [];
    const wireSignals = [];
    let pushed = 0;
    let suspended = false;
    let streamCancelled;
    const remote = {
      watermarks: async () => ({
        currentRev: 0,
        pushRev: 0,
        fetchCursor: cursor,
      }),
      hasObjects: async () => [],
      pushObjects: async () => undefined,
      push: async (input) => {
        pushed++;
        if (operation === "push" && !suspended) {
          suspended = true;
          entered.resolve();
          await hung.promise;
        }
        return {
          rev: input.senderRev,
          appliedPushCursor: { rev: input.senderRev, path: null },
        };
      },
      fetchChanges: async (input) => {
        wireSignals.push(Object.hasOwn(input, "signal"));
        fetches.push(input.after);
        if (operation === "pull" && !suspended) {
          suspended = true;
          if (stage === "entry stream")
            return {
              currentCursor: { rev: 99, path: null },
              appliedPushCursor: cursor,
              stream: new ReadableStream(
                {
                  pull() {
                    entered.resolve();
                  },
                  cancel(reason) {
                    streamCancelled = reason;
                  },
                },
                { highWaterMark: 0 },
              ),
            };
          entered.resolve();
          await hung.promise;
          return {
            currentCursor: { rev: 99, path: null },
            appliedPushCursor: cursor,
            stream: stream([]),
          };
        }
        return {
          currentCursor: cursor,
          appliedPushCursor: cursor,
          stream: stream([]),
        };
      },
    };
    const workspace = new Workspace({
      answerWithin,
      storage: {
        sql: {
          exec(query, ...bindings) {
            const rows = db.prepare(query).all(...bindings);
            return { toArray: () => rows };
          },
        },
      },
      backends: [
        {
          id: "saving",
          type: "remote-fixture",
          connect: async () => ({
            runtimeId: "same-runtime",
            sync: "remote",
            rpc: { sync: remote, shell: {} },
            close: async () => undefined,
          }),
        },
      ],
    });
    t.after(async () => {
      hung.resolve();
      await workspace.close();
      db.close();
    });
    if (operation === "push")
      await workspace.fs.writeFile("/draft", "before timeout");
    const controller = new globalThis.AbortController();
    const reason = new Error("saving files made no progress for 30s");
    let firstSettled = false;
    const first = workspace[operation]("saving", {
      signal: controller.signal,
    }).then(
      () => {
        firstSettled = true;
        return undefined;
      },
      (cause) => {
        firstSettled = true;
        return cause;
      },
    );
    await entered.promise;
    if (operation === "push")
      await workspace.fs.writeFile("/draft", "after timeout");
    let queuedSettled = false;
    const queued = workspace[operation]("saving").then(() => {
      queuedSettled = true;
    });
    controller.abort(reason);
    await new Promise((resolve) => setImmediate(resolve));
    try {
      assert.equal(
        firstSettled,
        true,
        "the hung sync must observe its abort signal",
      );
      assert.equal(
        queuedSettled,
        true,
        "the queued sync must run without waiting for the abandoned RPC",
      );
      assert.equal(await first, reason);
      if (stage === "entry stream") assert.equal(streamCancelled, reason);
      await queued;
      assert.equal(
        wireSignals.includes(true),
        false,
        "AbortSignal is local, never part of the RPC payload",
      );
      hung.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      if (operation === "push") {
        assert.equal(await workspace.push("saving"), 0);
        assert.equal(
          pushed,
          2,
          "a late cancelled push cannot regress the saved watermark",
        );
      } else {
        await workspace.pull("saving");
        assert.equal(
          fetches.at(-1).rev,
          0,
          "a late cancelled pull cannot advance the fetch cursor",
        );
      }
    } finally {
      hung.resolve();
      await first;
      await queued;
    }
  });
}

function connectingWorkspace(t, { failKill = false } = {}) {
  class Shell extends RpcTarget {
    killExec() {
      return undefined;
    }
  }
  const db = new DatabaseSync(":memory:");
  const connecting = Promise.withResolvers();
  const connectEntered = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const closeEntered = Promise.withResolvers();
  const pushes = [];
  let connections = 0;
  let closes = 0;
  const workspace = new Workspace({
    answerWithin,
    storage: {
      sql: {
        exec(query, ...bindings) {
          const rows = db.prepare(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
    },
    observer: {
      span(name, _attributes, run) {
        if (name === "workspace.sync.push") pushes.push(name);
        return run({ setAttribute: () => undefined });
      },
    },
    backends: [
      {
        id: "shared",
        type: "connect-custody",
        async connect() {
          connections++;
          connectEntered.resolve();
          await connecting.promise;
          const shell = new RpcStub(new Shell());
          const disposed = failKill && connections === 1;
          if (disposed) shell[Symbol.dispose]();
          return {
            sync: "none",
            runtimeId: "same-runtime",
            rpc: {
              sync: {},
              shell,
            },
            async close() {
              closes++;
              closeEntered.resolve();
              await closing.promise;
              if (!disposed) shell[Symbol.dispose]();
            },
          };
        },
      },
    ],
  });
  t.after(async () => {
    connecting.resolve();
    closing.resolve();
    await workspace.close();
    db.close();
  });
  return {
    workspace,
    connecting,
    connectEntered,
    closing,
    closeEntered,
    pushes,
    connections: () => connections,
    closes: () => closes,
  };
}

for (const initiator of ["ready", "save"]) {
  test(`aborting a save ${initiator === "ready" ? "joining" : "starting"} a shared connect cancels only its own wait`, async (t) => {
    const f = connectingWorkspace(t);
    const controller = new globalThis.AbortController();
    const reason = new Error("saving files made no progress for 30s");
    const outcome = (promise) =>
      promise.then(
        () => ({ ok: true }),
        (cause) => ({ cause }),
      );
    let ready;
    let saving;
    if (initiator === "ready") ready = outcome(f.workspace.ready("shared"));
    else
      saving = outcome(
        f.workspace.push("shared", { signal: controller.signal }),
      );
    await f.connectEntered.promise;
    if (initiator === "ready")
      saving = outcome(
        f.workspace.push("shared", { signal: controller.signal }),
      );
    else ready = outcome(f.workspace.ready("shared"));
    await new Promise((resolve) => setImmediate(resolve));
    const next = outcome(f.workspace.push("shared"));
    controller.abort(reason);
    try {
      assert.deepEqual(await saving, { cause: reason });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        f.pushes.length,
        2,
        "the next sync must leave the FIFO even while the shared connect is pending",
      );
      f.connecting.resolve();
      assert.deepEqual(
        await ready,
        { ok: true },
        "an unrelated ready must not inherit the save's timeout",
      );
      assert.deepEqual(await next, { ok: true });
      assert.equal(
        f.connections(),
        1,
        "all callers share one underlying connect",
      );
      assert.equal(
        f.closes(),
        0,
        "a cancelled waiter must not close the shared handle",
      );
    } finally {
      f.connecting.resolve();
      f.closing.resolve();
      await Promise.all([saving, ready, next]);
    }
  });
}

test(
  "aborting during disconnect releases only the save waiter and preserves reconnection",
  { timeout: 30_000 },
  async (t) => {
    const f = connectingWorkspace(t, { failKill: true });
    f.connecting.resolve();
    await f.workspace.ready("shared");
    const killing = f.workspace.runtime
      .killExec("running", { backend: "shared" })
      .then(
        () => ({ ok: true }),
        (cause) => ({ cause }),
      );
    await f.closeEntered.promise;
    const controller = new globalThis.AbortController();
    const reason = new Error("saving files made no progress for 30s");
    const saving = f.workspace.push("shared", { signal: controller.signal });
    const rejected = assert.rejects(saving, (cause) => cause === reason);
    await new Promise((resolve) => setImmediate(resolve));
    const next = f.workspace.push("shared");
    controller.abort(reason);
    try {
      await rejected;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        f.pushes.length,
        2,
        "disconnect cannot retain the cancelled save's FIFO slot",
      );
      assert.equal(
        f.connections(),
        1,
        "a waiter cannot bypass an unfinished disconnect",
      );
      f.closing.resolve();
      await Promise.all([killing, next]);
      assert.deepEqual(await killing, { ok: true });
      assert.equal(f.connections(), 2);
      assert.equal(f.closes(), 1);
    } finally {
      f.closing.resolve();
      await Promise.allSettled([killing, next, saving]);
    }
  },
);

/** One Computer object's life over `db`: its tracker and the alarm it arms. */
function computerObject(db) {
  const object = { alarm: null };
  object.tracker = new PullPendingTracker(fromNodeSqlite(db), async (due) => {
    object.alarm = Math.min(object.alarm ?? Infinity, due);
  });
  /** Fire the alarm as the platform does, until nothing arms it again. */
  object.fire = async (retry) => {
    while (object.alarm !== null) {
      await sleep(Math.max(0, object.alarm - Date.now()));
      object.alarm = null;
      await object.tracker.runDue(retry);
    }
  };
  return object;
}
const quickRetry = { initialDelayMs: 5, maxDelayMs: 5, maxAttempts: 2 };

test("a failed copy survives a restart of the Computer object and lands", async () => {
  const db = new DatabaseSync(":memory:");
  const first = computerObject(db);
  await runCommand({
    db,
    failures: 2,
    options: { retryScheduler: first.tracker.scheduler, retry: quickRetry },
    after: async ({ open }) => {
      assert.notEqual(first.alarm, null, "the retry is armed as an alarm");
      // The object is gone; the platform delivers its alarm to a new one.
      const next = computerObject(db);
      next.alarm = first.alarm;
      const workspace = open({
        retryScheduler: next.tracker.scheduler,
        retry: quickRetry,
      });
      try {
        await next.fire((backend) => workspace.retryPendingSync(backend));
        assert.equal(
          await workspace.fs.readFile("/workspace/pushed.txt", "utf8"),
          "pushed revision\n",
        );
        assert.equal(await next.tracker.scheduler.get("vm"), undefined);
      } finally {
        await workspace.close();
      }
    },
  });
});

test("an alarm on an emptied Computer leaves its storage empty", async () => {
  const db = new DatabaseSync(":memory:");
  const object = computerObject(db);
  await object.tracker.runDue(() => assert.fail("nothing is due"));
  assert.equal(object.alarm, null);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master").all(), []);
});

test("a copy that keeps failing is retried with backoff, then told with its cause", async () => {
  const db = new DatabaseSync(":memory:");
  const object = computerObject(db);
  let attempts = 0;
  await runCommand({
    db,
    persistent: true,
    error: "Sync permission denied",
    options: { retryScheduler: object.tracker.scheduler, retry: quickRetry },
    after: async ({ workspace }) => {
      await object.fire((backend) => {
        attempts++;
        return workspace.retryPendingSync(backend);
      });
      assert.equal(attempts, 2);
      const recovery = new RuntimeRecovery(fromNodeSqlite(db));
      assert.equal(
        recovery.reason("vm", "original-runtime"),
        "Files your last command wrote were not copied back to the Workspace: Sync permission denied.",
      );
      // A later sync that works copies them, and nothing is left to tell.
      recovery.leftUnsaved("vm", "original-runtime", null);
      assert.equal(recovery.reason("vm", "original-runtime"), undefined);
    },
  });
});

test("a copy still pending when another runtime starts is told once", async () => {
  const db = new DatabaseSync(":memory:");
  const storage = fromNodeSqlite(db);
  const backing = { kind: "on-box-vm", id: "vm", hostId: "host" };
  const id = attachedBackendId(backing);
  new PendingPulls(storage).save({
    backend: id,
    runtimeId: "first",
    attempt: 1,
    notBefore: 0,
  });
  const recovery = new RuntimeRecovery(storage);
  const start = (runtimeId) =>
    recovery.started({
      backing,
      runtimeId,
      recoveredFrom: { reason: "destroyed" },
    });
  start("second");
  assert.match(
    recovery.reason(id, "second"),
    /not copied back to the Workspace: the Computer was replaced/,
  );
  // A pull from the new runtime does not bring the old one's files.
  recovery.leftUnsaved(id, "second", null);
  assert.match(recovery.reason(id, "second"), /not copied back/);
  start("third");
  assert.doesNotMatch(recovery.reason(id, "third") ?? "", /not copied back/);
});

test("a Computer's files that were not saved leave a line with its ids and a count, never a name", async (t) => {
  const { reportCatchFailure, UnsavedFilesLog } = await tsImport(
    "../src/failure.ts",
    import.meta.url,
  );
  const ids = { computerId: "computer_one", vmId: "a".repeat(64) };
  const lines = [];
  t.mock.method(console, "error", (...parts) =>
    lines.push(parts.map(String).join(" ")),
  );
  reportCatchFailure(
    "workspace.pull",
    new TypeError("cannot read private.txt"),
    ids,
  );
  const log = new UnsavedFilesLog(() => ids);
  const files = { paths: ["private.txt"], total: 1 };
  log.left("vm", "runtime_one", files);
  // Every pull reports the list again: only a change is worth a line.
  log.left("vm", "runtime_one", files);
  log.left("vm", "runtime_one", { ...files, total: 3, failed: 2 });
  log.left("vm", "runtime_one", null);
  log.left("vm", "runtime_one", files);
  const [failed, ...unsaved] = lines;
  assert.match(
    failed,
    /"operation":"workspace.pull","computerId":"computer_one","vmId":"a{64}","failureKind":"Error","errorName":"TypeError"/u,
  );
  const line = {
    event: "computer_files_unsaved",
    level: "error",
    ...ids,
    runtimeId: "runtime_one",
  };
  assert.deepEqual(
    unsaved.map((text) => JSON.parse(text)),
    [
      { ...line, total: 1, failed: 0 },
      { ...line, total: 3, failed: 2 },
      { ...line, total: 1, failed: 0 },
    ],
  );
  assert.doesNotMatch(lines.join(), /private/u);
});

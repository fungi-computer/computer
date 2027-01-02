/* global console, Response, TransformStream, TextDecoder, process */
// A Computer whose guest is empty is filled from its Workspace before anything
// runs there. These drive the real Computer object, Workspace, sync driver and
// SQLite filesystem over a transport this file lets through one chunk at a time.
// RESTORE_PROOF_BYTES=2147483648 runs them with a 2 GB store.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before } from "node:test";
import { setImmediate } from "node:timers";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { build } from "esbuild";
import { fromNodeSqlite } from "@fungi.computer/watchdog/node-sqlite";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const vendor = resolve(root, "forks/cloudflare-computer/vendor");
export const storeBytes = Number(
  process.env.RESTORE_PROOF_BYTES ?? 32 * 1024 * 1024,
);
const fileBytes = 8 * 1024 * 1024;
export const instructions = "Be brief.\n";
export const settle = async (turns = 20) => {
  for (let turn = 0; turn < turns; turn++)
    await new Promise((resume) => setImmediate(resume));
};

/** Install one real Computer/guest fixture in this Node test scope. */
export function guestWorkspaceFixture({ extraExports = "" } = {}) {
  let directory, ComputerDO, LocalWorkspaceBackend, Workspace, guestSide;
  let RuntimeRecovery, readUnsavedFiles;
  let loaded;
  let preparation;
  const ready = () => (preparation ??= prepare());
  before(ready);

  async function prepare() {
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
          'export { answerWithin } from "@fungi.computer/cairn/deadline";\n' +
          'export { LocalWorkspaceBackend } from "./dist/local-backend.js";\n' +
          'export { Workspace } from "@fungi.computer/cloudflare-computer";\n' +
          'export { RuntimeRecovery } from "./dist/runtime-recovery.js";\n' +
          'export { PendingPulls } from "./dist/pull-pending.js";\n' +
          'export { readUnsavedFiles } from "./dist/unsaved-files.js";\n' +
          'export { ComputerRuntimeUsage } from "./dist/fleet/runtime-usage.js";\n' +
          'export { unpaidEndReason } from "./dist/runtime-recovery.js";\n' +
          extraExports,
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
    loaded = await import(pathToFileURL(output));
    ({
      ComputerDO,
      LocalWorkspaceBackend,
      Workspace,
      RuntimeRecovery,
      readUnsavedFiles,
    } = loaded);
    return loaded;
  }
  after(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  /**
   * A Computer over an empty guest that takes what the test lets through. With
   * `local`, the guest is a member's own machine instead. `applied` delays the
   * guest's answer to a push, as writing what it was given would. With `wired`,
   * the Workspace is the one the Computer builds for itself.
   */
  async function emptyGuest(
    t,
    {
      local = false,
      wired = false,
      seed,
      applied,
      scan,
      leftBehind,
      watermarks,
      shell = {},
      portFetch,
    } = {},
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
    const thaw = Promise.withResolvers();
    let running = true;
    const rpc = {
      fetchChanges: async (input) => {
        if (frozen) await thaw.promise;
        await scan?.();
        return server.fetchChanges(input);
      },
      fetchObjects: (hashes) => server.fetchObjects(hashes),
      hasObjects: (hashes) => server.hasObjects(hashes),
      watermarks: async () => {
        await watermarks?.();
        return server.watermarks();
      },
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
    for (const level of ["log", "warn", "error"])
      t.mock.method(console, level, (line) => void lines.push(String(line)));

    let workspace;
    class Proof extends ComputerDO {
      attachedBackends() {
        return local
          ? [{ kind: "local", deviceId: "mac" }]
          : [{ kind: "platform-container" }];
      }
      containerRunning() {
        return Promise.resolve(running);
      }
      getWorkspaceContainer() {
        return {
          status: async () => ({ running: true, runtimeId: "r1" }),
          port: () => ({ fetch: portFetch }),
        };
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
      read(path, signal) {
        return this.readFileAfterAcceptance(
          { path },
          () => undefined,
          undefined,
          signal,
        );
      }
      display(path, signal) {
        return this.readFileAfterAcceptance(
          { path, purpose: "display" },
          () => undefined,
          undefined,
          signal,
        );
      }
      showAndPublish(path) {
        return this.readFileAfterAcceptance(
          { path, purpose: "display", requireCurrent: true },
          () => undefined,
        );
      }
      /** Another operation's pull of this Computer has finished. */
      pulled() {
        this.displayFileReads.answered("container");
      }
      stopped() {
        running = false;
        this.endedByIdleSleep("container");
      }
      save(options) {
        return this.saveTerminalWorkspace(
          { kind: "platform-container" },
          options?.holdWrites ? "r1" : undefined,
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
      check(options) {
        return this.checkWorkspace("container", options);
      }
      restart(...args) {
        return this.discardHostedRuntime(...args);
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
    let connections = 0;
    const connect = async () => {
      connections++;
      await connecting.promise;
      return {
        runtimeId: "r1",
        sync: "remote",
        rpc: { sync: rpc, shell },
        close: async () => undefined,
      };
    };
    if (wired)
      t.mock.method(LocalWorkspaceBackend.prototype, "connect", connect);
    workspace = wired
      ? computer.workspace()
      : new Workspace({
          answerWithin: loaded.answerWithin,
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
      thaw.resolve();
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
      sql: sqlite.sql,
      restores,
      lines,
      release,
      releaseAll,
      connect: () => connecting.resolve(),
      connections: () => connections,
      freeze: (value = true) => (frozen = value),
      resume: () => {
        frozen = false;
        thaw.resolve();
      },
      pausePush: () => {
        open = false;
        allowed = 0;
      },
      restartEmpty: async () => {
        await workspace.close();
        emptied();
      },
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
      guestCopiedBytes: () =>
        guest.scalar(
          "SELECT coalesce(sum(length(bytes)), 0) FROM vfs_blob_bytes",
        ),
      guestFiles: () => new SQLiteWorkspaceProvider(guest),
      guestText: (path) =>
        new TextDecoder().decode(
          new SQLiteWorkspaceProvider(guest).readFileSync(path),
        ),
      guestWrite: (path, content) =>
        new SQLiteWorkspaceProvider(guest).writeFileSync(path, content),
    };
  }

  return {
    emptyGuest,
    ready,
  };
}

export const text = async (file) => new Response(file.body).text();

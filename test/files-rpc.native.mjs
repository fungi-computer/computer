import assert from "node:assert/strict";
import console from "node:console";
import { setTimeout as delay } from "node:timers/promises";
import { proofWorkers } from "./proof-worker.mjs";

const workers = await proofWorkers("files-rpc", {
  main: "test/files-rpc.fixture.ts",
  wranglerConfig: "test/files-rpc.wrangler.json",
});
let worker;
try {
  worker = await workers.start();
  const missing = await globalThis.fetch(`${worker.baseUrl}/missing`);
  assert.equal(missing.status, 200);
  assert.deepEqual(await missing.json(), { remoteCode: true });
  console.log(
    "PASS Workers RPC preserves the missing stat error's ENOENT code",
  );
  const edit = await (await globalThis.fetch(`${worker.baseUrl}/edit`)).json();
  assert.deepEqual(edit.saved, { bytes: edit.expected });
  assert.equal(edit.kept, true);
  assert.deepEqual(edit.outgrown, { refused: "ComputerFileConflict" });
  console.log(
    "PASS a text file far larger than an Agent write saves whole, and one that outgrew the edit bound is a conflict",
  );
  assert.deepEqual(edit.repeated, { bytes: edit.expected });
  assert.deepEqual(edit.stale, { refused: "ComputerFileConflict" });
  console.log(
    "PASS repeating a save whose reply was lost succeeds, and a stale save is still a conflict",
  );
  const ignored = await (
    await globalThis.fetch(`${worker.baseUrl}/ignored`)
  ).json();
  assert.deepEqual(ignored, {
    ordinary: [".gitignore"],
    built: [],
    whole: [".env", ".gitignore", "dist"],
    wholeBuilt: ["index.html"],
  });
  console.log(
    "PASS a listing leaves out what .gitignore hides unless asked, and never shows .git",
  );
  const unanswered = await (
    await globalThis.fetch(`${worker.baseUrl}/unanswered`)
  ).json();
  assert.deepEqual(unanswered.saved, { ok: "saved" });
  // Absence is only known once the runtime was asked: never "no such file".
  assert.match(unanswered.absent.refused, /fixture host did not answer/);
  assert.deepEqual(unanswered.facts, { ok: { length: 5, savedCopy: true } });
  // The saved copy may be shorter than what runs there: not "past the end".
  assert.match(unanswered.pastEnd.refused, /fixture host did not answer/);
  assert.match(unanswered.stat.refused, /fixture host did not answer/);
  assert.deepEqual(unanswered.answered, { ok: "from the guest" });
  assert.deepEqual(unanswered.answeredFacts, {
    ok: { length: 5, savedCopy: false },
  });
  assert.match(unanswered.replace.refused, /offline/);
  assert.match(unanswered.create.refused, /offline/);
  assert.match(unanswered.write.refused, /fixture host did not answer/);
  assert.equal(unanswered.kept, "saved");
  assert.equal(unanswered.created, false);
  // The next time it happens, the log names the cause. Wrangler prints a
  // Worker's log line a moment after the response.
  const cause =
    /runtime state is unknown before a file read: fixture host did not answer/u;
  const loggedBy = Date.now() + 5_000;
  while (!cause.test(worker.output.join("")) && Date.now() < loggedBy)
    await delay(50);
  assert.match(worker.output.join(""), cause);
  console.log(
    "PASS a runtime that cannot be asked leaves saved files readable, calls none absent, and lets no save, create or write pass as synced",
  );
  const search = await globalThis.fetch(`${worker.baseUrl}/search`);
  assert.equal(
    search.status,
    200,
    "Files search must accept an absent .gitignore over RPC",
  );
  assert.deepEqual(await search.json(), {
    path: "/",
    results: [{ path: "/visible.txt", type: "file" }],
    truncated: null,
  });
  console.log(
    "PASS Files search through a leased Workspace accepts missing ignore files",
  );
  const moved = await (await globalThis.fetch(`${worker.baseUrl}/move`)).json();
  const base = [
    "/lib/Characters",
    "/lib/Characters/Mira",
    "/lib/Characters/Mira/shot.png",
    "/lib/a.png",
    "/lib/b.png",
  ];
  assert.deepEqual(moved.file, {
    ok: { from: "/lib/a.png", to: "/lib/Characters/a.png" },
  });
  assert.deepEqual(
    moved.fileTree,
    [...base.filter((p) => p !== "/lib/a.png"), "/lib/Characters/a.png"].sort(),
  );
  assert.equal(moved.fileBytes, "a");
  console.log("PASS files.move renames a file and keeps its bytes");
  assert.match(moved.conflict.refused, /already exists/);
  assert.equal(moved.conflictSourceKept, "b");
  console.log(
    "PASS files.move refuses an existing destination and keeps the source",
  );
  assert.deepEqual(moved.directory, {
    ok: { from: "/lib/Characters", to: "/lib/Cast" },
  });
  assert.ok(moved.directoryTree.includes("/lib/Cast/Mira/shot.png"));
  assert.ok(moved.directoryTree.includes("/lib/Cast/a.png"));
  assert.ok(!moved.directoryTree.some((p) => p.startsWith("/lib/Characters")));
  console.log("PASS files.move renames a directory with its whole subtree");
  assert.match(moved.intoSelf.refused, /into itself/);
  assert.match(moved.intoSelfRoot.refused, /into itself/);
  console.log("PASS files.move refuses a directory moved into itself");
  assert.match(moved.missingSource.refused, /no such path/);
  assert.match(moved.missingParent.refused, /parent directory missing/);
  assert.ok(!moved.noParentCreated.includes("/lib/Places"));
  console.log(
    "PASS files.move refuses a missing source or parent and creates nothing",
  );
  assert.deepEqual(moved.createParents, {
    ok: { from: "/lib/b.png", to: "/lib/Places/Forest/b.png" },
  });
  assert.ok(moved.afterCreate.includes("/lib/Places/Forest/b.png"));
  assert.ok(!moved.afterCreate.includes("/lib/b.png"));
  console.log("PASS files.move createParents makes the missing folders");
  assert.match(moved.createThenRefuse.refused, /into itself/);
  assert.deepEqual(moved.afterRefuse, moved.afterCreate);
  console.log("PASS a refused move rolls back the folders createParents made");
  const removed = await (
    await globalThis.fetch(`${worker.baseUrl}/remove`)
  ).json();
  assert.deepEqual(removed.file, { ok: { path: "/gone/a.png" } });
  assert.deepEqual(removed.afterFile, [
    "/gone/Folder",
    "/gone/Folder/c.png",
    "/gone/b.png",
  ]);
  console.log("PASS files.remove deletes one file and leaves its siblings");
  assert.match(removed.absent.refused, /no such file/);
  console.log("PASS files.remove refuses a path that is already absent");
  assert.match(removed.directory.refused, /directory is not deleted/);
  assert.deepEqual(removed.afterDirectory, removed.afterFile);
  console.log("PASS files.remove refuses a directory and keeps its subtree");
  assert.ok(removed.relative.refused);
  assert.deepEqual(removed.afterDirectory.includes("/gone/b.png"), true);
  console.log("PASS files.remove refuses a path outside the workspace root");
  assert.deepEqual(removed.recursive, { ok: { path: "/gone/Folder" } });
  assert.deepEqual(removed.link, { ok: { path: "/gone/top-link" } });
  assert.deepEqual(removed.afterRecursive, ["/gone/b.png"]);
  assert.equal(removed.target, "target");
  console.log(
    "PASS recursive files.remove deletes nested folders and keeps what links point at",
  );
  assert.ok(removed.rootRefused.refused);
  assert.ok(removed.rootByDots.refused);
  assert.deepEqual(removed.afterRoot, ["/gone/b.png"]);
  console.log("PASS recursive files.remove refuses the root");
  assert.match(removed.workspaceRefused.refused, /Workspace folder/);
  assert.match(removed.workspaceByLink.refused, /Workspace folder/);
  assert.match(removed.workspaceMove.refused, /Workspace folder/);
  assert.equal(removed.workspaceKept, "keep");
  console.log(
    "PASS files.remove and files.move refuse /workspace, also through a link above it",
  );
  assert.equal(
    removed.folderRevisions.length,
    1,
    `a folder delete is one revision, found ${JSON.stringify(removed.folderRevisions)}`,
  );
  console.log(
    "PASS a recursive files.remove is one revision, so sync deletes the folder before anything in it",
  );
  const stored = await (
    await globalThis.fetch(`${worker.baseUrl}/stored-file`)
  ).json();
  assert.deepEqual(stored, {
    moved: true,
    folderMoved: true,
    deletedWithCopy: false,
    folderDeleted: false,
    madeAgain: false,
    replaced: false,
    savedOver: false,
    kept: true,
    large: true,
    otherBytes: false,
    missing: false,
    aFolder: false,
  });
  console.log(
    "PASS a stored file is itself through moves, and gone once deleted, replaced or made again",
  );
  const mounted = await (
    await globalThis.fetch(`${worker.baseUrl}/remove-mounted`)
  ).json();
  assert.equal(mounted.staged, "restarted");
  assert.equal(mounted.refusals.length, 3);
  for (const refusal of mounted.refusals) assert.match(refusal, /read-only/);
  assert.deepEqual(mounted.tree, [
    "/work/a",
    "/work/a/one.txt",
    "/work/z-mount",
    "/work/z-mount/two.txt",
  ]);
  console.log(
    "PASS recursive files.remove refuses a read-only mount and puts back what it deleted first",
  );
  const refusals = await (
    await globalThis.fetch(`${worker.baseUrl}/write-refusals`)
  ).json();
  assert.equal(refusals.staged, "restarted");
  const refused = (error, reason) => ({
    reply: { status: 400, body: { error, reason } },
    name: "ComputerFileWriteError",
    missing: false,
  });
  const readOnly = refused("read_only", "that folder is read-only");
  assert.deepEqual(refusals.readOnly, [readOnly, readOnly, readOnly]);
  assert.deepEqual(refusals.readOnlyFolder, readOnly);
  const full = refused("storage_full", "the Computer's storage is full");
  assert.deepEqual(refusals.full, [full, full, full]);
  for (const missing of refusals.missing) {
    assert.equal(missing.missing, true);
    assert.equal(missing.reply, null);
  }
  assert.equal(refusals.folder.name, "ComputerFileExistsError");
  assert.deepEqual(refusals.kept, ["one", "one"]);
  console.log(
    "PASS every way to save names a read-only folder, full storage, a missing folder and a taken name across Workers RPC, and changes nothing",
  );
  const exclusive = await (
    await globalThis.fetch(`${worker.baseUrl}/exclusive`)
  ).json();
  assert.equal(exclusive.first, "created");
  assert.match(exclusive.second, /already exists/);
  assert.match(exclusive.folder, /already exists/);
  assert.equal(exclusive.kept, "first");
  assert.equal(exclusive.raced.filter((it) => it === "created").length, 1);
  assert.equal(exclusive.ordinary, "replaced");
  assert.match(exclusive.guest, /already exists/);
  assert.equal(exclusive.guestKept, "from the guest");
  assert.match(exclusive.unreadable, /attached to this Computer is offline/);
  assert.equal(exclusive.unreadableWrote, false);
  console.log(
    "PASS an exclusive writeFile creates once and never replaces what is there, in the Workspace or a running container",
  );
  const stuck = await (
    await globalThis.fetch(`${worker.baseUrl}/stuck`)
  ).json();
  assert.deepEqual(stuck, {
    given: ["WorkspaceSaveTimedOutError", "written"],
  });
  console.log(
    "PASS a pull that never finishes is given up, names why, and lets the next write through",
  );
  const stalled = await (
    await globalThis.fetch(`${worker.baseUrl}/stalled`)
  ).json();
  assert.deepEqual(stalled, { read: 4, write: "written", saved: "first last" });
  console.log(
    "PASS an upload that stops arriving does not delay a read of another file",
  );
} finally {
  if (worker) await workers.stop(worker);
  await workers.dispose();
}

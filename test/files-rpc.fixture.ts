import { getWorkspace } from "@fungi.computer/cloudflare-computer";
import { computerFileWriteRefusalReply } from "@fungi.computer/computer-contract";
import { z } from "zod";
import type { HostedBacking } from "../src/computer-backends.js";
import { createWorkspaceFilesPort } from "../src/files.js";
import { ComputerDO, type ComputerNamespace } from "../src/index.js";

const missingPath = z.object({ code: z.literal("ENOENT") });

/** Real SQLite Workspace and leased SDK stub; no execution backend is needed. */
export class FilesRpcProof extends ComputerDO {
  #guest: "absent" | "ahead" | "unreadable" | "unanswered" | "stuck" = "absent";

  /** No backend, until a proof runs the stand-in container below. */
  protected override attachedBackends(): HostedBacking[] {
    return this.#guest === "absent" ? [] : [{ kind: "platform-container" }];
  }

  /**
   * Stand in for a running container: `ahead` holds a file the Workspace has
   * not pulled yet, `unreadable` fails its pull, `stuck` never finishes one,
   * and `unanswered` cannot be asked whether it runs.
   */
  runGuest(
    guest: "absent" | "ahead" | "unreadable" | "unanswered" | "stuck",
  ): Promise<void> {
    this.#guest = guest;
    return Promise.resolve();
  }
  protected override hostedRoute() {
    const backing: HostedBacking = { kind: "platform-container" };
    return this.#guest === "absent"
      ? undefined
      : { id: "platform-container", backing };
  }
  protected override containerRunning(): Promise<boolean> {
    if (this.#guest === "unanswered")
      return Promise.reject(new Error("fixture host did not answer"));
    return Promise.resolve(this.#guest !== "absent");
  }
  protected override async readyWorkspace() {
    const workspace = await super.readyWorkspace();
    workspace.push = () => Promise.resolve(0);
    workspace.pull = async () => {
      if (this.#guest === "stuck")
        return await Promise.withResolvers<never>().promise;
      if (this.#guest === "unreadable") throw new Error("guest unreadable");
      await workspace.fs.writeFile("/new/guest.txt", "from the guest");
      return { applied: 1, skipped: [] };
    };
    return workspace;
  }

  /**
   * Fail every new file content as SQLite does at a Durable Object's size
   * limit, which a test cannot reach by writing.
   */
  fillStorage(): Promise<void> {
    this.state.storage.sql.exec(
      "CREATE TRIGGER proof_full BEFORE INSERT ON vfs_chunks BEGIN SELECT RAISE(ABORT, 'database or disk is full: SQLITE_FULL'); END",
    );
    return Promise.resolve();
  }

  /** A create as a resource host makes it, and what stopped it. */
  async createOrCause(path: string) {
    try {
      await this.writeFileAfterAcceptance(
        { path, exclusive: true },
        byteStream("new"),
        () => undefined,
      );
      return "created";
    } catch (error) {
      return error instanceof Error && error.cause instanceof Error
        ? error.cause.name
        : String(error);
    }
  }

  /** A sender's file, as a resource host passes it on. */
  sendFile(path: string, content: ReadableStream<Uint8Array>) {
    return this.writeFileAfterAcceptance({ path }, content, () => undefined);
  }

  /** One byte read as a resource host makes it, without its body. */
  async readFacts(path: string, byteOffset: number) {
    const { body, length, savedCopy } = await this.readFileAfterAcceptance(
      { path, byteOffset },
      () => undefined,
    );
    await body.cancel();
    return { length, savedCopy };
  }
  statFacts(path: string) {
    return this.statFileAfterAcceptance({ path }, () => undefined);
  }

  /** The revisions of the deletes recorded at and under `folder`. */
  deleteRevisions(folder: string): Promise<number[]> {
    return Promise.resolve(
      this.state.storage.sql
        .exec<{ rev: number }>(
          "SELECT DISTINCT rev FROM vfs_changes WHERE op = 'delete' AND (path = ? OR path LIKE ?)",
          folder,
          `${folder}/%`,
        )
        .toArray()
        .map((row) => row.rev),
    );
  }

  /**
   * Mark a folder that already has files as a read-only mount, then restart:
   * the Workspace reads its mounts once per instance.
   */
  async mountReadOnly(root: string): Promise<void> {
    this.state.storage.sql.exec(
      "INSERT INTO _vfs_mounts (root, kind, mode, indexed) VALUES (?, 'proof', 'read-only', 1)",
      root,
    );
    await this.state.storage.sync();
    this.state.abort("read-only mount staged");
  }
}

/** Workers RPC carries byte streams only. */
function byteStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    type: "bytes",
    start(controller: ReadableByteStreamController) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

type FilesNamespace = Readonly<{
  getByName(
    name: string,
  ): ReturnType<ComputerNamespace["getByName"]> &
    Pick<
      FilesRpcProof,
      | "createOrCause"
      | "deleteRevisions"
      | "fillStorage"
      | "holdsStoredFile"
      | "mountReadOnly"
      | "readFacts"
      | "sendFile"
      | "runGuest"
      | "statFacts"
      | "storedFileAt"
    >;
}>;

export default {
  async fetch(request: Request, env: { FILES: FilesNamespace }) {
    const computer = env.FILES.getByName("files-rpc");
    using workspace = await getWorkspace(computer);
    await workspace.fs.writeFile("/visible.txt", "visible");
    const path = new URL(request.url).pathname;
    if (path === "/missing") {
      try {
        await workspace.fs.stat("/.gitignore");
        throw new Error("Missing stat unexpectedly succeeded");
      } catch (error) {
        return Response.json({
          remoteCode: z.object({ code: z.literal("ENOENT") }).safeParse(error)
            .success,
        });
      }
    }
    if (path === "/edit") {
      // One Latin line per row, well past what an Agent read or write carries.
      const before = "A line of a long note.\n".repeat(40_000);
      const after = `${before}One more line.\n`;
      await workspace.fs.writeFile("/long.md", before);
      const save = (expectedContent: string, content: string) =>
        computer
          .replaceFileIfUnchanged({
            path: "/long.md",
            expectedContent,
            content,
          })
          .then(
            ({ bytes }) => ({ bytes }),
            (error: unknown) => ({
              refused: error instanceof Error ? error.name : "?",
            }),
          );
      const saved = await save(before, after);
      const repeated = await save(before, after);
      const kept = (await workspace.fs.readFile("/long.md", "utf8")) === after;
      const stale = await save(before, "someone else's edit");
      await workspace.fs.writeFile("/long.md", "x".repeat(5 * 1024 * 1024));
      const outgrown = await save(after, before);
      return Response.json({
        expected: after.length,
        saved,
        repeated,
        kept,
        stale,
        outgrown,
      });
    }
    if (path === "/ignored") {
      await workspace.fs.mkdir("/project/.git", { recursive: true });
      await workspace.fs.mkdir("/project/dist", { recursive: true });
      await workspace.fs.writeFile("/project/.gitignore", "dist\n.env\n");
      await workspace.fs.writeFile("/project/.env", "KEY=value");
      await workspace.fs.writeFile("/project/dist/index.html", "<p>built</p>");
      const page = z.object({
        entries: z.array(z.object({ name: z.string() })),
      });
      const names = async (input: { path: string; includeIgnored?: boolean }) =>
        page
          .parse(await computer.call("list", input))
          .entries.map((entry) => entry.name)
          .sort();
      return Response.json({
        ordinary: await names({ path: "/project" }),
        built: await names({ path: "/project/dist" }),
        whole: await names({ path: "/project", includeIgnored: true }),
        wholeBuilt: await names({
          path: "/project/dist",
          includeIgnored: true,
        }),
      });
    }
    if (path === "/unanswered") {
      const quiet = env.FILES.getByName("files-rpc-unanswered");
      using files = await getWorkspace(quiet);
      const attempt = (run: Promise<unknown>) =>
        run.then(
          (value) => ({ ok: value }),
          (error: unknown) => ({ refused: String(error) }),
        );
      const text = async (at: string) => {
        const stream = await quiet.readFile({ path: at });
        return await new Response(stream).text();
      };
      await files.fs.writeFile("/saved.txt", "saved");
      await quiet.runGuest("unanswered");
      const saved = await attempt(text("/saved.txt"));
      const absent = await attempt(text("/never-saved.txt"));
      const facts = await attempt(quiet.readFacts("/saved.txt", 0));
      const pastEnd = await attempt(quiet.readFacts("/saved.txt", 6));
      const stat = await attempt(quiet.statFacts("/saved.txt"));
      const replace = await attempt(
        quiet.replaceFileIfUnchanged({
          path: "/saved.txt",
          expectedContent: "saved",
          content: "changed",
        }),
      );
      const create = await attempt(
        quiet.writeFile(
          { path: "/created.txt", exclusive: true },
          byteStream("created"),
        ),
      );
      const write = await attempt(
        quiet.writeFile({ path: "/written.txt" }, byteStream("written")),
      );
      const kept = await files.fs.readFile("/saved.txt", "utf8");
      const created = await attempt(files.fs.stat("/created.txt"));
      // The same Computer answering again: the read first pulls what it holds.
      await files.fs.mkdir("/new");
      await quiet.runGuest("ahead");
      const answered = await attempt(text("/new/guest.txt"));
      const answeredFacts = await attempt(quiet.readFacts("/saved.txt", 0));
      await quiet.runGuest("absent");
      return Response.json({
        saved,
        absent,
        facts,
        pastEnd,
        stat,
        answered,
        answeredFacts,
        replace,
        create,
        write,
        kept,
        created: "ok" in created,
      });
    }
    if (path === "/stored-file") {
      const at = async (name: string, content: string) => {
        const bytes = new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(content),
          ),
        );
        return await computer.storedFileAt({
          path: name,
          sha256: [...bytes]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join(""),
        });
      };
      const picture = async (name: string, content = "picture") => {
        await workspace.fs.mkdir("/shared/Old", { recursive: true });
        await workspace.fs.writeFile(name, content);
        const file = await at(name, content);
        if (file === null) throw new Error(`no identity for ${name}`);
        return { held: () => computer.holdsStoredFile(file) };
      };
      const out: Record<string, boolean> = {};
      const moved = await picture("/shared/moved.png");
      await computer.call("move", {
        from: "/shared/moved.png",
        to: "/shared/Old/renamed.png",
      });
      out.moved = await moved.held();
      await computer.call("move", { from: "/shared/Old", to: "/shared/New" });
      out.folderMoved = await moved.held();
      await workspace.fs.writeFile("/shared/New/copy.png", "picture");
      await computer.call("remove", { path: "/shared/New/renamed.png" });
      out.deletedWithCopy = await moved.held();
      const folder = await picture("/shared/Old/in-folder.png");
      await computer.call("remove", { path: "/shared/Old", recursive: true });
      out.folderDeleted = await folder.held();
      const again = await picture("/shared/again.png");
      await workspace.fs.rm("/shared/again.png");
      await workspace.fs.writeFile("/shared/again.png", "picture");
      out.madeAgain = await again.held();
      const replaced = await picture("/shared/replaced.png");
      await workspace.fs.writeFile("/shared/replaced.png", "another");
      out.replaced = await replaced.held();
      const saved = await picture("/shared/saved.png");
      await computer.writeFile({ path: "/shared/saved.png" }, byteStream("2"));
      out.savedOver = await saved.held();
      const kept = await picture("/shared/kept.png");
      out.kept = await kept.held();
      // Larger than one stored part, so its hash is read in parts.
      const large = await picture("/shared/large.mp4", "v".repeat(2_500_000));
      out.large = await large.held();
      out.otherBytes = (await at("/shared/kept.png", "other")) !== null;
      out.missing = (await at("/shared/none.png", "picture")) !== null;
      out.aFolder = (await at("/shared", "picture")) !== null;
      return Response.json(out);
    }
    if (path === "/search") {
      const files = createWorkspaceFilesPort(workspace, computer);
      return Response.json(
        await files.glob({ path: "/", pattern: "*.txt", limit: 10 }),
      );
    }
    if (path === "/move") {
      const attempt = async (
        input: Parameters<
          ReturnType<ComputerNamespace["getByName"]>["call"]
        >[1],
      ) => {
        try {
          return { ok: await computer.call("move", input) };
        } catch (error) {
          return { refused: error instanceof Error ? error.message : "?" };
        }
      };
      const tree = async () =>
        (await workspace.fs.find("/lib", "**/*"))
          .map((entry) => entry.path)
          .sort();
      const out: Record<
        string,
        string | string[] | Awaited<ReturnType<typeof attempt>>
      > = {};
      await workspace.fs.mkdir("/lib/Characters/Mira", { recursive: true });
      await workspace.fs.writeFile("/lib/a.png", "a");
      await workspace.fs.writeFile("/lib/b.png", "b");
      await workspace.fs.writeFile("/lib/Characters/Mira/shot.png", "m");
      out.file = await attempt({
        from: "/lib/a.png",
        to: "/lib/Characters/a.png",
      });
      out.fileTree = await tree();
      out.fileBytes = await workspace.fs.readFile(
        "/lib/Characters/a.png",
        "utf8",
      );
      out.conflict = await attempt({
        from: "/lib/b.png",
        to: "/lib/Characters/a.png",
      });
      out.conflictSourceKept = await workspace.fs.readFile(
        "/lib/b.png",
        "utf8",
      );
      out.directory = await attempt({
        from: "/lib/Characters",
        to: "/lib/Cast",
      });
      out.directoryTree = await tree();
      out.intoSelf = await attempt({
        from: "/lib/Cast",
        to: "/lib/Cast/Mira/inner",
      });
      out.intoSelfRoot = await attempt({ from: "/lib/Cast", to: "/lib/Cast" });
      out.missingSource = await attempt({
        from: "/lib/none.png",
        to: "/lib/none2.png",
      });
      out.missingParent = await attempt({
        from: "/lib/b.png",
        to: "/lib/Places/b.png",
      });
      out.noParentCreated = await tree();
      out.createParents = await attempt({
        from: "/lib/b.png",
        to: "/lib/Places/Forest/b.png",
        createParents: true,
      });
      out.afterCreate = await tree();
      out.createThenRefuse = await attempt({
        from: "/lib/Cast",
        to: "/lib/Cast/x/y",
        createParents: true,
      });
      out.afterRefuse = await tree();
      return Response.json(out);
    }
    if (path === "/remove") {
      const attempt = async (
        input: Parameters<
          ReturnType<ComputerNamespace["getByName"]>["call"]
        >[1],
      ) => {
        try {
          return { ok: await computer.call("remove", input) };
        } catch (error) {
          return { refused: error instanceof Error ? error.message : "?" };
        }
      };
      const tree = async () =>
        (await workspace.fs.find("/gone", "**/*"))
          .map((entry) => entry.path)
          .sort();
      await workspace.fs.mkdir("/gone/Folder", { recursive: true });
      await workspace.fs.writeFile("/gone/a.png", "a");
      await workspace.fs.writeFile("/gone/b.png", "b");
      await workspace.fs.writeFile("/gone/Folder/c.png", "c");
      const file = await attempt({ path: "/gone/a.png" });
      const afterFile = await tree();
      const absent = await attempt({ path: "/gone/a.png" });
      const directory = await attempt({ path: "/gone/Folder" });
      const afterDirectory = await tree();
      const relative = await attempt({ path: "gone/b.png" });
      // A folder with nested folders, and links to a file and a folder that
      // live outside it.
      await workspace.fs.mkdir("/kept/inner", { recursive: true });
      await workspace.fs.writeFile("/kept/inner/target.png", "target");
      await workspace.fs.mkdir("/gone/Folder/deep/deeper", {
        recursive: true,
      });
      await workspace.fs.writeFile("/gone/Folder/deep/deeper/d.png", "d");
      await workspace.fs.symlink(
        "/kept/inner/target.png",
        "/gone/Folder/file-link",
      );
      await workspace.fs.symlink("/kept/inner", "/gone/Folder/folder-link");
      await workspace.fs.symlink("/kept/inner", "/gone/top-link");
      const recursive = await attempt({
        path: "/gone/Folder",
        recursive: true,
      });
      const link = await attempt({ path: "/gone/top-link", recursive: true });
      const afterRecursive = await tree();
      const target = await workspace.fs.readFile(
        "/kept/inner/target.png",
        "utf8",
      );
      const rootRefused = await attempt({ path: "/", recursive: true });
      const rootByDots = await attempt({ path: "/gone/..", recursive: true });
      const afterRoot = await tree();
      // The folder Agents work in, by its name, through a link above it,
      // and as a move's source.
      await workspace.fs.mkdir("/workspace/project", { recursive: true });
      await workspace.fs.writeFile("/workspace/project/keep.txt", "keep");
      await workspace.fs.symlink("/", "/up");
      const workspaceRefused = await attempt({
        path: "/workspace",
        recursive: true,
      });
      const workspaceByLink = await attempt({
        path: "/up/workspace",
        recursive: true,
      });
      const workspaceMove = await computer
        .call("move", { from: "/workspace", to: "/elsewhere" })
        .then(
          (ok) => ({ ok }),
          (error: unknown) => ({
            refused: error instanceof Error ? error.message : "?",
          }),
        );
      const workspaceKept = await workspace.fs.readFile(
        "/workspace/project/keep.txt",
        "utf8",
      );
      const folderRevisions = await computer.deleteRevisions("/gone/Folder");
      return Response.json({
        file,
        afterFile,
        absent,
        directory,
        afterDirectory,
        relative,
        recursive,
        link,
        afterRecursive,
        target,
        rootRefused,
        rootByDots,
        afterRoot,
        workspaceRefused,
        workspaceByLink,
        workspaceMove,
        workspaceKept,
        folderRevisions,
      });
    }
    if (path === "/remove-mounted") {
      const mounted = env.FILES.getByName("files-rpc-mounted");
      {
        using before = await getWorkspace(mounted);
        await before.fs.mkdir("/work/a", { recursive: true });
        await before.fs.mkdir("/work/z-mount");
        await before.fs.writeFile("/work/a/one.txt", "one");
        await before.fs.writeFile("/work/z-mount/two.txt", "two");
      }
      // The restart it asks for rejects this call.
      const staged = await mounted.mountReadOnly("/work/z-mount").then(
        () => "still running",
        () => "restarted",
      );
      const again = env.FILES.getByName("files-rpc-mounted");
      const refusals: string[] = [];
      for (const target of ["/work", "/work/z-mount", "/work/z-mount/two.txt"])
        refusals.push(
          await again.call("remove", { path: target, recursive: true }).then(
            () => "deleted",
            (error: unknown) => (error instanceof Error ? error.message : "?"),
          ),
        );
      using after = await getWorkspace(again);
      return Response.json({
        staged,
        refusals,
        tree: (await after.fs.find("/work", "**/*"))
          .map((entry) => entry.path)
          .sort(),
      });
    }
    if (path === "/write-refusals") {
      const refusing = env.FILES.getByName("files-rpc-refusing");
      {
        using before = await getWorkspace(refusing);
        await before.fs.mkdir("/work/locked", { recursive: true });
        await before.fs.mkdir("/plain");
        await before.fs.writeFile("/work/locked/one.txt", "one");
        await before.fs.writeFile("/work/open.txt", "one");
      }
      // The restart it asks for rejects this call.
      const staged = await refusing.mountReadOnly("/work/locked").then(
        () => "still running",
        () => "restarted",
      );
      const again = env.FILES.getByName("files-rpc-refusing");
      const refusal = (write: Promise<unknown>) =>
        write.then(
          () => "written",
          (error: unknown) => ({
            reply: computerFileWriteRefusalReply(error),
            name: error instanceof Error ? error.name : "?",
            missing: missingPath.safeParse(error).success,
          }),
        );
      // Each of the three ways a host saves, against one path.
      const save = async (target: string, expectedContent: string) => [
        await refusal(again.call("write", { path: target, content: "two" })),
        await refusal(again.writeFile({ path: target }, byteStream("two"))),
        await refusal(
          again.replaceFileIfUnchanged({
            path: target,
            expectedContent,
            content: "two",
          }),
        ),
      ];
      const readOnly = await save("/work/locked/one.txt", "one");
      const readOnlyFolder = await refusal(
        again.call("mkdir", { path: "/work/locked/new", recursive: true }),
      );
      const missing = await save("/work/absent/one.txt", "one");
      const folder = await refusal(
        again.writeFile({ path: "/plain" }, byteStream("two")),
      );
      await again.fillStorage();
      const full = await save("/work/open.txt", "one");
      using after = await getWorkspace(again);
      return Response.json({
        staged,
        readOnly,
        readOnlyFolder,
        missing,
        folder,
        full,
        kept: [
          await after.fs.readFile("/work/locked/one.txt", "utf8"),
          await after.fs.readFile("/work/open.txt", "utf8"),
        ],
      });
    }
    if (path === "/exclusive") {
      const create = (target: string, text: string) =>
        computer
          .writeFile({ path: target, exclusive: true }, byteStream(text))
          .then(
            () => "created",
            (error: unknown) => (error instanceof Error ? error.message : "?"),
          );
      await workspace.fs.mkdir("/new/taken-folder", { recursive: true });
      const first = await create("/new/a.txt", "first");
      const second = await create("/new/a.txt", "second");
      const folder = await create("/new/taken-folder", "folder");
      const raced = await Promise.all([
        create("/new/race.txt", "one"),
        create("/new/race.txt", "two"),
      ]);
      // What a running container made, but the Workspace has not seen, is kept.
      await computer.runGuest("ahead");
      const guest = await create("/new/guest.txt", "upload");
      const guestKept = await workspace.fs.readFile("/new/guest.txt", "utf8");
      await computer.runGuest("unreadable");
      const unreadable = await create("/new/unknown.txt", "upload");
      const unreadableWrote = await workspace.fs.stat("/new/unknown.txt").then(
        () => true,
        () => false,
      );
      await computer.runGuest("absent");
      const kept = await workspace.fs.readFile("/new/a.txt", "utf8");
      await computer.writeFile({ path: "/new/a.txt" }, byteStream("replaced"));
      return Response.json({
        first,
        second,
        folder,
        guest,
        guestKept,
        unreadable,
        unreadableWrote,
        raced: raced.sort(),
        kept,
        ordinary: await workspace.fs.readFile("/new/a.txt", "utf8"),
      });
    }
    if (path === "/stuck") {
      await computer.runGuest("stuck");
      // Both wait on the one file lane: the second only gets it once the
      // pull is given up.
      const stuck = computer.createOrCause("/new/stuck.txt");
      await scheduler.wait(500);
      const after = computer
        .sendFile("/new/after.txt", byteStream("x"))
        .then(() => "written");
      const given = await Promise.race([
        Promise.all([stuck, after]),
        scheduler.wait(45_000).then(() => "still waiting"),
      ]);
      await computer.runGuest("absent");
      return Response.json({ given });
    }
    if (path === "/stalled") {
      await computer.writeFile({ path: "/new/seed.txt" }, byteStream("seed"));
      let arriving: ReadableByteStreamController | undefined;
      const write = computer
        .sendFile(
          "/new/slow.bin",
          new ReadableStream({
            type: "bytes",
            start(controller) {
              arriving = controller;
              controller.enqueue(new TextEncoder().encode("first "));
            },
          }),
        )
        .then(
          () => "written",
          (error: unknown) => (error instanceof Error ? error.message : "?"),
        );
      await scheduler.wait(500);
      const read = await Promise.race([
        computer.readFacts("/new/seed.txt", 0).then(({ length }) => length),
        scheduler.wait(5_000).then(() => "waiting"),
      ]);
      arriving?.enqueue(new TextEncoder().encode("last"));
      arriving?.close();
      return Response.json({
        read,
        write: await write,
        saved: await workspace.fs.readFile("/new/slow.bin", "utf8"),
      });
    }
    return new Response(null, { status: 404 });
  },
};

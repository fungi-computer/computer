import { spawn, execFile } from "node:child_process";
import { constants as osConstants, totalmem } from "node:os";
import {
  mkdir,
  chown,
  open,
  readFile,
  readlink,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import process from "node:process";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { setTimeout, clearTimeout } from "node:timers";
import { promisify } from "node:util";
import { z } from "zod";
import { answerWithin } from "@fungi.computer/cairn/deadline";
import {
  boundConversationOutput,
  conversationUserLimits as limits,
} from "@fungi.computer/computer-contract";

const exec = promisify(execFile);
const MiB = 1024 * 1024;
const environment = {
  PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  LANG: "C.UTF-8",
};
const commandOptions = { env: environment, timeout: 5_000, maxBuffer: MiB };

/** tmpfs pages are charged to memory.max, not an extra unaccounted allowance. */
export function conversationMemoryBudget(effectiveBytes) {
  const aggregate = Math.floor(effectiveBytes / 3 / 4096) * 4096;
  const supervisor = 256 * MiB;
  const rooms = aggregate - supervisor;
  return {
    aggregate,
    supervisor,
    rooms,
    slots: Math.max(0, Math.min(8, Math.floor(rooms / limits.memoryBytes))),
  };
}

/** Only this error authorizes the supervisor's global fail-stop. */
export class ConversationCleanupError extends Error {
  constructor(cause) {
    super("Guest room cleanup could not be confirmed", { cause });
    this.name = "ConversationCleanupError";
  }
}

/** Root-owned Linux mechanics. No path, UID or limit comes from a visitor. */
export class ConversationKernel {
  constructor({
    directory = "/run/fungi-conversation-rooms",
    cgroups = "/sys/fs/cgroup",
    executable = "/opt/fungi/fungi-bwrap",
    workspaceFilter = "/opt/fungi/fungi-seccomp-workspace.bpf",
    namespaceFilter = "/opt/fungi/fungi-seccomp-namespaces.bpf",
    socketFilter = "/opt/fungi/guest-no-sockets.bpf",
    sources = "/srv/fungi-public",
  } = {}) {
    this.directory = directory;
    this.cgroups = cgroups;
    this.group = join(cgroups, "fungi-conversations");
    this.executable = executable;
    this.workspaceFilter = workspaceFilter;
    this.namespaceFilter = namespaceFilter;
    this.socketFilter = socketFilter;
    this.sources = sources;
  }

  async initialize() {
    if (process.getuid() !== 0)
      throw new Error("Conversation supervisor requires root");
    // The existing owner Computer is a sibling, not our memory ancestor.
    // Real cgroup roots expose no memory.max; namespace roots may expose one.
    const maximum = await readFile(
      join(this.cgroups, "memory.max"),
      "utf8",
    ).catch((error) => {
      if (error.code === "ENOENT") return "max";
      throw error;
    });
    const ceiling = maximum.trim() === "max" ? totalmem() : Number(maximum);
    if (!Number.isSafeInteger(ceiling) || ceiling <= 0)
      throw new Error("Invalid machine memory ceiling");
    this.budget = conversationMemoryBudget(Math.min(totalmem(), ceiling));
    if (this.budget.slots < 1) throw new Error("No room memory budget");
    for (const path of [
      this.executable,
      this.workspaceFilter,
      this.namespaceFilter,
      this.socketFilter,
      this.sources,
    ]) {
      const info = await stat(path);
      if (info.uid !== 0 || (info.mode & 0o022) !== 0)
        throw new Error("Conversation runtime inputs must be root-owned");
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(
      join(this.cgroups, "cgroup.subtree_control"),
      "+memory +pids +cpu",
    );
    await mkdir(this.group, { recursive: true });
    await writeFile(
      join(this.group, "memory.max"),
      String(this.budget.aggregate),
    );
    await writeFile(join(this.group, "memory.swap.max"), "0");
    await writeFile(join(this.group, "pids.max"), "288");
    await writeFile(
      join(this.group, "cgroup.subtree_control"),
      "+memory +pids +cpu",
    );
    await mkdir(join(this.group, "control"), { recursive: true });
    await writeFile(
      join(this.group, "control/memory.max"),
      String(this.budget.supervisor),
    );
    await writeFile(join(this.group, "control/pids.max"), "32");
    await mkdir(join(this.group, "rooms"), { recursive: true });
    await writeFile(join(this.group, "rooms/cpu.weight"), "10");
    await writeFile(join(this.group, "control/cpu.weight"), "10000");
    await writeFile(
      join(this.group, "rooms/memory.max"),
      String(this.budget.rooms),
    );
    await writeFile(join(this.group, "rooms/pids.max"), "256");
    await writeFile(
      join(this.group, "rooms/cgroup.subtree_control"),
      "+memory +pids +cpu",
    );
    await writeFile(
      join(this.group, "control/cgroup.procs"),
      String(process.pid),
    );
    // Fixed root-created mountpoints only. Never enumerate a visitor's files.
    for (let slot = 0; slot < 8; slot++) await this.remove(slot);
    return this.budget;
  }

  async acceptanceProof() {
    const names = ["mnt", "pid", "ipc", "net"];
    const outer = await Promise.all(
      names.map((name) => readlink("/proc/self/ns/" + name)),
    );
    try {
      await this.create(0);
      const result = await this.execute(
        0,
        {
          command:
            "/usr/bin/python3 /usr/local/lib/fungi/guest-startup-proof.py",
        },
        new globalThis.AbortController().signal,
      );
      if (result.exitCode !== 0 || result.truncated || result.timedOut)
        throw new Error("Conversation wall proof failed");
      const proof = z
        .strictObject({
          namespaces: z.array(z.string()).length(4),
          okay: z.literal(true),
        })
        .parse(JSON.parse(result.stdout));
      if (proof.namespaces.some((value, index) => value === outer[index]))
        throw new Error("Conversation namespace was shared");
      for (const [file, value] of [
        ["pids.max", limits.processes],
        ["memory.max", limits.memoryBytes],
        ["memory.swap.max", 0],
        ["memory.oom.group", 1],
      ]) {
        if (
          (await readFile(join(this.roomGroup(0), file), "utf8")).trim() !==
          String(value)
        )
          throw new Error("Conversation ceiling was not accepted");
      }
    } finally {
      await this.remove(0);
    }
  }

  home(slot) {
    return join(this.directory, String(slot));
  }
  roomGroup(slot) {
    return join(this.group, "rooms", String(slot));
  }
  uid(slot) {
    return 10000 + slot;
  }

  async create(slot) {
    const group = this.roomGroup(slot);
    await mkdir(group);
    await writeFile(join(group, "pids.max"), String(limits.processes));
    await writeFile(join(group, "memory.max"), String(limits.memoryBytes));
    await writeFile(join(group, "memory.swap.max"), "0");
    await writeFile(join(group, "memory.oom.group"), "1");
    // cgroup.kill is required; session/process-group signalling is not a wall.
    await stat(join(group, "cgroup.kill"));
    const home = this.home(slot);
    await mkdir(home, { mode: 0o700 });
    await exec(
      "/bin/mount",
      [
        "-t",
        "tmpfs",
        "-o",
        "size=" +
          limits.writableBytes +
          ",nr_inodes=16384,nosuid,nodev,mode=0700",
        "tmpfs",
        home,
      ],
      commandOptions,
    );
    // These names are made before any visitor process exists. The root of the
    // mounted filesystem stays root-only and is never exposed in the room.
    for (const name of ["home", "tmp", "shm"]) {
      const path = join(home, name);
      await mkdir(path, { mode: 0o700 });
      await chown(path, this.uid(slot), this.uid(slot));
    }
  }

  async kill(slot) {
    try {
      await this.#killProcesses(slot);
    } catch (cause) {
      throw new ConversationCleanupError(cause);
    }
  }

  async #killProcesses(slot) {
    const group = this.roomGroup(slot);
    try {
      await writeFile(join(group, "cgroup.kill"), "1");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    await answerWithin(
      { service: "Guest room process cleanup", ms: 5_000 },
      async (signal) => {
        while (
          (await readFile(join(group, "cgroup.procs"), "utf8")).trim() !== ""
        ) {
          await delay(10, undefined, { signal });
        }
      },
    );
  }

  async remove(slot) {
    try {
      await this.#removeHome(slot);
    } catch (cause) {
      throw new ConversationCleanupError(cause);
    }
  }

  async #removeHome(slot) {
    await this.kill(slot);
    const path = this.home(slot);
    let mounted = false;
    try {
      await exec("/usr/bin/mountpoint", ["-q", "--", path], commandOptions);
      mounted = true;
    } catch (error) {
      if (error.code !== 32 && error.code !== 1) throw error;
    }
    if (mounted) await exec("/bin/umount", ["--", path], commandOptions);
    // The underlying mountpoint is root-created and empty after unmount. No
    // recursive deletion, traversal or symlink following through user data.
    try {
      await rmdir(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rmdir(this.roomGroup(slot));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  argv(slot, command) {
    const home = this.home(slot);
    const uid = String(this.uid(slot));
    return [
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-net",
      "--unshare-uts",
      "--unshare-cgroup",
      "--new-session",
      "--die-with-parent",
      "--clearenv",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "CAP_SETUID",
      "--cap-add",
      "CAP_SETGID",
      "--cap-add",
      "CAP_SETPCAP",
      "--setenv",
      "HOME",
      "/home/visitor",
      "--setenv",
      "USER",
      "visitor",
      "--setenv",
      "PATH",
      "/usr/local/bin:/usr/bin:/bin",
      "--setenv",
      "LANG",
      "C.UTF-8",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--setenv",
      "GIT_CONFIG_NOSYSTEM",
      "1",
      "--setenv",
      "GIT_CONFIG_GLOBAL",
      "/dev/null",
      "--setenv",
      "GIT_TERMINAL_PROMPT",
      "0",
      "--dir",
      "/etc",
      "--chmod",
      "0755",
      "/etc",
      "--ro-bind",
      "/etc/alternatives",
      "/etc/alternatives",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/bin",
      "/bin",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind",
      "/lib64",
      "/lib64",
      "--dir",
      "/home",
      "--chmod",
      "0755",
      "/home",
      "--dir",
      "/srv",
      "--chmod",
      "0755",
      "/srv",
      "--ro-bind",
      this.sources,
      "/srv/fungi-public",
      "--bind",
      join(home, "home"),
      "/home/visitor",
      "--bind",
      join(home, "tmp"),
      "/tmp",
      "--dev",
      "/dev",
      "--bind",
      join(home, "shm"),
      "/dev/shm",
      "--proc",
      "/proc",
      "--chdir",
      "/",
      "--add-seccomp-fd",
      "4",
      "--add-seccomp-fd",
      "5",
      "--add-seccomp-fd",
      "6",
      "--",
      // bwrap --uid requires a user namespace: it is not a host UID boundary.
      // Use the maintained privilege transition after namespaces/mounts, before
      // the first byte of visitor shell is interpreted. Only these three caps
      // survive bwrap and setpriv drops every one before starting the shell.
      "/usr/bin/setpriv",
      "--reuid",
      uid,
      "--regid",
      uid,
      "--clear-groups",
      "--bounding-set=-all",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--no-new-privs",
      "--",
      "/bin/sh",
      "-c",
      'umask 077; cd /home/visitor || exit 125; exec /bin/sh -c "$1"',
      "room",
      command,
    ];
  }

  /** A result is returned only after the cgroup is empty, including setsid. */
  async execute(slot, input, signal) {
    signal.throwIfAborted();
    const workspace = await open(this.workspaceFilter, "r");
    let namespace;
    let sockets;
    let child;
    let timer;
    let truncated = false;
    let timedOut = false;
    const output = { stdout: "", stderr: "" };
    const decoders = {
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
    };
    let killError;
    let stopping;
    const stop = () => {
      stopping ??= this.kill(slot).catch((error) => {
        killError = error;
      });
      return stopping;
    };
    const append = (name, text) => {
      if (truncated || text.length === 0) return;
      const bounded = boundConversationOutput(
        name === "stdout" ? output.stdout + text : output.stdout,
        name === "stderr" ? output.stderr + text : output.stderr,
      );
      output.stdout = bounded.stdout;
      output.stderr = bounded.stderr;
      if (bounded.truncated) {
        truncated = true;
        void stop();
      }
    };
    try {
      namespace = await open(this.namespaceFilter, "r");
      sockets = await open(this.socketFilter, "r");
      // The fixed root shell cannot fork or reach visitor bytes until the
      // supervisor has moved it to the limited cgroup and releases fd3.
      child = spawn(
        "/bin/sh",
        [
          "-c",
          'read -r permit <&3 || exit 125; test "$permit" = go || exit 125; exec 3<&-; exec "$@"',
          "room",
          this.executable,
          ...this.argv(slot, input.command),
        ],
        {
          env: environment,
          cwd: "/",
          stdio: [
            "pipe",
            "pipe",
            "pipe",
            "pipe",
            workspace.fd,
            namespace.fd,
            sockets.fd,
          ],
        },
      );
      const ended = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, killedBy) =>
          resolve(code ?? 128 + (osConstants.signals[killedBy] ?? 0)),
        );
      });
      const pipes = Promise.all(
        ["stdout", "stderr"].map(
          (name) =>
            new Promise((resolve, reject) => {
              child[name].on("data", (chunk) =>
                append(name, decoders[name].write(chunk)),
              );
              child[name].once("error", reject);
              child[name].once("end", () => {
                append(name, decoders[name].end());
                resolve();
              });
            }),
        ),
      );
      const gate = child.stdio[3];
      let gateError;
      gate.on("error", (error) => {
        gateError = error;
      });
      await writeFile(
        join(this.roomGroup(slot), "cgroup.procs"),
        String(child.pid),
      );
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) {
        await stop();
      } else {
        timer = setTimeout(() => {
          timedOut = true;
          void stop();
        }, limits.runTimeMs);
        gate.end("go\n");
        child.stdin.on("error", (error) => {
          // A command need not consume stdin. EPIPE does not replay or fail it.
          if (error.code !== "EPIPE") void stop();
        });
        child.stdin.end(Buffer.from(input.stdin ?? "", "base64"));
      }
      const exitCode = await ended;
      await stop();
      await pipes;
      if (killError !== undefined) throw killError;
      if (gateError !== undefined && !signal.aborted) throw gateError;
      return { kind: "result", exitCode, ...output, truncated, timedOut };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      // Also kill the gated root child when assignment failed before release.
      if (
        child !== undefined &&
        child.exitCode === null &&
        child.signalCode === null
      )
        child.kill("SIGKILL");
      await this.kill(slot);
      await sockets?.close();
      await namespace?.close();
      await workspace.close();
    }
  }
}

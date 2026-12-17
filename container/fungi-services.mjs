// fungi-services apply: render the declared services (JSON on stdin) into the
// s6 scan directory and tell s6 to look again. The Computer's lifecycle runs it
// after every wake and every declaration change; s6 does the supervising.
import { Buffer } from "node:buffer";
import console from "node:console";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  applyInputSchema,
  parseSvstat,
  planApply,
  stopGraceSeconds,
  tailLog,
} from "./services-render.mjs";

const run = promisify(execFile);

/** The scan directory is created by computer-start.sh for the Computer's UID. */
const scanDir =
  process.env.COMPUTER_SERVICES_DIR ?? "/var/cache/fungi-services";
const workspace = process.env.MOUNT_POINT ?? "/workspace";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** Service directories now in the scan directory, with their current `run` text. */
async function existingServices() {
  const found = new Map();
  for (const entry of await readdir(scanDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const run = join(scanDir, entry.name, "run");
    found.set(entry.name, existsSync(run) ? await readFile(run, "utf8") : "");
  }
  return found;
}

/** A service whose process group outlived both TERM and KILL. */
class ServiceStuckError extends Error {}

/**
 * What went wrong, for the Hub to say in words. s6 reports its failures only as
 * text, so this is the one place that reads it; callers get the kind.
 */
function failureOf(error) {
  const text = `${error?.stderr ?? ""}\n${error?.message ?? String(error)}`;
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const kind =
    error instanceof ServiceStuckError
      ? "stuck"
      : /timed out|ETIMEDOUT/u.test(text)
        ? "timeout"
        : /unable to control|supervisor not listening/u.test(text)
          ? "refused"
          : /No such file|ENOENT/u.test(text)
            ? "missing"
            : "other";
  return { failure: kind, detail: (lines.at(-1) ?? "").slice(0, 300) };
}

const svc = (name, ...flags) => run("s6-svc", [...flags, join(scanDir, name)]);

/** Whether a supervisor listens on this service directory now. */
async function listening(directory) {
  try {
    await run("s6-svok", [directory]);
    return true;
  } catch (error) {
    if (error.code !== 1) throw error;
    return false;
  }
}

/** Wait up to `ms` for a directory to be supervised, or not; whether it came true. */
async function settles(directory, wanted, ms) {
  for (const end = Date.now() + ms; ; await delay(50)) {
    if ((await listening(directory)) === wanted) return true;
    if (Date.now() >= end) return false;
  }
}

/** A supervisor may still be starting for a directory s6-svscan was just told about. */
const supervised = (name) => settles(join(scanDir, name), true, 5_000);

// Wait for s6 to report the service down with its ./finish done: first for the
// grace, then, once the group is killed, for a ./finish still in its own grace.
const stopSteps = [
  ["-d", stopGraceSeconds],
  ["-K", stopGraceSeconds + 3],
];
const timedOut = 99;

/**
 * The one way a service is stopped. s6 TERMs the process ./run became; once
 * that exits, ./finish ends the rest of its process group. A process that
 * ignores TERM, or a shell whose trap waits for its child, never gets that far,
 * so after the grace the whole group is killed.
 */
async function stop(name) {
  // Marked down first, so a supervisor that is only now starting does not run it.
  await writeFile(join(scanDir, name, "down"), "");
  if (!(await supervised(name))) return;
  for (const [signal, seconds] of stopSteps)
    try {
      await svc(name, "-wD", "-T", String(seconds * 1_000), signal);
      return;
    } catch (error) {
      if (error.code !== timedOut) throw error;
    }
  throw new ServiceStuckError("still running after TERM and KILL");
}

const noSupervisor = (directory) =>
  new Error(`timed out waiting for the supervisor of ${directory}`);

/** Start a service, whether s6-svscan has only just seen it or it was stopped. */
async function start(name) {
  await rm(join(scanDir, name, "down"), { force: true });
  if (!(await supervised(name))) throw noSupervisor(name);
  await svc(name, "-u");
}

/** Wait for a retired logger's supervisor to go; whether it did. */
async function loggerEnds(log) {
  const directory = join(scanDir, log);
  if (await settles(directory, false, 1_000)) return true;
  // The logger reads until every writer is gone, and a process that left the
  // service's group can hold its output open for good.
  try {
    await svc(log, "-k");
  } catch (error) {
    if (await listening(directory)) throw error;
  }
  return await settles(directory, false, 5_000);
}

/**
 * Stop a service, then take its directory out of the scan so s6-svscan ends its
 * supervisor and its logger's. Deleting it under them would leave the logger
 * holding the log, and a service added again by that name might never start.
 */
async function remove(name) {
  await stop(name);
  const retired = `.removed-${name}`;
  const directory = join(scanDir, retired);
  await rm(directory, { recursive: true, force: true });
  await rename(join(scanDir, name), directory);
  await run("s6-svscanctl", ["-an", scanDir]);
  if (!(await settles(directory, false, 5_000))) throw noSupervisor(name);
  if (!(await loggerEnds(join(retired, "log"))))
    throw noSupervisor(`${name}'s logger`);
  await rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}

/** Run one step per service, so one that fails never holds up the others. */
async function forEachService(names, step, failed) {
  await Promise.all(
    names.map(async (name) => {
      try {
        await step(name);
      } catch (error) {
        console.error(`fungi-services: ${name}:`, error);
        failed.push({ name, ...failureOf(error) });
      }
    }),
  );
}

async function put(path, text, mode) {
  const temporary = `${path}.new`;
  await writeFile(temporary, text, { mode });
  await rename(temporary, path);
}

async function apply(input) {
  const logRoot = join(scanDir, ".logs");
  await mkdir(logRoot, { recursive: true });
  const plan = planApply(input, await existingServices(), {
    workspace,
    logRoot,
  });
  const failed = [];
  const worked = (name) => !failed.some((failure) => failure.name === name);
  await Promise.all([
    forEachService(plan.remove, remove, failed),
    forEachService(plan.stop, stop, failed),
  ]);
  // A service that would not stop keeps its old files, so the next apply still
  // sees the change and tries again.
  const write = plan.write.filter(({ name }) => worked(name));
  for (const file of write) {
    const directory = join(scanDir, file.name);
    await mkdir(join(directory, "log"), { recursive: true });
    await put(join(directory, "run"), file.run, 0o755);
    await put(join(directory, "finish"), file.finish, 0o755);
    await put(join(directory, "timeout-finish"), file.timeoutFinish, 0o644);
    await put(join(directory, "log", "run"), file.logRun, 0o755);
    if (file.down === null) await rm(join(directory, "down"), { force: true });
    else await writeFile(join(directory, "down"), file.down);
  }
  await run("s6-svscanctl", ["-an", scanDir]);
  await forEachService(plan.start.filter(worked), start, failed);
  return {
    applied: write.map(({ name }) => name).filter(worked),
    removed: plan.remove.filter(worked),
    failed,
  };
}

async function restart(name) {
  const failed = [];
  await forEachService(
    [name],
    async () => {
      await stop(name);
      await start(name);
    },
    failed,
  );
  return { restarted: name, failed };
}

/** Print what was done. Services that failed go last on stderr, by name. */
function report({ failed, ...done }) {
  process.stdout.write(`${JSON.stringify(done)}\n`);
  if (failed.length === 0) return;
  console.error(JSON.stringify({ failed }));
  process.exitCode = 1;
}

/** Live state of every service s6 supervises, as JSON. */
async function status() {
  const services = {};
  for (const name of (await existingServices()).keys()) {
    const { stdout } = await run("s6-svstat", [
      "-o",
      "up,wantedup,pid,updownfor",
      join(scanDir, name),
    ]);
    services[name] = parseSvstat(stdout);
  }
  return { services };
}

/** The retained tail of one service's log. */
async function logs(name, lines) {
  const file = join(scanDir, ".logs", name, "current");
  return {
    name,
    ...tailLog(existsSync(file) ? await readFile(file, "utf8") : "", lines),
  };
}

const [operation, ...extra] = process.argv.slice(2);
const usage =
  "Usage: fungi-services apply < services.json | status | logs <name> <lines> | restart <name>\n";
const serviceName = /^[a-z][a-z0-9-]{0,31}$/u;
if (!(
  ((operation === "apply" || operation === "status") && extra.length === 0) ||
  (operation === "logs" &&
    extra.length === 2 &&
    serviceName.test(extra[0]) &&
    /^\d{1,4}$/u.test(extra[1])) ||
  (operation === "restart" && extra.length === 1 && serviceName.test(extra[0]))
)) {
  process.stderr.write(usage);
  process.exit(2);
}
try {
  if (operation === "apply") {
    const input = applyInputSchema.parse(JSON.parse(await readStdin()));
    report(await apply(input));
  } else if (operation === "status")
    process.stdout.write(`${JSON.stringify(await status())}\n`);
  else if (operation === "logs")
    process.stdout.write(
      `${JSON.stringify(await logs(extra[0], Number(extra[1])))}\n`,
    );
  else report(await restart(extra[0]));
} catch (error) {
  console.error("fungi-services:", error);
  // The last line: the kind of failure, then the last line the command wrote.
  console.error(JSON.stringify(failureOf(error)));
  process.exit(1);
}

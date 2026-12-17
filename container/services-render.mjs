// Renders declared services into s6 service directories. Pure: it decides the
// files and the supervisor commands, and touches neither the disk nor s6.
import { z } from "zod";

/** The JSON the Computer sends `fungi-services apply`; the contract's declaration, closed. */
export const applyInputSchema = z.strictObject({
  services: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u),
        command: z.string().min(1).max(16_384),
        cwd: z
          .string()
          .min(1)
          .max(4_096)
          .startsWith("/")
          .refine((path) => !path.includes("\0"))
          .optional(),
        env: z
          .record(
            z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u),
            z.string().max(4_096),
          )
          .refine((env) => Object.keys(env).length <= 32)
          .optional(),
        enabled: z.boolean(),
      }),
    )
    .max(16),
});

/** One POSIX shell word: single-quoted, so `'`, `$`, backticks and newlines stay literal. */
export function shellWord(text) {
  if (text.includes("\0"))
    throw new Error("A shell word cannot hold a NUL byte");
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** How long a stopped service may take to finish before its processes are killed. */
export const stopGraceSeconds = 10;

/**
 * The files of one service: its `run`, its `finish` and that script's time
 * limit, its logger's `run` and the `down` marker when stopped.
 */
export function renderService(service, { workspace, logRoot }) {
  const env = Object.entries(service.env ?? {}).map(
    ([key, value]) => `export ${key}=${shellWord(value)}\n`,
  );
  const run = [
    "#!/bin/sh\n",
    "exec 2>&1\n",
    `cd ${shellWord(service.cwd ?? workspace)} || exit 1\n`,
    ...env,
    // The command replaces this script, in the session s6 gives the service.
    // s6 signals only that process; ./finish ends the rest of its group.
    `exec /bin/sh -c ${shellWord(service.command)}\n`,
  ].join("");
  // s6 runs ./finish once ./run has exited, with the run's process group as
  // $4, and waits for it before it reports the service down or starts it again.
  // It ends everything left in that group: TERM, the grace, then KILL. A
  // process that left the group (setsid, a daemon) is out of its reach.
  const finish = [
    "#!/bin/sh\n",
    // Group 0 is this script's own, and 1 would mean every process.
    'case "$4" in "" | *[!0-9]*) exit 0 ;; esac\n',
    '[ "$4" -gt 1 ] || exit 0\n',
    // dash takes -- only after -s; without -- a procps kill reads -N as "all".
    'kill -s TERM -- "-$4" 2>/dev/null || exit 0\n',
    // By the clock, not by counting sleeps, which run long on a busy Computer.
    // One second more, because `date` drops the fraction.
    `end=$(($(date +%s) + ${String(stopGraceSeconds + 1)}))\n`,
    'while kill -s 0 -- "-$4" 2>/dev/null; do\n',
    '  [ "$(date +%s)" -lt "$end" ] || { kill -s KILL -- "-$4" 2>/dev/null; exit 0; }\n',
    "  sleep 0.1\n",
    "done\n",
  ].join("");
  const logger = [
    "#!/bin/sh\n",
    // Five files of about a megabyte each, newest kept.
    `exec s6-log n5 s1000000 ${shellWord(`${logRoot}/${service.name}`)}\n`,
  ].join("");
  return {
    run,
    finish,
    // Without this s6 kills ./finish after 5 s, before its grace is over.
    timeoutFinish: `${String((stopGraceSeconds + 2) * 1_000)}\n`,
    logRun: logger,
    down: service.enabled ? null : "",
  };
}

/**
 * What to do to reach the declared set. `existing` maps each service directory
 * now in the scan directory to its current `run` text. One of those is stopped
 * when its run file changed or it should not run. Every enabled service is then
 * started, which does nothing to one that already runs.
 */
export function planApply(input, existing, options) {
  const declared = new Map();
  for (const service of input.services)
    declared.set(service.name, {
      service,
      files: renderService(service, options),
    });
  const write = [];
  const stop = [];
  const start = [];
  const remove = [];
  for (const [name, { service, files }] of declared) {
    write.push({ name, ...files });
    if (service.enabled) start.push(name);
    const current = existing.get(name);
    if (current === undefined) continue;
    if (!service.enabled || current !== files.run) stop.push(name);
  }
  for (const name of existing.keys())
    if (!declared.has(name)) remove.push(name);
  return { write, stop, start, remove };
}

/**
 * `s6-svstat -o up,wantedup,pid,updownfor` prints its values on one line,
 * with no pid while the service is down. A service that is down but wanted up
 * is between restarts; one that is down and not wanted is stopped.
 */
export function parseSvstat(text) {
  const values = text.trim().split(/\s+/u);
  const seconds = Number(values.at(-1));
  if (values[0] === "true" && values.length === 4)
    return { state: "up", pid: Number(values[2]), seconds };
  if (values[0] === "false" && values.length >= 3)
    return { state: values[1] === "true" ? "restarting" : "down", seconds };
  throw new Error(`Unreadable s6-svstat output: ${text.slice(0, 80)}`);
}

/** The last `lines` lines of s6-log's `current` file, and whether older lines were cut. */
export function tailLog(text, lines) {
  const all = text.split("\n");
  if (all.at(-1) === "") all.pop();
  return { lines: all.slice(-lines), truncated: all.length > lines };
}

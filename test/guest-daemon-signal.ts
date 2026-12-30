/** Act only on the daemon PID launched by this owned proof image's supervisor. */
function guestDaemonSource(action: string): string {
  return `const fs=require("node:fs"); const init=Number(fs.readFileSync("/proc/1/task/1/children","utf8").trim().split(/\\s+/)[0]); const pid=Number(fs.readFileSync("/proc/"+init+"/task/"+init+"/children","utf8").trim().split(/\\s+/)[0]); if(!Number.isSafeInteger(pid)||pid<=1||!fs.readFileSync("/proc/"+pid+"/cmdline","utf8").includes("/opt/fungi/computerd.cjs"))throw Error("Unexpected proof guest process tree"); ${action}`;
}

export function guestDaemonSignalSource(signal: 9 | 19): string {
  return guestDaemonSource(`process.kill(pid,${String(signal)});`);
}

/** Let the daemon map this much more memory than it holds now; null lifts it. Only its own user may. */
export function guestDaemonMemorySource(headroomMiB: number | null): string {
  const limit =
    headroomMiB === null
      ? '"unlimited"'
      : `Number(/VmSize:\\s+(\\d+) kB/.exec(fs.readFileSync("/proc/"+pid+"/status","utf8"))[1])*1024+${String(headroomMiB * 1_048_576)}`;
  return guestDaemonSource(
    `const {uid,gid}=fs.statSync("/proc/"+pid); require("node:child_process").execFileSync("prlimit",["--pid",String(pid),"--as="+(${limit})+":"],{uid,gid});`,
  );
}

/** Let no file of the daemon grow past this, its store among them; null lifts it. */
export function guestDaemonFileSizeSource(maxMiB: number | null): string {
  const limit = maxMiB === null ? "unlimited" : String(maxMiB * 1_048_576);
  return guestDaemonSource(
    `const {uid,gid}=fs.statSync("/proc/"+pid); require("node:child_process").execFileSync("prlimit",["--pid",String(pid),"--fsize=${limit}:"],{uid,gid});`,
  );
}

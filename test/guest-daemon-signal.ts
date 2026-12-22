/** Signal only the daemon PID launched by this owned proof image's supervisor. */
export function guestDaemonSignalSource(signal: 9 | 19): string {
  return `const fs=require("node:fs"); const init=Number(fs.readFileSync("/proc/1/task/1/children","utf8").trim().split(/\\s+/)[0]); const pid=Number(fs.readFileSync("/proc/"+init+"/task/"+init+"/children","utf8").trim().split(/\\s+/)[0]); if(!Number.isSafeInteger(pid)||pid<=1||!fs.readFileSync("/proc/"+pid+"/cmdline","utf8").includes("/opt/fungi/computerd.cjs"))throw Error("Unexpected proof guest process tree"); process.kill(pid,${String(signal)});`;
}

import process from "node:process";
import { z } from "zod";

const pid = z.int32().gt(1);
const groupId = pid.refine(
  (id) => id !== process.pid,
  "the caller's own process id",
);

/** Native calls preserve ESRCH, EPERM and the non-signalling probe (signal 0). */
export function signalProcess(id, signal) {
  process.kill(pid.parse(id), signal);
}

export function signalProcessGroup(id, signal) {
  process.kill(-groupId.parse(id), signal);
}

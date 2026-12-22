import {
  attachedBackendId,
  type ContainerRuntimeStart,
  type HostedBacking,
} from "./computer-backends.js";

import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import { z } from "zod";

const runtimeRecoveryRow = z.object({
  runtime_id: z.string(),
  safe_stop: z.union([z.literal(0), z.literal(1)]),
  reason: z.string().nullable(),
  saved_runtime_id: z.string().nullable(),
  stop_reason: z.string().nullable(),
});

/** Durable generation fences for saved stops and owner-visible recovery facts. */
export class RuntimeRecovery {
  constructor(private readonly storage: WatchdogSqliteOwner) {}

  private current(id: string) {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_runtime_recovery (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, safe_stop INTEGER NOT NULL CHECK (safe_stop IN (0,1)), reason TEXT, saved_runtime_id TEXT, stop_reason TEXT) STRICT",
    );
    const row = this.storage.sql
      .exec(
        "SELECT runtime_id,safe_stop,reason,saved_runtime_id,stop_reason FROM computer_runtime_recovery WHERE backing=?",
        id,
      )
      .toArray()[0];
    return row === undefined ? undefined : runtimeRecoveryRow.parse(row);
  }

  saved(backing: HostedBacking, runtimeId: string) {
    const id = attachedBackendId(backing);
    this.current(id);
    // A verified save may be the first observation after upgrading a live guest.
    // Never replace a newer generation that already has a start receipt.
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO computer_runtime_recovery (backing,runtime_id,safe_stop,reason) VALUES (?,?,0,NULL)",
      id,
      runtimeId,
    );
    this.storage.sql.exec(
      "UPDATE computer_runtime_recovery SET saved_runtime_id=? WHERE backing=? AND runtime_id=?",
      runtimeId,
      id,
      runtimeId,
    );
  }

  recordStop(
    backing: HostedBacking,
    runtimeId: string | undefined,
    outcome: "saved" | "never-healthy" | "save-failed",
    reason: string,
  ) {
    const id = attachedBackendId(backing);
    let current = this.current(id);
    if (!current && runtimeId !== undefined) {
      // A confirmed cold discard can precede this version's first start receipt.
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO computer_runtime_recovery (backing,runtime_id,safe_stop,reason) VALUES (?,?,0,NULL)",
        id,
        runtimeId,
      );
      current = this.current(id);
    }
    if (
      !current ||
      (runtimeId !== undefined && runtimeId !== current.runtime_id)
    )
      return;
    this.storage.sql.exec(
      "UPDATE computer_runtime_recovery SET safe_stop=?,stop_reason=? WHERE backing=? AND runtime_id=?",
      outcome === "never-healthy" ||
        (outcome === "saved" && current.saved_runtime_id === current.runtime_id)
        ? 1
        : 0,
      outcome === "save-failed" ? null : reason,
      id,
      current.runtime_id,
    );
  }

  started(start: ContainerRuntimeStart) {
    const id = attachedBackendId(start.backing);
    const previous = this.current(id);
    if (previous?.runtime_id === start.runtimeId) return;
    const reason =
      start.recoveredFrom &&
      !(
        previous?.safe_stop === 1 &&
        previous.stop_reason === start.recoveredFrom.reason
      )
        ? recoveryReason(start.recoveredFrom.reason)
        : null;
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO computer_runtime_recovery (backing,runtime_id,safe_stop,reason) VALUES (?,?,0,?)",
      id,
      start.runtimeId,
      reason,
    );
  }

  reason(backendId: string, runtimeId: string) {
    const current = this.current(backendId);
    return current?.runtime_id === runtimeId
      ? (current.reason ?? undefined)
      : undefined;
  }
}

/** Host diagnostics stay in operator logs; only known, plain causes leave the owner. */
function recoveryReason(reason: string) {
  let cause = "The Computer stopped unexpectedly.";
  if (
    reason === "Container exited with unexpected exit code: 137" ||
    reason === "container exited with code 137" ||
    reason === "jailer killed by SIGKILL"
  )
    cause = "The Computer was killed.";
  else if (
    reason.includes("scratch_pool_full") ||
    reason.includes("Scratch pool")
  )
    cause = "The server ran out of Computer disk space.";
  else if (
    reason.includes("Launch failed:") ||
    reason.includes("start failed:")
  )
    cause = "The Computer could not start.";
  else if (reason.includes("idle timeout") || reason.startsWith("sleep after "))
    cause = "The Computer went to sleep before its files could be saved.";
  else if (reason.includes("stopped by its owner") || reason === "destroyed")
    cause = "The Computer stopped before its files could be saved.";
  return `${cause} It restarted with files already synchronized to its Workspace. Unsaved writes may be lost.`;
}

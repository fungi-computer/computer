import {
  attachedBackendId,
  type ContainerRuntimeStart,
  type HostedBacking,
} from "./computer-backends.js";

import {
  computerReasonWithoutNames,
  computerUnsavedFilesSchema,
  computerUnsavedSentence,
  type ComputerUnsavedFiles,
} from "@fungi.computer/agar/computer-contracts";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import { z } from "zod";
import { PendingPulls } from "./pull-pending.js";
import { SaveFailures } from "./save-failure.js";

const runtimeRecoveryRow = z.object({
  runtime_id: z.string(),
  safe_stop: z.union([z.literal(0), z.literal(1)]),
  reason: z.string().nullable(),
  saved_runtime_id: z.string().nullable(),
  stop_reason: z.string().nullable(),
});

/**
 * The VM host answers for a runtime it no longer knows: it crashed or was
 * restarted, and every VM on it ended with it. Only this Computer's own record
 * can say whether the files were saved first.
 */
export const vmHostLostReason = "the VM host lost this runtime";
/** Why the Hub ends a Computer that cannot save and whose Team stopped paying. */
export const unpaidEndReason = "unpaid for a day";

/** What the Computer's state accepts as a `reason`. */
const longestReason = 1_024;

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

  private saves() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_runtime_saves (backing TEXT PRIMARY KEY, saved_at INTEGER, restart_refused TEXT) STRICT",
    );
    return this.storage.sql;
  }

  private unsaved() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_unsaved_files (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, files TEXT NOT NULL, rest_saved INTEGER NOT NULL DEFAULT 0 CHECK (rest_saved IN (0,1))) STRICT",
    );
    return this.storage.sql;
  }

  private unplaced() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_unplaced_files (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, files TEXT NOT NULL) STRICT",
    );
    return this.storage.sql;
  }

  private lossRefusals() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_loss_refusals (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, confirmation TEXT NOT NULL, repeated INTEGER NOT NULL CHECK (repeated IN (0,1))) STRICT",
    );
    return this.storage.sql;
  }

  private trustEndings() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_trust_ending (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, ends_at INTEGER NOT NULL) STRICT",
    );
    return this.storage.sql;
  }

  private unansweredStops() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_unanswered_stops (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL) STRICT",
    );
    return this.storage.sql;
  }

  /**
   * The host was asked to end this runtime and its answer was lost. The recorded
   * outcome stands, because the runtime may well be gone, until `stillRunning`:
   * the host names it, or it saves or runs a command.
   */
  stopUnanswered(backing: HostedBacking): void {
    const id = attachedBackendId(backing);
    const runtimeId = this.startedRuntimeId(id);
    if (runtimeId === undefined) return;
    this.unansweredStops().exec(
      "INSERT OR REPLACE INTO computer_unanswered_stops (backing,runtime_id) VALUES (?,?)",
      id,
      runtimeId,
    );
  }

  /** Seen running after an unanswered stop: that stop saved nothing for its end. */
  stillRunning(backing: HostedBacking, runtimeId: string): void {
    const id = attachedBackendId(backing);
    const unanswered = this.unansweredStops()
      .exec(
        "DELETE FROM computer_unanswered_stops WHERE backing=? AND runtime_id=? RETURNING runtime_id",
        id,
        runtimeId,
      )
      .toArray();
    if (unanswered.length > 0)
      this.recordStop(backing, runtimeId, "save-failed", "");
  }

  /** The last question this runtime's owner was asked about files left behind. */
  refuseLoss(
    backendId: string,
    runtimeId: string,
    refusal: Readonly<{ confirmation: string; repeated: boolean }>,
  ): void {
    this.lossRefusals().exec(
      "INSERT OR REPLACE INTO computer_loss_refusals (backing,runtime_id,confirmation,repeated) VALUES (?,?,?,?)",
      backendId,
      runtimeId,
      refusal.confirmation,
      refusal.repeated ? 1 : 0,
    );
  }

  lossRefused(backendId: string, runtimeId: string) {
    const row = this.lossRefusals()
      .exec(
        "SELECT confirmation,repeated FROM computer_loss_refusals WHERE backing=? AND runtime_id=?",
        backendId,
        runtimeId,
      )
      .toArray()[0];
    return row === undefined
      ? null
      : {
          confirmation: z.string().parse(row.confirmation),
          repeated: row.repeated === 1,
        };
  }

  /**
   * The last runtime seen on this backend has no stop on record that saved its
   * files or that its owner agreed to. For a runtime that is gone, that is an
   * end without a save, whether or not anyone was told of it.
   */
  noSafeStop(backendId: string): boolean {
    return this.current(backendId)?.safe_stop === 0;
  }

  /** The runtime last seen starting on this backend. */
  startedRuntimeId(backendId: string): string | undefined {
    return this.current(backendId)?.runtime_id;
  }

  /**
   * What the latest pull from this runtime left out; null clears it. The row
   * outlives the runtime, so it is also what its stop lost, until the next
   * runtime starts.
   */
  leftUnsaved(
    backendId: string,
    runtimeId: string,
    files: ComputerUnsavedFiles | null,
  ): void {
    // A pull reports here, so a copy that was still waiting has happened.
    new PendingPulls(this.storage).copied(backendId, runtimeId);
    this.recordUnsaved(backendId, runtimeId, files);
  }

  private recordUnsaved(
    backendId: string,
    runtimeId: string,
    files: ComputerUnsavedFiles | null,
  ): void {
    if (files === null) {
      this.unsaved().exec(
        "DELETE FROM computer_unsaved_files WHERE backing=?",
        backendId,
      );
      // Nothing is left to ask about, so an old question can no longer be answered.
      this.lossRefusals().exec(
        "DELETE FROM computer_loss_refusals WHERE backing=?",
        backendId,
      );
      return;
    }
    this.unsaved().exec(
      "INSERT OR REPLACE INTO computer_unsaved_files (backing,runtime_id,files) VALUES (?,?,?)",
      backendId,
      runtimeId,
      JSON.stringify(files),
    );
  }

  /**
   * Saved files that this runtime could not put on its own disk; null clears
   * them. They are safe, so no Stop asks about them and no stop loses them.
   */
  leftUnplaced(
    backendId: string,
    runtimeId: string,
    files: ComputerUnsavedFiles | null,
  ): void {
    if (files === null)
      this.unplaced().exec(
        "DELETE FROM computer_unplaced_files WHERE backing=?",
        backendId,
      );
    else
      this.unplaced().exec(
        "INSERT OR REPLACE INTO computer_unplaced_files (backing,runtime_id,files) VALUES (?,?,?)",
        backendId,
        runtimeId,
        JSON.stringify(files),
      );
  }

  /** The sentence that names those files while this runtime runs. */
  private unplacedNotice(backendId: string, runtimeId: string) {
    const row = this.unplaced()
      .exec(
        "SELECT files FROM computer_unplaced_files WHERE backing=? AND runtime_id=?",
        backendId,
        runtimeId,
      )
      .toArray()[0];
    return row === undefined
      ? null
      : computerUnsavedSentence(
          "unplaced",
          computerUnsavedFilesSchema.parse(
            JSON.parse(z.string().parse(row.files)),
          ),
        );
  }

  /**
   * The files the backend's last known runtime holds, or held when it ended,
   * that are not saved. `restSaved` is true once a stop saved all the others.
   */
  unsavedFiles(backendId: string): Readonly<{
    runtimeId: string;
    files: ComputerUnsavedFiles;
    restSaved: boolean;
  }> | null {
    const row = this.unsaved()
      .exec(
        "SELECT runtime_id,files,rest_saved FROM computer_unsaved_files WHERE backing=?",
        backendId,
      )
      .toArray()[0];
    if (row === undefined) return null;
    return {
      runtimeId: z.string().parse(row.runtime_id),
      files: computerUnsavedFilesSchema.parse(
        JSON.parse(z.string().parse(row.files)),
      ),
      restSaved: row.rest_saved === 1,
    };
  }

  /** When this backend's files were last confirmed saved, by any runtime. */
  lastSavedAt(backing: HostedBacking): number | null {
    return this.savedAt(attachedBackendId(backing));
  }

  private savedAt(backendId: string): number | null {
    const row = this.saves()
      .exec(
        "SELECT saved_at FROM computer_runtime_saves WHERE backing=?",
        backendId,
      )
      .toArray()[0];
    return z
      .number()
      .int()
      .nullable()
      .parse(row?.saved_at ?? null);
  }

  /** A Restart of this runtime was refused because its files could not be saved. */
  refuseRestart(backing: HostedBacking, runtimeId: string): void {
    this.saves().exec(
      "INSERT INTO computer_runtime_saves (backing,restart_refused) VALUES (?,?) ON CONFLICT(backing) DO UPDATE SET restart_refused=excluded.restart_refused",
      attachedBackendId(backing),
      runtimeId,
    );
  }

  /** Whether the owner may now give up this runtime's unsaved changes. */
  restartRefused(backing: HostedBacking, runtimeId: string): boolean {
    return (
      this.saves()
        .exec(
          "SELECT 1 FROM computer_runtime_saves WHERE backing=? AND restart_refused=?",
          attachedBackendId(backing),
          runtimeId,
        )
        .toArray().length > 0
    );
  }

  saved(backing: HostedBacking, runtimeId: string) {
    const id = attachedBackendId(backing);
    this.current(id);
    this.stillRunning(backing, runtimeId);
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
    new SaveFailures(this.storage).worked(backing);
    // A Restart can save again now, so nothing needs giving up.
    this.saves().exec(
      "INSERT INTO computer_runtime_saves (backing,saved_at) VALUES (?,?) ON CONFLICT(backing) DO UPDATE SET saved_at=excluded.saved_at,restart_refused=NULL",
      id,
      Date.now(),
    );
  }

  recordStop(
    backing: HostedBacking,
    runtimeId: string | undefined,
    outcome: "saved" | "never-healthy" | "unsaved-by-choice" | "save-failed",
    reason: string,
    /** A failed save's own reason, when the host's exit does not tell it. */
    told: string | null = null,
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
    // Only the last stop can still be waiting for its answer.
    this.unansweredStops().exec(
      "DELETE FROM computer_unanswered_stops WHERE backing=?",
      id,
    );
    this.storage.sql.exec(
      "UPDATE computer_runtime_recovery SET safe_stop=?,stop_reason=? WHERE backing=? AND runtime_id=?",
      outcome === "never-healthy" ||
        outcome === "unsaved-by-choice" ||
        (outcome === "saved" && current.saved_runtime_id === current.runtime_id)
        ? 1
        : 0,
      outcome === "save-failed" ? told : reason,
      id,
      current.runtime_id,
    );
    this.unsaved().exec(
      "UPDATE computer_unsaved_files SET rest_saved=? WHERE backing=? AND runtime_id=?",
      outcome === "saved" && current.saved_runtime_id === current.runtime_id
        ? 1
        : 0,
      id,
      current.runtime_id,
    );
  }

  started(start: ContainerRuntimeStart) {
    const id = attachedBackendId(start.backing);
    const previous = this.current(id);
    if (previous?.runtime_id === start.runtimeId) return;
    const ended = start.recoveredFrom?.reason ?? untoldEnd(start.backing);
    const recovered =
      previous !== undefined &&
      ended !== undefined &&
      !endedSafely(previous, ended)
        ? `${endedCause(toldEnd(previous) ?? ended, "The Computer")} It restarted with files already synchronized to its Workspace. Unsaved writes may be lost.`
        : null;
    // The last runtime's list becomes this one's notice: those files are gone.
    const lost = this.unsavedFiles(id);
    const notice =
      lost === null ? null : computerUnsavedSentence("gone", lost.files);
    this.recordUnsaved(id, start.runtimeId, null);
    new PendingPulls(this.storage).runtimeStarted(id, start.runtimeId);
    const reason =
      [recovered, notice].filter((part) => part !== null).join(" ") || null;
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO computer_runtime_recovery (backing,runtime_id,safe_stop,reason) VALUES (?,?,0,?)",
      id,
      start.runtimeId,
      reason,
    );
  }

  /**
   * What completes "Computer stopped: ..." for its owner when its last runtime
   * ended with no confirmed save, so a loss is not first told at the next
   * start. Undefined for a saved or agreed stop, and for a runtime this
   * Computer never saw run.
   */
  endedUnsaved(
    backing: HostedBacking,
    exit: Readonly<{ runtimeId: string | null; reason: string }> | null,
  ): string | undefined {
    const last = this.current(attachedBackendId(backing));
    if (last === undefined) return undefined;
    // A host that names no runtime speaks of the last one it ran.
    const ended = exit?.runtimeId ?? last.runtime_id;
    if (ended !== last.runtime_id) return undefined;
    // Without a runtime of its own, an exit can also be a failed start's.
    // Fungi knows why it ended one itself, even where the host does not tell.
    const reason = exit?.reason ?? toldEnd(last) ?? untoldEnd(backing);
    if (reason === undefined) return undefined;
    if (
      exit?.runtimeId == null ? last.safe_stop === 1 : endedSafely(last, reason)
    )
      return undefined;
    const savedAt = this.lastSavedAt(backing);
    return `${endedCause(toldEnd(last) ?? reason, "it")} ${
      savedAt === null
        ? "Changes it had not saved yet may be lost."
        : `Changes since its last confirmed save, on ${new Date(savedAt).toUTCString()}, may be lost.`
    } Start it to go on with the saved files.`;
  }

  /**
   * The host's word that this runtime could not take its renewed HTTPS
   * certificate, and when the last one it has ends; null once it took one.
   */
  trustEnding(backendId: string, runtimeId: string, endsAt: number | null) {
    if (endsAt === null)
      this.trustEndings().exec(
        "DELETE FROM computer_trust_ending WHERE backing=?",
        backendId,
      );
    else
      this.trustEndings().exec(
        "INSERT OR REPLACE INTO computer_trust_ending (backing,runtime_id,ends_at) VALUES (?,?,?)",
        backendId,
        runtimeId,
        endsAt,
      );
  }

  private trustNotice(backendId: string, runtimeId: string): string | null {
    const row = this.trustEndings()
      .exec(
        "SELECT ends_at FROM computer_trust_ending WHERE backing=? AND runtime_id=?",
        backendId,
        runtimeId,
      )
      .toArray()[0];
    if (row === undefined) return null;
    const endsAt = z.number().parse(row.ends_at);
    const stops = endsAt > Date.now() ? "stops" : "stopped";
    return `Its HTTPS certificate could not be renewed while it runs and ${stops} working on ${new Date(endsAt).toUTCString()}: from then every HTTPS request from it fails. Restart this Computer to fix it.`;
  }

  /** What the owner of a running Computer should know about it. */
  reason(backendId: string, runtimeId: string) {
    const current = this.current(backendId);
    const started = current?.runtime_id === runtimeId ? current.reason : null;
    const unsaved = new SaveFailures(this.storage).notice(
      backendId,
      runtimeId,
      this.savedAt(backendId),
    );
    const unplaced = this.unplacedNotice(backendId, runtimeId);
    const notCopied = new PendingPulls(this.storage).notice(backendId);
    return (
      joinNotices(
        this.trustNotice(backendId, runtimeId),
        joinNotices(
          unsaved,
          joinNotices(notCopied, joinNotices(started, unplaced)),
        ),
      ) ?? undefined
    );
  }
}

/** Both notices. A reader takes at most so much; names in the second give way. */
function joinNotices(
  first: string | null,
  second: string | null,
): string | null {
  if (first === null || second === null) return first ?? second;
  const both = `${first} ${second}`;
  return both.length <= longestReason
    ? both
    : `${first} ${computerReasonWithoutNames(second)}`;
}

/** Host diagnostics stay in operator logs; only known, plain causes leave the owner. */
function endedCause(reason: string, subject: "The Computer" | "it"): string {
  let cause = `${subject} stopped unexpectedly.`;
  if (
    reason === "Container exited with unexpected exit code: 137" ||
    reason === "container exited with code 137" ||
    reason === "jailer killed by SIGKILL"
  )
    cause = `${subject} was killed.`;
  else if (
    reason.includes("scratch_pool_full") ||
    reason.includes("Scratch pool")
  )
    cause = "The server ran out of Computer disk space.";
  else if (reason.startsWith("host_out_of_memory"))
    cause = "The server ran out of memory.";
  else if (reason.startsWith("computer_out_of_memory"))
    cause = "Running it took more of our server's memory than we allow.";
  else if (reason.startsWith("ended for a host update"))
    cause = `${subject} was ended for a server update before its files could be saved.`;
  else if (
    reason.includes("Launch failed:") ||
    reason.includes("start failed:")
  )
    cause = `${subject} could not start.`;
  else if (reason.includes("idle timeout") || reason.startsWith("sleep after "))
    cause = `${subject} went to sleep before its files could be saved.`;
  else if (reason.includes("stopped by its owner") || reason === "destroyed")
    cause = `${subject} stopped before its files could be saved.`;
  else if (reason === unpaidEndReason)
    cause =
      "For 24 hours its Team had no credit, or its use could not be charged, and its files could not be saved.";
  else if (reason.startsWith("no Computer asked about this VM"))
    cause =
      "The server ended it because Fungi had not asked about it for 24 hours.";
  else if (reason === vmHostLostReason)
    cause = "The server it ran on stopped unexpectedly.";
  else if (reason.startsWith("runtime "))
    cause = `${subject} reached its time limit before its files could be saved.`;
  return cause;
}

/**
 * How a runtime ended when its host does not tell. A container host passes on
 * every end that was not asked for, so its silence is an owner's own Restart.
 */
const untoldEnd = (backing: HostedBacking): string | undefined =>
  backing.kind === "on-box-vm" ? vmHostLostReason : undefined;

/** Fungi's own reason for a stop that saved nothing. */
const toldEnd = (last: z.output<typeof runtimeRecoveryRow>): string | null =>
  last.stop_reason === unpaidEndReason ? last.stop_reason : null;

/** Whether the recorded stop saved the files, or its owner agreed to lose them. */
function endedSafely(
  last: z.output<typeof runtimeRecoveryRow>,
  reason: string,
): boolean {
  return (
    last.safe_stop === 1 &&
    (reason === vmHostLostReason || last.stop_reason === reason)
  );
}

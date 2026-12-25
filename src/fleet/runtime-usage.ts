import { onBoxVmExitEventSchema, type OnBoxVmExitEvent } from "../on-box-vm.js";
import { z } from "zod";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import {
  computerSizeSchema,
  hostedBackingSchema,
  type ContainerRuntimeStart,
  type HostedBacking,
} from "../computer-backends.js";
import type {
  ComputerFact,
  ComputerProvenance,
  ComputerUsageInterval,
} from "./wire.js";

const maxUnresolvedReservations = 16;

/**
 * Computer-local interval ledger; the host owns usage settlement.
 *
 * A running runtime's checkpoint advances at most once per `checkpointMs`, and
 * only as far as its owner says it is billed through. Repeated reads inside one
 * checkpoint expose the same interval so the host can deliver it idempotently.
 */
export class ComputerRuntimeUsage {
  constructor(
    private readonly sql: WatchdogSqliteOwner["sql"],
    private readonly checkpointMs: number,
  ) {}

  ensure(): void {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_slot_tokens (owner TEXT PRIMARY KEY, token TEXT NOT NULL) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_ambiguous_slots (attempted TEXT PRIMARY KEY, previous TEXT) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_runtime_erasing (singleton INTEGER PRIMARY KEY CHECK (singleton = 1)) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_runtime_unconfirmed (runtime_id TEXT PRIMARY KEY, backing TEXT NOT NULL) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_runtime_exit (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, reason TEXT NOT NULL, code TEXT, exited_at INTEGER NOT NULL) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_runtime_usage (runtime_id TEXT PRIMARY KEY, backing TEXT NOT NULL, size TEXT NOT NULL CHECK (size IN ('small','default','large')), started_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, ended INTEGER NOT NULL CHECK (ended IN (0,1)), delivered_at INTEGER NOT NULL DEFAULT -1) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_runtime_activity (runtime_id TEXT PRIMARY KEY, last_activity_at INTEGER NOT NULL) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_runtime_restart (runtime_id TEXT PRIMARY KEY) STRICT",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_computer_planned_stop (runtime_id TEXT PRIMARY KEY, cause TEXT NOT NULL) STRICT",
    );
    // Its one cause is a column of the table above now.
    this.sql.exec("DROP TABLE IF EXISTS hub_computer_runtime_bump");
  }

  /** Bind meters retained from before slot tokens, including pending final intervals. */
  initializeReservation(computerId: string): void {
    this.ensure();
    this.sql.exec(
      "INSERT INTO hub_computer_slot_tokens (owner,token) VALUES ('current',?)",
      computerId,
    );
    this.sql.exec(
      "INSERT INTO hub_computer_slot_tokens (owner,token) SELECT 'runtime:'||runtime_id,? FROM hub_computer_runtime_usage",
      computerId,
    );
  }

  /** Save a cold attempt before RPC without changing any live meter. */
  setCurrentReservation(token: string | null): void {
    this.ensure();
    if (token === null) {
      this.sql.exec(
        "DELETE FROM hub_computer_slot_tokens WHERE owner='current'",
      );
      return;
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO hub_computer_slot_tokens (owner,token) VALUES ('current',?)",
      token,
    );
  }

  canAttemptReservation(): boolean {
    this.ensure();
    const [row] = this.sql
      .exec("SELECT COUNT(*) AS count FROM hub_computer_ambiguous_slots")
      .toArray();
    return z.int().nonnegative().parse(row?.count) < maxUnresolvedReservations;
  }

  /** With no prior meter, the first attempt anchors subsequent cleanup.
   * Keep it in the ledger too so it counts toward the retry bound. */
  recordAmbiguousReservation(previous: string | null, attempted: string): void {
    this.setCurrentReservation(previous ?? attempted);
    this.sql.exec(
      "INSERT INTO hub_computer_ambiguous_slots (previous,attempted) VALUES (?,?)",
      previous,
      attempted,
    );
  }

  /** A cleanup can carry either the original meter or a failed start's token.
   * Never attach an unrelated attempt to a stale cleanup. */
  releaseTokens(token: string): readonly string[] {
    this.ensure();
    const rows = z
      .array(
        z.strictObject({
          previous: z.string().min(1).nullable(),
          attempted: z.string().min(1),
        }),
      )
      .parse(
        this.sql
          .exec(
            `SELECT previous,attempted FROM hub_computer_ambiguous_slots
             WHERE COALESCE(previous,attempted)=COALESCE((SELECT previous FROM hub_computer_ambiguous_slots WHERE attempted=?),?)
             ORDER BY rowid`,
            token,
            token,
          )
          .toArray(),
      );
    const first = rows[0];
    if (first === undefined) return [token];
    const attempts = rows.map((row) => row.attempted);
    return first.previous === null ? attempts : [first.previous, ...attempts];
  }

  /** A late acknowledgement may clear only the attempts it released. */
  acknowledgeRelease(tokens: readonly string[]): void {
    for (const attempted of tokens)
      this.sql.exec(
        "DELETE FROM hub_computer_ambiguous_slots WHERE attempted=?",
        attempted,
      );
  }

  clearAmbiguousReservations(): void {
    this.sql.exec("DELETE FROM hub_computer_ambiguous_slots");
  }

  /** Only a confirmed reserve covers open backings. Closed meters keep their tokens. */
  recordReservation(token: string): void {
    this.setCurrentReservation(token);
    this.clearAmbiguousReservations();
    this.sql.exec(
      "INSERT OR REPLACE INTO hub_computer_slot_tokens (owner,token) SELECT 'runtime:'||runtime_id,? FROM hub_computer_runtime_usage WHERE ended=0",
      token,
    );
  }

  /** The current boot, or the reservation held when a particular meter ended. */
  slotToken(runtimeId?: string): string | null {
    this.ensure();
    const row = this.sql
      .exec(
        "SELECT token FROM hub_computer_slot_tokens WHERE owner=?",
        runtimeId === undefined ? "current" : `runtime:${runtimeId}`,
      )
      .toArray()[0];
    return row === undefined ? null : z.string().min(1).parse(row.token);
  }

  /** Keep the slot while billing closes, including across delivery retries. */
  endForRestart(runtimeId: string, at: number): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_restart (runtime_id) VALUES (?)",
      runtimeId,
    );
    this.observe(runtimeId, { running: false, at });
  }

  endedForRestart(runtimeId: string): boolean {
    return (
      this.sql
        .exec(
          "SELECT 1 FROM hub_computer_runtime_restart WHERE runtime_id=?",
          runtimeId,
        )
        .toArray().length > 0
    );
  }

  /**
   * The Computer is being erased: every meter ends at `at`, whether or not its
   * runtime has stopped yet, and a boot that lands later is never billed.
   */
  closeForErasure(at: number): void {
    this.ensure();
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_erasing (singleton) VALUES (1)",
    );
    // Its meter ends here, but nothing has said the runtime did.
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_unconfirmed (runtime_id,backing) SELECT runtime_id,backing FROM hub_computer_runtime_usage WHERE ended=0",
    );
    for (const { runtimeId } of this.open())
      this.observe(runtimeId, { running: false, at });
  }

  /** Written before a saved runtime is ended, so the reason survives the stop. */
  plannedStop(runtimeId: string, cause: string): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO hub_computer_planned_stop (runtime_id,cause) VALUES (?,?)",
      runtimeId,
      cause,
    );
  }

  /** The runtime was kept, or is still running: no planned stop ended it. */
  plannedStopWithdrawn(runtimeId: string): void {
    this.sql.exec(
      "DELETE FROM hub_computer_planned_stop WHERE runtime_id=?",
      runtimeId,
    );
  }

  /** Why the last runtime was ended, when Fungi ended it; the next start clears it. */
  plannedStopCause(): string | null {
    this.ensure();
    const row = this.sql
      .exec("SELECT cause FROM hub_computer_planned_stop LIMIT 1")
      .toArray()[0];
    return row === undefined ? null : z.string().parse(row.cause);
  }

  /** Running time the host has not taken a usage fact for, so nobody is billed for it yet. */
  unmeteredMs(runtimeId: string): number {
    this.ensure();
    const row = this.sql
      .exec(
        "SELECT observed_at-MAX(delivered_at,started_at) AS unmetered FROM hub_computer_runtime_usage WHERE runtime_id=?",
        runtimeId,
      )
      .toArray()[0];
    return row === undefined
      ? 0
      : Math.max(0, z.number().int().parse(row.unmetered));
  }

  started(start: ContainerRuntimeStart): void {
    this.ensure();
    this.sql.exec(
      "DELETE FROM hub_computer_planned_stop WHERE runtime_id<>?",
      start.runtimeId,
    );
    this.sql.exec(
      "DELETE FROM hub_computer_runtime_exit WHERE backing=?",
      JSON.stringify(start.backing),
    );
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_usage (runtime_id, backing, size, started_at, observed_at, ended) VALUES (?,?,?,?,?,(SELECT COUNT(*) FROM hub_computer_runtime_erasing))",
      start.runtimeId,
      JSON.stringify(start.backing),
      start.size,
      start.startedAt,
      start.startedAt,
    );
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_slot_tokens (owner,token) SELECT 'runtime:'||?,token FROM hub_computer_slot_tokens WHERE owner='current'",
      start.runtimeId,
    );
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_activity (runtime_id, last_activity_at) VALUES (?,?)",
      start.runtimeId,
      start.startedAt,
    );
  }

  /** First exit fact stands until the next runtime starts on this backing. */
  recordExit(backing: HostedBacking, event: OnBoxVmExitEvent): void {
    this.ensure();
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_exit(backing,runtime_id,reason,code,exited_at) VALUES (?,?,?,?,?)",
      JSON.stringify(backing),
      event.runtimeId,
      event.reason,
      event.code ?? null,
      event.exitedAt,
    );
  }

  exit(backing: HostedBacking): OnBoxVmExitEvent | null {
    this.ensure();
    const row = this.sql
      .exec(
        "SELECT runtime_id,reason,code,exited_at FROM hub_computer_runtime_exit WHERE backing=?",
        JSON.stringify(backing),
      )
      .toArray()[0];
    if (row === undefined) return null;
    const event = {
      runtimeId: row.runtime_id,
      reason: row.reason,
      exitedAt: row.exited_at,
    };
    if (row.code !== null)
      return onBoxVmExitEventSchema.parse({ ...event, code: row.code });
    return onBoxVmExitEventSchema.parse(event);
  }

  touchActivity(backing: HostedBacking, at: number): void {
    this.ensure();
    const encodedBacking = JSON.stringify(backing);
    this.sql.exec(
      "UPDATE hub_computer_runtime_activity SET last_activity_at=MAX(last_activity_at, ?) WHERE runtime_id IN (SELECT runtime_id FROM hub_computer_runtime_usage WHERE backing=? AND ended=0)",
      at,
      encodedBacking,
    );
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_activity (runtime_id, last_activity_at) SELECT runtime_id, ? FROM hub_computer_runtime_usage WHERE backing=? AND ended=0",
      at,
      encodedBacking,
    );
  }

  /** When an open runtime started, or null when it is not open. */
  startedAt(runtimeId: string): number | null {
    this.ensure();
    const row = this.sql
      .exec(
        "SELECT started_at FROM hub_computer_runtime_usage WHERE runtime_id=? AND ended=0",
        runtimeId,
      )
      .toArray()[0];
    return row === undefined
      ? null
      : z.number().int().nonnegative().parse(row.started_at);
  }

  /** The last time a runtime is billed for having been seen running. */
  observedAt(runtimeId: string): number | null {
    this.ensure();
    const row = this.sql
      .exec(
        "SELECT observed_at FROM hub_computer_runtime_usage WHERE runtime_id=?",
        runtimeId,
      )
      .toArray()[0];
    return row === undefined ? null : z.number().int().parse(row.observed_at);
  }

  /** The last recorded activity of an open runtime; a missing record starts now. */
  lastActivity(runtimeId: string, now: number): number | null {
    this.ensure();
    this.sql.exec(
      "INSERT OR IGNORE INTO hub_computer_runtime_activity (runtime_id, last_activity_at) SELECT runtime_id, ? FROM hub_computer_runtime_usage WHERE runtime_id=? AND ended=0",
      now,
      runtimeId,
    );
    const row = this.sql
      .exec(
        "SELECT last_activity_at FROM hub_computer_runtime_activity WHERE runtime_id=?",
        runtimeId,
      )
      .toArray()[0];
    return row === undefined
      ? null
      : z.number().int().nonnegative().parse(row.last_activity_at);
  }

  hasOpen(backing: HostedBacking): boolean {
    this.ensure();
    return (
      this.sql
        .exec(
          "SELECT runtime_id FROM hub_computer_runtime_usage WHERE ended=0 AND backing=? LIMIT 1",
          JSON.stringify(backing),
        )
        .toArray().length > 0
    );
  }

  hasAnyOpen(): boolean {
    return (
      this.sql
        .exec(
          "SELECT runtime_id FROM hub_computer_runtime_usage WHERE ended=0 LIMIT 1",
        )
        .toArray().length > 0
    );
  }

  open(): { runtimeId: string; backing: HostedBacking }[] {
    return this.runtimes(
      "SELECT runtime_id, backing FROM hub_computer_runtime_usage WHERE ended = 0 ORDER BY started_at DESC",
    );
  }

  /** Runtimes an erasure stopped billing without seeing them end. */
  unconfirmed(): { runtimeId: string; backing: HostedBacking }[] {
    return this.runtimes(
      "SELECT runtime_id, backing FROM hub_computer_runtime_unconfirmed",
    );
  }

  /** It ended, or we have said that it was left behind. */
  forgetUnconfirmed(runtimeId: string): void {
    this.sql.exec(
      "DELETE FROM hub_computer_runtime_unconfirmed WHERE runtime_id=?",
      runtimeId,
    );
  }

  private runtimes(
    query: string,
  ): { runtimeId: string; backing: HostedBacking }[] {
    return this.sql
      .exec(query)
      .toArray()
      .map((row) => ({
        runtimeId: z.string().parse(row.runtime_id),
        backing: hostedBackingSchema.parse(
          JSON.parse(z.string().parse(row.backing)),
        ),
      }));
  }

  /**
   * Record a runtime observation. `at` is the end of an ended runtime, or the
   * billed-through time of a running one; checkpoints never move backward.
   */
  observe(runtimeId: string, observed: { running: boolean; at: number }): void {
    if (!observed.running) {
      this.sql.exec(
        "UPDATE hub_computer_runtime_usage SET observed_at = MAX(observed_at, ?), ended = 1 WHERE runtime_id = ?",
        observed.at,
        runtimeId,
      );
      return;
    }
    // Seen running after a planned stop that was cut off: it did not stop.
    this.plannedStopWithdrawn(runtimeId);
    this.sql.exec(
      "UPDATE hub_computer_runtime_usage SET observed_at = ? WHERE runtime_id = ? AND ended = 0 AND observed_at < ? AND observed_at <= ?",
      observed.at,
      runtimeId,
      observed.at,
      Date.now() - this.checkpointMs,
    );
  }

  pending(): ComputerUsageInterval[] {
    return this.sql
      .exec(
        "SELECT runtime_id, backing, size, started_at, observed_at, ended FROM hub_computer_runtime_usage WHERE observed_at > delivered_at OR ended = 1 LIMIT 64",
      )
      .toArray()
      .map((row) => ({
        runtimeId: z.string().parse(row.runtime_id),
        backing: hostedBackingSchema.parse(
          JSON.parse(z.string().parse(row.backing)),
        ),
        size: computerSizeSchema.parse(row.size),
        startedAt: z.number().parse(row.started_at),
        observedAt: z.number().parse(row.observed_at),
        ended: row.ended === 1,
      }));
  }

  /** Read delivery facts without changing the retained checkpoint or acknowledgment. */
  pendingFacts(
    computerId: string,
    provenance: ComputerProvenance,
  ): Extract<ComputerFact, { kind: "interval" }>[] {
    return this.pending().map((interval) => ({
      kind: "interval",
      computerId,
      provenance,
      ...interval,
    }));
  }

  acknowledge(intervals: readonly ComputerUsageInterval[]): void {
    for (const interval of intervals)
      this.sql.exec(
        "UPDATE hub_computer_runtime_usage SET delivered_at = ? WHERE runtime_id = ?",
        interval.observedAt,
        interval.runtimeId,
      );
    // Ended and delivered intervals live on in the host's settlement ledger only.
    for (const interval of intervals)
      if (interval.ended)
        this.sql.exec(
          "DELETE FROM hub_computer_runtime_usage WHERE runtime_id = ? AND ended = 1 AND delivered_at >= observed_at",
          interval.runtimeId,
        );
    for (const interval of intervals)
      if (interval.ended) {
        this.sql.exec(
          "DELETE FROM hub_computer_runtime_activity WHERE runtime_id=? AND NOT EXISTS (SELECT 1 FROM hub_computer_runtime_usage WHERE runtime_id=?)",
          interval.runtimeId,
          interval.runtimeId,
        );
        this.sql.exec(
          "DELETE FROM hub_computer_slot_tokens WHERE owner='runtime:'||? AND NOT EXISTS (SELECT 1 FROM hub_computer_runtime_usage WHERE runtime_id=?)",
          interval.runtimeId,
          interval.runtimeId,
        );
        this.sql.exec(
          "DELETE FROM hub_computer_runtime_restart WHERE runtime_id=? AND NOT EXISTS (SELECT 1 FROM hub_computer_runtime_usage WHERE runtime_id=?)",
          interval.runtimeId,
          interval.runtimeId,
        );
      }
  }
}

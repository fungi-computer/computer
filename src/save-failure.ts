import type { HostedBacking } from "./computer-backends.js";
import { attachedBackendId } from "./computer-backends.js";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import { z } from "zod";
import { ComputerFilesNotStoredError } from "./unsaved-files.js";
import { WorkspaceSaveTimedOutError } from "./workspace-save-deadline.js";

/**
 * Why a save keeps failing: the Computer could not store the files itself, there
 * was more to copy than one save has time for, or the copy failed on the way.
 */
const saveFailureCause = z.enum(["disk", "slow", "copy"]);
export type SaveFailureCause = z.output<typeof saveFailureCause>;

/** A Computer that could not save for this long is told to us. */
const stuckAfterMs = 60 * 60_000;
/** And again only this long after, while it lasts. */
const tellAgainMs = 24 * 60 * 60_000;
/** A failure older than this says nothing about now: nobody tried since. */
const triedLatelyMs = 15 * 60_000;

const failureRow = z.object({
  since: z.number().int(),
  tried_at: z.number().int(),
  cause: saveFailureCause,
  told_at: z.number().int().nullable(),
  ends_at: z.number().int().nullable(),
});

function causeOf(cause: unknown): SaveFailureCause {
  if (cause instanceof ComputerFilesNotStoredError) return "disk";
  if (cause instanceof WorkspaceSaveTimedOutError) return "slow";
  return "copy";
}

const whatHelps = {
  disk: "This Computer could not store some of them; its disk may be full. Delete files you don't need there, or copy out what you need.",
  slow: "There was more to save than fits in the time one save has. Delete files you don't need there, or copy out what you need.",
  copy: "Fungi could not copy them off this Computer. It keeps trying; copy out what you can't wait for.",
} satisfies Record<SaveFailureCause, string>;

/** One running Computer's saves, from the first that failed until one works. */
export class SaveFailures {
  constructor(private readonly storage: WatchdogSqliteOwner) {}

  private table() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_save_failures (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, since INTEGER NOT NULL, tried_at INTEGER NOT NULL, cause TEXT NOT NULL, told_at INTEGER, ends_at INTEGER) STRICT",
    );
    return this.storage.sql;
  }

  private read(backendId: string, runtimeId: string) {
    const row = this.table()
      .exec(
        "SELECT since,tried_at,cause,told_at,ends_at FROM computer_save_failures WHERE backing=? AND runtime_id=?",
        backendId,
        runtimeId,
      )
      .toArray()[0];
    return row === undefined ? null : failureRow.parse(row);
  }

  /** A save failed. The first failure's time stays until a save works. */
  failed(backing: HostedBacking, runtimeId: string, cause: unknown): void {
    const now = Date.now();
    this.table().exec(
      `INSERT INTO computer_save_failures (backing,runtime_id,since,tried_at,cause) VALUES (?,?,?,?,?)
       ON CONFLICT(backing) DO UPDATE SET
         since=CASE WHEN runtime_id=excluded.runtime_id THEN since ELSE excluded.since END,
         told_at=CASE WHEN runtime_id=excluded.runtime_id THEN told_at END,
         ends_at=CASE WHEN runtime_id=excluded.runtime_id THEN ends_at END,
         runtime_id=excluded.runtime_id,tried_at=excluded.tried_at,cause=excluded.cause`,
      attachedBackendId(backing),
      runtimeId,
      now,
      now,
      causeOf(cause),
    );
  }

  /** A save worked, so nothing is stuck. */
  worked(backing: HostedBacking): void {
    this.table().exec(
      "DELETE FROM computer_save_failures WHERE backing=?",
      attachedBackendId(backing),
    );
  }

  /** When this Computer ends even if no save works; null while its Team has credit. */
  endsAt(backing: HostedBacking, runtimeId: string, at: number | null): void {
    this.table().exec(
      "UPDATE computer_save_failures SET ends_at=? WHERE backing=? AND runtime_id=? AND ends_at IS NOT ?",
      at,
      attachedBackendId(backing),
      runtimeId,
      at,
    );
  }

  /**
   * A Computer that could not save for an hour, once a day while that lasts.
   * Reading it marks it as told.
   */
  takeStuck(
    backing: HostedBacking,
    runtimeId: string,
  ): Readonly<{ cause: SaveFailureCause; since: number }> | null {
    const now = Date.now();
    const id = attachedBackendId(backing);
    const row = this.read(id, runtimeId);
    if (
      row === null ||
      now - row.since < stuckAfterMs ||
      now - row.tried_at > triedLatelyMs ||
      (row.told_at !== null && now - row.told_at < tellAgainMs)
    )
      return null;
    this.table().exec(
      "UPDATE computer_save_failures SET told_at=? WHERE backing=?",
      now,
      id,
    );
    return { cause: row.cause, since: row.since };
  }

  /** What the person reads on the running Computer. */
  notice(
    backendId: string,
    runtimeId: string,
    lastSavedAt: number | null,
  ): string | null {
    const row = this.read(backendId, runtimeId);
    if (row === null) return null;
    const time = (at: number) => new Date(at).toUTCString();
    const ends =
      row.ends_at === null
        ? ""
        : ` Your Team has no credit, or this Computer's use could not be charged: it ends on ${time(row.ends_at)}, and files not saved by then are lost.`;
    return `${lastSavedAt === null ? "Its files have not been saved yet." : `Its files have not been saved since ${time(lastSavedAt)}.`} ${whatHelps[row.cause]}${ends}`;
  }
}

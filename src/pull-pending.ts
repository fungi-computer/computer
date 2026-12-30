import type {
  SyncRetryIntent,
  SyncRetryScheduler,
  WorkspaceRetryPendingSyncResult,
} from "@fungi.computer/cloudflare-computer";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import { z } from "zod";

const row = z.object({
  backend: z.string(),
  runtime_id: z.string().nullable(),
  attempt: z.number().int(),
  not_before: z.number(),
  failed: z.string().nullable(),
  restarted: z.union([z.literal(0), z.literal(1)]),
});

/** The longest cause a person is shown; a notice also has other things to say. */
const longestCause = 200;
const replaced = "the Computer was replaced before the copy could be retried";

/**
 * The copies of a command's files that have not reached the Workspace, in the
 * Computer's own storage, so a restart of its owner forgets neither a retry
 * that is due nor a failure its person has not been told.
 */
export class PendingPulls {
  constructor(private readonly storage: WatchdogSqliteOwner) {}

  private sql() {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS computer_pull_pending (backend TEXT PRIMARY KEY, runtime_id TEXT, attempt INTEGER NOT NULL, not_before INTEGER NOT NULL, failed TEXT, restarted INTEGER NOT NULL DEFAULT 0 CHECK (restarted IN (0,1))) STRICT",
    );
    return this.storage.sql;
  }

  private rows() {
    return this.sql()
      .exec("SELECT * FROM computer_pull_pending")
      .toArray()
      .map((value) => row.parse(value));
  }

  private find(backend: string) {
    return this.rows().find((candidate) => candidate.backend === backend);
  }

  /**
   * The copies still to be retried. Reads only: an alarm that fires on an
   * erased Computer must not put a table back into its emptied storage.
   */
  due(): readonly Readonly<{ backend: string; notBefore: number }>[] {
    const stored = this.storage.sql
      .exec("SELECT 1 FROM sqlite_master WHERE name='computer_pull_pending'")
      .toArray();
    if (stored.length === 0) return [];
    return this.rows()
      .filter(({ failed }) => failed === null)
      .map(({ backend, not_before }) => ({ backend, notBefore: not_before }));
  }

  intent(backend: string): SyncRetryIntent | undefined {
    const found = this.find(backend);
    if (found?.failed !== null) return undefined;
    const intent: SyncRetryIntent = {
      backend,
      attempt: found.attempt,
      notBefore: found.not_before,
    };
    if (found.runtime_id !== null) intent.runtimeId = found.runtime_id;
    return intent;
  }

  save(intent: SyncRetryIntent): void {
    this.sql().exec(
      "INSERT OR REPLACE INTO computer_pull_pending (backend,runtime_id,attempt,not_before) VALUES (?,?,?,?)",
      intent.backend,
      intent.runtimeId ?? null,
      intent.attempt,
      intent.notBefore,
    );
  }

  drop(backend: string): void {
    this.sql().exec(
      "DELETE FROM computer_pull_pending WHERE backend=?",
      backend,
    );
  }

  /** No retry is left: keep why, for the person. */
  fail(backend: string, cause: string): void {
    this.sql().exec(
      "UPDATE computer_pull_pending SET failed=? WHERE backend=?",
      cause.replace(/\p{C}+/gu, " ").slice(0, longestCause),
      backend,
    );
  }

  /** This runtime's files did reach the Workspace, by whichever sync. */
  copied(backend: string, runtimeId: string): void {
    this.sql().exec(
      "DELETE FROM computer_pull_pending WHERE backend=? AND (runtime_id IS NULL OR runtime_id=?)",
      backend,
      runtimeId,
    );
  }

  /**
   * Another runtime started, so a copy still pending can no longer happen. A
   * failure is told while one runtime runs after it, then forgotten.
   */
  runtimeStarted(backend: string, runtimeId: string): void {
    const found = this.find(backend);
    if (found === undefined || found.runtime_id === runtimeId) return;
    if (found.restarted === 1) {
      this.drop(backend);
      return;
    }
    if (found.failed === null) this.fail(backend, replaced);
    this.sql().exec(
      "UPDATE computer_pull_pending SET restarted=1 WHERE backend=?",
      backend,
    );
  }

  /**
   * A command's files have not reached the Workspace and no runtime has started
   * since, so the saved files may be older than what the command wrote.
   */
  notCopied(backend: string): boolean {
    return this.find(backend)?.restarted === 0;
  }

  /** The sentence for the Computer's owner once a copy has finally failed. */
  notice(backend: string): string | null {
    const failed = this.find(backend)?.failed ?? null;
    return failed === null
      ? null
      : `Files your last command wrote were not copied back to the Workspace: ${failed}.`;
  }
}

/** How soon to look again when the runtime could not even be asked. */
const unansweredMs = 30_000;

/**
 * The delegate for `@fungi.computer/cloudflare-computer`'s `retryScheduler`:
 * the library records a failed post-command pull and computes its backoff, and
 * its host owns storage and the wake-up. The note is stored and the wake is the
 * object's own alarm, so both outlive the object.
 */
export class PullPendingTracker {
  readonly #pending: PendingPulls;

  constructor(
    storage: WatchdogSqliteOwner,
    /** Arm the shared native alarm for `due`; an earlier wake stays. */
    private readonly wake: (due: number) => Promise<void>,
  ) {
    this.#pending = new PendingPulls(storage);
  }

  readonly scheduler: SyncRetryScheduler = {
    get: (backend) => Promise.resolve(this.#pending.intent(backend)),
    schedule: async (intent) => {
      this.#pending.save(intent);
      await this.wake(intent.notBefore);
    },
    clear: (backend) => {
      this.#pending.drop(backend);
      return Promise.resolve();
    },
  };

  /**
   * One alarm's turn. `retry` answers null when the runtime is not running: a
   * retry must never boot one, and its next start says what became of the files.
   */
  async runDue(
    retry: (backend: string) => Promise<WorkspaceRetryPendingSyncResult | null>,
  ): Promise<void> {
    for (const { backend, notBefore } of this.#pending.due()) {
      // Another owner of the alarm woke the object early.
      if (notBefore > Date.now()) await this.wake(notBefore);
      else await this.#run(backend, retry);
    }
  }

  async #run(
    backend: string,
    retry: (backend: string) => Promise<WorkspaceRetryPendingSyncResult | null>,
  ): Promise<void> {
    try {
      const result = await retry(backend);
      if (result?.status === "exhausted")
        this.#pending.fail(backend, result.error);
      else if (result?.status === "lost") {
        // The library cleared its intent; keep a row to say what happened.
        this.#pending.save({
          backend,
          runtimeId: result.runtimeId,
          attempt: 0,
          notBefore: 0,
        });
        this.#pending.fail(backend, replaced);
      }
    } catch (cause) {
      console.error("Computer Workspace pull retry failed", cause);
      await this.wake(Date.now() + unansweredMs);
    }
  }
}

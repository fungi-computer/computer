/** SQL owned here; execution order and conditions stay with the caller. */
export const pullPendingSchema = {
  createComputerPullPending:
    "CREATE TABLE IF NOT EXISTS computer_pull_pending (backend TEXT PRIMARY KEY, runtime_id TEXT, attempt INTEGER NOT NULL, not_before INTEGER NOT NULL, failed TEXT, restarted INTEGER NOT NULL DEFAULT 0 CHECK (restarted IN (0,1))) STRICT",
};

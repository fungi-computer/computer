/** SQL owned here; execution order and conditions stay with the caller. */
export const runtimeRecoverySchema = {
  createComputerRuntimeRecovery:
    "CREATE TABLE IF NOT EXISTS computer_runtime_recovery (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, safe_stop INTEGER NOT NULL CHECK (safe_stop IN (0,1)), reason TEXT, saved_runtime_id TEXT, stop_reason TEXT) STRICT",
  createComputerRuntimeSaves:
    "CREATE TABLE IF NOT EXISTS computer_runtime_saves (backing TEXT PRIMARY KEY, saved_at INTEGER, restart_refused TEXT) STRICT",
  createComputerUnsavedFiles:
    "CREATE TABLE IF NOT EXISTS computer_unsaved_files (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, files TEXT NOT NULL, rest_saved INTEGER NOT NULL DEFAULT 0 CHECK (rest_saved IN (0,1))) STRICT",
  createComputerUnplacedFiles:
    "CREATE TABLE IF NOT EXISTS computer_unplaced_files (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, files TEXT NOT NULL) STRICT",
  createComputerLossRefusals:
    "CREATE TABLE IF NOT EXISTS computer_loss_refusals (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, confirmation TEXT NOT NULL, repeated INTEGER NOT NULL CHECK (repeated IN (0,1))) STRICT",
  createComputerTrustEnding:
    "CREATE TABLE IF NOT EXISTS computer_trust_ending (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, ends_at INTEGER NOT NULL) STRICT",
  createComputerUnansweredStops:
    "CREATE TABLE IF NOT EXISTS computer_unanswered_stops (backing TEXT PRIMARY KEY, runtime_id TEXT NOT NULL) STRICT",
};

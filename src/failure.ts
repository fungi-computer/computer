import type { ComputerUnsavedFiles } from "@fungi.computer/agar/computer-contracts";
import * as Redacted from "effect/Redacted";

/** Whose Computer a line is about, and the machine its host knows it by. */
export type ComputerLogIds = Readonly<{
  computerId: string | null;
  vmId: string;
}>;

/** Report a Computer catch without printing exception or request data. */
export function reportCatchFailure(
  operation: string,
  cause: unknown,
  whose?: ComputerLogIds,
): void {
  console.error(
    JSON.stringify({
      source: "computer",
      operation,
      ...whose,
      failureKind: cause instanceof Error ? "Error" : "NonErrorThrown",
      ...(cause instanceof Error && { errorName: cause.name }),
    }),
    Redacted.make(cause),
  );
}

/** A long restore says where it is this often. */
const restoreLineEveryMs = 30_000;

/**
 * How filling a Computer from its saved files goes: ids, sizes and durations,
 * never a path, a name or content.
 */
export class RestoreLog {
  readonly #written = new Map<string, number>();

  constructor(private readonly whose: () => ComputerLogIds) {}

  restored({
    backend,
    phase,
    doneBytes,
    totalBytes,
    elapsedMs,
  }: Readonly<{
    backend: string;
    phase: "started" | "progress" | "finished" | "failed" | "stalled";
    doneBytes: number;
    totalBytes: number;
    elapsedMs: number;
  }>): void {
    if (
      phase === "progress" &&
      elapsedMs - (this.#written.get(backend) ?? 0) < restoreLineEveryMs
    )
      return;
    this.#written.set(backend, phase === "progress" ? elapsedMs : 0);
    const failed = phase === "failed" || phase === "stalled";
    console[failed ? "error" : "log"](
      JSON.stringify({
        event: `computer_restore_${phase}`,
        level: failed ? "error" : "info",
        ...this.whose(),
        doneBytes,
        totalBytes,
        elapsedMs,
      }),
    );
  }
}

/**
 * What a pull left unsaved, so that a loss can be traced to its Computer: ids
 * and counts, never a file's name. Every pull reports the whole list again, so
 * it is written when it changes; the last line before a stop is what was lost.
 */
export class UnsavedFilesLog {
  readonly #seen = new Map<string, string>();

  constructor(private readonly whose: () => ComputerLogIds) {}

  left(
    backendId: string,
    runtimeId: string,
    files: ComputerUnsavedFiles | null,
  ): void {
    if (files === null) {
      this.#seen.delete(backendId);
      return;
    }
    const { total, failed = 0 } = files;
    const seen = `${runtimeId}:${String(total)}:${String(failed)}`;
    if (this.#seen.get(backendId) === seen) return;
    this.#seen.set(backendId, seen);
    console.error(
      JSON.stringify({
        event: "computer_files_unsaved",
        level: "error",
        ...this.whose(),
        runtimeId,
        total,
        failed,
      }),
    );
  }
}

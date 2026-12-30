const workspaceSaveStallMs = 30_000;

/** A failed checkpoint must never keep Restart or its reconnect admission open. */
export class WorkspaceSaveTimedOutError extends Error {
  constructor() {
    super("saving files made no progress for 30s");
    this.name = "WorkspaceSaveTimedOutError";
  }
}

/**
 * A save may take as long as it keeps moving: it is abandoned once 30s pass
 * with nothing moved, by it or by the sync it stands behind. `progressedAt` is
 * when that last happened, and `deadlineAt` when the save ends if nothing more
 * moves.
 */
export async function withWorkspaceSaveDeadline<T>(
  progressedAt: () => number,
  save: (signal: AbortSignal, deadlineAt: () => number) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const startedAt = Date.now();
  const deadlineAt = () =>
    Math.max(startedAt, progressedAt()) + workspaceSaveStallMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    // The timer alone judges a save nothing moved; only movement since it was
    // armed buys more time.
    let seen = startedAt;
    const check = () => {
      const moved = progressedAt();
      const left = moved > seen ? deadlineAt() - Date.now() : 0;
      if (left > 0) {
        seen = moved;
        timer = setTimeout(check, left);
        return;
      }
      const error = new WorkspaceSaveTimedOutError();
      controller.abort(error);
      reject(error);
    };
    timer = setTimeout(check, workspaceSaveStallMs);
  });
  try {
    const saved = await Promise.race([
      save(controller.signal, deadlineAt),
      expired,
    ]);
    if (Date.now() >= deadlineAt()) {
      const error = new WorkspaceSaveTimedOutError();
      controller.abort(error);
      throw error;
    }
    return saved;
  } finally {
    clearTimeout(timer);
  }
}

const workspaceSaveTimeoutMs = 30_000;

/** A failed checkpoint must never keep Restart or its reconnect admission open. */
export class WorkspaceSaveTimedOutError extends Error {
  constructor() {
    super("saving files timed out after 30s");
    this.name = "WorkspaceSaveTimedOutError";
  }
}

export async function withWorkspaceSaveDeadline<T>(
  save: (signal: AbortSignal, deadlineAt: number) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const deadlineAt = Date.now() + workspaceSaveTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new WorkspaceSaveTimedOutError();
      controller.abort(error);
      reject(error);
    }, workspaceSaveTimeoutMs);
  });
  try {
    const saved = await Promise.race([
      save(controller.signal, deadlineAt),
      expired,
    ]);
    if (Date.now() >= deadlineAt) {
      const error = new WorkspaceSaveTimedOutError();
      controller.abort(error);
      throw error;
    }
    return saved;
  } finally {
    clearTimeout(timer);
  }
}

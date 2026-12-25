/** How long a folder edit may wait for its save. */
const saveEveryMs = 5_000;
const longestWaitMs = 60_000;

/**
 * Saves an attached machine's folder while its connection lives: at once, then
 * every few seconds, because nothing tells the Computer that a file changed
 * there. A failed save is tried again, less often each time.
 */
export class LocalFolderSaves {
  readonly #problems = new Map<string, string>();

  constructor(
    private readonly save: (id: string) => Promise<void>,
    private readonly waitUntil: (work: Promise<void>) => void,
  ) {}

  /** Why the last save of this machine's folder failed, until one works. */
  problem(id: string): string | undefined {
    return this.#problems.get(id);
  }

  /** `connected` answers whether the connection that started this is still the one. */
  start(id: string, connected: () => boolean, failures = 0): void {
    if (!connected()) {
      this.#problems.delete(id);
      return;
    }
    this.waitUntil(
      this.save(id).then(
        () => {
          this.#problems.delete(id);
          this.again(id, connected, 0);
        },
        (cause: unknown) => {
          console.error("Could not save an attached folder", cause);
          this.#problems.set(id, reasonOf(cause));
          this.again(id, connected, failures + 1);
        },
      ),
    );
  }

  private again(id: string, connected: () => boolean, failures: number): void {
    setTimeout(
      () => {
        this.start(id, connected, failures);
      },
      Math.min(longestWaitMs, saveEveryMs * 2 ** failures),
    );
  }
}

/** The first cause that says something, as one short line for a page. */
function reasonOf(cause: unknown): string {
  let current = cause;
  while (current instanceof LocalFolderSaveError) current = current.cause;
  const text = current instanceof Error ? current.message : String(current);
  const line = text.replace(/\p{C}+/gu, " ").trim();
  return line === "" ? "The save failed without a reason." : line.slice(0, 300);
}

/** Names the machine for the log; its cause is the reason. */
export class LocalFolderSaveError extends Error {
  constructor(id: string, cause: unknown) {
    super(`Local Computer backend ${id} catch-up failed`, { cause });
    this.name = "LocalFolderSaveError";
  }
}

/** How long a folder edit may wait for its save. */
const saveEveryMs = 5_000;
const longestWaitMs = 60_000;

/**
 * Saves an attached machine's folder while its connection lives: at once, then
 * every few seconds, because nothing tells the Computer that a file changed
 * there. A failed save is tried again, less often each time.
 */
export class LocalFolderSaves {
  constructor(
    private readonly save: (id: string) => Promise<void>,
    private readonly waitUntil: (work: Promise<void>) => void,
  ) {}

  /** `connected` answers whether the connection that started this is still the one. */
  start(id: string, connected: () => boolean, failures = 0): void {
    if (!connected()) return;
    this.waitUntil(
      this.save(id).then(
        () => {
          this.again(id, connected, 0);
        },
        (cause: unknown) => {
          console.error("Could not save an attached folder", cause);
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

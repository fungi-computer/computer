/**
 * A rebuilt Computer has forgotten which runtime its container runs; the usage
 * ledger still knows. A save for a running platform container learns it here,
 * and never overwrites one already known.
 */
export function rememberRuntimeId(
  runtimeIds: Map<string, string>,
  id: string,
  backing: Readonly<{ kind: string }>,
  runtimeId: string | undefined,
): void {
  if (
    backing.kind === "platform-container" &&
    runtimeId !== undefined &&
    !runtimeIds.has(id)
  )
    runtimeIds.set(id, runtimeId);
}

/** Socket-local saves: trailing quiet traffic, bounded typing latency, and detach. */
export class TerminalSync {
  #attached = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #dirtyAt: number | undefined;
  #trafficAt = 0;
  #savedAt: number | undefined;
  #safetyAt = 0;
  #saving: Promise<void> | undefined;
  #saveAfterCurrent = false;

  constructor(
    private readonly save: () => Promise<void>,
    private readonly waitUntil: (work: Promise<void>) => void,
  ) {}

  attach() {
    this.#attached++;
    if (this.#attached === 1) {
      this.#safetyAt = Date.now() + 60_000;
      this.schedule();
    }
    let detached = false;
    return {
      traffic: () => {
        if (detached) return;
        this.#trafficAt = Date.now();
        this.#dirtyAt ??= this.#trafficAt;
        this.schedule();
      },
      detach: () => {
        if (detached) return;
        detached = true;
        this.#attached--;
        if (this.#attached === 0) this.flush();
      },
    };
  }

  private clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  private schedule(): void {
    this.clearTimer();
    if (this.#attached === 0 || this.#saving !== undefined) return;
    const due =
      this.#dirtyAt === undefined
        ? this.#safetyAt
        : Math.max(
            (this.#savedAt ?? -3_000) + 3_000,
            Math.min(this.#trafficAt + 2_000, this.#dirtyAt + 3_000),
          );
    this.#timer = setTimeout(
      () => {
        this.flush();
      },
      Math.max(0, due - Date.now()),
    );
  }

  private flush(): void {
    this.clearTimer();
    if (this.#saving !== undefined) {
      // A close after the current pull started needs one final, fresh pull.
      this.#saveAfterCurrent = true;
      return;
    }
    this.#dirtyAt = undefined;
    this.#savedAt = Date.now();
    this.#safetyAt = this.#savedAt + 60_000;
    const work = this.save()
      .catch((cause: unknown) => {
        console.error("Computer terminal Workspace save failed", cause);
      })
      .finally(() => {
        this.#saving = undefined;
        if (this.#saveAfterCurrent) {
          this.#saveAfterCurrent = false;
          this.flush();
        } else this.schedule();
      });
    this.#saving = work;
    this.waitUntil(work);
  }
}

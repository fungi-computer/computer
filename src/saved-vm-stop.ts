import type { HostedBacking } from "./computer-backends.js";
import { readNamedVmState, type OnBoxVmContainerHost } from "./on-box-vm.js";
import type { RuntimeRecovery } from "./runtime-recovery.js";

/** vmd's own exit words for a stop fenced to one runtime (`discard`). */
const fencedStopReason = "owner restart";

/** A host acknowledgement is not proof that the confirmed runtime ended. */
export class ComputerRestartNotEndedError extends Error {
  readonly code = "computer_unresponsive";
  override readonly name = "ComputerRestartNotEndedError";

  constructor(readonly runtimeId: string) {
    super("Restart did not end the old Computer. It has not been replaced.");
  }
}

/**
 * Save a guest that cannot pause its writes. The second, short save takes what
 * the guest wrote during the first; only a write made during the second save's
 * own length can be missed. `check` runs after each save and may refuse.
 */
export async function saveTwice(
  save: () => Promise<void>,
  check: () => void,
): Promise<void> {
  for (let pass = 0; pass < 2; pass++) {
    await save();
    check();
  }
}

/**
 * End exactly one VM, and record what became of its files. The outcome is
 * durable before the host is asked, so an object that dies between the two
 * still tells the owner the truth; a VM that turns out to be running takes it
 * back. False means the host refused: that runtime is already ending or gone,
 * by another hand.
 */
export async function stopRecordedVm(
  options: Readonly<{
    host: Pick<OnBoxVmContainerHost, "state" | "discardForRestart">;
    recovery: RuntimeRecovery;
    transaction: (change: () => void) => void;
    backing: HostedBacking;
    runtimeId: string;
    outcome: "saved" | "never-healthy" | "unsaved-by-choice";
    /** Recorded with the outcome, and taken back with it. */
    record?: Readonly<{ stopping: () => void; kept: () => void }>;
    /** Runs last before the request leaves; it may refuse by throwing. */
    beforeStop: () => void;
  }>,
): Promise<boolean> {
  const { host, recovery, backing, runtimeId, record } = options;
  const keep = () => {
    options.transaction(() => {
      record?.kept();
      recovery.recordStop(backing, runtimeId, "save-failed", fencedStopReason);
    });
  };
  options.transaction(() => {
    record?.stopping();
    recovery.recordStop(backing, runtimeId, options.outcome, fencedStopReason);
  });
  const request = { sent: false };
  let stopped: boolean;
  try {
    stopped = await host.discardForRestart(
      runtimeId,
      () => {
        options.beforeStop();
        request.sent = true;
      },
      options.outcome === "never-healthy",
    );
  } catch (cause) {
    // The host may have stopped it and lost the answer: ask what is there.
    if (request.sent) {
      let current: Awaited<ReturnType<typeof host.state>>;
      try {
        current = await readNamedVmState((signal) => host.state(signal));
      } catch (unreadable) {
        // Neither answer came: the record stands until the VM is seen running.
        recovery.stopUnanswered(backing);
        throw unreadable;
      }
      if (
        !current.running ||
        (current.runtimeId !== null && current.runtimeId !== runtimeId)
      )
        return true;
    }
    keep();
    throw cause;
  }
  if (stopped) {
    let current: Awaited<ReturnType<typeof host.state>>;
    try {
      current = await readNamedVmState((signal) => host.state(signal));
    } catch (cause) {
      recovery.stopUnanswered(backing);
      throw cause;
    }
    if (
      !current.running ||
      (current.runtimeId !== null && current.runtimeId !== runtimeId)
    )
      return true;
    keep();
    throw new ComputerRestartNotEndedError(runtimeId);
  }
  keep();
  return false;
}

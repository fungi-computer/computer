import { z } from "zod";

export { computerContainerSleepAfterMs } from "@fungi.computer/agar/computer-contracts";
/**
 * The platform's own inactivity kill, a backstop well above the idle window: it
 * saves nothing and cannot see what the Hub counts, so the Hub's save-then-stop
 * must always come first.
 */
export const computerPlatformBackstopMs = 60 * 60 * 1_000;
/**
 * A kept-awake container's platform backstop. It never ends a Computer the Hub
 * watches: it counts only while the Durable Object is not running, and every
 * watch wakes that object, which sets it again.
 */
export const computerKeepAwakeTimeoutMs = 24 * 60 * 60 * 1_000;

/**
 * A Computer idle this long may be put to sleep for a paying Team's start on a
 * full server. Idle means no call or command running and no activity; Keep
 * awake and an open terminal or SSH session do not count. Two minutes covers
 * the pause between an Agent's commands, and still serves the waiting Team on
 * its next two-minute retry. Typing is not activity, so a person at a terminal
 * can be cut off.
 */
export const computerGivesWayAfterIdleMs = 2 * 60_000;

const hostedComputersSchema = z
  .enum(["enabled", "paused"])
  .default("enabled")
  .catch("paused");

/**
 * Paused: no Computer starts. One that already runs stays reachable, so it can
 * always be read, saved and stopped.
 */
export function hostedComputerContainersPaused(
  hostedComputers: string | undefined,
): boolean {
  return hostedComputersSchema.parse(hostedComputers) === "paused";
}

export class ComputerContainersPausedError extends Error {
  constructor() {
    super("Computers are paused for maintenance. Try again in a few minutes.");
    this.name = "ComputerContainersPausedError";
  }
}

/**
 * While paused, `start` answers for the runtime that runs. With none, an owner
 * whose line holds starts through the pause is `asked` as for any other start,
 * so its answer stays right when its own pause has just ended; without one the
 * start is refused.
 */
export async function reconnectWhilePaused<
  Runtime extends { runtimeId: string },
>(
  action: "start" | "restart",
  state: () => Promise<{ running: boolean; runtimeId: string | null }>,
  asked?: () => Promise<Runtime>,
): Promise<Runtime | { runtimeId: string }> {
  if (action === "restart") throw new ComputerContainersPausedError();
  const current = await state();
  if (current.running && current.runtimeId !== null)
    return { runtimeId: current.runtimeId };
  if (asked === undefined) throw new ComputerContainersPausedError();
  return await asked();
}

/** The platform inactivity timeout is a backstop; ComputerDO owns idle sleep. */
export async function configureComputerContainer(
  container: Pick<Container, "setInactivityTimeout"> | undefined,
  keepAwake: boolean,
): Promise<void> {
  if (container === undefined)
    throw new Error("Computer Durable Object is not container-enabled");
  await container.setInactivityTimeout(
    keepAwake ? computerKeepAwakeTimeoutMs : computerPlatformBackstopMs,
  );
}

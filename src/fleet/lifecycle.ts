import {
  RuntimeRecovery,
  unpaidEndReason,
  vmHostLostReason,
} from "../runtime-recovery.js";
import { SaveFailures } from "../save-failure.js";
import { saveTwice, stopRecordedVm } from "../saved-vm-stop.js";
import {
  computerUnsavedSentence,
  type ComputerUnsavedFiles,
  computerMadeRoomCloseCode,
  computerMadeRoomNotice,
  computerMadeRoomSessionLine,
} from "@fungi.computer/agar/computer-contracts";
import { requireAgreedLoss } from "../unsaved-files.js";
import {
  OnBoxVmHostUnregisteredError,
  type OnBoxVmExitEvent,
} from "../on-box-vm.js";
import * as Data from "effect/Data";
import {
  DurableWakes,
  type DurableWakeStorage,
} from "@fungi.computer/watchdog/cloudflare";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import type {
  ComputerDO as NativeComputerDO,
  OnBoxVmContainerHost,
} from "../index.js";
import {
  computerContainerSleepAfterMs,
  computerGivesWayAfterIdleMs,
} from "../container-policy.js";
import {
  attachedBackendId,
  type ContainerRuntimeStart,
  type HostedBacking,
  type AttachedBackend,
  type AttachedBackendView,
} from "../computer-backends.js";
import { z } from "zod";
import { ComputerRuntimeUsage } from "./runtime-usage.js";
import { checkComputerGrant } from "./admission.js";
import { computerKeepAwake } from "./keep-awake.js";
import type { ComputerGrant } from "./wire.js";

// Preserve the diagnostic in the recorded exit. Only this reason leaves the fleet.
export const poolFullReason =
  "this server ran low on space. Saved Workspace files are safe. Unsaved work was lost.";

const outOfMemoryReason =
  "this server ran out of memory. Saved Workspace files are safe. Unsaved work was lost.";

// A guest cannot pass its own RAM, so a kill at the VM's limit is always the
// server software around it.
const ownMemoryReason =
  "running it took more of our server's memory than we allow. That is a fault on our side. Saved Workspace files are safe; unsaved work was lost.";

/** An operator gave this Computer up so that its server could be updated. */
function endedUnsavedReason(lastSavedAt: number | null): string {
  const ended =
    "its server had to be updated and this Computer's files could not be saved.";
  return lastSavedAt === null
    ? `${ended} No save is recorded, so work since it started can be lost.`
    : `${ended} Changes since the last save, on ${new Date(lastSavedAt).toUTCString()}, were lost.`;
}

/** What the owner reads when this Computer ended without its Hub's saved stop. */
function hostEndReason(
  storage: WatchdogSqliteOwner,
  backing: HostedBacking,
  exit:
    | (Pick<OnBoxVmExitEvent, "code" | "reason"> &
        Readonly<{ runtimeId: string | null }>)
    | null,
): string | undefined {
  if (exit?.code === "scratch_pool_full") return poolFullReason;
  if (exit?.code === "host_out_of_memory") return outOfMemoryReason;
  if (exit?.code === "computer_out_of_memory") return ownMemoryReason;
  const recovery = new RuntimeRecovery(storage);
  if (exit?.code === "host_update_unsaved")
    return endedUnsavedReason(recovery.lastSavedAt(backing));
  return recovery.endedUnsaved(backing, exit);
}

/**
 * Whether the runtime that is gone ended without saving. Stricter than what the
 * Computer page tells its owner: an end nobody told of counts too.
 */
export function endedWithoutSave(
  storage: WatchdogSqliteOwner,
  backing: HostedBacking,
): boolean {
  if (new RuntimeRecovery(storage).noSafeStop(attachedBackendId(backing)))
    return true;
  // A saved stop can still be followed by an end that lost what came after.
  const exit = new ComputerRuntimeUsage(storage.sql, 0).exit(backing);
  return hostEndReason(storage, backing, exit) !== undefined;
}

/** Why Fungi ended a Computer whose files it had saved. */
export const plannedStopCauseSchema = z.enum([
  "made-room",
  "host-update",
  "runtime-limit",
  "usage-refused",
  // Stops nothing any more; a Computer it stopped before still reads it.
  "usage-unrecorded",
]);
export type PlannedStopCause = z.infer<typeof plannedStopCauseSchema>;

const filesSaved = (except: ComputerUnsavedFiles | null) =>
  except === null
    ? "Your files were saved."
    : computerUnsavedSentence("except", except);
const plannedStopWords = {
  "made-room": computerMadeRoomNotice,
  "host-update": "it was stopped for an update.",
  "runtime-limit": "it reached the longest time one run can last.",
  "usage-refused":
    "its usage could not be charged to the Team. Check the Team's credit.",
  "usage-unrecorded": "Fungi could not record its usage.",
} as const satisfies Record<PlannedStopCause, string>;
/** What the owner can do next after making room. */
const startAgainAfterMakingRoom =
  " Start it again when you like: it starts when there is room, and with added credit it goes first.";
/** What the owner reads after a planned stop, completing "Computer stopped: ...". */
export const plannedStopReason = (
  cause: PlannedStopCause,
  except: ComputerUnsavedFiles | null = null,
) =>
  `${plannedStopWords[cause]} ${filesSaved(except)} Programs that were running have ended.${cause === "made-room" ? startAgainAfterMakingRoom : ""}`;

/** The owner's answer to a Stop refused for files that cannot be saved. */
export type ComputerStopAgreement = Readonly<{
  runtimeId: string;
  /** That refusal's `confirmation`. */
  losingFiles: string;
  /** After a `repeated` refusal: and anything else that cannot be saved. */
  losingOthers?: boolean | undefined;
}>;

export type ComputerStopRequest = Readonly<{
  agreed?: ComputerStopAgreement | undefined;
  /**
   * Files that only their size, kind or a conflict keeps out do not hold this
   * Stop: a Team key's, which nobody can answer for. A person is always asked.
   */
  leavesSkippedFiles?: boolean | undefined;
  /** Whoever asked cannot answer, so a refusal keeps a person's own question. */
  unanswerable?: boolean | undefined;
}>;
/** Whether a runtime may end unsaved: never, regardless, or once its owner agreed. */
/**
 * How long past its grace a forced stop may go on saving, or failing to save,
 * before the runtime ends with files unsaved.
 */
const forcedSaveCeilingMs = 2 * 60 * 60_000;
/** How long a caller waits for a stop's save; the save then runs on alone. */
const stopAnswerMs = 10_000;
/** vmd averages tap bytes and CPU over 10 s, so a save's traffic still marks
 * the guest active for that long after it. */
const saveTrailMs = 15_000;
/** vmd reads the guest every second, so its newest reading may be that old. */
const guestSampleLagMs = 2_000;
/** An idle stop waits for a clearer reading at most this many times in a row. */
const maxIdleDeferrals = 3;

/** A stop that is Fungi's own: unpaid, suspended. */
type ForcedStop = Readonly<{
  /** Still within its grace: the runtime ends only once its files are saved. */
  required: boolean;
  graceEndsAt: number | undefined;
  /** Asked after the save, which may have outlasted the reason to stop. */
  stillWanted: () => boolean;
}>;

type RuntimeSave =
  | Readonly<{ tried: { saved: true } | { saved: false; cause: unknown } }>
  | "required"
  | "none"
  | Readonly<{ asksOwner: true; request: ComputerStopRequest }>;

/** The Computer a Stop was confirmed for has been replaced by a newer runtime. */
class ComputerStopOutdatedError extends Error {}

/** A required save failed; stopping would discard the guest's edits. */
export class ComputerSaveFailedError extends Error {
  constructor(cause: unknown) {
    super("The Computer's files could not be saved.", { cause });
    this.name = "ComputerSaveFailedError";
  }
}

/**
 * The hosted runtime was admitted and its workspace pushed, then it was not
 * running. The name survives a Durable Object RPC, so a caller that only sees
 * the error cross it can still say what happened.
 */
export class ComputerStartDisconnectedError extends Error {
  constructor() {
    super("Hosted Computer disconnected while starting");
    this.name = "ComputerStartDisconnectedError";
  }
}

/** Runtime observations consumed by the host; never host callbacks. */
export type FleetLifecycleFact =
  | Readonly<{
      kind: "reservation.release" | "reservation.monitor";
      token: string | null;
    }>
  | Readonly<{
      kind: "diagnostic";
      event: string;
      code: string;
      cause?: unknown;
    }>;
/** Native runtime and storage capabilities, without host policy or settlement. */
export type FleetLifecyclePorts = Readonly<{
  storage: WatchdogSqliteOwner & DurableWakeStorage;
  alarm: Pick<DurableObjectState, "waitUntil">;
  computerId: string | undefined;
  runtimeWatchMs: string | undefined;
  /** A host with durable jobs takes custody of an idle save-and-stop. */
  idleStop?: (runtimeId: string) => Promise<void>;
  backend: Readonly<{
    state: Pick<DurableObjectState, "id" | "waitUntil"> & {
      container?: Pick<
        NonNullable<DurableObjectState["container"]>,
        "running" | "monitor" | "destroy"
      >;
    };
    onBoxVmHost: (
      hostId: string,
    ) => Pick<
      OnBoxVmContainerHost,
      "state" | "inventory" | "destroy" | "discardForRestart"
    >;
    hostedContainerHost: (
      backing: HostedBacking,
    ) => Pick<ReturnType<NativeComputerDO["getWorkspaceContainer"]>, "restart">;
    readyWorkspace: () => Promise<{
      push: (id: string) => Promise<number>;
      pull: (id: string) => Promise<object>;
    }>;
    workspace: () => {
      push: (id: string, options?: { signal?: AbortSignal }) => Promise<number>;
      check: (id: string, options?: { signal?: AbortSignal }) => Promise<void>;
      close: () => Promise<void>;
    };
    syncRecycledWorkspace: (
      backing: HostedBacking,
      runtimeId?: string,
      options?: Readonly<{
        asksOwner?: boolean | undefined;
        planned?: true | undefined;
      }>,
    ) => Promise<void>;
    attachedBackends: () => readonly AttachedBackend[];
    describeBackends: () => AttachedBackendView[];
    requireHostedRoute: () => { backing: HostedBacking; id: string };
    containerRunning: (backing: HostedBacking) => Promise<boolean>;
    /** The Computer's process record learns that this backend went to sleep. */
    endedByIdleSleep: (backendId: string) => void;
    /** The Computer's process record learns that a planned stop ended this backend. */
    endedByPlannedStop: (backendId: string) => void;
    /** Whether a command started since `since` is still running on this backend. */
    hasRunningProcesses: (backendId: string, since: number) => boolean;
    vmQueuePosition: (hostId: string) => Promise<number | null>;
    /** Native Workspace saves follow terminal lifetime, independent of metering. */
    terminalAttached?: (
      backing: HostedBacking,
      runtimeId: () => string | undefined,
    ) => Readonly<{
      traffic: () => void;
      detach: () => void;
    }>;
  }>;
}>;

export const saveAndStopSchema = z.strictObject({
  /** Set when a VM host asks: only a runtime on that host is its to end. */
  hostId: z.string().min(1).optional(),
  runtimeId: z.string().min(1),
  /** No stop is sent from this time on. */
  deadlineAt: z.number().int().nonnegative(),
  cause: plannedStopCauseSchema,
  /** Leave a Computer somebody is using as it is, without saving it. */
  onlyIfIdle: z.boolean(),
  /** Save it and leave it running: whether it can be saved at all. */
  saveOnly: z.literal(true).exactOptional(),
});
export type SaveAndStopInput = z.infer<typeof saveAndStopSchema>;
/**
 * Only `stopped` ended the Computer; every other answer left it running. `saved`
 * answers `saveOnly`.
 */
export type SaveAndStopResult =
  "stopped" | "saved" | "superseded" | "expired" | "busy" | "in-use";

/** A Computer used this recently still counts as in use. */
const recentUseMs = 10 * 60_000;

/** The deadline passed before the stop was sent, so it was not sent. */
class PlannedStopExpiredError extends Data.TaggedError(
  "PlannedStopExpiredError",
) {}

/** Workspace may reconnect during a save, but it may never boot or restart the victim. */
export type RuntimeSaveLease = Readonly<{
  runtimeId: string;
  deadlineAt?: number;
}>;
export async function reconnectForSave(
  host: {
    state: () => Promise<{ running: boolean; runtimeId: string | null }>;
  },
  saves: ReadonlySet<RuntimeSaveLease>,
  action: "start" | "restart",
): Promise<{ runtimeId: string }> {
  if (action === "restart")
    throw new Error("Workspace save cannot restart a Computer");
  const current = await host.state();
  if (
    !current.running ||
    current.runtimeId === null ||
    [...saves].some(
      (save) =>
        save.runtimeId !== current.runtimeId ||
        (save.deadlineAt !== undefined && Date.now() >= save.deadlineAt),
    )
  )
    throw new Error("Computer runtime is no longer available for saving");
  return { runtimeId: current.runtimeId };
}

const runtimeWatchSchema = z.lazy(() =>
  z.coerce.number().int().min(1_000).max(3_600_000).catch(60_000),
);
function runtimeWatchDelay(
  delivered: boolean,
  running: number,
  watchMs: number,
): number | null {
  // Undelivered usage has its own retry wake; the runtime is only watched.
  if (running > 0) return watchMs;
  return delivered ? null : 30_000;
}

/** A grant refused before native execution. The host maps it to its public error. */
export class FleetGrantRefused extends Error {
  constructor() {
    super("Computer grant refused");
    this.name = "FleetGrantRefused";
  }
}

/** Ends this Computer's open sessions because a paying Team needs its room. */
class MadeRoomEnded extends Error {}

/** One transport bridge for host activity and terminal socket lifetime. */
export function trackComputerResponse(
  response: Response,
  options: Readonly<{
    traffic?: () => void;
    terminal?:
      (() => Readonly<{ traffic: () => void; detach: () => void }>) | undefined;
    /** Aborts when this Computer ends its open work; both sides close with it. */
    ended?: AbortSignal | undefined;
  }>,
): Response {
  const socket = response.webSocket ?? null;
  if (socket === null && response.body === null) return response;
  const recordTraffic = () => options.traffic?.();
  if (socket !== null) {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const terminal = options.terminal?.();
    let attached = terminal !== undefined;
    const detach = () => {
      options.ended?.removeEventListener("abort", end);
      if (!attached) return;
      attached = false;
      terminal?.detach();
    };
    const close = (event: CloseEvent) => {
      detach();
      const code =
        event.code === 1000 || (event.code >= 3000 && event.code <= 4999)
          ? event.code
          : 1000;
      if (socket.readyState === WebSocket.OPEN)
        socket.close(code, event.reason);
      if (server.readyState === WebSocket.OPEN)
        server.close(code, event.reason);
    };
    const fail = () => {
      detach();
      if (socket.readyState === WebSocket.OPEN)
        socket.close(1000, "Terminal transport failed");
      if (server.readyState === WebSocket.OPEN)
        server.close(1000, "Terminal transport failed");
    };
    const end = () => {
      detach();
      const [code, reason] =
        options.ended?.reason instanceof MadeRoomEnded
          ? [computerMadeRoomCloseCode, computerMadeRoomSessionLine]
          : [4403, "Computer access ended"];
      if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
      if (server.readyState === WebSocket.OPEN) server.close(code, reason);
    };
    options.ended?.addEventListener("abort", end);
    socket.addEventListener(
      "message",
      (event: { data: string | ArrayBuffer }) => {
        recordTraffic();
        terminal?.traffic();
        server.send(event.data);
      },
    );
    server.addEventListener(
      "message",
      (event: { data: string | ArrayBuffer }) => {
        recordTraffic();
        terminal?.traffic();
        socket.send(event.data);
      },
    );
    socket.addEventListener("close", close, { once: true });
    server.addEventListener("close", close, { once: true });
    socket.addEventListener("error", fail, { once: true });
    server.addEventListener("error", fail, { once: true });
    // Workers delivers binary frames as Blob by default; send accepts bytes.
    socket.binaryType = "arraybuffer";
    server.binaryType = "arraybuffer";
    socket.accept();
    server.accept();
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: response.headers,
    });
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return response;
  }
  let end: () => void = () => undefined;
  const settled = () => options.ended?.removeEventListener("abort", end);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      end = () => {
        settled();
        controller.error(options.ended?.reason);
        reader.cancel(options.ended?.reason).catch((cause: unknown) => {
          console.error("Ended Computer response did not close", cause);
        });
      };
      options.ended?.addEventListener("abort", end);
    },
    async pull(controller) {
      try {
        const result = await reader.read();
        if (options.ended?.aborted === true) return;
        if (result.done) {
          settled();
          controller.close();
        } else {
          const chunk = z.instanceof(Uint8Array).parse(result.value);
          if (chunk.byteLength > 0) recordTraffic();
          controller.enqueue(chunk);
        }
      } catch (cause) {
        settled();
        controller.error(cause);
      }
    },
    async cancel(reason) {
      settled();
      await reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Runtime activity, interval observations and stops under host-issued grants. */
export class FleetLifecycle {
  readonly usage: ComputerRuntimeUsage;
  readonly #watchMs: number;
  readonly #wakes: DurableWakes;
  /** Live work scopes; a save fences close but is not guest activity. */
  readonly #hostedOperations = new Set<
    Readonly<{ kind: "work" | "start" | "save" }>
  >();
  /** When the last `run` call ended; socket traffic never moves it. */
  #operationEndedAt = 0;
  /** Calls and connections open now; `endHostedWork` ends them all at once. */
  #hostedWork = new AbortController();
  /** Terminal sockets open right now: a person is attached, however quiet. */
  #openSockets = 0;
  #startingHosted = 0;
  #lastHostedActivity = Date.now();
  #observing: Promise<HostedBacking[]> | undefined;
  #stopping: Promise<void> | undefined;
  /** Stops under way that already own this runtime's end. */
  #destroying = 0;
  /** Runtimes being ended after a save, from the last check through the destroy. */
  readonly #ending = new Set<Promise<void>>();
  /** When each runtime's saves ran; see `recordGuestActivity`. */
  readonly #saveWindows = new Map<string, { from: number; to: number }[]>();
  /** Runtimes whose last guest reading cannot yet be told from a save's own
   * traffic, each with when it can. */
  readonly #unclear = new Map<string, number>();
  /** Idle stops put off, by runtime: how often in a row since its activity
   * `since`, and before when no other may begin. */
  readonly #deferred = new Map<
    string,
    { since: number; count: number; until: number }
  >();
  /** Stops saving now, by backend; see `awaitStop`. */
  readonly #stops = new Map<string, Promise<void>>();
  /** When a stop with no grace of its own was first asked, by runtime. */
  readonly #forcedSince = new Map<string, number>();
  #facts: FleetLifecycleFact[] = [];

  constructor(private readonly ports: FleetLifecyclePorts) {
    this.#wakes = new DurableWakes({ storage: ports.storage, sources: [] });
    this.#watchMs = runtimeWatchSchema.parse(ports.runtimeWatchMs ?? 60_000);
    this.usage = new ComputerRuntimeUsage(ports.storage.sql, this.#watchMs);
  }
  /** Work that still owns the shared Workspace, including saves. */
  get hasPendingOperations(): boolean {
    return this.#hostedOperations.size > 0 || this.#startingHosted > 0;
  }
  /** Erasure ends starts/commands, but may abandon a hung save under its own policy. */
  get hasPendingRuntimeWork(): boolean {
    return this.hasRuntimeWork || this.#startingHosted > 0;
  }
  hasPendingCommands(): boolean {
    return [...this.#hostedOperations].some(
      (operation) => operation.kind === "work",
    );
  }
  private get hasRuntimeWork(): boolean {
    return [...this.#hostedOperations].some(
      (operation) => operation.kind !== "save",
    );
  }
  /** Keep a save's shared Workspace alive, without billing its own traffic. */
  beginWorkspaceSave(): Disposable {
    const operation = { kind: "save" as const };
    this.#hostedOperations.add(operation);
    return {
      [Symbol.dispose]: () => {
        this.#hostedOperations.delete(operation);
      },
    };
  }
  private async saveTwice(
    save: () => Promise<void>,
    check: () => void,
  ): Promise<void> {
    const operation = this.beginWorkspaceSave();
    try {
      await saveTwice(save, check);
    } finally {
      operation[Symbol.dispose]();
    }
  }
  takeFacts(): FleetLifecycleFact[] {
    const facts = this.#facts;
    this.#facts = [];
    return facts;
  }
  private diagnostic(event: string, code: string, cause?: unknown): void {
    this.#facts.push({ kind: "diagnostic", event, code, cause });
  }
  /** Keep pending starts visible while the host obtains admission and capacity. */
  readonly #starts = new Set<{
    controller: AbortController;
    done: Promise<void>;
  }>();

  cancelStarting(): Promise<void> | undefined {
    const starts = [...this.#starts];
    if (starts.length === 0) return undefined;
    for (const start of starts)
      start.controller.abort(new ComputerStartCancelledError());
    return Promise.all(starts.map((start) => start.done)).then(() => {
      // A busy refusal must not close another command's shared transport.
      // With no remaining work, fence the abandoned Start's late connection.
      if (this.hasPendingOperations) return;
      return this.ports.backend.workspace().close();
    });
  }

  private beginHostedStart() {
    const finished = Promise.withResolvers<undefined>();
    const start = { controller: new AbortController(), done: finished.promise };
    this.#starts.add(start);
    this.#startingHosted++;
    return {
      signal: start.controller.signal,
      finish: () => {
        this.#startingHosted--;
        this.#starts.delete(start);
        finished.resolve(undefined);
      },
    };
  }

  /** Start the selected hosted backend under the host's admission and slot policy. */
  async startHostedComputer(
    admitted: (
      backing: HostedBacking,
      run: () => Promise<void>,
    ) => Promise<void>,
  ) {
    while (this.inRuntimeMaintenance) await this.awaitRuntimeMaintenance();
    const hosted = this.ports.backend.requireHostedRoute();
    const { signal, finish } = this.beginHostedStart();
    try {
      await admitted(hosted.backing, async () => {
        signal.throwIfAborted();
        await this.ports.backend.workspace().push(hosted.id, { signal });
        await this.ports.backend.workspace().check(hosted.id, { signal });
      });
      if (!(await this.ports.backend.containerRunning(hosted.backing)))
        throw new ComputerStartDisconnectedError();
      return { state: "running" as const };
    } finally {
      finish();
    }
  }

  /**
   * The owner's Stop: bring the runtime's workspace changes back into the
   * durable workspace, then end the hosted runtime. Durable files survive, the
   * Computer reads as sleeping, and the next start pushes them back. A Computer
   * with a running command is refused; a waiting Start is cancelled. Files the
   * save left behind throw `ComputerLosesFilesError` until the owner's `agreed`
   * answer confirms losing exactly those of exactly this runtime. An answer for
   * an earlier runtime is `outdated`: it never stops the one that replaced it.
   */
  async stopHostedComputer(
    request: ComputerStopRequest = {},
  ): Promise<{ state: "sleeping" } | { error: "busy" | "outdated" }> {
    if (this.hasPendingCommands()) return { error: "busy" };
    while (this.inRuntimeMaintenance) await this.awaitRuntimeMaintenance();
    if (this.hasPendingCommands()) return { error: "busy" };
    const ended = Promise.withResolvers<undefined>();
    this.#stopping = ended.promise;
    try {
      return await this.performOwnerStop(request);
    } finally {
      this.#stopping = undefined;
      ended.resolve(undefined);
    }
  }

  private async performOwnerStop(
    request: ComputerStopRequest,
  ): Promise<{ state: "sleeping" } | { error: "outdated" }> {
    const cancelling = this.cancelStarting();
    if (cancelling !== undefined) await cancelling;
    const hosted = this.ports.backend.requireHostedRoute();
    this.usage.ensure();
    await this.recordOpenGuestActivity();
    if (await this.ports.backend.containerRunning(hosted.backing)) {
      try {
        await this.destroyRuntime(
          hosted.backing,
          "Computer stopped by its owner",
          { asksOwner: true, request },
        );
      } catch (cause) {
        if (cause instanceof ComputerStopOutdatedError)
          return { error: "outdated" };
        throw cause;
      }
      this.ports.backend.endedByIdleSleep(attachedBackendId(hosted.backing));
    }
    await this.observeOpenRuntimes(false);
    return { state: "sleeping" };
  }

  /** Read liveness without waking a sleeping backend. Queue state wins over booting. */
  async readComputerState() {
    const backends = await this.readAttachedBackends();
    const position = backends.find(
      (backend) => backend.queuePosition !== null,
    )?.queuePosition;
    if (position != null) return { state: "queued" as const, position };
    if (this.#startingHosted > 0) return { state: "starting" as const };
    let stoppedReason: string | undefined;
    for (const backing of this.ports.backend.attachedBackends()) {
      if (backing.kind === "on-box-vm") {
        const runtime = await this.ports.backend
          .onBoxVmHost(backing.hostId)
          .state();
        if (runtime.running)
          return {
            state:
              runtime.runtimeId === null
                ? ("starting" as const)
                : ("running" as const),
          };
        stoppedReason =
          hostEndReason(
            this.ports.storage,
            backing,
            runtime.exit && { ...runtime.exit, runtimeId: runtime.runtimeId },
          ) ?? stoppedReason;
      } else if (
        backing.kind === "platform-container" &&
        (await this.ports.backend.containerRunning(backing))
      ) {
        return { state: "running" as const };
      }
    }
    if (
      !backends.some((backend) => backend.status === "online") &&
      stoppedReason !== undefined
    )
      return this.endedState(stoppedReason);
    if (backends.some((backend) => backend.status === "online"))
      return { state: "running" as const };
    return this.lostFiles() ?? { state: "sleeping" as const };
  }

  /** The Computer page's read: each attached backend and its live status. */
  async readAttachedBackends(): Promise<
    (Omit<AttachedBackendView, "status"> & {
      status: AttachedBackendView["status"] | "queued";
      queuePosition: number | null;
    })[]
  > {
    return await Promise.all(
      this.ports.backend.describeBackends().map(async (backend) => {
        const queuePosition =
          backend.kind === "on-box-vm" && backend.hostId !== undefined
            ? await this.ports.backend.vmQueuePosition(backend.hostId)
            : null;
        return {
          ...backend,
          status: queuePosition === null ? backend.status : ("queued" as const),
          queuePosition,
        };
      }),
    );
  }

  /** Native execution remains the callback; policy has already become a grant. */
  async run<T>(
    grant: ComputerGrant,
    backing: HostedBacking,
    run: () => Promise<T>,
    kind: "work" | "start" = "work",
  ): Promise<T> {
    const token = this.usage.slotToken();
    while (this.inRuntimeMaintenance) {
      // An old Start must reach its abort even when Stop owns maintenance and
      // is waiting for that Start to finish. New starts wait before admission.
      if (
        kind === "start" &&
        [...this.#starts].some((start) => start.controller.signal.aborted)
      )
        break;
      await this.awaitRuntimeMaintenance();
    }
    if (
      checkComputerGrant(grant, {
        computerId: this.ports.computerId ?? "",
        action: "start",
        now: Date.now(),
      }).kind !== "admitted"
    )
      throw new FleetGrantRefused();
    const operation = { kind };
    this.#hostedOperations.add(operation);
    try {
      this.usage.touchActivity(backing, Date.now());
      const result = await run();
      const recovery = new RuntimeRecovery(this.ports.storage);
      const runtimeId = recovery.startedRuntimeId(attachedBackendId(backing));
      if (runtimeId !== undefined) recovery.stillRunning(backing, runtimeId);
      return result;
    } finally {
      this.#hostedOperations.delete(operation);
      this.#operationEndedAt = Date.now();
      this.#lastHostedActivity = this.#operationEndedAt;
      this.usage.touchActivity(backing, this.#lastHostedActivity);
      if (backing.kind === "on-box-vm") {
        if (!this.hasRuntimeWork && !this.usage.hasOpen(backing))
          this.#facts.push({ kind: "reservation.release", token });
      } else if (
        !this.hasRuntimeWork ||
        this.ports.backend.state.container?.running
      ) {
        this.#facts.push({
          token,
          kind: this.ports.backend.state.container?.running
            ? "reservation.monitor"
            : "reservation.release",
        });
      }
    }
  }
  /** The runtime the usage ledger holds open for this backend, if any. */
  openRuntimeId(backing: HostedBacking): string | undefined {
    return this.usage
      .open()
      .find(
        (row) => attachedBackendId(row.backing) === attachedBackendId(backing),
      )?.runtimeId;
  }

  /**
   * Answer every open call with `cause` and close every open connection now.
   * The runtime stays up, so its files can still be saved.
   */
  endHostedWork(cause: Error): void {
    const work = this.#hostedWork;
    this.#hostedWork = new AbortController();
    work.abort(cause);
  }

  /** `work`, or the cause that ended this Computer's open work before it. */
  async untilWorkEnds<T>(work: () => Promise<T>): Promise<T> {
    const { signal } = this.#hostedWork;
    const ended = Promise.withResolvers<never>();
    const end = () => {
      ended.reject(signal.reason);
    };
    signal.addEventListener("abort", end, { once: true });
    try {
      return await Promise.race([work(), ended.promise]);
    } finally {
      signal.removeEventListener("abort", end);
    }
  }

  /** Transport traffic advances activity; an idle open connection does not. */
  trackResponse(
    backing: HostedBacking,
    response: Response,
    options: Readonly<{ terminal?: boolean }> = {},
  ): Response {
    let lastRecordedAt = Date.now();
    return trackComputerResponse(response, {
      ended: this.#hostedWork.signal,
      traffic: () => {
        const now = Date.now();
        if (now - lastRecordedAt < 30_000) return;
        lastRecordedAt = now;
        this.#lastHostedActivity = now;
        this.usage.touchActivity(backing, now);
      },
      terminal: options.terminal
        ? () => {
            this.#openSockets++;
            const sync = this.ports.backend.terminalAttached?.(backing, () =>
              this.openRuntimeId(backing),
            );
            return {
              traffic: () => sync?.traffic(),
              detach: () => {
                this.#openSockets--;
                const now = Date.now();
                this.#lastHostedActivity = now;
                this.usage.touchActivity(backing, now);
                sync?.detach();
              },
            };
          }
        : undefined,
    });
  }

  containerRuntimeStarted(start: ContainerRuntimeStart): void {
    this.usage.started(start);
    this.ports.alarm.waitUntil(
      this.armRuntimeWatch(Date.now() + this.#watchMs),
    );
  }

  /** Fleet selects watch deadlines; Watchdog alone arbitrates the native alarm. */
  async armRuntimeWatch(due: number): Promise<void> {
    await this.#wakes.poke(due);
  }

  /**
   * Keep the idle watch alive while the ledger holds a runtime. A pass that was
   * interrupted (a restart, a failed host call) can leave only a far wake such
   * as a receipt's retention, and nothing else would look at the VM before the
   * host ends it as forgotten after a day. Arming is earliest-wins, so this
   * never delays an earlier wake.
   */
  async keepRuntimeWatch(): Promise<void> {
    this.usage.ensure();
    if (this.usage.open().length > 0)
      await this.armRuntimeWatch(Date.now() + this.#watchMs);
  }

  /** Whether this Computer is metered without fresh activity: a dispatch is
   * in flight, or its owner opted into Keep awake. */
  private get awake(): boolean {
    return (
      this.hasRuntimeWork ||
      this.#openSockets > 0 ||
      computerKeepAwake(this.ports.storage.sql)
    );
  }

  /** Metering never runs past the last activity of a Computer that is not awake. */
  private billedThrough(runtimeId: string, at: number): number {
    if (this.awake) return at;
    return Math.min(at, this.usage.lastActivity(runtimeId, at) ?? at);
  }

  /**
   * Fold the guest's own activity into the Hub's. vmd moves a VM's `lastActive`
   * while its cgroup uses a real share of a CPU (a build, an npm install, a
   * docker pull) or moves data at a real rate (a download), so work started in
   * a terminal that has since closed, or an Agent's `cmd &`, keeps the VM up.
   * A guest that only polls or waits sleeps. SSH, terminal and preview traffic
   * reach the Hub itself. Recording it as Hub activity keeps one clock for the
   * idle window and for billing, which never runs past it. Every observation
   * and every stop records it first, so no exit leaves guest work unbilled.
   * A save's own transfer moves the guest's clock too, so a reading from while
   * one ran is not activity: the Team never pays for the save itself.
   */
  private async recordGuestActivity(
    runtimeId: string,
    backing: HostedBacking,
    now: number,
  ): Promise<number | undefined> {
    if (backing.kind !== "on-box-vm") return;
    const inventory = await this.ports.backend
      .onBoxVmHost(backing.hostId)
      .inventory();
    const vm = inventory.find(
      (entry) => entry.id === this.ports.backend.state.id.toString(),
    );
    if (vm?.runtimeId !== runtimeId) return;
    const windows = this.#saveWindows.get(runtimeId) ?? [];
    const saving = windows.find(
      ({ from, to }) => vm.lastActive >= from && vm.lastActive <= to,
    );
    if (saving !== undefined) {
      // Work begun during a save reads the same until a sample taken after
      // the trail can have reached us. A save begun within the trail extends it.
      let to = saving.to;
      for (const next of windows)
        if (next.from >= saving.from && next.from <= to)
          to = Math.max(to, next.to);
      const clearAt = Math.min(to, now + saveTrailMs) + guestSampleLagMs;
      if (now < clearAt) this.#unclear.set(runtimeId, clearAt);
      return saving.from;
    }
    this.usage.touchActivity(backing, Math.min(vm.lastActive, now));
    return vm.lastActive;
  }

  /** Whether an idle runtime has passed its sleep window. */
  private sleepDue(runtimeId: string, now: number): boolean {
    if (this.awake) return false;
    const last = this.usage.lastActivity(runtimeId, now);
    return last !== null && now >= last + computerContainerSleepAfterMs;
  }

  private async observeRuntime(
    runtimeId: string,
    backing: HostedBacking,
    newest: boolean,
    allowIdleSleep: boolean,
  ): Promise<{ running: boolean; at: number }> {
    const now = Date.now();
    // Only an idle stop may rely on this read; a stop already under way must
    // not be blocked by a host that cannot answer it.
    if (allowIdleSleep) await this.recordGuestActivity(runtimeId, backing, now);
    else await this.recordGuestActivityBestEffort(runtimeId, backing, now);
    const { running, exitedAt } = await this.readRuntime(
      runtimeId,
      backing,
      newest,
      now,
    );
    if (running && this.#destroying === 0)
      new RuntimeRecovery(this.ports.storage).stillRunning(backing, runtimeId);
    // A command Fungi started that is still running is activity: the idle
    // window starts when it ends. A row from before this runtime started is
    // stale (its process died with the old VM) and is not trusted.
    const runtimeStartedAt = this.usage.startedAt(runtimeId) ?? now;
    if (
      running &&
      this.ports.backend.hasRunningProcesses(
        attachedBackendId(backing),
        runtimeStartedAt,
      )
    )
      this.usage.touchActivity(backing, now);
    if (
      allowIdleSleep &&
      running &&
      !this.hasPendingOperations &&
      this.sleepDue(runtimeId, now)
    ) {
      if (this.ports.idleStop !== undefined) {
        await this.ports.idleStop(runtimeId);
        return { running: true, at: this.billedThrough(runtimeId, now) };
      }
      const sleep = { ended: false };
      try {
        await this.awaitStop(backing, async () => {
          sleep.ended = await this.saveThenSleep(runtimeId, backing);
        });
      } catch (cause) {
        this.diagnostic("computer_idle_stop_failed", "idle_stop", cause);
        // It stays up, its idle time unbilled, until a save works, someone
        // stops it or its Team has no credit for a day (`SaveFailures`).
        return { running: true, at: this.billedThrough(runtimeId, now) };
      }
      if (!sleep.ended)
        return { running: true, at: this.billedThrough(runtimeId, now) };
      return { running: false, at: this.billedThrough(runtimeId, now) };
    }
    return { running, at: this.billedThrough(runtimeId, exitedAt) };
  }

  /** Recheck activity after a durable idle-stop wake before saving or destroying. */
  async stopIdleRuntime(runtimeId: string): Promise<void> {
    if (this.#stopping !== undefined) return this.#stopping;
    const stopping = this.performIdleStop(runtimeId);
    this.#stopping = stopping;
    try {
      await stopping;
    } finally {
      this.#stopping = undefined;
    }
  }

  /**
   * End this Computer for a reason that is Fungi's, but only with its files
   * saved, twice (`saveTwice`). The stop names the runtime, so a replacement is
   * never ended. A failed or late save rejects or answers `expired` and the
   * Computer keeps running. New operations wait here and then run on it, or
   * wake it. With `saveOnly` it saves once and stops nothing.
   */
  async saveAndStop(raw: SaveAndStopInput): Promise<SaveAndStopResult> {
    const input = saveAndStopSchema.parse(raw);
    if (this.#ending.size > 0) return "busy";
    while (this.inRuntimeMaintenance) await this.awaitRuntimeMaintenance();
    const operation = this.beginWorkspaceSave();
    const stopping = this.performPlannedStop(input);
    // Waiting operations only need the end of this attempt, not its failure.
    this.#stopping = stopping.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await stopping;
    } finally {
      this.#stopping = undefined;
      operation[Symbol.dispose]();
    }
  }

  private async performPlannedStop(
    input: SaveAndStopInput,
  ): Promise<SaveAndStopResult> {
    this.usage.ensure();
    if (Date.now() >= input.deadlineAt) return "expired";
    const row = this.usage
      .open()
      .find((runtime) => runtime.runtimeId === input.runtimeId);
    if (
      row === undefined ||
      (input.hostId !== undefined &&
        (row.backing.kind !== "on-box-vm" ||
          row.backing.hostId !== input.hostId))
    )
      return "superseded";
    if (
      this.#startingHosted > 0 ||
      this.#destroying > 0 ||
      this.#stops.size > 0
    )
      return "busy";
    const { backing, runtimeId } = row;
    if (input.saveOnly) {
      await this.saveWorkspace(backing, runtimeId, { planned: true });
      return "saved";
    }
    const now = Date.now();
    const token = this.usage.slotToken(runtimeId);
    // A stop that waits for idle needs the guest's own word on it: unread, the
    // Computer may be working, so it keeps running.
    let guestActive: number | undefined;
    if (input.onlyIfIdle)
      try {
        guestActive = await this.recordGuestActivity(runtimeId, backing, now);
      } catch (cause) {
        this.diagnostic("computer_activity_unread", "planned-stop", cause);
        return "in-use";
      }
    else await this.recordGuestActivityBestEffort(runtimeId, backing, now);
    const busy =
      input.cause === "made-room"
        ? this.working(runtimeId, backing, now, guestActive)
        : this.inUse(runtimeId, backing, now);
    if (input.onlyIfIdle && (busy || this.awaitsClearReading(runtimeId, now)))
      return "in-use";
    const beforeDeadline = () => {
      if (Date.now() >= input.deadlineAt) throw new PlannedStopExpiredError();
    };
    try {
      await this.saveTwice(
        () => this.saveWorkspace(backing, runtimeId, { planned: true }),
        beforeDeadline,
      );
      if (
        !(await this.endSavedRuntime(
          backing,
          runtimeId,
          input.cause,
          beforeDeadline,
        ))
      )
        return "superseded";
    } catch (cause) {
      if (cause instanceof PlannedStopExpiredError) return "expired";
      throw cause;
    }
    this.ports.backend.endedByPlannedStop(attachedBackendId(backing));
    this.closeStoppedRuntime(runtimeId, token, now);
    return "stopped";
  }

  /** Someone is attached, something is running, or it was used a moment ago. */
  private inUse(
    runtimeId: string,
    backing: HostedBacking,
    now: number,
  ): boolean {
    if (this.awake || this.runsCommand(runtimeId, backing, now)) return true;
    const last = this.usage.lastActivity(runtimeId, now);
    return last !== null && now - last < recentUseMs;
  }

  /**
   * Whether this Computer is at work, which alone spares it when a paying Team
   * needs its room. Keep awake and an attached terminal or SSH session hold it
   * against idle sleep only. A session's own traffic (SSH's keepalive) moves
   * the Hub's clock, so while one is open it is not read: the guest's clock
   * is, and when the last call ended, which a light command never moves it for.
   */
  private working(
    runtimeId: string,
    backing: HostedBacking,
    now: number,
    guestActive: number | undefined,
  ): boolean {
    if (this.hasRuntimeWork || this.runsCommand(runtimeId, backing, now))
      return true;
    const last =
      this.#openSockets > 0
        ? Math.max(guestActive ?? now, this.#operationEndedAt)
        : this.usage.lastActivity(runtimeId, now);
    return last !== null && now - last < computerGivesWayAfterIdleMs;
  }

  private runsCommand(
    runtimeId: string,
    backing: HostedBacking,
    now: number,
  ): boolean {
    return this.ports.backend.hasRunningProcesses(
      attachedBackendId(backing),
      this.usage.startedAt(runtimeId) ?? now,
    );
  }

  /** Why it stopped is recorded with the stop itself, and taken back with it. */
  private async endSavedRuntime(
    backing: HostedBacking,
    runtimeId: string,
    cause: PlannedStopCause,
    beforeStop: () => void,
  ): Promise<boolean> {
    const record = {
      stopping: () => {
        this.usage.plannedStop(runtimeId, cause);
        // Said before the runtime goes, or its own close would say nothing.
        if (cause === "made-room") this.endHostedWork(new MadeRoomEnded());
      },
      kept: () => {
        this.usage.plannedStopWithdrawn(runtimeId);
      },
    };
    if (backing.kind === "on-box-vm")
      return await stopRecordedVm({
        host: this.ports.backend.onBoxVmHost(backing.hostId),
        recovery: new RuntimeRecovery(this.ports.storage),
        transaction: (change) => {
          this.ports.storage.transactionSync(change);
        },
        backing,
        runtimeId,
        outcome: "saved",
        record,
        beforeStop,
      });
    beforeStop();
    record.stopping();
    try {
      await this.destroyRuntime(backing, plannedStopReason(cause));
    } catch (error) {
      record.kept();
      throw error;
    }
    return true;
  }

  private closeStoppedRuntime(
    runtimeId: string,
    token: string | null,
    now: number,
  ): void {
    this.usage.observe(runtimeId, {
      running: false,
      at: this.billedThrough(runtimeId, now),
    });
    if (!this.usage.hasAnyOpen())
      this.#facts.push({
        kind: "reservation.release",
        token,
      });
  }

  private async performIdleStop(runtimeId: string): Promise<void> {
    this.usage.ensure();
    const row = this.usage
      .open()
      .find((runtime) => runtime.runtimeId === runtimeId);
    const now = Date.now();
    if (row === undefined || this.hasPendingOperations) return;
    await this.recordGuestActivity(runtimeId, row.backing, now);
    if (!this.sleepDue(runtimeId, now)) return;
    await this.awaitStop(row.backing, async () => {
      await this.saveThenSleep(runtimeId, row.backing);
    });
  }

  /**
   * Start a stop that saves first, or join the one under way, and wait briefly:
   * a long save must not hold the alarm or the queue that asked for it.
   */
  private async awaitStop(
    backing: HostedBacking,
    stop: () => Promise<void>,
  ): Promise<void> {
    const id = attachedBackendId(backing);
    let run = this.#stops.get(id);
    if (run === undefined) {
      run = stop().finally(() => this.#stops.delete(id));
      this.#stops.set(id, run);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unanswered = new Promise<"unanswered">((resolve) => {
      timer = setTimeout(() => {
        resolve("unanswered");
      }, stopAnswerMs);
    });
    try {
      if ((await Promise.race([run, unanswered])) !== "unanswered") return;
    } finally {
      clearTimeout(timer);
    }
    this.ports.alarm.waitUntil(
      run.then(
        // Look at once, so that what it ended is recorded.
        () => this.armRuntimeWatch(Date.now()),
        (cause: unknown) => {
          this.diagnostic("computer_stop_save_failed", "stop_save", cause);
        },
      ),
    );
  }

  /**
   * Nothing new is admitted while `end` runs. Call it with no wait since the
   * check that the runtime may go: `end` starts before this yields.
   */
  private async whileEnding(end: () => Promise<void>): Promise<void> {
    const over = Promise.withResolvers<undefined>();
    this.#ending.add(over.promise);
    try {
      await end();
    } finally {
      this.#ending.delete(over.promise);
      over.resolve(undefined);
    }
  }

  private async runtimeUp(backing: HostedBacking): Promise<boolean> {
    return backing.kind === "on-box-vm"
      ? (await this.ports.backend.onBoxVmHost(backing.hostId).state()).running
      : this.ports.backend.state.container?.running === true;
  }

  /**
   * A reading that could not be judged holds until `clearAt`: before then no
   * idle pass begins and nothing ends the runtime as idle, whoever asks.
   */
  private awaitsClearReading(runtimeId: string, now: number): boolean {
    return now < (this.#deferred.get(runtimeId)?.until ?? 0);
  }

  /**
   * Save an idle runtime and end it, unless it was used meanwhile. Every idle
   * pass begins here.
   */
  private async saveThenSleep(
    runtimeId: string,
    backing: HostedBacking,
  ): Promise<boolean> {
    const held = this.#deferred.get(runtimeId);
    if (held !== undefined && this.awaitsClearReading(runtimeId, Date.now())) {
      await this.armRuntimeWatch(held.until);
      return false;
    }
    // Save the files before the runtime goes: a failed save keeps it up. A
    // write made directly on the VM (SSH, a served port) during the second,
    // short save can be lost: an accepted window.
    // Never connect to a sleeping runtime merely to stop it again.
    if (await this.runtimeUp(backing))
      try {
        await this.saveTwice(
          () => this.saveWorkspace(backing, runtimeId),
          () => undefined,
        );
      } catch (cause) {
        throw new ComputerSaveFailedError(cause);
      }
    const token = this.usage.slotToken(runtimeId);
    const now = Date.now();
    this.#unclear.delete(runtimeId);
    await this.recordGuestActivity(runtimeId, backing, now);
    if (
      this.openRuntimeId(backing) !== runtimeId ||
      this.hasPendingOperations ||
      !this.sleepDue(runtimeId, now)
    )
      return false;
    const clearAt = this.#unclear.get(runtimeId);
    if (clearAt !== undefined && this.deferIdleStop(runtimeId, now, clearAt)) {
      // Look again then: running work will have moved the clock past the save.
      await this.armRuntimeWatch(clearAt);
      return false;
    }
    this.#deferred.delete(runtimeId);
    await this.whileEnding(async () => {
      await this.destroyRuntime(backing, "Computer idle timeout", {
        tried: { saved: true },
      });
      // The sleep ended every command still running on this backend; say so.
      this.ports.backend.endedByIdleSleep(attachedBackendId(backing));
      // Recorded before anything waiting here runs, so that it starts anew.
      this.closeStoppedRuntime(runtimeId, token, now);
    });
    return true;
  }

  /**
   * Whether an idle stop may wait once more. A Computer whose every save reads
   * as its guest at work would otherwise never sleep.
   */
  private deferIdleStop(
    runtimeId: string,
    now: number,
    until: number,
  ): boolean {
    const since = this.usage.lastActivity(runtimeId, now) ?? now;
    const before = this.#deferred.get(runtimeId);
    const count = before?.since === since ? before.count : 0;
    if (count >= maxIdleDeferrals) {
      this.diagnostic("computer_idle_stop_deferred_out", "save_activity");
      return false;
    }
    this.#deferred.set(runtimeId, { since, count: count + 1, until });
    return true;
  }

  /** Accept only an exit for the currently open runtime on its pinned backing. */
  runtimeExited(hostId: string, event: OnBoxVmExitEvent): boolean {
    this.usage.ensure();
    const backing = this.usage
      .open()
      .find(
        (row) =>
          row.runtimeId === event.runtimeId &&
          row.backing.kind === "on-box-vm" &&
          row.backing.hostId === hostId,
      )?.backing;
    if (backing === undefined) return false;
    this.usage.recordExit(backing, event);
    return true;
  }

  /** Hub reads this local projection; hosts without a runtime ledger retain their live read. */
  readObservedComputerState() {
    this.usage.ensure();
    if (
      this.usage.open().length > 0 ||
      this.ports.backend
        .describeBackends()
        .some(
          (backend) => backend.kind === "local" && backend.status === "online",
        )
    )
      return { state: "running" as const };
    for (const backing of this.ports.backend.attachedBackends()) {
      if (backing.kind === "local") continue;
      const ended = hostEndReason(
        this.ports.storage,
        backing,
        this.usage.exit(backing),
      );
      if (ended !== undefined) return this.endedState(ended);
    }
    const lost = this.lostFiles();
    const planned = this.usage.plannedStopCause();
    if (planned !== null) {
      const cause = plannedStopCauseSchema.parse(planned);
      if (lost === null)
        return {
          state: "sleeping" as const,
          reason: plannedStopReason(cause),
        };
      return { ...lost, reason: plannedStopReason(cause, lost.unsavedFiles) };
    }
    return lost ?? { state: "sleeping" as const };
  }

  /** Ended without a saved stop: why, and the files known to be lost with it. */
  private endedState(reason: string) {
    const lost = this.lostFiles();
    return lost === null
      ? { state: "sleeping" as const, reason }
      : {
          ...lost,
          // The names come last: a reader without them gets all before them.
          reason: `${reason} ${computerUnsavedSentence("lost", lost.unsavedFiles)}`,
        };
  }

  /** A sleeping Computer whose last stop left files behind says which. */
  private lostFiles() {
    const recovery = new RuntimeRecovery(this.ports.storage);
    for (const backing of this.ports.backend.attachedBackends()) {
      if (backing.kind === "local") continue;
      const lost = recovery.unsavedFiles(attachedBackendId(backing));
      if (lost === null) continue;
      return {
        state: "sleeping" as const,
        reason: lost.restSaved
          ? filesSaved(lost.files)
          : computerUnsavedSentence("lost", lost.files),
        unsavedFiles: lost.files,
      };
    }
    return null;
  }

  /** When a runtime ended on its own, or null while it still runs. */
  async endedAt(
    runtimeId: string,
    backing: HostedBacking,
  ): Promise<number | null> {
    const { running, exitedAt } = await this.readRuntime(
      runtimeId,
      backing,
      true,
      Date.now(),
    );
    return running ? null : exitedAt;
  }

  /** Whether the runtime still runs, and when it stopped if it does not. */
  private async readRuntime(
    runtimeId: string,
    backing: HostedBacking,
    newest: boolean,
    now: number,
  ): Promise<{ running: boolean; exitedAt: number }> {
    if (backing.kind === "platform-container")
      return {
        running: newest && this.ports.backend.state.container?.running === true,
        exitedAt: now,
      };
    const exit = this.usage.exit(backing);
    if (exit?.runtimeId === runtimeId)
      return { running: false, exitedAt: Math.min(now, exit.exitedAt) };
    const state = await this.ports.backend.onBoxVmHost(backing.hostId).state();
    // An unnamed boot does not confirm that the metered runtime ended.
    // Keep its observation open until the host identifies or ends the VM.
    if (
      state.running &&
      (state.runtimeId === null || state.runtimeId === runtimeId)
    )
      return { running: true, exitedAt: now };
    // A restarted host knows nothing of the VMs that ended with it. Nobody can
    // say when this one did, so it ended when it was last seen running: its Team
    // never pays for the hours a host was down.
    const ended = (state.running ? null : state.exit) ?? {
      reason: vmHostLostReason,
      exitedAt: this.usage.observedAt(runtimeId) ?? now,
    };
    if (!state.running) this.usage.recordExit(backing, { runtimeId, ...ended });
    return { running: false, exitedAt: Math.min(now, ended.exitedAt) };
  }

  /**
   * Read once more right before claiming the runtime: when several callers
   * wait, the first to resume may already have started the next stop.
   */
  get inRuntimeMaintenance(): boolean {
    return (
      this.#observing !== undefined ||
      this.#stopping !== undefined ||
      this.#ending.size > 0
    );
  }

  /**
   * Native execution and host slot decisions wait until an idle stop is
   * accounted for. Another one may begin before the caller resumes: a caller that
   * must be alone reads `inRuntimeMaintenance` again and claims its turn without
   * waiting in between.
   */
  async awaitRuntimeMaintenance(): Promise<void> {
    while (this.inRuntimeMaintenance) {
      await this.#observing;
      await this.#stopping;
      await Promise.all(this.#ending);
    }
  }

  /** Reconcile durable observations before the host delivers usage facts. */
  async observe(): Promise<HostedBacking[]> {
    await this.#stopping;
    if (this.#observing !== undefined) return this.#observing;
    const observing = this.observeRuntimes();
    this.#observing = observing;
    try {
      return await observing;
    } finally {
      this.#observing = undefined;
    }
  }

  private async observeRuntimes(): Promise<HostedBacking[]> {
    this.usage.ensure();
    return this.observeOpenRuntimes();
  }

  async watch(delivered: boolean, running: number): Promise<void> {
    const delay = runtimeWatchDelay(delivered, running, this.#watchMs);
    if (delay !== null) await this.armRuntimeWatch(Date.now() + delay);
  }
  private async observeOpenRuntimes(
    allowIdleSleep = true,
    erasing = false,
  ): Promise<HostedBacking[]> {
    const token = this.usage.slotToken();
    const open = this.usage.open();
    const runningBackings: HostedBacking[] = [];
    for (const [index, row] of open.entries()) {
      const observed =
        erasing &&
        row.backing.kind === "on-box-vm" &&
        !this.hostIsRegistered(row.backing.hostId)
          ? this.leftBehind(row.runtimeId)
          : await this.observeRuntime(
              row.runtimeId,
              row.backing,
              index === 0,
              allowIdleSleep,
            );
      if (observed.running) runningBackings.push(row.backing);
      this.usage.observe(row.runtimeId, observed);
    }
    if (erasing) runningBackings.push(...(await this.observeUnconfirmed()));
    if (open.length > 0 && !this.hasRuntimeWork && runningBackings.length === 0)
      this.#facts.push({ kind: "reservation.release", token });
    return runningBackings;
  }

  /** Runtimes whose meters an earlier try ended: still to be seen to end. */
  private async observeUnconfirmed(): Promise<HostedBacking[]> {
    const running: HostedBacking[] = [];
    for (const { runtimeId, backing } of this.usage.unconfirmed()) {
      if (
        backing.kind === "on-box-vm" &&
        !this.hostIsRegistered(backing.hostId)
      )
        this.leftBehind(runtimeId);
      else if (
        (await this.observeRuntime(runtimeId, backing, false, false)).running
      ) {
        running.push(backing);
        continue;
      }
      this.usage.forgetUnconfirmed(runtimeId);
    }
    return running;
  }

  /** Record guest activity for every open runtime before one is destroyed; best-effort, so an unreachable host never blocks a stop. */
  private async recordOpenGuestActivity(): Promise<void> {
    const now = Date.now();
    for (const row of this.usage.open())
      await this.recordGuestActivityBestEffort(row.runtimeId, row.backing, now);
  }

  /**
   * A stop must still destroy the VM when the host cannot say what the guest
   * did; the time since the Hub's last activity then goes unrecorded.
   */
  private async recordGuestActivityBestEffort(
    runtimeId: string,
    backing: HostedBacking,
    now: number,
  ): Promise<void> {
    try {
      await this.recordGuestActivity(runtimeId, backing, now);
    } catch (cause) {
      this.#facts.push({
        kind: "diagnostic",
        event: "computer_guest_activity_unreadable",
        code: "guest_activity",
        cause,
      });
    }
  }

  /**
   * Stop all known runtimes and report any still running, so the caller asks
   * again. Before `saveUntil` a runtime ends only once its files are saved.
   * From then on, or without it, it also ends once saving has failed for
   * `forcedSaveCeilingMs`; a save that is still moving files runs on.
   */
  async stopAll(
    reason: string,
    saveUntil?: number | "no-save",
    stillWanted: () => boolean = () => true,
  ): Promise<HostedBacking[]> {
    const save: ForcedStop | "none" =
      saveUntil === "no-save"
        ? "none"
        : {
            required: saveUntil !== undefined && Date.now() < saveUntil,
            graceEndsAt: saveUntil,
            stillWanted,
          };
    this.usage.ensure();
    await this.recordOpenGuestActivity();
    // An erasure cannot wait for a retired host to come back: it never will.
    const backings = [
      ...this.usage.open(),
      ...(save === "none" ? this.usage.unconfirmed() : []),
    ]
      .map(({ backing }) => backing)
      .filter(
        (backing, index, all) =>
          all.findIndex(
            (other) => attachedBackendId(other) === attachedBackendId(backing),
          ) === index &&
          !(
            save === "none" &&
            backing.kind === "on-box-vm" &&
            !this.hostIsRegistered(backing.hostId)
          ),
      );
    // Before the storage goes, a VM the ledger never saw is ended too: its boot
    // may have outlived the call that started it, and nothing would stop it.
    if (save === "none")
      for (const backing of this.ports.backend.attachedBackends())
        if (
          backing.kind === "on-box-vm" &&
          !backings.some(
            (open) => attachedBackendId(open) === attachedBackendId(backing),
          ) &&
          this.hostIsRegistered(backing.hostId)
        )
          backings.push(backing);
    await Promise.all(
      backings.map((backing) => this.stopOrKeep(backing, reason, save)),
    );
    if (
      this.ports.backend.state.container?.running === true &&
      backings.length === 0
    )
      await this.stopOrKeep({ kind: "platform-container" }, reason, save);
    return this.observeOpenRuntimes(false, save === "none");
  }
  /**
   * A VM still on record on a retired host: its meter ends when it was last
   * seen running, and only we can clear what that box still holds.
   */
  private leftBehind(runtimeId: string) {
    this.diagnostic("computer_erasure_vm_left_behind", "erasure");
    return {
      running: false,
      at: this.usage.observedAt(runtimeId) ?? Date.now(),
    };
  }
  /** A retired host runs nothing this ledger has no row for: skip it, and say so. */
  private hostIsRegistered(hostId: string): boolean {
    try {
      this.ports.backend.onBoxVmHost(hostId);
      return true;
    } catch (cause) {
      if (!(cause instanceof OnBoxVmHostUnregisteredError)) throw cause;
      this.diagnostic("computer_erasure_host_retired", "erasure", cause);
      return false;
    }
  }
  /** A runtime whose files must be saved first stays up when they are not. */
  private async stopOrKeep(
    backing: HostedBacking,
    reason: string,
    save: ForcedStop | "none",
  ): Promise<void> {
    try {
      if (save === "none") await this.destroyRuntime(backing, reason, "none");
      else
        await this.awaitStop(backing, () =>
          this.forceStop(backing, reason, save),
        );
    } catch (cause) {
      if (!(cause instanceof ComputerSaveFailedError)) throw cause;
      this.diagnostic("computer_enforcement_save_retry", reason, cause.cause);
    }
  }

  /**
   * Save, then end the runtime if that is still wanted. Its files are lost only
   * once `forcedSaveCeilingMs` has passed since the grace ended, which is stored
   * by the caller, so a restart does not start it over.
   */
  private async forceStop(
    backing: HostedBacking,
    reason: string,
    { required, graceEndsAt, stillWanted }: ForcedStop,
  ): Promise<void> {
    const runtimeId = this.openRuntimeId(backing);
    const running = await this.runtimeUp(backing);
    // Nothing to save: the runtime is ended without one.
    if (!running) return this.destroyRuntime(backing, reason, "none");
    const key = `${attachedBackendId(backing)}:${runtimeId ?? ""}`;
    const first = this.#forcedSince.get(key) ?? Date.now();
    this.#forcedSince.set(key, first);
    const endsAt = (graceEndsAt ?? first) + forcedSaveCeilingMs;
    const tried = await this.saveForForcedStop(
      backing,
      runtimeId,
      Math.max(stopAnswerMs, endsAt - Date.now()),
    );
    // Resumed or paid while it saved, or another runtime by now: leave it.
    if (!stillWanted() || this.openRuntimeId(backing) !== runtimeId) return;
    if (
      !tried.saved &&
      (required || (runtimeId !== undefined && Date.now() < endsAt))
    )
      throw new ComputerSaveFailedError(tried.cause);
    await this.whileEnding(() =>
      this.destroyRuntime(backing, reason, { tried }),
    );
    this.#forcedSince.delete(key);
  }
  /** Every save of a hosted runtime, so one that keeps failing is noticed. */
  private async saveWorkspace(
    backing: HostedBacking,
    runtimeId: string | undefined,
    options?: Readonly<{
      asksOwner?: boolean | undefined;
      planned?: true | undefined;
    }>,
  ): Promise<void> {
    const operation = this.beginWorkspaceSave();
    try {
      const failures = new SaveFailures(this.ports.storage);
      const window = { from: 0, to: Number.POSITIVE_INFINITY };
      if (runtimeId !== undefined) {
        // Read the guest's clock before the save's own traffic moves it.
        await this.recordGuestActivityBestEffort(
          runtimeId,
          backing,
          Date.now(),
        );
        window.from = Date.now();
        const windows = this.#saveWindows.get(runtimeId) ?? [];
        this.#saveWindows.set(runtimeId, [...windows, window]);
      }
      try {
        await this.ports.backend
          .syncRecycledWorkspace(backing, runtimeId, options)
          .finally(() => {
            window.to = Date.now() + saveTrailMs;
          });
      } catch (cause) {
        if (runtimeId !== undefined) failures.failed(backing, runtimeId, cause);
        throw cause;
      }
      failures.worked(backing);
    } finally {
      operation[Symbol.dispose]();
    }
  }
  /**
   * Running Computers that could not save for an hour, each at most once a day.
   * The host tells its operators.
   */
  takeStuckSaves() {
    const failures = new SaveFailures(this.ports.storage);
    return this.usage.open().flatMap(({ backing, runtimeId }) => {
      const stuck = failures.takeStuck(backing, runtimeId);
      return stuck === null ? [] : [stuck];
    });
  }
  /** Tell the person when a Computer that cannot save ends anyway; null when it does not. */
  unsavedEndsAt(at: number | null): void {
    const failures = new SaveFailures(this.ports.storage);
    for (const { backing, runtimeId } of this.usage.open())
      failures.endsAt(backing, runtimeId, at);
  }
  /** The save itself ends 30s after it stops moving; this is its outer bound. */
  private async saveForForcedStop(
    backing: HostedBacking,
    runtimeId: string | undefined,
    withinMs: number,
  ): Promise<{ saved: true } | { saved: false; cause: unknown }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = { passed: false };
    try {
      await Promise.race([
        // The first copy may be hours old by its end; the second takes the rest.
        this.saveTwice(
          () => this.saveWorkspace(backing, runtimeId),
          () => {
            if (bound.passed) throw new PlannedStopExpiredError();
          },
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            bound.passed = true;
            reject(
              new DOMException(
                "Computer enforcement save did not end in time",
                "TimeoutError",
              ),
            );
          }, withinMs);
        }),
      ]);
      return { saved: true };
    } catch (cause) {
      return { saved: false, cause };
    } finally {
      clearTimeout(timer);
    }
  }
  private async destroyRuntime(
    backing: HostedBacking,
    reason: string,
    save: RuntimeSave = "required",
  ): Promise<void> {
    this.#destroying++;
    try {
      await this.performDestroy(backing, reason, save);
    } finally {
      this.#destroying--;
    }
  }

  /** Right after an owner's Stop saved: ask before losing what it left behind. */
  private async requireOwnerAnswer(
    backing: HostedBacking,
    openRuntimeId: string | undefined,
    { agreed, leavesSkippedFiles, unanswerable }: ComputerStopRequest,
  ): Promise<void> {
    const recovery = new RuntimeRecovery(this.ports.storage);
    const backendId = attachedBackendId(backing);
    const left = recovery.unsavedFiles(backendId);
    const runtimeId =
      openRuntimeId ?? recovery.startedRuntimeId(backendId) ?? left?.runtimeId;
    if (runtimeId === undefined) return;
    const outdated = agreed !== undefined && agreed.runtimeId !== runtimeId;
    if (left?.runtimeId !== runtimeId) {
      // Nothing is lost, but the person agreed to stop another runtime.
      if (outdated) throw new ComputerStopOutdatedError();
      return;
    }
    if (leavesSkippedFiles === true && left.files.failed === undefined) return;
    await requireAgreedLoss(
      recovery,
      { backendId, runtimeId },
      "Stop",
      agreed === undefined || outdated ? { unanswerable } : agreed,
    );
  }

  private async performDestroy(
    backing: HostedBacking,
    reason: string,
    save: RuntimeSave,
  ): Promise<void> {
    // Never connect/sync a sleeping runtime merely to stop it again.
    const running = await this.runtimeUp(backing);
    let saved = false;
    let stoppingRuntimeId: string | undefined;
    if (running) {
      const runtimeId = this.usage
        .open()
        .find(
          (row) =>
            attachedBackendId(row.backing) === attachedBackendId(backing),
        )?.runtimeId;
      stoppingRuntimeId = runtimeId;
      if (save === "none") {
        // The files are about to be deleted with the Computer.
      } else if (save !== "required" && "tried" in save) {
        saved = save.tried.saved;
        if (!save.tried.saved)
          this.diagnostic(
            "computer_enforcement_save_lost",
            reason,
            save.tried.cause,
          );
      } else {
        const owner = save === "required" ? undefined : save;
        try {
          await this.saveWorkspace(backing, runtimeId, {
            asksOwner: owner?.asksOwner,
          });
          saved = true;
        } catch (cause) {
          throw new ComputerSaveFailedError(cause);
        }
        if (owner !== undefined)
          await this.requireOwnerAnswer(backing, runtimeId, owner.request);
      }
    }
    const recovery = new RuntimeRecovery(this.ports.storage);
    const exitReason = backing.kind === "on-box-vm" ? "destroyed" : reason;
    if (running)
      recovery.recordStop(
        backing,
        stoppingRuntimeId,
        saved ? "saved" : "save-failed",
        exitReason,
        reason === unpaidEndReason ? reason : null,
      );
    try {
      if (backing.kind === "on-box-vm") {
        await this.ports.backend.onBoxVmHost(backing.hostId).destroy();
        return;
      }
      if (this.ports.backend.state.container !== undefined)
        await this.ports.backend.state.container.destroy(new Error(reason));
    } catch (cause) {
      // The host may have ended it and lost the answer: ask what is there.
      const now = await this.afterFailedStop(backing, stoppingRuntimeId);
      if (now === "gone") return;
      if (now === "running")
        recovery.recordStop(
          backing,
          stoppingRuntimeId,
          "save-failed",
          exitReason,
        );
      else recovery.stopUnanswered(backing);
      throw cause;
    }
  }

  /** What became of a runtime whose stop threw. */
  private async afterFailedStop(
    backing: HostedBacking,
    runtimeId: string | undefined,
  ): Promise<"gone" | "running" | "unknown"> {
    if (backing.kind === "platform-container")
      return this.ports.backend.state.container?.running === true
        ? "running"
        : "gone";
    try {
      const state = await this.ports.backend
        .onBoxVmHost(backing.hostId)
        .state();
      return state.running &&
        (runtimeId === undefined || state.runtimeId === runtimeId)
        ? "running"
        : "gone";
    } catch (cause) {
      this.diagnostic("computer_stop_outcome_unreadable", "stop", cause);
      return "unknown";
    }
  }
}

export class ComputerStartCancelledError extends Error {
  constructor() {
    super("Start cancelled by the owner.");
    this.name = "ComputerStartCancelledError";
  }
}

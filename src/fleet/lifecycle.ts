import { RuntimeRecovery } from "../runtime-recovery.js";
import type { OnBoxVmExitEvent } from "../on-box-vm.js";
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
import { computerContainerSleepAfterMs } from "../container-policy.js";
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

/** What the owner reads after this Computer made room on a full server. */
export const madeRoomReason =
  "its server was full and a Pro Team's Computer needed the room. Your files were saved. Programs that were running have ended.";

/** vmd's own exit words for a stop fenced to one runtime (`discard`). */
const fencedStopReason = "owner restart";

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
    workspace: () => { push: (id: string) => Promise<number> };
    syncRecycledWorkspace: (
      backing: HostedBacking,
      runtimeId?: string,
    ) => Promise<void>;
    attachedBackends: () => readonly AttachedBackend[];
    describeBackends: () => AttachedBackendView[];
    requireHostedRoute: () => { backing: HostedBacking; id: string };
    containerRunning: (backing: HostedBacking) => Promise<boolean>;
    /** The Computer's process record learns that this backend went to sleep. */
    endedByIdleSleep: (backendId: string) => void;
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

export const saveAndStopForBumpSchema = z.strictObject({
  hostId: z.string().min(1),
  runtimeId: z.string().min(1),
  deadlineAt: z.number().int().nonnegative(),
});
export type SaveAndStopForBumpInput = z.infer<typeof saveAndStopForBumpSchema>;
/** Only `stopped` ended the Computer; every other answer left it as it was. */
export type SaveAndStopForBumpResult =
  "stopped" | "superseded" | "expired" | "busy";

/** The deadline passed before the stop was sent, so it was not sent. */
class BumpExpiredError extends Data.TaggedError("BumpExpiredError") {}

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

const vmRecycleAfterMs = 23 * 60 * 60 * 1_000;
const vmRecycleQuietMs = 30_000;
const runtimeWatchSchema = z.lazy(() =>
  z.coerce.number().int().min(1_000).max(3_600_000).catch(60_000),
);
function runtimeWatchDelay(
  delivered: boolean,
  running: number,
  watchMs: number,
): number | null {
  if (running > 0) return delivered ? watchMs : 1_000;
  return delivered ? null : 30_000;
}

class ComputerVmRecycleError extends Data.TaggedError(
  "ComputerVmRecycleError",
)<{
  readonly cause: unknown;
}> {}

/** A grant refused before native execution. The host maps it to its public error. */
export class FleetGrantRefused extends Error {
  constructor() {
    super("Computer grant refused");
    this.name = "FleetGrantRefused";
  }
}

/** One transport bridge for host activity and terminal socket lifetime. */
export function trackComputerResponse(
  response: Response,
  options: Readonly<{
    traffic?: () => void;
    terminal?:
      (() => Readonly<{ traffic: () => void; detach: () => void }>) | undefined;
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
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          controller.close();
        } else {
          const chunk = z.instanceof(Uint8Array).parse(result.value);
          if (chunk.byteLength > 0) recordTraffic();
          controller.enqueue(chunk);
        }
      } catch (cause) {
        controller.error(cause);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Runtime activity, interval observations and recycling under host-issued grants. */
export class FleetLifecycle {
  readonly usage: ComputerRuntimeUsage;
  readonly #watchMs: number;
  readonly #wakes: DurableWakes;
  #hostedOperations = 0;
  /** Terminal sockets open right now: a person is attached, however quiet. */
  #openSockets = 0;
  /** Failed idle saves in a row, per runtime. */
  #idleStopFailures = new Map<string, number>();
  #startingHosted = 0;
  #lastHostedActivity = Date.now();
  #recycling: Promise<ComputerVmRecycleError | undefined> | undefined;
  #observing: Promise<HostedBacking[]> | undefined;
  #stopping: Promise<void> | undefined;
  /** Stops under way that already own this runtime's end. */
  #destroying = 0;
  #recycleRuntimeId: string | undefined;
  #facts: FleetLifecycleFact[] = [];

  constructor(private readonly ports: FleetLifecyclePorts) {
    this.#wakes = new DurableWakes({ storage: ports.storage, sources: [] });
    this.#watchMs = runtimeWatchSchema.parse(ports.runtimeWatchMs ?? 60_000);
    this.usage = new ComputerRuntimeUsage(ports.storage.sql, this.#watchMs);
  }
  get recycleRuntimeId(): string | undefined {
    return this.#recycleRuntimeId;
  }
  /** A successful stop cannot race an admitted boot or in-flight operation. */
  get hasPendingOperations(): boolean {
    return (
      this.#hostedOperations > 0 ||
      this.#startingHosted > 0 ||
      this.#recycling !== undefined
    );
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
  private beginHostedStart(): () => void {
    this.#startingHosted++;
    return () => {
      this.#startingHosted--;
    };
  }

  /** Start the selected hosted backend under the host's admission and slot policy. */
  async startHostedComputer(
    admitted: (
      backing: HostedBacking,
      run: () => Promise<void>,
    ) => Promise<void>,
  ) {
    const hosted = this.ports.backend.requireHostedRoute();
    const finish = this.beginHostedStart();
    try {
      await admitted(hosted.backing, async () => {
        await this.ports.backend.workspace().push(hosted.id);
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
   * with a boot or operation in flight is refused rather than cut off.
   */
  async stopHostedComputer(): Promise<
    { state: "sleeping" } | { error: "busy" }
  > {
    await this.awaitRuntimeMaintenance();
    if (this.hasPendingOperations) return { error: "busy" };
    const hosted = this.ports.backend.requireHostedRoute();
    this.usage.ensure();
    await this.recordOpenGuestActivity();
    if (await this.ports.backend.containerRunning(hosted.backing)) {
      await this.destroyRuntime(
        hosted.backing,
        "Computer stopped by its owner",
      );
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
        if (runtime.exit?.code === "scratch_pool_full")
          stoppedReason = poolFullReason;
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
      return { state: "sleeping" as const, reason: stoppedReason };
    return {
      state: backends.some((backend) => backend.status === "online")
        ? ("running" as const)
        : ("sleeping" as const),
    };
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
  ): Promise<T> {
    const token = this.usage.slotToken();
    await this.awaitRuntimeMaintenance();
    if (
      checkComputerGrant(grant, {
        computerId: this.ports.computerId ?? "",
        action: "start",
        now: Date.now(),
      }).kind !== "admitted"
    )
      throw new FleetGrantRefused();
    this.#hostedOperations++;
    try {
      this.usage.touchActivity(backing, Date.now());
      return await run();
    } finally {
      this.#hostedOperations--;
      this.#lastHostedActivity = Date.now();
      this.usage.touchActivity(backing, this.#lastHostedActivity);
      if (backing.kind === "on-box-vm") {
        if (this.#hostedOperations === 0 && !this.usage.hasOpen(backing))
          this.#facts.push({ kind: "reservation.release", token });
      } else if (
        this.#hostedOperations === 0 ||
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

  /** Transport traffic advances activity; an idle open connection does not. */
  trackResponse(
    backing: HostedBacking,
    response: Response,
    options: Readonly<{ terminal?: boolean }> = {},
  ): Response {
    let lastRecordedAt = Date.now();
    return trackComputerResponse(response, {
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
   * host's 24 hour backstop. Arming is earliest-wins, so this never delays an
   * earlier wake.
   */
  async keepRuntimeWatch(): Promise<void> {
    this.usage.ensure();
    if (this.usage.open().length > 0)
      await this.armRuntimeWatch(Date.now() + this.#watchMs);
  }

  private async finishVmRecycle(): Promise<void> {
    for (const row of this.usage.pendingRecycles()) {
      const backing = row.backing;
      const token = this.usage.slotToken(row.runtimeId);
      const current = await this.ports.backend
        .onBoxVmHost(backing.hostId)
        .state();
      if (!(current.running && current.runtimeId === row.runtimeId)) {
        this.usage.observe(row.runtimeId, {
          running: false,
          at: this.billedThrough(row.runtimeId, row.requestedAt),
        });
        if (current.running && current.runtimeId !== null)
          this.containerRuntimeStarted({
            runtimeId: current.runtimeId,
            backing,
            size: row.size,
            startedAt: Date.now(),
          });
      }
      if (
        !current.running &&
        this.#hostedOperations === 0 &&
        !this.usage.hasAnyOpen()
      )
        this.#facts.push({
          kind: "reservation.release",
          token,
        });
      this.usage.finishRecycle(row.runtimeId);
    }
  }

  private async recycleQuietVms(grant: ComputerGrant | null): Promise<void> {
    if (
      this.#hostedOperations > 0 ||
      Date.now() - this.#lastHostedActivity < vmRecycleQuietMs
    )
      return;
    const candidates = this.usage.recycleCandidates(
      Date.now() - vmRecycleAfterMs,
    );
    for (const row of candidates) {
      const backing = row.backing;
      if (
        backing.kind !== "on-box-vm" ||
        grant === null ||
        checkComputerGrant(grant, {
          computerId: this.ports.computerId ?? "",
          action: "start",
          now: Date.now(),
        }).kind !== "admitted"
      )
        continue;
      const inventory = await this.ports.backend
        .onBoxVmHost(backing.hostId)
        .inventory();
      const vm = inventory.find(
        (entry) => entry.id === this.ports.backend.state.id.toString(),
      );
      if (
        vm === undefined ||
        !vm.running ||
        vm.runtimeId !== row.runtimeId ||
        Date.now() - vm.lastActive < vmRecycleQuietMs
      )
        continue;
      this.#recycleRuntimeId = row.runtimeId;
      try {
        await this.ports.backend.syncRecycledWorkspace(backing);
        const current = await this.ports.backend
          .onBoxVmHost(backing.hostId)
          .state();
        if (!current.running || current.runtimeId !== row.runtimeId) continue;
        this.usage.requestRecycle(row.runtimeId, backing, row.size, Date.now());
        await this.armRuntimeWatch(Date.now() + vmRecycleQuietMs);
        const started = await this.ports.backend
          .hostedContainerHost(backing)
          .restart({}, false, row.runtimeId);
        this.#recycleRuntimeId = started.runtimeId;
        await this.finishVmRecycle();
        await this.ports.backend.syncRecycledWorkspace(backing);
      } finally {
        this.#recycleRuntimeId = undefined;
        await this.finishVmRecycle();
      }
    }
  }

  /** Whether this Computer is metered without fresh activity: a dispatch is
   * in flight, or its owner opted into Keep awake. */
  private get awake(): boolean {
    return (
      this.#hostedOperations > 0 ||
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
   */
  private async recordGuestActivity(
    runtimeId: string,
    backing: HostedBacking,
    now: number,
  ): Promise<void> {
    if (backing.kind !== "on-box-vm") return;
    const inventory = await this.ports.backend
      .onBoxVmHost(backing.hostId)
      .inventory();
    const vm = inventory.find(
      (entry) => entry.id === this.ports.backend.state.id.toString(),
    );
    if (vm?.runtimeId !== runtimeId) return;
    this.usage.touchActivity(backing, Math.min(vm.lastActive, now));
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
      try {
        // Save the files before the runtime goes: a failed save keeps it up.
        // A write made directly on the VM (SSH, a served port) between this
        // save and the destroy is lost: an accepted, save-length window.
        await this.destroyRuntime(backing, "Computer idle timeout");
        this.#idleStopFailures.delete(runtimeId);
      } catch (cause) {
        const failures = (this.#idleStopFailures.get(runtimeId) ?? 0) + 1;
        this.#idleStopFailures.set(runtimeId, failures);
        this.diagnostic("computer_idle_stop_failed", "idle_stop", cause);
        // A save that keeps failing leaves the Computer up until the host's
        // 24 hour backstop ends it unsaved: say so before that.
        if (failures >= 3)
          this.diagnostic("computer_idle_stop_stuck", "idle_stop_stuck", cause);
        return { running: true, at: this.billedThrough(runtimeId, now) };
      }
      // The sleep ended every command still running on this backend; say so.
      this.ports.backend.endedByIdleSleep(attachedBackendId(backing));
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
   * Stop this Computer so another can start, but only with its files saved.
   * It saves twice: the second, short save takes what the guest wrote during the
   * first. The stop names the runtime, so a replacement is never ended. A failed
   * or late save rejects or answers `expired` and the Computer keeps running.
   * New operations wait here and then run on it, or wake it.
   */
  async saveAndStopForBump(
    raw: SaveAndStopForBumpInput,
    processesEnded: (backendId: string) => void,
  ): Promise<SaveAndStopForBumpResult> {
    const input = saveAndStopForBumpSchema.parse(raw);
    await this.awaitRuntimeMaintenance();
    const stopping = this.performBumpStop(input, processesEnded);
    // Waiting operations only need the end of this attempt, not its failure.
    this.#stopping = stopping.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await stopping;
    } finally {
      this.#stopping = undefined;
    }
  }

  private async performBumpStop(
    input: SaveAndStopForBumpInput,
    processesEnded: (backendId: string) => void,
  ): Promise<SaveAndStopForBumpResult> {
    this.usage.ensure();
    if (Date.now() >= input.deadlineAt) return "expired";
    const row = this.usage
      .open()
      .find((runtime) => runtime.runtimeId === input.runtimeId);
    if (
      row?.backing.kind !== "on-box-vm" ||
      row.backing.hostId !== input.hostId
    )
      return "superseded";
    if (this.hasPendingOperations || this.#destroying > 0) return "busy";
    const { backing, runtimeId } = row;
    const now = Date.now();
    const token = this.usage.slotToken(runtimeId);
    await this.recordGuestActivityBestEffort(runtimeId, backing, now);
    for (let save = 0; save < 2; save++) {
      await this.ports.backend.syncRecycledWorkspace(backing, runtimeId);
      if (Date.now() >= input.deadlineAt) return "expired";
    }
    const stopped = await this.discardSavedVm(
      this.ports.backend.onBoxVmHost(input.hostId),
      backing,
      runtimeId,
      () => {
        if (Date.now() >= input.deadlineAt) throw new BumpExpiredError();
      },
    );
    if (stopped !== "stopped") return stopped;
    processesEnded(attachedBackendId(backing));
    this.closeStoppedRuntime(runtimeId, token, now);
    return "stopped";
  }

  /**
   * End one saved VM. Why it stopped is durable before the host is asked, so an
   * object that dies between the two still tells the owner; a VM that turns out
   * to be running takes that back.
   */
  private async discardSavedVm(
    host: Pick<OnBoxVmContainerHost, "state" | "discardForRestart">,
    backing: HostedBacking,
    runtimeId: string,
    beforeStop: () => void,
  ): Promise<"stopped" | "superseded" | "expired"> {
    const recovery = new RuntimeRecovery(this.ports.storage);
    const keep = () => {
      this.ports.storage.transactionSync(() => {
        this.usage.bumpWithdrawn(runtimeId);
        recovery.recordStop(
          backing,
          runtimeId,
          "save-failed",
          fencedStopReason,
        );
      });
    };
    this.ports.storage.transactionSync(() => {
      this.usage.bumping(runtimeId);
      recovery.recordStop(backing, runtimeId, "saved", fencedStopReason);
    });
    const request = { sent: false };
    try {
      const stopped = await host.discardForRestart(runtimeId, () => {
        beforeStop();
        request.sent = true;
      });
      if (stopped) return "stopped";
    } catch (cause) {
      // The host may have stopped it and lost the answer: ask what is there.
      if (request.sent) {
        const current = await host.state();
        if (!current.running || current.runtimeId !== runtimeId)
          return "stopped";
      }
      keep();
      if (cause instanceof BumpExpiredError) return "expired";
      throw cause;
    }
    // The host refused: this runtime is already ending or gone, by another hand.
    keep();
    return "superseded";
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
    const token = this.usage.slotToken(runtimeId);
    await this.recordGuestActivity(runtimeId, row.backing, now);
    if (!this.sleepDue(runtimeId, now)) return;
    await this.destroyRuntime(row.backing, "Computer idle timeout");
    this.ports.backend.endedByIdleSleep(attachedBackendId(row.backing));
    this.closeStoppedRuntime(runtimeId, token, now);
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
      const exit = this.usage.exit(backing);
      if (exit?.code === "scratch_pool_full")
        return { state: "sleeping" as const, reason: poolFullReason };
    }
    if (this.usage.stoppedByBump())
      return { state: "sleeping" as const, reason: madeRoomReason };
    return { state: "sleeping" as const };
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
    if (!state.running && state.exit !== null)
      this.usage.recordExit(backing, { runtimeId, ...state.exit });
    return {
      running: state.running && state.runtimeId === runtimeId,
      exitedAt: Math.min(now, state.exit?.exitedAt ?? now),
    };
  }

  /** Native execution and host slot decisions wait until an idle stop is accounted for. */
  async awaitRuntimeMaintenance(): Promise<void> {
    while (
      this.#recycling !== undefined ||
      this.#observing !== undefined ||
      this.#stopping !== undefined
    ) {
      const error = await this.#recycling;
      if (error !== undefined) throw error;
      await this.#observing;
      await this.#stopping;
    }
  }

  /** Reconcile durable observations before the host delivers usage facts. */
  async observe(): Promise<HostedBacking[]> {
    await this.#stopping;
    await this.#recycling;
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
    await this.finishVmRecycle();
    return this.observeOpenRuntimes();
  }

  /** The host supplies current permission; this owner chooses quiet runtime candidates. */
  async recycle(grant: ComputerGrant | null): Promise<void> {
    if (this.#recycling !== undefined) return;
    const recycling = this.recycleQuietVms(grant).then(
      () => undefined,
      (cause: unknown) => {
        const error = new ComputerVmRecycleError({ cause });
        this.diagnostic("computer_vm_recycle_failed", "vm_recycle", error);
        return error;
      },
    );
    this.#recycling = recycling;
    try {
      await recycling;
    } finally {
      this.#recycling = undefined;
    }
  }

  async watch(delivered: boolean, running: number): Promise<void> {
    const delay = runtimeWatchDelay(delivered, running, this.#watchMs);
    if (delay !== null)
      await this.armRuntimeWatch(Date.now() + this.recycleWatchDelay(delay));
  }
  private recycleWatchDelay(delay: number): number {
    const oldest = this.usage.oldestVmStart();
    if (oldest === null) return delay;
    return Math.min(
      delay,
      Math.max(vmRecycleQuietMs, oldest + vmRecycleAfterMs - Date.now()),
    );
  }

  private async observeOpenRuntimes(
    allowIdleSleep = true,
  ): Promise<HostedBacking[]> {
    const token = this.usage.slotToken();
    const open = this.usage.open();
    const runningBackings: HostedBacking[] = [];
    for (const [index, row] of open.entries()) {
      const observed = await this.observeRuntime(
        row.runtimeId,
        row.backing,
        index === 0,
        allowIdleSleep,
      );
      if (observed.running) runningBackings.push(row.backing);
      this.usage.observe(row.runtimeId, observed);
    }
    if (
      open.length > 0 &&
      this.#hostedOperations === 0 &&
      runningBackings.length === 0
    )
      this.#facts.push({ kind: "reservation.release", token });
    return runningBackings;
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

  /** Stop requested backends; failures remain host-readable observations. */
  async stop(runningBackings: readonly HostedBacking[]): Promise<void> {
    await this.recordOpenGuestActivity();
    const stopped = await Promise.allSettled(
      runningBackings.map((backing) =>
        this.destroyRuntime(
          backing,
          "Computer usage delivery unavailable",
          "best-effort",
        ),
      ),
    );
    if (stopped.some((result) => result.status === "rejected"))
      this.diagnostic("computer_usage_stop_failed", "usage_stop");
    await this.observeOpenRuntimes(false);
  }

  /** Stop all known runtimes and report any still running. */
  async stopAll(reason: string): Promise<HostedBacking[]> {
    this.usage.ensure();
    await this.recordOpenGuestActivity();
    const backings = this.usage.open().map(({ backing }) => backing);
    await Promise.all(
      backings.map((backing) =>
        this.destroyRuntime(backing, reason, "best-effort"),
      ),
    );
    if (
      this.ports.backend.state.container?.running === true &&
      backings.length === 0
    )
      await this.destroyRuntime(
        { kind: "platform-container" },
        reason,
        "best-effort",
      );
    return this.observeOpenRuntimes(false);
  }
  private async saveBeforeEnforcementStop(
    backing: HostedBacking,
    runtimeId: string | undefined,
  ): Promise<{ saved: true } | { saved: false; cause: unknown }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.ports.backend.syncRecycledWorkspace(backing, runtimeId),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new DOMException(
                "Computer enforcement save timed out after 10000 ms",
                "TimeoutError",
              ),
            );
          }, 10_000);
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
    save: "required" | "best-effort" = "required",
  ): Promise<void> {
    this.#destroying++;
    try {
      await this.performDestroy(backing, reason, save);
    } finally {
      this.#destroying--;
    }
  }

  private async performDestroy(
    backing: HostedBacking,
    reason: string,
    save: "required" | "best-effort",
  ): Promise<void> {
    // Never connect/sync a sleeping runtime merely to stop it again.
    const running =
      backing.kind === "on-box-vm"
        ? (await this.ports.backend.onBoxVmHost(backing.hostId).state()).running
        : this.ports.backend.state.container?.running === true;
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
      if (save === "required") {
        try {
          await this.ports.backend.syncRecycledWorkspace(backing, runtimeId);
          saved = true;
        } catch (cause) {
          throw new ComputerSaveFailedError(cause);
        }
      } else {
        const result = await this.saveBeforeEnforcementStop(backing, runtimeId);
        saved = result.saved;
        if (!result.saved)
          this.diagnostic(
            "computer_enforcement_save_lost",
            reason,
            result.cause,
          );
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
      );
    try {
      if (backing.kind === "on-box-vm") {
        await this.ports.backend.onBoxVmHost(backing.hostId).destroy();
        return;
      }
      if (this.ports.backend.state.container !== undefined)
        await this.ports.backend.state.container.destroy(new Error(reason));
    } catch (cause) {
      recovery.recordStop(
        backing,
        stoppingRuntimeId,
        "save-failed",
        exitReason,
      );
      throw cause;
    }
  }
}

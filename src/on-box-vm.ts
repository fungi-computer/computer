import { answerWithin } from "@fungi.computer/cairn/deadline";
import type {
  IWorkspaceContainerAPI,
  ContainerRuntimeInfo,
  WorkspaceRef,
} from "@fungi.computer/cloudflare-computer/backends/container";
import { z } from "zod";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { computerSizeSchema, type ComputerSize } from "./computer-backends.js";
import * as Data from "effect/Data";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  SeamReplayPartitions,
  importSeamSigner,
  importSeamVerifiers,
  seamBodyDigest,
  seamHeader,
  signSeamRequest,
  unsignedPayload,
  verifySeamRequest,
  type SeamReplayStore,
  type SeamSigner,
  type SeamVerifiers,
} from "@fungi.computer/seam";

/**
 * The on-box VM backing of a Computer's container.
 *
 * The container backing runs the unmodified Computer image (computerd plus
 * the terminal server) and speaks to it through the library's container host
 * seam, `IWorkspaceContainerAPI`. On Cloudflare that host is the platform
 * container. Here it is one Firecracker microVM that a host service
 * (`tooling/celld-platform/computer-vm/vmd.mjs`) runs on one of our own
 * machines. The Computer contract, its capabilities and the container
 * backend are unchanged; only the host behind the seam differs.
 *
 * Two doors cross the machine boundary, both mutually authenticated with
 * Ed25519 request signatures (`@fungi.computer/seam`):
 * - this Durable Object asks the host service to start, stop, inspect and
 *   intercept its VM and reaches the VM's ports through it (signed with the
 *   platform seam key the host pins);
 * - the host service forwards the VM's intercepted HTTP(S) to
 *   `/__computer-vm/<id>/…` on this Worker (signed with the host key this
 *   Worker pins in its host registry), which hands it to the same
 *   `WorkspaceProxy` entrypoint the platform container interception uses.
 */
export type OnBoxVmEnv = Readonly<{
  /** Public host registry: `{ hostId: { origin, publicKey } }` as JSON. */
  COMPUTER_VM_HOSTS?: string;
  /** Secret: `keyId:base64(pkcs8 Ed25519)`, the platform seam signing key. */
  COMPUTER_VM_SIGNING_KEY?: string;
  /** A standalone Computer Worker's host; Hub chooses per Computer instead. */
  COMPUTER_VM_DEFAULT_HOST?: string;
  /** Cloudflare Access service token for the host Tunnel. Both values are secrets. */
  COMPUTER_VM_ACCESS_CLIENT_ID?: string;
  COMPUTER_VM_ACCESS_CLIENT_SECRET?: string;
}>;

function accessHeaders(env: OnBoxVmEnv) {
  const id = env.COMPUTER_VM_ACCESS_CLIENT_ID;
  const secret = env.COMPUTER_VM_ACCESS_CLIENT_SECRET;
  if (id === undefined && secret === undefined) return {};
  const pair = z.tuple([z.string(), z.string()]).safeParse([id, secret]);
  if (!pair.success)
    throw new OnBoxVmUnavailableError("access", 503, "incomplete Access token");
  return {
    "CF-Access-Client-Id": pair.data[0],
    "CF-Access-Client-Secret": pair.data[1],
  };
}

const hostIdSchema = z.lazy(() =>
  z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
);
const hostRegistrySchema = z.lazy(() =>
  z.record(
    hostIdSchema,
    z.strictObject({
      origin: z
        .url({ protocol: /^https?$/ })
        .transform((value) => new URL(value).origin),
      publicKey: z.base64().length(44),
    }),
  ),
);
type HostRegistry = z.infer<typeof hostRegistrySchema>;

/** Where one Computer's VM runs: a host from the registry. Secret-free. */
export type OnBoxVmPlacement = Readonly<{ hostId: string; origin: string }>;

const registries = new Map<string, HostRegistry>();
function hostRegistry(env: OnBoxVmEnv): HostRegistry {
  const raw = env.COMPUTER_VM_HOSTS ?? "{}";
  let registry = registries.get(raw);
  if (registry === undefined) {
    registry = hostRegistrySchema.parse(JSON.parse(raw));
    registries.set(raw, registry);
  }
  return registry;
}

/** The registered host `hostId`, or `undefined` when this Worker has none. */
export function onBoxVmPlacement(
  env: OnBoxVmEnv,
  hostId: string | undefined,
): OnBoxVmPlacement | undefined {
  if (hostId === undefined) return undefined;
  const host = hostRegistry(env)[hostIdSchema.parse(hostId)];
  return host === undefined ? undefined : { hostId, origin: host.origin };
}

/** The deployment names no such host: it was retired, or never registered. */
export class OnBoxVmHostUnregisteredError extends Error {
  constructor(hostId: string) {
    super(`Computer VM host ${hostId} is not registered`);
    this.name = "OnBoxVmHostUnregisteredError";
  }
}

/** The host service refused an operation; `status` is its HTTP answer. */
export class OnBoxVmUnavailableError extends Error {
  /** The host's typed refusal, such as `scratch_capacity`; null when it names none. */
  readonly hostCode: string | null;
  readonly hostResource: "disk" | "memory" | null;
  constructor(
    readonly operation: string,
    readonly status: number,
    /** The host's own words, up to 200 characters. */
    readonly detail = "",
  ) {
    super(
      `On-box Computer VM ${operation} failed with HTTP ${String(status)}${detail ? `: ${detail}` : ""}`,
    );
    this.name = "OnBoxVmUnavailableError";
    const body = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({
          code: Schema.String,
          resource: Schema.optional(Schema.String),
        }),
      ),
    )(detail);
    this.hostCode = Option.isSome(body) ? body.value.code : null;
    this.hostResource =
      this.hostCode === "scratch_capacity"
        ? Option.isSome(body) && body.value.resource === "memory"
          ? "memory"
          : "disk"
        : null;
  }
}

const signers = new Map<string, Promise<SeamSigner>>();
function seamSigner(env: OnBoxVmEnv): Promise<SeamSigner> {
  const secret = env.COMPUTER_VM_SIGNING_KEY;
  if (secret === undefined)
    return Promise.reject(
      new OnBoxVmUnavailableError("sign", 503, "no seam signing key"),
    );
  let signer = signers.get(secret);
  if (signer === undefined) {
    signer = importSeamSigner(secret);
    signers.set(secret, signer);
  }
  return signer;
}

const verifierSets = new Map<string, Promise<SeamVerifiers>>();
function hostVerifiers(env: OnBoxVmEnv): Promise<SeamVerifiers> {
  const raw = env.COMPUTER_VM_HOSTS ?? "{}";
  let verifiers = verifierSets.get(raw);
  if (verifiers === undefined) {
    verifiers = importSeamVerifiers(
      Object.fromEntries(
        Object.entries(hostRegistry(env)).map(([hostId, host]) => [
          hostId,
          host.publicKey,
        ]),
      ),
    );
    verifierSets.set(raw, verifiers);
  }
  return verifiers;
}

/** The audience a host service verifies: requests for this host only. */
const vmHostAudience = (hostId: string) => `computer-vm-host:${hostId}`;
/** The audience this Worker's ingress door verifies. */
const vmIngressAudience = "computer-vm-ingress";

/** Why vmd itself ended a VM, when its owner is told more than "it stopped". */
const vmExitCodeSchema = z.enum([
  "scratch_pool_full",
  "host_update_unsaved",
  "host_out_of_memory",
  "computer_out_of_memory",
]);

const exitSchema = z.lazy(() =>
  z.strictObject({
    reason: z.string().max(1_024),
    code: vmExitCodeSchema.exactOptional(),
    exitedAt: z.number().int().nonnegative(),
  }),
);
export const onBoxVmExitEventSchema = z.strictObject({
  runtimeId: z.string().min(1).max(128),
  reason: z.string().max(1_024),
  code: vmExitCodeSchema.exactOptional(),
  exitedAt: z.number().int().nonnegative(),
});
export type OnBoxVmExitEvent = z.output<typeof onBoxVmExitEventSchema>;

const vmStateSchema = z.strictObject({
  healthy: z.boolean().exactOptional(),
  running: z.boolean(),
  runtimeId: z.string().min(1).max(128).nullable(),
  exit: exitSchema.nullable(),
});
export type OnBoxVmState = z.infer<typeof vmStateSchema>;
const vmInventorySchema = z.array(
  vmStateSchema.extend({
    id: z.string().regex(/^[0-9a-f]{64}$/),
    name: z.string(),
    lastActive: z.number().int().nonnegative(),
    size: computerSizeSchema,
  }),
);
export type OnBoxVmInventory = z.infer<typeof vmInventorySchema>;
/**
 * What a host runs, and how many more VMs its disk can take, both read at once.
 * `startsLeft` is null for a host whose disk sets no number.
 */
export type OnBoxVmHostRoom = Readonly<{
  vms: OnBoxVmInventory;
  startsLeft: number | null;
  memoryRoomBytes?: number | null;
}>;
const startsLeftSchema = z
  .string()
  .regex(/^\d{1,6}$/u)
  .transform(Number)
  .nullable();
const memoryRoomBytesSchema = z
  .string()
  .regex(/^[0-9]+$/u)
  .transform(Number)
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));
const vmStartSchema = z.lazy(() =>
  z.strictObject({
    runtimeId: z.string().min(1).max(128),
  }),
);

export type OnBoxVmOperation =
  | "status"
  | "start"
  | "restart"
  | "healthy"
  | "discard"
  | "discard-cold"
  | "destroy"
  | "intercept"
  | "inventory"
  | "ssh-certificate";

/** vmd's signed answer: a user certificate for this VM and its per-boot host key. */
const vmSshCertificateSchema = z.strictObject({
  certificate: z.string().min(1).max(4_096),
  serial: z.string().regex(/^\d{1,20}$/u),
  // The host sends its `.pub` line, comment (the VM id) and all. A known_hosts
  // entry takes the key type and key only, and installed CLIs accept no more.
  hostKey: z
    .string()
    .max(1_024)
    .regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [^\r\n]*)?$/u)
    .transform((line) => line.split(" ", 2).join(" ")),
});
export type OnBoxVmSshCertificate = z.infer<typeof vmSshCertificateSchema>;

/**
 * The host's longest idle window. It leaves idle sleep to ComputerDO: vmd then
 * never ends a VM for being quiet, only one whose Computer has not asked about
 * it for a day.
 */
const vmHostSleepBackstopMs = 24 * 60 * 60 * 1_000;

/** A bounded control-plane wait, not the VM's execution or allocation lifetime. */
const vmControlTimeoutMs = 60_000;

/** The host's outcome is unknown after a timeout; this is not evidence of offline. */
export class OnBoxVmTimeoutError extends Data.TaggedError(
  "OnBoxVmTimeoutError",
)<{
  readonly operation: OnBoxVmOperation;
  readonly timeoutMs: number;
}> {
  override get message(): string {
    return `On-box Computer VM ${this.operation} timed out after ${String(this.timeoutMs)} ms; host outcome unknown`;
  }
}

/** No answer reached us: the connection to the host was refused or dropped. */
export class OnBoxVmUnreachableError extends Error {
  constructor(
    readonly operation: OnBoxVmOperation,
    cause: unknown,
  ) {
    super(`On-box Computer VM ${operation} could not reach the host`, {
      cause,
    });
    this.name = "OnBoxVmUnreachableError";
  }
}

/** The host service's request bodies: a boot, or one interception to install. */
type VmRequestBody =
  | Readonly<Record<string, never>>
  | Readonly<{ runtimeId: string; restored?: true }>
  | Readonly<{
      env: Record<string, string>;
      enableInternet: boolean;
      sleepAfterMs: number;
      expectedRuntimeId?: string;
      size: ComputerSize;
    }>
  | Readonly<{ host: string; workspace: WorkspaceRef }>
  | Readonly<{ all: true; token: string; workspace: WorkspaceRef }>
  | Readonly<{ publicKey: string; keyId: string }>;

function vmBodyBytes(body: VmRequestBody | undefined): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    new TextEncoder().encode(body === undefined ? "" : JSON.stringify(body)),
  );
}

async function signedVmRequest(
  env: OnBoxVmEnv,
  placement: OnBoxVmPlacement,
  url: string,
  body: VmRequestBody | undefined,
): Promise<RequestInit> {
  const method = body === undefined ? "GET" : "POST";
  const bytes = vmBodyBytes(body);
  const headers = new Headers({
    ...accessHeaders(env),
    [seamHeader]: await signSeamRequest(
      await seamSigner(env),
      vmHostAudience(placement.hostId),
      method,
      url,
      await seamBodyDigest(bytes),
    ),
  });
  if (body !== undefined) headers.set("content-type", "application/json");
  headers.set("x-computer-vm-health", "1");
  return body === undefined
    ? { method, headers }
    : { method, headers, body: bytes };
}

class VmColdRestartUnsupported extends Error {
  readonly code = "computer_unresponsive";
  constructor(
    readonly runtimeId: string,
    cause: unknown,
  ) {
    super(
      "This Computer host needs an update before it can safely stop a Computer that has not started. Its files have been kept.",
      { cause },
    );
    this.name = "VmColdRestartUnsupported";
  }
}

/** One Durable Object's view of its microVM through the host service. */
export class OnBoxVmContainerHost implements IWorkspaceContainerAPI {
  #memoryAdmissionSupported: boolean | undefined;
  #restoredRuntimeId: string | undefined;
  readonly #placement: OnBoxVmPlacement;
  readonly #env: OnBoxVmEnv;
  readonly #vmId: string;
  readonly #size: (() => ComputerSize) | undefined;
  /**
   * `size` names the Computer's size at each boot; a host built only to read
   * or stop VMs omits it and cannot boot one.
   */
  constructor(
    placement: OnBoxVmPlacement,
    env: OnBoxVmEnv,
    vmId: string,
    size?: () => ComputerSize,
  ) {
    this.#size = size;
    this.#placement = placement;
    this.#env = env;
    this.#vmId = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(vmId);
  }

  #call<T>(
    operation: OnBoxVmOperation,
    schema: z.ZodType<T>,
    body?: VmRequestBody,
    beforeSend?: () => void,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.#request(
      operation,
      async (response) => schema.parse(await response.json()),
      body,
      beforeSend,
      signal,
    );
  }

  async #request<T>(
    operation: OnBoxVmOperation,
    read: (response: Response) => Promise<T>,
    body?: VmRequestBody,
    beforeSend?: () => void,
    caller?: AbortSignal,
  ): Promise<T> {
    caller?.throwIfAborted();
    let path = `/vms/${this.#vmId}`;
    if (operation === "inventory") path = "/vms";
    else if (operation !== "status") path += `/${operation}`;
    const url = `${this.#placement.origin}${path}`;
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
    }, vmControlTimeoutMs);
    const signal =
      caller === undefined
        ? deadline.signal
        : AbortSignal.any([caller, deadline.signal]);
    try {
      const signed = await signedVmRequest(
        this.#env,
        this.#placement,
        url,
        body,
      );
      signal.throwIfAborted();
      beforeSend?.();
      const response = await fetch(url, {
        ...signed,
        signal,
      }).catch((cause: unknown) => {
        throw new OnBoxVmUnreachableError(operation, cause);
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 400);
        throw new OnBoxVmUnavailableError(operation, response.status, detail);
      }
      this.#memoryAdmissionSupported = response.headers.has(
        "x-computer-vm-memory-room-bytes",
      );
      return await read(response);
    } catch (cause) {
      caller?.throwIfAborted();
      if (signal.aborted)
        throw new OnBoxVmTimeoutError({
          operation,
          timeoutMs: vmControlTimeoutMs,
        });
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  }

  async #boot(
    operation: "start" | "restart",
    env: Record<string, string>,
    enableInternet: boolean,
    restart?: { expectedRuntimeId: string },
  ) {
    if (this.#size === undefined)
      throw new Error("This on-box VM host was built without a Computer size");
    const previous = operation === "start" ? await this.state() : null;
    const started = await this.#call(operation, vmStartSchema, {
      env,
      enableInternet,
      sleepAfterMs: vmHostSleepBackstopMs,
      size: this.#size(),
      ...restart,
    });
    const runtime: ContainerRuntimeInfo = { runtimeId: started.runtimeId };
    if (
      !previous?.running &&
      previous?.exit &&
      previous.runtimeId !== started.runtimeId
    )
      runtime.recoveredFrom = previous.exit;
    return runtime;
  }

  /** Signed host-wide inventory; includes VMs outside this Hub's directory. */
  async inventory(): Promise<OnBoxVmInventory> {
    return (await this.room()).vms;
  }

  /** The inventory with the room left beside it, for whoever admits starts. */
  room(): Promise<OnBoxVmHostRoom> {
    return this.#request("inventory", async (response) => {
      const vms = vmInventorySchema.parse(await response.json());
      const startsLeft = startsLeftSchema.parse(
        response.headers.get("x-computer-vm-starts-left"),
      );
      const memory = response.headers.get("x-computer-vm-memory-room-bytes");
      if (memory === null) return { vms, startsLeft };
      return {
        vms,
        startsLeft,
        memoryRoomBytes: z
          .union([
            z.literal("max").transform(() => null),
            memoryRoomBytesSchema,
          ])
          .parse(memory),
      };
    });
  }

  start(
    env: Record<string, string>,
    enableInternet: boolean,
  ): Promise<ContainerRuntimeInfo> {
    return this.#boot("start", env, enableInternet);
  }

  async restart(
    env: Record<string, string>,
    enableInternet: boolean,
    expectedRuntimeId: string,
  ) {
    const current = await this.state();
    if (
      !current.running ||
      !expectedRuntimeId ||
      current.runtimeId !== expectedRuntimeId ||
      current.healthy !== false
    )
      throw new Error("The Computer changed before restart. Try again.");
    return this.#boot("restart", env, enableInternet, {
      expectedRuntimeId,
    });
  }

  /** Release a boot budget only after Workspace's full push has completed. */
  async markRestored(runtimeId: string): Promise<void> {
    if (this.#restoredRuntimeId === runtimeId) return;
    if (this.#memoryAdmissionSupported === undefined) await this.state();
    // An older host has no pending memory budget and rejects unknown fields.
    if (this.#memoryAdmissionSupported)
      await this.#call("healthy", z.strictObject({ ok: z.literal(true) }), {
        runtimeId,
        restored: true,
      });
    this.#restoredRuntimeId = runtimeId;
  }

  async markHealthy(runtimeId: string) {
    try {
      await this.#call("healthy", z.strictObject({ ok: z.literal(true) }), {
        runtimeId,
      });
    } catch (cause) {
      if (!(cause instanceof OnBoxVmUnavailableError && cause.status === 404))
        throw cause;
      // A refused signature also returns 404. Only an old supervisor
      // omits health from a successful state read.
      if ("healthy" in (await this.state())) throw cause;
    }
  }

  async discardForRestart(
    runtimeId: string,
    beforeDiscard: () => void,
    neverHealthy = false,
  ) {
    try {
      await this.#call(
        neverHealthy ? "discard-cold" : "discard",
        z.strictObject({ ok: z.literal(true) }),
        {
          runtimeId,
        },
        beforeDiscard,
      );
      return true;
    } catch (cause) {
      if (
        neverHealthy &&
        cause instanceof OnBoxVmUnavailableError &&
        cause.status === 404
      )
        throw new VmColdRestartUnsupported(runtimeId, cause);
      if (
        cause instanceof OnBoxVmUnavailableError &&
        (cause.status === 409 || cause.status === 404)
      )
        return false;
      throw cause;
    }
  }

  /** Stop a VM whose metered checkpoint cannot be funded or delivered. */
  destroy(): Promise<{ ok: true }> {
    return this.#call("destroy", z.strictObject({ ok: z.literal(true) }), {});
  }

  /** The VM as the host service sees it now. */
  state(signal?: AbortSignal): Promise<OnBoxVmState> {
    return this.#call("status", vmStateSchema, undefined, undefined, signal);
  }

  async status() {
    const { running, exit, runtimeId, healthy } = await this.state();
    return { running, exit, runtimeId, healthy: running && healthy !== false };
  }

  async exitInfo() {
    return (await this.state()).exit;
  }

  /** Whether the VM is running now; the platform container answers from `ctx.container.running`. */
  async running(signal?: AbortSignal): Promise<boolean> {
    return (await this.state(signal)).running;
  }

  async interceptOutboundHttp(host: string, workspace: WorkspaceRef) {
    await this.#call("intercept", z.strictObject({ ok: z.literal(true) }), {
      host,
      workspace,
    });
  }

  async interceptAllOutboundHttp(workspace: WorkspaceRef, token: string) {
    await this.#call("intercept", z.strictObject({ ok: z.literal(true) }), {
      all: true,
      token,
      workspace,
    });
  }

  /**
   * Ask the host to sign `publicKey` for this VM's guest sshd. The host signs
   * only this signed control request, names this VM as the one principal and
   * returns the VM's per-boot host key; who may ask is the caller's decision.
   */
  sshCertificate(input: {
    publicKey: string;
    keyId: string;
  }): Promise<OnBoxVmSshCertificate> {
    return this.#call("ssh-certificate", vmSshCertificateSchema, {
      publicKey: input.publicKey,
      keyId: input.keyId,
    });
  }

  fetchPort(port: number, input: RequestInfo | URL, init?: RequestInit) {
    return this.port(port).fetch(input, init);
  }

  /**
   * A guest port, reached through the host service: the VM has no address
   * this Worker can route to. The guest sees the logical authority the
   * caller named, as a platform container port does.
   */
  port(port: number): Fetcher {
    const target = z.number().int().min(1).max(65_535).parse(port);
    const fetcher: Fetcher = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const logical = new URL(request.url);
        const url = `${this.#placement.origin}/vms/${this.#vmId}/ports/${String(target)}${logical.pathname}${logical.search}`;
        const headers = new Headers(request.headers);
        for (const [key, value] of new Headers(accessHeaders(this.#env)))
          headers.set(key, value);
        headers.set("x-fungi-port-host", logical.host);
        headers.set(
          seamHeader,
          await signSeamRequest(
            await seamSigner(this.#env),
            vmHostAudience(this.#placement.hostId),
            request.method,
            url,
            unsignedPayload,
          ),
        );
        const forwarded = new Request(url, new Request(request, { headers }));
        return answerWithin(
          {
            service: "The Computer's server",
            ms: guestAnswerLimitMs,
            signal: request.signal,
          },
          (signal) => fetch(forwarded, { signal }),
        );
      },
      connect: () => {
        throw new OnBoxVmUnavailableError(
          "connect",
          501,
          "raw TCP to an on-box VM port is not offered",
        );
      },
    };
    return fetcher;
  }
}

/** A server on a Computer may think for long, but not for ever. */
const guestAnswerLimitMs = 5 * 60_000;

const ingressPath = /^\/__computer-vm\/([0-9a-f]{64})(\/.*)$/;
const egressUrlSchema = z.url({ protocol: /^https?$/ });
/** What vmd itself says about its VM, never a guest: a signed body, once. */
const hostNotices: ReadonlySet<string> = new Set([
  "/exited",
  "/save-stop",
  "/trust-ending",
]);
/** One replay history for a VM's guest traffic and one for its host's notices. */
const historiesPerVm = 2;
/** Slots one host's vmd can place (`maxSlots` in the celld VM instances). */
const vmSlotsPerHost = 16_000;

const ingressReplays = new Map<string, SeamReplayPartitions>();
/**
 * Ingress replay history, bounded per VM id. The id is part of the signed path,
 * so one guest's request rate fills only its own VM's history and never refuses
 * another VM on the same or another host. What the host says about that VM has a
 * history of its own, which no guest can reach, so a busy guest cannot keep its
 * own save or exit out. The ceiling is every VM the registered hosts can place.
 */
function ingressReplay(
  env: OnBoxVmEnv,
  vmId: string,
  notice: boolean,
): SeamReplayStore {
  const raw = env.COMPUTER_VM_HOSTS ?? "{}";
  let replays = ingressReplays.get(raw);
  if (replays === undefined) {
    replays = new SeamReplayPartitions(
      Math.max(1, Object.keys(hostRegistry(env)).length) *
        vmSlotsPerHost *
        historiesPerVm,
    );
    ingressReplays.set(raw, replays);
  }
  return replays.partition(notice ? `${vmId}:host` : vmId);
}

/** The Computer namespace the ingress door addresses by object id. */
export type ComputerObjects = Readonly<{
  idFromString: (id: string) => DurableObjectId;
  get: (id: DurableObjectId) => Readonly<{
    fetch: (request: Request) => Promise<Response>;
  }>;
}>;

/**
 * The host service's door into this Worker: a VM's intercepted request
 * reaches its Computer exactly as the platform container's interception
 * does through `WorkspaceProxy` (the `/ws` connect upgrade, or an egress
 * request carrying the workspace egress token and original URL). Returns
 * `undefined` for every other path so the caller's router continues.
 */
export function onBoxVmIngress(
  request: Request,
  env: OnBoxVmEnv,
  computers: ComputerObjects,
): Promise<Response> | undefined {
  const url = new URL(request.url);
  const match = ingressPath.exec(url.pathname);
  if (match === null) return undefined;
  const [, id = "", rest = "/"] = match;
  if (hostNotices.has(rest)) {
    const ingress = new Hono();
    ingress.use(
      bodyLimit({
        maxSize: 4096,
        onError: () => new Response(null, { status: 404 }),
      }),
    );
    ingress.post("*", (context) =>
      verifiedVmIngress(context.req.raw, env, computers, id, rest, url.search),
    );
    return Promise.resolve(ingress.fetch(request));
  }
  return verifiedVmIngress(request, env, computers, id, rest, url.search);
}

/** The verified host id of a signed ingress request, or undefined. */
async function ingressHost(
  request: Request,
  env: OnBoxVmEnv,
  vmId: string,
  digest: string | null = null,
): Promise<string | undefined> {
  try {
    return await verifySeamRequest(
      await hostVerifiers(env),
      vmIngressAudience,
      request.method,
      request.url,
      request.headers.get(seamHeader),
      digest,
      // Only a notice is signed over its body; everything else is guest traffic.
      ingressReplay(env, vmId, digest !== null),
    );
  } catch (cause) {
    console.error("VM seam verification refused", cause);

    return undefined;
  }
}

function vmCallbackTarget(target: URL): Response | null {
  // WorkspaceProxy's health and callback routes are the only local paths.
  const callback = /^\/__workspace_connect\/([0-9a-f-]{36})\/(health|ws)$/.exec(
    target.pathname,
  );
  if (vmHealthRequest(target, callback))
    return new Response("ok\n", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  const callbackToken = vmCallbackToken(callback);
  if (callbackToken !== undefined) {
    target.pathname = "/ws";
    target.searchParams.set("token", callbackToken);
  }
  if (target.pathname !== "/ws")
    return new Response("not found", { status: 404 });
  return null;
}

function vmHealthRequest(
  target: URL,
  callback: RegExpExecArray | null,
): boolean {
  return target.pathname === "/health" || callback?.[2] === "health";
}

function vmCallbackToken(callback: RegExpExecArray | null): string | undefined {
  return callback?.[1];
}

function vmEgressTarget(
  target: URL,
  headers: Headers,
  token: string,
  url: string | null,
): void {
  headers.set("x-workspace-egress-token", token);
  headers.set("x-workspace-egress-url", egressUrlSchema.parse(url));
  target.pathname = "/ws";
  target.search = "";
}

async function verifiedVmIngress(
  request: Request,
  env: OnBoxVmEnv,
  computers: ComputerObjects,
  id: string,
  rest: string,
  search: string,
): Promise<Response> {
  const notice = hostNotices.has(rest);
  if (notice && request.method !== "POST")
    return new Response(null, { status: 404 });
  const digest = notice
    ? await seamBodyDigest(await request.clone().arrayBuffer())
    : null;
  const hostId = await ingressHost(request, env, id, digest);
  if (hostId === undefined) return new Response(null, { status: 404 });
  const headers = new Headers(request.headers);
  headers.delete(seamHeader);
  const token = headers.get("x-computer-vm-egress-token");
  const egressUrl = headers.get("x-computer-vm-egress-url");
  headers.delete("x-computer-vm-egress-token");
  headers.delete("x-computer-vm-egress-url");
  const target = new URL(`${rest}${search}`, "http://computer.internal");
  if (notice) {
    target.search = "";
  } else if (token === null) {
    const response = vmCallbackTarget(target);
    if (response !== null) return response;
  } else vmEgressTarget(target, headers, token, egressUrl);
  // The Computer hands this to the backend of the host that signed it.
  target.pathname = `/__vm/${hostId}${target.pathname}`;
  const computer = computers.get(computers.idFromString(id));
  return computer.fetch(new Request(target, new Request(request, { headers })));
}

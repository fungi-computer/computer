import * as z from "zod";
import type { AppSetup } from "@fungi.computer/agar";

/**
 * A Computer is its SQLite Workspace. Execution backends are optional and
 * plural: this module owns their vocabulary, their stable Workspace backend
 * ids, and the one routing decision that picks a backend for a command.
 *
 * Every shape here is secret-free. A hosted backing names a registered host
 * id at most; a local backend carries its device's public key and two display
 * labels, never a path on the member's machine.
 */
const hostIdSchema = z.lazy(() =>
  z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
);
const labelSchema = z.lazy(() => z.string().trim().min(1).max(256));

/**
 * A Computer's size, chosen at creation. It selects the on-box VM's vCPUs and
 * memory and the retail price. Platform containers have one fixed instance
 * type and ignore it. The resources behind each name live in
 * `container/resource-bounds.mjs`, which the VM host also reads.
 */
export const computerSizeSchema = z.enum(["small", "default", "large"]);
export type ComputerSize = z.infer<typeof computerSizeSchema>;
export const defaultComputerSize: ComputerSize = "default";

/** A backend the platform runs: a Cloudflare container or an on-box VM. */
export const hostedBackingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("platform-container") }),
  z.strictObject({ kind: z.literal("on-box-vm"), hostId: hostIdSchema }),
]);
export type HostedBacking = z.infer<typeof hostedBackingSchema>;

/** A member's machine, attached with a device key that never leaves it. */
export const localBackendSchema = z.strictObject({
  kind: z.literal("local"),
  deviceId: z.string().regex(/^[a-z2-7]{16}$/),
  /** Raw 32-byte Ed25519 public key, base64. */
  publicKey: z.base64().length(44),
  hostLabel: labelSchema,
  folderLabel: labelSchema,
});
export type LocalBackend = z.infer<typeof localBackendSchema>;

export const attachedBackendSchema = z.discriminatedUnion("kind", [
  ...hostedBackingSchema.options,
  localBackendSchema,
]);
export type AttachedBackend = z.infer<typeof attachedBackendSchema>;

/** The stable Workspace backend id: its sync cursor is keyed by it. */
export function attachedBackendId(backend: AttachedBackend): string {
  switch (backend.kind) {
    case "platform-container":
      return "container";
    case "on-box-vm":
      return `vm-${backend.hostId}`;
    case "local":
      return `local-${backend.deviceId}`;
  }
}

/** One Computer's attached backends, in attach order; ids are unique. */
export const attachedBackendsSchema = z.lazy(() =>
  z
    .array(attachedBackendSchema)
    .max(16)
    .refine(
      (backends) =>
        new Set(backends.map(attachedBackendId)).size === backends.length,
      "attached backend ids must be unique",
    ),
);

export type AttachedBackendStatus = "ready" | "online" | "offline";

/** What a Computer reports about one attached backend. */
export type AttachedBackendView = Readonly<{
  id: string;
  kind: AttachedBackend["kind"];
  status: AttachedBackendStatus;
  hostId?: string;
  hostLabel?: string;
  folderLabel?: string;
  /** Why a machine's folder is not being saved now; absent while it is. */
  saveProblem?: string;
}>;

export function describeAttachedBackend(
  backend: AttachedBackend,
  online: boolean,
  saveProblem?: string,
): AttachedBackendView {
  const id = attachedBackendId(backend);
  switch (backend.kind) {
    case "platform-container":
      return { id, kind: backend.kind, status: "ready" };
    case "on-box-vm":
      return {
        id,
        kind: backend.kind,
        status: "ready",
        hostId: backend.hostId,
      };
    case "local": {
      const view = {
        id,
        kind: backend.kind,
        hostLabel: backend.hostLabel,
        folderLabel: backend.folderLabel,
      };
      if (!online) return { ...view, status: "offline" };
      if (saveProblem === undefined) return { ...view, status: "online" };
      return { ...view, status: "online", saveProblem };
    }
  }
}

/** What a command needs from its backend. */
export type BackendNeed =
  /** A shell over the Computer's files: any attached backend. */
  | "exec"
  /** Terminal, processes or ports: a platform-run backend only. */
  | "hosted";

export type BackendRoute =
  | Readonly<{ kind: "routed"; id: string; backend: AttachedBackend }>
  /** The named backend is not attached, cannot serve the need, or is offline. */
  | Readonly<{ kind: "backend_unavailable"; id: string }>
  /** No attached backend can serve the command now. */
  | Readonly<{ kind: "no_backend" }>;

const defaultRank = {
  local: 0,
  "on-box-vm": 1,
  "platform-container": 2,
} as const satisfies Record<AttachedBackend["kind"], number>;

function serves(backend: AttachedBackend, need: BackendNeed): boolean {
  return need === "exec" || backend.kind !== "local";
}

/**
 * The single routing decision. An explicit id selects exactly that backend
 * and never falls back. Otherwise the default order is online local backends,
 * then on-box VMs, then the platform container, each kind in attach order.
 * Hosted backends start on demand, so only a local backend can be offline.
 */
export function routeComputerBackend(
  backends: readonly AttachedBackend[],
  online: (id: string) => boolean,
  request: Readonly<{ backend?: string | undefined; need: BackendNeed }>,
): BackendRoute {
  const available = (backend: AttachedBackend) =>
    serves(backend, request.need) &&
    (backend.kind !== "local" || online(attachedBackendId(backend)));
  if (request.backend !== undefined) {
    const backend = backends.find(
      (candidate) => attachedBackendId(candidate) === request.backend,
    );
    return backend !== undefined && available(backend)
      ? { kind: "routed", id: request.backend, backend }
      : { kind: "backend_unavailable", id: request.backend };
  }
  const chosen = backends
    .map((backend, index) => ({ backend, index }))
    .filter(({ backend }) => available(backend))
    .sort(
      (left, right) =>
        defaultRank[left.backend.kind] - defaultRank[right.backend.kind] ||
        left.index - right.index,
    )[0]?.backend;
  return chosen === undefined
    ? { kind: "no_backend" }
    : { kind: "routed", id: attachedBackendId(chosen), backend: chosen };
}

/** Terminal uses a hosted PTY even when commands prefer an online Local runner. */
export function computerRuntimeSetup(
  backends: readonly AttachedBackend[],
  online: (id: string) => boolean,
): Pick<AppSetup, "terminal" | "terminalReason"> {
  const terminal = routeComputerBackend(backends, online, { need: "hosted" });
  if (terminal.kind === "routed") return { terminal: "ready" };
  const commands = routeComputerBackend(backends, online, { need: "exec" });
  if (commands.kind === "routed") return { terminal: "exec-only" };
  return {
    terminal: "missing",
    terminalReason: backends.some((backend) => backend.kind === "local")
      ? "The local command runner is not connected. Restart oyster try in your terminal."
      : "No command runner is connected to this Computer.",
  };
}

/** One container runtime a hosted backend started: the Computer-hours unit. */
export type ContainerRuntimeStart = Readonly<{
  runtimeId: string;
  backing: HostedBacking;
  size: ComputerSize;
  startedAt: number;
  /** Exit facts stay usable by Node clients without Worker ambient types. */
  recoveredFrom?: Readonly<{ reason: string; exitedAt: number }>;
}>;

export {
  computerSizeResources,
  platformContainerResources,
} from "../container/resource-bounds.mjs";

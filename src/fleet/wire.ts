import { computerUnsavedFilesSchema } from "@fungi.computer/agar/computer-contracts";
import { z } from "zod";
import {
  computerOperationSchema,
  computerValueSchema,
  pathSchema,
} from "@fungi.computer/computer-contract";
import {
  attachedBackendId,
  computerSizeSchema,
  hostedBackingSchema,
  localBackendSchema,
  type AttachedBackend,
} from "../computer-backends.js";

/** Operations the host may admit on one Computer. */
export const computerActionSchema = z.enum([
  ...computerOperationSchema.options,
  "terminal",
  "start",
  "stop",
  "processStart",
  "processList",
  "processKill",
  "processLogs",
  "processWait",
  "serviceDeclare",
  "serviceList",
  "serviceLogs",
  "serviceStop",
  "serviceStart",
  "serviceRestart",
  "serviceRemove",
  "exposePort",
  "unexposePort",
  "listPorts",
  "backing",
  "delete",
]);
export type ComputerAction = z.output<typeof computerActionSchema>;

/** Opaque host identities; the fleet does not derive authority from their text. */
export const computerProvenanceSchema = z.strictObject({
  actor: z.string().min(1),
  via: z.string().min(1).optional(),
});
export type ComputerProvenance = z.output<typeof computerProvenanceSchema>;

/** Host-issued data, never a request body's claim to authority. Times are milliseconds. */
export const computerGrantSchema = z.strictObject({
  computerId: z.string().min(1).max(256),
  actions: z.set(computerActionSchema).readonly(),
  expiresAt: z.number().int().nonnegative(),
  /** Host-specific policy data travels downward without an upward policy callback. */
  egress: computerValueSchema.optional(),
  provenance: computerProvenanceSchema,
});
export type ComputerGrant = z.output<typeof computerGrantSchema>;

/** What the last save of this runtime left out, or what its stop lost. */
const unsavedFiles = { unsavedFiles: computerUnsavedFilesSchema };
const runningStateSchema = z.strictObject({
  state: z.literal("running"),
  runtimeId: z.string().min(1).max(128),
});
const unresponsiveStateSchema = runningStateSchema.extend({
  unresponsive: z.literal(true),
});
const plainStateSchema = z.strictObject({
  state: z.enum(["running", "sleeping", "starting"]),
});
const failedStateSchema = z.strictObject({ state: z.literal("start_failed") });
const stateReason = { reason: z.string().min(1).max(1_024) };

/**
 * State visible without knowing which application hosts the Computer.
 * Separate plain/detail shapes keep outputs JSON-only and let the maintained
 * OpenAPI generator describe both responses without requiring a reason.
 */
export const computerStateSchema = z.union([
  runningStateSchema,
  runningStateSchema.extend(stateReason),
  runningStateSchema.extend(unsavedFiles),
  runningStateSchema.extend({ ...stateReason, ...unsavedFiles }),
  unresponsiveStateSchema,
  unresponsiveStateSchema.extend(stateReason),
  unresponsiveStateSchema.extend(unsavedFiles),
  unresponsiveStateSchema.extend({ ...stateReason, ...unsavedFiles }),
  plainStateSchema,
  plainStateSchema.extend(stateReason),
  plainStateSchema.extend({ ...stateReason, ...unsavedFiles }),
  // Released strict readers see start_failed alone; details are opt-in.
  failedStateSchema,
  failedStateSchema.extend(stateReason),
  z.strictObject({
    state: z.literal("queued"),
    position: z.number().int().positive(),
  }),
]);
export type ComputerRuntimeState = z.output<typeof computerStateSchema>;

/** HTTP readers opt in to runtime identity and recovery details explicitly. */
export const computerStateReadQuery = z.object({
  reason: z.literal("true").optional(),
});

/** Detailed state is opt-in because released clients decode plain state strictly. */
export function computerStateForReader(
  state: ComputerRuntimeState,
  reason = false,
): ComputerRuntimeState {
  if (reason || state.state === "queued") return state;
  if (state.state === "start_failed") return { state: "start_failed" };
  return { state: state.state };
}

/** Hosted fallback order, with the same bound and identity law as the retained owner. */
export const hostedBackingsSchema = z.lazy(() =>
  z
    .array(hostedBackingSchema)
    .max(4)
    .refine(
      (backings) =>
        new Set(backings.map(attachedBackendId)).size === backings.length,
      "hosted backings must be distinct",
    ),
);

/** The host delivers this complete revision to its Computer runtime. */
export type ComputerBackendsProjection = Readonly<{
  computerId: string;
  revision: number;
  backends: readonly AttachedBackend[];
}>;

/** An explicit override, or the fleet default when no Computer is selected. */
export const computerBackingChangeSchema = z.lazy(() =>
  z.strictObject({
    computerId: z.string().min(1).max(256).optional(),
    backings: hostedBackingsSchema.nullable(),
  }),
);
export type ComputerBackingChange = Readonly<{
  computerId?: string | undefined;
  backings: readonly z.output<typeof hostedBackingSchema>[] | null;
}>;

/** A backing operation was refused without changing the stored decision. */
export class ComputerBackingError extends Error {
  constructor(
    readonly code:
      | "unknown_computer"
      | "not_enabled"
      | "invalid"
      | "request_conflict"
      | "local_limit"
      | "not_owner",
  ) {
    super(`Computer backing refused: ${code}`);
    this.name = "ComputerBackingError";
  }
}

/** Local device attachment uses an opaque actor supplied by the host. */
export const localBackendAttachSchema = z.strictObject({
  computerId: z.string().min(1).max(256),
  publicKey: localBackendSchema.shape.publicKey,
  hostLabel: localBackendSchema.shape.hostLabel,
  folderLabel: localBackendSchema.shape.folderLabel,
  requestId: z.string().min(1).max(256),
});
export type LocalBackendAttachInput = z.output<typeof localBackendAttachSchema>;
export const localBackendDetachSchema = z.lazy(() =>
  z.strictObject({
    computerId: z.string().min(1).max(256),
    backendId: z.string().regex(/^local-[a-z2-7]{16}$/),
  }),
);
/** Recover a lost attach response without retaining the device key. */
export const localBackendDetachRequestSchema = z.strictObject({
  computerId: localBackendAttachSchema.shape.computerId,
  requestId: localBackendAttachSchema.shape.requestId,
});
export type LocalBackendDetachInput =
  | z.output<typeof localBackendDetachSchema>
  | z.output<typeof localBackendDetachRequestSchema>;

/** One attached backend as its owner sees it on the Computer page. */
export const computerBackendViewSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(["platform-container", "on-box-vm", "local"]),
  status: z.enum(["ready", "queued", "online", "offline"]),
  queuePosition: z.number().int().positive().nullable(),
  hostId: z.string().nullable(),
  hostLabel: z.string().nullable(),
  folderLabel: z.string().nullable(),
  /** Why this machine's folder is not being saved now; absent while it is. */
  saveProblem: z.string().max(300).exactOptional(),
  /** Only the actor who attached a machine may detach it. */
  detachable: z.boolean(),
});
export type ComputerBackendView = z.output<typeof computerBackendViewSchema>;

const factIdentity = {
  computerId: computerGrantSchema.shape.computerId,
  provenance: computerProvenanceSchema,
};
/** One runtime observation; the host owns delivery and settlement. */
export const computerUsageIntervalSchema = z.strictObject({
  runtimeId: z.string().min(1).max(128),
  backing: hostedBackingSchema,
  size: computerSizeSchema,
  startedAt: z.number().int().nonnegative(),
  /** The last observed instant; final once `ended` is true. */
  observedAt: z.number().int().nonnegative(),
  ended: z.boolean(),
});
/** Spelled out: it types a Durable Object RPC parameter. */
export type ComputerUsageInterval = Readonly<{
  runtimeId: string;
  backing:
    | Readonly<{ kind: "platform-container" }>
    | Readonly<{ kind: "on-box-vm"; hostId: string }>;
  size: "small" | "default" | "large";
  startedAt: number;
  observedAt: number;
  ended: boolean;
}>;

const timestamp = z.number().int().nonnegative();

/** Observations, not billing decisions. The host owns delivery and settlement. */
export const computerFactSchema = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.strictObject({
      ...factIdentity,
      kind: z.literal("process.exited"),
      requestId: z.string().min(1),
      exitCode: z.number().int().nullable(),
      /** Null means the backend did not measure CPU; it does not mean zero usage. */
      cpuTimeMs: z.number().nonnegative().nullable(),
      wallTimeMs: z.number().nonnegative(),
    }),
    z.strictObject({
      ...factIdentity,
      kind: z.literal("files.written"),
      path: pathSchema,
      bytes: z.number().int().nonnegative(),
    }),
    z.strictObject({
      ...factIdentity,
      kind: z.literal("egress"),
      /** Only the destination host; URLs may carry credentials in paths or queries. */
      host: z.string().min(1),
      method: z.string().min(1),
      status: z.number().int().min(100).max(599),
    }),
    z.strictObject({
      ...factIdentity,
      kind: z.literal("lifecycle"),
      observedAt: timestamp,
      state: computerStateSchema,
    }),
    z.strictObject({
      ...factIdentity,
      kind: z.literal("interval"),
      ...computerUsageIntervalSchema.shape,
    }),
  ]),
);
export type ComputerFact = z.output<typeof computerFactSchema>;

import {
  ComputerRestartNotEndedError,
  saveTwice,
  stopRecordedVm,
} from "./saved-vm-stop.js";
import {
  DisplayFileReadPulls,
  NoSavedVersionError,
  readSavedFile,
} from "./plain-file-read.js";
import { answerWithin, NoAnswerError } from "@fungi.computer/cairn/deadline";
import {
  computerNotePrefix,
  computerUnsavedCountSentence,
} from "@fungi.computer/agar/computer-contracts";
import { RuntimeRecovery } from "./runtime-recovery.js";
import { PendingPulls } from "./pull-pending.js";
import {
  ComputerFilesNotStoredError,
  ComputerLosesFilesError,
  readUnsavedFiles,
  requireAgreedLoss,
} from "./unsaved-files.js";
import {
  withWorkspaceSaveDeadline,
  WorkspaceSaveTimedOutError,
} from "./workspace-save-deadline.js";
import { rememberRuntimeId, TerminalSync } from "./terminal-sync.js";
import {
  endedWithoutSave,
  FleetGrantRefused,
  trackComputerResponse,
  reconnectForSave,
  type RuntimeSaveLease,
} from "./fleet/lifecycle.js";
import { boundExecStream, passRedaction } from "./exec-output.js";
import {
  createComputerEnvironment,
  type ComputerCreateEnvironment,
  type ComputerInitializationResult,
} from "./create-environment.js";
import { portPreviewFailure } from "./port-failure.js";
import { forwardPreviewWaitingForPort } from "./preview-wait.js";
export type { WorkspaceRuntimeResultOptions } from "@fungi.computer/cloudflare-computer";
export { createLocalBackendReplayStore } from "./local-backend-replay.js";
export { computersUnavailable } from "./command-failure.js";
import {
  holdsStoredFile,
  storedFileAt,
  storedFileSchema,
  type StoredFile,
} from "./stored-file.js";
import { computerInternetAccess } from "./internet-access.js";
import {
  createComputerVaultReferences,
  isVaultExecutionContext,
  vaultExecutionHooks,
  type ComputerVaultReferences,
  type VaultGrantPort,
  type VaultReferenceAdmission,
} from "./vault-references.js";
import {
  computerName,
  learnComputerName,
  recordComputerName,
} from "./computer-name.js";
import {
  currentRev,
  getWorkspace,
  SQLiteWorkspaceProvider,
  Workspace,
  type WorkspaceWriteBarrier,
  WorkspaceProxy,
  WorkspaceServiceProxy,
  type WorkspaceStub,
  type WorkspaceRegisteredBackend,
  type WorkspaceRuntimeExecHandle,
  type WorkspaceRuntimeExecOptions,
  type WorkspaceRuntimeResultOptions,
  type WorkspaceRestore,
} from "@fungi.computer/cloudflare-computer";
import {
  WorkerShellBackend,
  type WorkerShellBackendOptions,
} from "@fungi.computer/cloudflare-computer/backends/worker-shell/backend";
import {
  withWorkspaceContainer,
  WorkspaceContainerAPI,
  type WorkspaceContainerOptions,
  type IWorkspaceContainerAPI,
} from "@fungi.computer/cloudflare-computer/backends/container";
import { DurableObject } from "cloudflare:workers";
import { posix } from "node:path";
import {
  filePullReport,
  fileReadUncertainty,
  listingUncertainty,
  needsLocalFolder,
  type FilePull,
} from "./publication-freshness.js";
import type { FilesPort } from "@fungi.computer/knapsack";
import type { ShrinkImage } from "@fungi.computer/knapsack/files-read";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { z } from "zod";
import { SystemTrustContainerBackend } from "./container-system-trust.js";
import { computerTransportBackend } from "./transport-backend.js";
import { PullPendingTracker } from "./pull-pending.js";
import { DurableWakes } from "@fungi.computer/watchdog/cloudflare";
import {
  gitChangesCommand,
  ComputerFileConflict,
  capabilityNameSchema,
  computerValueSchema,
  computerCapabilities,
  computerPortInputSchema,
  computerPortOutputSchema,
  computerPortRemovalOutputSchema,
  computerPortsOutputSchema,
  computerPortSchema,
  ComputerPortLimitError,
  ComputerPortReservedError,
  computerTerminalPort,
  isComputerReservedPort,
  maximumExposedPorts,
  maximumProcessRecords,
  execInputSchema,
  execOutputSchema,
  computerToolResult,
  computerExecutionRequestSchema,
  genericComputerExecutionBudget,
  type ComputerExecutionBudget,
  type ComputerExecutionCarriage,
  type ComputerExecutionCloseReason,
  type ComputerExecutionHostHooks,
  type ComputerExecutionInvocation,
  mintComputerRequestId,
  type ComputerExecRequest,
  type ComputerOperationResult,
  listInputSchema,
  ComputerFileFreshnessError,
  listOutputSchema,
  maximumEditableTextBytes,
  maximumFileBytes,
  mkdirInputSchema,
  mkdirOutputSchema,
  moveInputSchema,
  moveOutputSchema,
  ComputerFileMoveError,
  ComputerFileExistsError,
  ComputerFileRemoveError,
  ComputerFileWriteError,
  removeInputSchema,
  removeOutputSchema,
  readInputSchema,
  readBytesInputSchema,
  ComputerFileRangeError,
  ComputerFileTooLargeError,
  type ComputerFileByteReadInput,
  publicationListInputSchema,
  publicationReadBytesInputSchema,
  readOutputSchema,
  replaceInputSchema,
  type ComputerExecInput,
  type ComputerFileReadInput,
  type ComputerPublicationByteReadInput,
  type ComputerFileWriteBytesInput,
  type ComputerFileReplacement,
  type ComputerFileReplacementResult,
  type ComputerValue,
  writeBytesInputSchema,
  writeInputSchema,
  writeOutputSchema,
  processIdInputSchema,
  processKillOutputSchema,
  processListOutputSchema,
  processLogsInputSchema,
  processLogsOutputSchema,
  processWaitInputSchema,
  processWaitOutputSchema,
  maximumProcessLogLines,
  processStartInputSchema,
  processStartToolInputSchema,
  ComputerProcessNotFoundError,
  computerServiceDeclarationSchema,
  serviceLogsInputSchema,
  serviceNameInputSchema,
  type ComputerProcess,
  type ComputerProcessId,
  type ComputerProcessSync,
} from "@fungi.computer/computer-contract";

import { createUploadReceipts } from "./upload-receipts.js";
import {
  agentWorkspacePath,
  createWorkspaceFilesPort,
  readBoundedWorkspaceText,
  assertUnlinkedWorkspacePath,
  readUnlinkedWorkspaceBytes,
  workspaceRoot,
  workspaceFileExists,
  listWorkspaceFiles,
} from "./files.js";
import { computerExecutionResult } from "./execution-result.js";
import {
  computersUnavailable,
  describeCommandFailure,
  type CommandStage,
} from "./command-failure.js";
import { reportCatchFailure, RestoreLog, UnsavedFilesLog } from "./failure.js";
import { ComputerOperationRecord } from "./operation-record.js";
import { createComputerExecutionLifecycle } from "./execution-lifecycle.js";
import { applyWorkspacePatch } from "./files-patch.js";
import {
  ComputerProcessInventory,
  drainProcessExit,
  ProcessLogTail,
  failedObservation,
  observeProcess,
  type ProcessObservation,
  type ProcessRuntime,
  waitForProcessExit,
} from "./process-inventory.js";
import { ComputerServiceInventory } from "./services.js";
import { applyDeclaredServices } from "./services-apply.js";
import {
  declareService,
  listServices,
  removeService,
  restartService,
  serviceLogs,
  setServiceEnabled,
  type ServicesRuntime,
} from "./services-tools.js";
import {
  ComputerContainersPausedError,
  configureComputerContainer,
  hostedComputerContainersPaused,
  reconnectWhilePaused,
} from "./container-policy.js";
import {
  readNamedVmState,
  OnBoxVmContainerHost,
  OnBoxVmHostUnregisteredError,
  onBoxVmPlacement,
  type OnBoxVmEnv,
  type OnBoxVmPlacement,
  type OnBoxVmSshCertificate,
} from "./on-box-vm.js";
import { checkComputerGrant } from "./fleet/admission.js";
import type { ComputerGrant } from "./fleet/wire.js";
import { computerKeepAwake } from "./fleet/keep-awake.js";
import {
  attachedBackendId,
  defaultComputerSize,
  describeAttachedBackend,
  routeComputerBackend,
  computerRuntimeSetup,
  type AttachedBackend,
  type AttachedBackendView,
  type BackendNeed,
  type BackendRoute,
  type ComputerSize,
  type ContainerRuntimeStart,
  type HostedBacking,
  type LocalBackend,
} from "./computer-backends.js";
import { MeteredContainerHost } from "./metered-container-host.js";
import {
  LocalBackendConnections,
  LocalWorkspaceBackend,
  localBackendDialPath,
  ownerLocalBackendDialPath,
  verifyLocalBackendDial,
} from "./local-backend.js";
import {
  LocalFolderSaveError,
  LocalFolderSaves,
} from "./local-folder-saves.js";

type ComputerExecutionLifecycle = ReturnType<
  typeof createComputerExecutionLifecycle
>;
type ComputerExecutionRecord = NonNullable<
  ReturnType<ComputerExecutionLifecycle["get"]>
>;

const computerBinding = "COMPUTER";
const utf8 = new TextEncoder();
const terminalDefaultCols = 80;
const terminalDefaultRows = 24;
const localTerminalUnavailable =
  "This Computer is local-only and has no terminal. Use Commands instead.";

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

const terminalQuerySchema = z.lazy(() =>
  z.strictObject({
    session: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._-]+$/),
    cols: z.coerce.number().int().min(2).max(500).catch(terminalDefaultCols),
    rows: z.coerce.number().int().min(2).max(300).catch(terminalDefaultRows),
  }),
);

/** Files needs only the native Workspace lease and its atomic replacement door. */
export type ComputerFilesRpc = Readonly<{
  __getWorkspaceStub(): Promise<WorkspaceStub>;
  replaceFileIfUnchanged(
    input: ComputerFileReplacement,
  ): Promise<ComputerFileReplacementResult>;
}>;

/** The exact RPC surface of one Computer Durable Object. */
export type ComputerRpc = ComputerFilesRpc &
  Readonly<{
    getCapabilities: ComputerDO["getCapabilities"];
    call: (
      capabilityId: ComputerValue,
      input: ComputerValue,
    ) => Promise<ComputerValue>;
    readFile: (
      input: ComputerFileReadInput,
    ) => Promise<ReadableStream<Uint8Array>>;
    writeFile: (
      input: ComputerFileWriteBytesInput,
      content: ReadableStream<Uint8Array>,
    ) => Promise<void>;
    exposePort: (input: {
      port: number;
    }) => Promise<{ port: number; exposed: boolean }>;
    listPorts: () => Promise<{ ports: number[] }>;
    unexposePort: (input: {
      port: number;
    }) => Promise<{ port: number; removed: boolean }>;
  }>;

/** The Cloudflare binding projection needed to select one named Computer. */
export type ComputerNamespace = Readonly<{
  getByName: (name: string) => ComputerRpc;
}>;

async function read(workspace: Workspace, input: ComputerValue) {
  const { path } = readInputSchema.parse(input);
  const stat = await workspace.fs.stat(path);
  if (!stat.isFile) throw new Error(`Computer path is not a file: ${path}`);
  if (stat.size > maximumFileBytes) {
    throw new Error("File exceeds the Computer read bound");
  }
  return readOutputSchema.parse({
    path,
    content: await workspace.fs.readFile(path, "utf8"),
  });
}

async function list(workspace: Workspace, input: ComputerValue) {
  return listOutputSchema.parse(
    await listWorkspaceFiles(workspace, listInputSchema.parse(input)),
  );
}

async function mkdir(workspace: Workspace, input: ComputerValue) {
  const { path, recursive } = mkdirInputSchema.parse(input);
  try {
    await workspace.fs.mkdir(path, { recursive });
  } catch (cause) {
    throw refusedWrite(path, cause) ?? cause;
  }
  return mkdirOutputSchema.parse({ path });
}

const isMissing = z.lazy(() => z.object({ code: z.literal("ENOENT") }));
const isInvalid = z.lazy(() => z.object({ code: z.literal("EINVAL") }));
const isReadOnly = z.lazy(() => z.object({ code: z.literal("EROFS") }));
/** A folder, or a file where the path needs a folder, holds the name. */
const isOccupied = z.lazy(() =>
  z.object({ code: z.enum(["EEXIST", "EISDIR", "ENOTDIR"]) }),
);
// SQLite gives a full Durable Object no code, only this result name.
const isStorageFull = z.lazy(() =>
  z.object({ message: z.string().includes("SQLITE_FULL") }),
);

/** `source`, ended only after `before` allowed it. A refusal fails the reader. */
function endingWith(
  source: ReadableStream<Uint8Array>,
  before: () => Promise<void>,
): ReadableStream<Uint8Array> {
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({ flush: before }),
  );
}

/** The named refusal for a write the file store refused, or undefined for any other failure. */
function refusedWrite(
  path: string,
  cause: unknown,
): ComputerFileWriteError | ComputerFileExistsError | undefined {
  if (isReadOnly.safeParse(cause).success)
    return new ComputerFileWriteError("read_only", { cause });
  if (isStorageFull.safeParse(cause).success)
    return new ComputerFileWriteError("storage_full", { cause });
  if (isOccupied.safeParse(cause).success)
    return new ComputerFileExistsError(path);
  return undefined;
}

/** An attached machine's label for a person; a hosted runtime has none. */
function labelled(backend: AttachedBackend): Readonly<{ machine?: string }> {
  return backend.kind === "local" ? { machine: backend.hostLabel } : {};
}

/**
 * Whether `path` names the Workspace folder Agents work in, or a folder
 * that holds it: what Files never moves or deletes. The check is by inode,
 * so another spelling of the same folder (through a link above it) is
 * caught too.
 */
function holdsWorkspaceFolder(
  provider: SQLiteWorkspaceProvider,
  path: string,
  stat: { isDirectory(): boolean; ino: number },
): boolean {
  if (!stat.isDirectory()) return false;
  if (path === "/" || `${workspaceRoot}/`.startsWith(`${path}/`)) return true;
  for (const folder of ["/", workspaceRoot]) {
    try {
      if (provider.lstatSync(folder).ino === stat.ino) return true;
    } catch (cause) {
      if (!isMissing.safeParse(cause).success) throw cause;
    }
  }
  return false;
}

/**
 * Rename through the Workspace provider's native `rename`, which moves the
 * inode under its new name, so a directory keeps its whole subtree and nothing
 * is copied. The provider overwrites an existing destination, so refuse that
 * first. Call inside one storage transaction: a refusal after
 * `createParents` has made folders rolls them back.
 */
function move(workspace: Workspace, input: ComputerValue) {
  const { from, to, createParents } = moveInputSchema.parse(input);
  const provider = new SQLiteWorkspaceProvider(workspace.fs.db);
  const lstat = (path: string) => {
    try {
      return provider.lstatSync(path);
    } catch (cause) {
      if (isMissing.safeParse(cause).success) return null;
      throw cause;
    }
  };
  const source = lstat(from);
  if (source === null)
    throw new ComputerFileMoveError("missing", `no such path: ${from}`);
  if (holdsWorkspaceFolder(provider, from, source))
    throw new ComputerFileMoveError(
      "workspace_folder",
      `the Workspace folder is not moved: ${from}`,
    );
  if (source.isDirectory() && (to === from || to.startsWith(`${from}/`)))
    throw new ComputerFileMoveError(
      "into_itself",
      `a directory cannot move into itself: ${from}`,
    );
  if (lstat(to) !== null)
    throw new ComputerFileMoveError("exists", `already exists: ${to}`);
  const parent = to.slice(0, Math.max(to.lastIndexOf("/"), 1));
  if (createParents) provider.mkdirSync(parent, { recursive: true });
  try {
    provider.renameSync(from, to);
  } catch (cause) {
    // The provider's own checks still decide what the text above cannot: a
    // missing parent, and a destination that resolves inside the source
    // through a symlink.
    if (isMissing.safeParse(cause).success)
      throw new ComputerFileMoveError(
        "missing",
        `parent directory missing: ${to}`,
      );
    if (isInvalid.safeParse(cause).success)
      throw new ComputerFileMoveError(
        "into_itself",
        `cannot move ${from} to ${to}`,
      );
    throw cause;
  }
  return moveOutputSchema.parse({ from, to });
}

/**
 * Delete one file, or with `recursive` one directory and everything in it,
 * through the Workspace's own `rm`: one revision, parent first on the sync
 * wire, a link removed itself and never followed, and a read-only mount
 * anywhere inside refused before anything goes. The checks and the `rm`
 * run without a turn between them.
 */
async function remove(workspace: Workspace, input: ComputerValue) {
  const { path, recursive } = removeInputSchema.parse(input);
  const provider = new SQLiteWorkspaceProvider(workspace.fs.db);
  let stat;
  try {
    stat = provider.lstatSync(path);
  } catch (cause) {
    if (isMissing.safeParse(cause).success)
      throw new ComputerFileRemoveError("missing", `no such file: ${path}`);
    throw cause;
  }
  if (holdsWorkspaceFolder(provider, path, stat))
    throw new ComputerFileRemoveError(
      "workspace_folder",
      `the Workspace folder is not deleted: ${path}`,
    );
  if (stat.isDirectory() && !recursive)
    throw new ComputerFileRemoveError(
      "invalid",
      `a directory is not deleted without recursive: ${path}`,
    );
  try {
    await workspace.fs.rm(path, { recursive: stat.isDirectory() });
  } catch (cause) {
    if (isReadOnly.safeParse(cause).success)
      throw new ComputerFileRemoveError("read_only", `read-only: ${path}`);
    throw cause;
  }
  return removeOutputSchema.parse({ path });
}

async function write(workspace: Workspace, input: ComputerValue) {
  const { path, content } = writeInputSchema.parse(input);
  try {
    await workspace.fs.writeFile(path, content);
  } catch (cause) {
    throw refusedWrite(path, cause) ?? cause;
  }
  return writeOutputSchema.parse({
    path,
    bytes: utf8.encode(content).byteLength,
  });
}

async function exec(
  workspace: Workspace,
  input: ComputerExecInput,
  backend: string | undefined,
  signal?: AbortSignal,
  execution?: Readonly<{
    invocation: ComputerExecutionInvocation;
    carriage: ComputerExecutionCarriage;
    dispatch(): void;
    opened(): void;
  }>,
  resultOptions?: WorkspaceRuntimeResultOptions,
  environment?: Readonly<Record<string, string>>,
  /** What the Computer has to say about this command, read after its sync. */
  notice?: () => Promise<string | null>,
) {
  // The host request has already been decoded under its admitted budget.
  const { command, cwd, timeoutMs } = input;
  const backendOption = backend === undefined ? {} : { backend };
  const options =
    cwd === undefined
      ? { encoding: "utf8" as const, timeoutMs, ...backendOption }
      : { encoding: "utf8" as const, timeoutMs, cwd, ...backendOption };
  const nativeOptions: WorkspaceRuntimeExecOptions<"utf8"> = {
    ...options,
    ...execution?.carriage,
    env: { ...environment, ...execution?.carriage.env },
  };
  if (execution !== undefined) nativeOptions.id = execution.invocation.id;
  execution?.dispatch();
  using run = await workspace.runtime.exec(command, nativeOptions);
  execution?.opened();
  const result = await computerExecutionResult(run, signal, resultOptions);
  const synchronizationFailure =
    result.sync.status === "pending"
      ? `Computer command filesystem synchronization failed: ${result.sync.error}`
      : null;
  // A command's stored output must not keep the pass it was handed.
  const unprinted = passRedaction(execution?.carriage.env);
  const note = await notice?.();
  const stdout = boundExecStream(unprinted(result.stdout), "stdout");
  const stderr = boundExecStream(
    unprinted(
      [synchronizationFailure, note, result.stderr].filter(Boolean).join("\n"),
    ),
    "stderr",
  );
  return execOutputSchema.parse({
    status: synchronizationFailure === null ? result.status : "failed",
    exitCode:
      synchronizationFailure !== null && result.exitCode === 0
        ? 1
        : result.exitCode,
    stdout: stdout.value,
    stderr: stderr.value,
    truncated:
      stdout.truncation.length + stderr.truncation.length === 0
        ? false
        : [...stdout.truncation, ...stderr.truncation],
  });
}

/** The liveness probe reads computerd executions on one hosted backend. */
function processRuntime(workspace: Workspace, backend: string): ProcessRuntime {
  return {
    getExec: (id, options) =>
      workspace.runtime.getExec(id, { ...options, backend }),
  };
}

type PendingProcessStart = {
  cancelled: boolean;
  dispatch?: Promise<WorkspaceRuntimeExecHandle<"utf8">>;
  signal?: Promise<boolean>;
};

/** Cloudflare bindings required by the first durable Computer host. */
export type ComputerEnv = OnBoxVmEnv &
  Readonly<{
    /** Host-supplied native loopback binding; not a process environment variable. */
    COMPUTER_EGRESS?: (options: {
      props: { computerObjectId: string };
    }) => Fetcher;
    /** Platform switch: "paused" starts no hosted Computer; running ones still save and stop. */
    HOSTED_COMPUTERS?: string;
    /** This Computer's own namespace; derives and verifies its object id. */
    COMPUTER?: Readonly<{ idFromName(name: string): DurableObjectId }>;
    LOADER?: NonNullable<WorkerShellBackendOptions["loader"]>;
  }>;

/** A command could not be placed on an attached backend. */
export class ComputerBackendUnavailableError extends Error {
  constructor(readonly code: "no_backend" | "backend_unavailable") {
    super(
      code === "no_backend"
        ? "No attached Computer backend is available"
        : "The named Computer backend is not available",
    );
    this.name = "ComputerBackendUnavailableError";
  }
}

/** SSH needs a guest sshd behind a host signer, which only an on-box VM has. */
export class ComputerSshUnavailableError extends Error {
  constructor() {
    super("SSH needs a hosted Computer");
    this.name = "ComputerSshUnavailableError";
  }
}

class ComputerDurableObject extends DurableObject<ComputerEnv> {
  get bindings(): ComputerEnv {
    return this.env;
  }

  get state(): DurableObjectState {
    return this.ctx;
  }
}

const ContainerComputerBase = withWorkspaceContainer(ComputerDurableObject);

/** One Workspace built for one attached-backend set. */
type WorkspaceGeneration = Readonly<{
  key: string;
  workspace: Workspace;
  containers: ReadonlyMap<string, SystemTrustContainerBackend>;
}>;

/** The runtime whose restore stopped moving, until one finishes. */
const restoreStalledKey = "computer:restore-stalled:";

/** Whether `backendId` is a runtime we host, not a member's own machine. */
function hostedBackend(
  attached: readonly AttachedBackend[],
  backendId: string,
): boolean {
  return attached.some(
    (backend) =>
      backend.kind !== "local" && attachedBackendId(backend) === backendId,
  );
}

/** A VM's container upgrade, rewritten by the verified on-box ingress door. */
const vmUpgradePath = /^\/__vm\/([a-z0-9][a-z0-9-]{0,62})(\/ws)$/;

/**
 * The Computer owns its Workspace. `@cloudflare/computer` fixes a Workspace's
 * backends when it is constructed, so the Workspace is rebuilt whenever the
 * attached set changes; the previous generation is closed and a command still
 * running on it ends as a transport failure. A local machine connecting or
 * leaving changes status, not the set, and rebuilds nothing.
 */
class ContainerComputer extends ContainerComputerBase {
  protected readonly displayFileReads = new DisplayFileReadPulls();
  readonly #runtimeIds = new Map<string, string>();
  readonly #runtimeSaves = new Map<string, Set<RuntimeSaveLease>>();

  readonly #onBoxVms = new Map<string, OnBoxVmContainerHost>();
  readonly #unsavedLog = new UnsavedFilesLog(() => this.logIds());
  readonly #restoreLog = new RestoreLog(() => this.logIds());
  #generation: WorkspaceGeneration | undefined;
  readonly #rootedWorkspaces = new WeakSet<Workspace>();
  /** Parked dial-ins from attached machines; survives Workspace rebuilds. */
  readonly localConnections = new LocalBackendConnections((id) => {
    const socket = this.localConnections.socket(id);
    this.#localFolderSaves.start(
      id,
      () => this.localConnections.socket(id) === socket,
    );
  });
  readonly #localFolderSaves = new LocalFolderSaves(
    (id) => this.#catchUpLocal(id),
    (work) => {
      this.state.waitUntil(work);
    },
  );
  /**
   * A failed post-command pull, kept and retried across every Workspace
   * generation. Per-exit sync status is attributed per drain instead
   * (`drainProcessExit`, `observeSync`), not read from this tracker.
   */
  readonly #pullPending = new PullPendingTracker(this.state.storage, (due) =>
    new DurableWakes({ storage: this.state.storage, sources: [] }).poke(due),
  );
  #creationEnvironment:
    ReturnType<typeof createComputerEnvironment> | undefined;
  protected creationEnvironment() {
    return (this.#creationEnvironment ??= createComputerEnvironment(
      this.state.storage.sql,
    ));
  }

  constructor(ctx: DurableObjectState, env: ComputerEnv) {
    super(ctx, env);
    if (ctx.id.name !== undefined)
      recordComputerName(ctx.storage.sql, ctx.id.name);
    if (
      ctx.container === undefined ||
      hostedComputerContainersPaused(env.HOSTED_COMPUTERS)
    )
      return;
    ctx.waitUntil(
      configureComputerContainer(
        ctx.container,
        computerKeepAwake(ctx.storage.sql),
      ),
    );
  }

  protected logIds() {
    return {
      computerId: this.computerName() ?? null,
      vmId: this.state.id.toString(),
    };
  }

  /**
   * This Computer's name, from storage: an instance first woken by object id
   * has no `ctx.id.name` for its whole life. Undefined only when no
   * name-addressed wake has reached this Computer yet.
   */
  protected computerName(): string | undefined {
    const known = computerName(this.state.storage.sql, this.state.id.name);
    if (known !== undefined) return known;
    // An object that predates the record learns its name from the names its
    // host already knows, verified against this object's id.
    return learnComputerName(
      this.state.storage.sql,
      this.state.id,
      this.bindings.COMPUTER,
      this.nameCandidates(),
    );
  }

  /**
   * Learn this Computer's name from a call's own claim of it (a grant's
   * computerId). The namespace must derive this object's id from the claim,
   * or it is refused and never stored.
   */
  protected claimComputerName(claimed: string): void {
    learnComputerName(
      this.state.storage.sql,
      this.state.id,
      this.bindings.COMPUTER,
      [claimed],
    );
  }

  /** Names this host knows this Computer may have; each is verified, not trusted. */
  protected nameCandidates(): readonly string[] {
    return [];
  }

  public override getWorkspaceContainer(
    options: WorkspaceContainerOptions = {},
  ) {
    if (this.state.container === undefined)
      throw new ComputerBackendUnavailableError("no_backend");
    return new WorkspaceContainerAPI(this.state, options);
  }

  /**
   * This Computer's attached backends, in attach order. The standalone
   * runtime attaches its Worker's default host; a Computer owner (Hub)
   * overrides this with the list its Team projected down.
   */
  protected attachedBackends(): readonly AttachedBackend[] {
    const hostId = this.bindings.COMPUTER_VM_DEFAULT_HOST;
    return [
      hostId === undefined
        ? { kind: "platform-container" }
        : { kind: "on-box-vm", hostId },
    ];
  }

  /**
   * A machine catches up when it dials in and every few seconds after. The
   * Computer wins (Levi, 2026-09-28): push the Workspace's changes first, so
   * a path changed or deleted on both sides takes the Computer's version,
   * then pull what only the folder changed. A command brackets the same way.
   */
  async #catchUpLocal(id: string): Promise<void> {
    try {
      const workspace = await this.readyWorkspace();
      await workspace.push(id);
      await workspace.pull(id);
    } catch (error) {
      throw new LocalFolderSaveError(id, error);
    }
  }

  /** Accept a verified dial-in from an attached machine and park it. */
  async #acceptLocalDial(
    request: Request,
    computerName: string,
    backendId: string,
  ): Promise<Response> {
    const backend = this.attachedBackends().find(
      (candidate): candidate is LocalBackend =>
        candidate.kind === "local" &&
        attachedBackendId(candidate) === backendId,
    );
    if (
      backend === undefined ||
      computerName !== this.computerName() ||
      !(await verifyLocalBackendDial(
        request,
        computerName,
        backend,
        this.state.storage,
      ))
    )
      return new Response(null, { status: 404 });
    // A verified plain request lets the machine tell attached from detached.
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected WebSocket upgrade", { status: 426 });
    // Registering the backend first keeps its id in this generation.
    this.workspace();
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    this.localConnections.park(backendId, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** This Computer's size, which the owner knows; the default until it says. */
  protected computerSize(): ComputerSize {
    return defaultComputerSize;
  }

  /** A runtime of a hosted backend started; owners meter it. */
  protected containerRuntimeStarted(start: ContainerRuntimeStart): void {
    void start;
  }

  /** Work every runtime start owes the Computer itself, apart from owners' metering. */
  protected hostedRuntimeStarted(backing: HostedBacking): void {
    void backing;
  }

  /** The single routing decision over this Computer's attached backends. */
  protected routeBackend(
    backend: string | undefined,
    need: BackendNeed,
  ): Extract<BackendRoute, { kind: "routed" }> {
    const route = routeComputerBackend(
      this.attachedBackends(),
      (id) => this.localConnections.online(id),
      { backend, need },
    );
    if (route.kind !== "routed")
      throw new ComputerBackendUnavailableError(route.kind);
    return route;
  }

  /**
   * The hosted backend that terminals, processes and ports use: the first in
   * the default order, or none when only local machines are attached.
   */
  protected hostedRoute(
    backend?: string,
  ): Readonly<{ id: string; backing: HostedBacking }> | undefined {
    const route = routeComputerBackend(this.attachedBackends(), () => false, {
      need: "hosted",
      backend,
    });
    if (route.kind !== "routed" || route.backend.kind === "local")
      return undefined;
    return { id: route.id, backing: route.backend };
  }

  /** The hosted route, or the typed failure a caller maps to unavailable. */
  protected requireHostedRoute(): Readonly<{
    id: string;
    backing: HostedBacking;
  }> {
    const route = this.hostedRoute();
    if (route === undefined)
      throw new ComputerBackendUnavailableError("no_backend");
    return route;
  }

  /** This Computer's attached backends with their live status. */
  protected describeBackends(): AttachedBackendView[] {
    return this.attachedBackends().map((backend) => {
      const id = attachedBackendId(backend);
      return describeAttachedBackend(
        backend,
        this.localConnections.online(id),
        this.#localFolderSaves.problem(id),
      );
    });
  }

  /** Read live setup facts without starting a backend or reserving a slot. */
  runtimeSetup(): ReturnType<typeof computerRuntimeSetup> {
    return computerRuntimeSetup(this.attachedBackends(), (id) =>
      this.localConnections.online(id),
    );
  }

  /** The runtime this Computer has seen start on a backend, if it still remembers one. */
  protected knownRuntimeId(backing: HostedBacking): string | undefined {
    return this.#runtimeIds.get(attachedBackendId(backing));
  }

  /** Hosts with Fleet count this lifetime alongside their shared Workspace work. */
  protected beginWorkspaceSave(): Disposable | undefined {
    return undefined;
  }

  /**
   * Save live terminal edits without booting a stopped backend. A guest that
   * fails to store some files still saves the others, but the save has failed:
   * whoever is about to end the runtime must not take it for a good one. Only a
   * caller that `asksOwner` about those files itself gets past that.
   */
  protected saveTerminalWorkspace(
    backing: HostedBacking,
    runtimeId: string,
    options: Readonly<{ holdWrites: true }>,
  ): Promise<WorkspaceWriteBarrier>;
  protected saveTerminalWorkspace(
    backing: HostedBacking,
    runtimeId?: string,
    options?: Readonly<{
      asksOwner?: boolean | undefined;
      planned?: true | undefined;
    }>,
  ): Promise<void>;
  protected async saveTerminalWorkspace(
    backing: HostedBacking,
    runtimeId?: string,
    {
      holdWrites = false,
      asksOwner = false,
      planned,
    }: Readonly<{
      holdWrites?: boolean;
      asksOwner?: boolean | undefined;
      planned?: true | undefined;
    }> = {},
  ): Promise<WorkspaceWriteBarrier | void> {
    let operation = this.beginWorkspaceSave();
    const id = attachedBackendId(backing);
    // Fleet retains the platform generation across DO reconstruction; the
    // in-memory start callback alone cannot identify an already-running VM.
    rememberRuntimeId(this.#runtimeIds, id, backing, runtimeId);
    let releaseLease: (() => void) | undefined;
    let writeBarrier: WorkspaceWriteBarrier | undefined;
    try {
      // A planned stop holds new work back while it saves, so its save gets
      // one total bound, however much is moving.
      const progressedAt = () =>
        planned === true ? 0 : this.workspace().syncProgressedAt(id);
      await withWorkspaceSaveDeadline(
        progressedAt,
        async (signal, deadlineAt) => {
          const current = await this.runningRuntime(backing);
          signal.throwIfAborted();
          if (!current.running) {
            if (runtimeId !== undefined)
              throw new Error(
                "The Computer exited before its Workspace could be saved",
              );
            return;
          }
          if (runtimeId !== undefined && current.runtimeId !== runtimeId)
            throw new Error(
              "The Computer changed before its files could be saved",
            );
          if (current.runtimeId === null)
            throw new Error(
              "Cannot save a running Computer without its runtime identity",
            );
          const saves =
            this.#runtimeSaves.get(id) ?? new Set<RuntimeSaveLease>();
          const lease = {
            runtimeId: current.runtimeId,
            get deadlineAt() {
              return deadlineAt();
            },
          };
          saves.add(lease);
          this.#runtimeSaves.set(id, saves);
          releaseLease = () => {
            saves.delete(lease);
            if (saves.size === 0) this.#runtimeSaves.delete(id);
          };
          const workspace = await this.readyWorkspace();
          signal.throwIfAborted();
          await workspace.push(id, { signal });
          signal.throwIfAborted();
          if (holdWrites) {
            const held = await workspace.blockWrites(id, signal);
            if (signal.aborted) {
              held[Symbol.dispose]();
              signal.throwIfAborted();
            }
            writeBarrier = held;
          }
          await workspace.pull(id, { flushOpenFiles: true, signal });
          signal.throwIfAborted();
          const recovery = new RuntimeRecovery(this.state.storage);
          const left = recovery.unsavedFiles(id);
          if (
            !asksOwner &&
            left?.runtimeId === current.runtimeId &&
            left.files.failed !== undefined
          )
            throw new ComputerFilesNotStoredError(left.files.failed);
          recovery.saved(backing, current.runtimeId);
          return writeBarrier;
        },
      );
      if (writeBarrier !== undefined && operation !== undefined) {
        // A returned checkpoint owns the save scope until its host releases it.
        const held = writeBarrier;
        const counted = operation;
        writeBarrier = {
          assertHeld: () => {
            held.assertHeld();
          },
          [Symbol.dispose]() {
            try {
              held[Symbol.dispose]();
            } finally {
              counted[Symbol.dispose]();
            }
          },
        };
        operation = undefined;
      }
      return writeBarrier;
    } catch (cause) {
      writeBarrier?.[Symbol.dispose]();
      throw cause;
    } finally {
      releaseLease?.();
      operation?.[Symbol.dispose]();
    }
  }

  protected async runningRuntime(
    backing: HostedBacking,
  ): Promise<{ running: boolean; runtimeId: string | null }> {
    if (backing.kind === "on-box-vm")
      return await this.onBoxVmHost(backing.hostId).state();
    if (!this.state.container?.running)
      return { running: false, runtimeId: null };
    return this.getWorkspaceContainer().status();
  }

  /** The metered container host behind one hosted backend. */
  protected hostedContainerHost(
    backing: HostedBacking,
  ): IWorkspaceContainerAPI {
    const host =
      backing.kind === "platform-container"
        ? this.getWorkspaceContainer()
        : this.onBoxVmHost(backing.hostId);
    return new MeteredContainerHost(
      host,
      backing,
      () => this.computerSize(),
      (start) => {
        new RuntimeRecovery(this.state.storage).started(start);
        this.#runtimeIds.set(attachedBackendId(backing), start.runtimeId);
        this.containerRuntimeStarted(start);
        this.hostedRuntimeStarted(start.backing);
      },
      () => this.creationEnvironment().plain(),
      (action) => {
        const saves = this.#runtimeSaves.get(attachedBackendId(backing));
        if (saves === undefined || saves.size === 0) return undefined;
        return reconnectForSave(
          { state: () => this.runningRuntime(backing) },
          saves,
          action,
        );
      },
      (action, boot) =>
        hostedComputerContainersPaused(this.bindings.HOSTED_COMPUTERS)
          ? reconnectWhilePaused(
              action,
              () => this.runningRuntime(backing),
              this.holdsPausedStarts(backing) ? boot : undefined,
            )
          : undefined,
    );
  }

  /** Whether the owner's line holds a start of `backing` until the pause ends. */
  protected holdsPausedStarts(backing: HostedBacking): boolean {
    void backing;
    return false;
  }

  /** The on-box VM host service for `hostId`, one per placement. */
  protected onBoxVmHost(hostId: string): OnBoxVmContainerHost {
    const placement: OnBoxVmPlacement | undefined = onBoxVmPlacement(
      this.bindings,
      hostId,
    );
    if (placement === undefined) throw new OnBoxVmHostUnregisteredError(hostId);
    let host = this.#onBoxVms.get(hostId);
    if (host === undefined) {
      host = this.createOnBoxVmHost(placement);
      this.#onBoxVms.set(hostId, host);
    }
    return host;
  }

  /** Let the consuming owner admit boots while preserving the runtime host seam. */
  protected createOnBoxVmHost(
    placement: OnBoxVmPlacement,
  ): OnBoxVmContainerHost {
    return new OnBoxVmContainerHost(
      placement,
      this.bindings,
      this.state.id.toString(),
      () => this.computerSize(),
    );
  }

  /** Whether a hosted backend's runtime is running now. */
  protected async containerRunning(
    backing: HostedBacking,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (backing.kind === "platform-container")
      return this.state.container?.running === true;
    return await this.onBoxVmHost(backing.hostId).running(signal);
  }

  #containerBackend(backing: HostedBacking): SystemTrustContainerBackend {
    return new SystemTrustContainerBackend(
      {
        answerWithin,
        id: attachedBackendId(backing),
        container: () => ({
          getWorkspaceContainer: () => this.hostedContainerHost(backing),
        }),
        workspace: {
          binding: computerBinding,
          id: this.state.id.toString(),
        },
        egress: this.bindings.COMPUTER_EGRESS
          ? {
              mode: "http-gateway",
              gateway: this.bindings.COMPUTER_EGRESS({
                props: { computerObjectId: this.state.id.toString() },
              }),
            }
          : { mode: "none" },
        // The library heartbeat competes with a busy container command and
        // previously closed healthy long-running executions.
        heartbeatIntervalMs: 0,
      },
      this.state.storage,
    );
  }

  /**
   * A restore that stalls marks its runtime unresponsive, which is what offers
   * the owner a Restart. One that finishes takes the mark away.
   */
  protected restored(restore: WorkspaceRestore): void {
    this.#restoreLog.restored(restore);
    const backing = this.attachedBackends().find(
      (backend): backend is HostedBacking =>
        backend.kind !== "local" &&
        attachedBackendId(backend) === restore.backend,
    );
    // A member's own machine has no Restart, and nothing to sleep.
    if (backing === undefined) return;
    // Its own mark: a later successful connect clears the health check's one,
    // and says nothing about whether the files arrive.
    const key = restoreStalledKey + restore.backend;
    if (restore.phase === "stalled")
      this.state.waitUntil(
        this.runningRuntime(backing)
          .then(async ({ runtimeId }) => {
            if (runtimeId !== null)
              await this.state.storage.put(key, runtimeId);
          })
          .catch((cause: unknown) => {
            reportCatchFailure("workspace.restore", cause, this.logIds());
          }),
      );
    else if (restore.phase === "finished")
      this.state.waitUntil(this.state.storage.delete(key));
  }

  /**
   * A read's pull, or no wait for it once a restore runs: the runtime being
   * filled from the Workspace holds nothing newer than it, so a read need not
   * stand behind the whole transfer. The pull keeps its place in line, and
   * never replaces what was written here since. Only for reads: whatever
   * writes waits for its sync.
   */
  protected async pullUnlessRestoring(
    workspace: Workspace,
    id: string,
  ): Promise<Readonly<{ report: unknown }> | null> {
    const sync = workspace.pull(id);
    const waited = new AbortController();
    let pulled: Readonly<{ report: unknown }> | null;
    try {
      pulled = await Promise.race([
        sync.then((report) => ({ report })),
        workspace.whenRestoring(id, waited.signal).then(() => null),
      ]);
    } finally {
      waited.abort();
    }
    if (pulled === null)
      this.state.waitUntil(
        sync.catch((cause: unknown) => {
          reportCatchFailure("workspace.pull", cause, this.logIds());
        }),
      );
    return pulled;
  }

  /**
   * Let the syncs already under way end before taking the file queue, so that
   * a write which must wait for a restore does not hold reads behind it.
   */
  protected async beforeFileQueue(): Promise<void> {
    const hosted = this.hostedRoute();
    if (hosted !== undefined)
      await (await this.readyWorkspace()).settled(hosted.id);
  }

  /** A consuming host supplies its admitted shell loopback context. */
  protected workerShellContext(): Pick<DurableObjectState, "exports"> {
    return this.state;
  }

  /** The Workspace for the current attached set, rebuilt when it changes. */
  protected workspace(): Workspace {
    const attached = this.attachedBackends();
    const key = JSON.stringify(attached);
    if (this.#generation?.key === key) return this.#generation.workspace;
    const previous = this.#generation;
    const containers = new Map<string, SystemTrustContainerBackend>();
    const backends: WorkspaceRegisteredBackend[] = [];
    if (this.bindings.LOADER)
      backends.push(
        new WorkerShellBackend({
          loader: this.bindings.LOADER,
          workspace: {
            binding: computerBinding,
            id: this.state.id.toString(),
          },
          ctx: this.workerShellContext(),
          commands: [
            () =>
              import("@fungi.computer/cloudflare-computer/shell/jq").then(
                (m) => m.default,
              ),
            () =>
              import("@fungi.computer/cloudflare-computer/shell/yq").then(
                (m) => m.default,
              ),
            () =>
              import("@fungi.computer/cloudflare-computer/shell/xan").then(
                (m) => m.default,
              ),
            () =>
              import("@fungi.computer/cloudflare-computer/shell/file").then(
                (m) => m.default,
              ),
          ],
          egress: { mode: "none" },
        }),
      );
    for (const backend of attached) {
      if (backend.kind === "local") {
        backends.push(
          computerTransportBackend(
            new LocalWorkspaceBackend(backend, this.localConnections),
          ),
        );
        continue;
      }
      const container = this.#containerBackend(backend);
      containers.set(container.id, container);
      backends.push(computerTransportBackend(container));
    }
    this.#generation = {
      key,
      containers,
      workspace: new Workspace({
        answerWithin,
        storage: {
          sql: {
            exec: <Row extends object>(query: string, ...bindings: unknown[]) =>
              this.state.storage.sql.exec<
                Row & Record<string, SqlStorageValue>
              >(query, ...bindings),
          },
          transactionSync: (body) => this.state.storage.transactionSync(body),
        },
        backends,
        retryScheduler: this.#pullPending.scheduler,
        restorable: (backend) => hostedBackend(attached, backend),
        onRestore: (restore) => {
          this.restored(restore);
        },
        onPulled: ({ backend, runtimeId, unsavedFiles, unplacedFiles }) => {
          // A member's own machine keeps its files whatever happens here.
          if (!hostedBackend(attached, backend)) return;
          this.displayFileReads.answered(backend);
          const owner = runtimeId ?? this.#runtimeIds.get(backend);
          if (owner === undefined) return;
          const recovery = new RuntimeRecovery(this.state.storage);
          const unsaved = readUnsavedFiles(unsavedFiles);
          recovery.leftUnsaved(backend, owner, unsaved);
          this.#unsavedLog.left(backend, owner, unsaved);
          recovery.leftUnplaced(
            backend,
            owner,
            readUnsavedFiles(unplacedFiles),
          );
        },
      }),
    };
    this.localConnections.retain(
      new Set(
        attached
          .filter((backend) => backend.kind === "local")
          .map(attachedBackendId),
      ),
    );
    if (previous !== undefined)
      this.state.waitUntil(
        previous.workspace.close().catch((cause: unknown) => {
          console.error("Computer runtime operation failed", cause);
          return undefined;
        }),
      );
    return this.#generation.workspace;
  }

  /**
   * Retry the failed post-command pulls that are due, never booting a runtime.
   * A host with alarm work of its own calls this from its `alarm`.
   */
  override async alarm(): Promise<void> {
    await this.#pullPending.runDue(async (backend) => {
      const hosted = this.hostedRoute();
      if (hosted?.id !== backend) return null;
      if (!(await this.containerRunning(hosted.backing))) return null;
      return await this.workspace().retryPendingSync(backend);
    });
  }

  /**
   * The current Workspace once its mount index is ready and its guest mount
   * root exists. Every backend mounts `/workspace`, so an ordinary host file
   * write there must not depend on a guest having booted first.
   */
  protected async readyWorkspace(): Promise<Workspace> {
    const workspace = this.workspace();
    await workspace.ready();
    if (!this.#rootedWorkspaces.has(workspace)) {
      await workspace.fs.mkdir(workspaceRoot, { recursive: true });
      this.#rootedWorkspaces.add(workspace);
    }
    return workspace;
  }

  /**
   * A host's one-time work before the first Files operation reaches the
   * Workspace. It runs outside the file queue, so an implementation may use
   * {@link copyWorkspaceFileIfFree}. It must never throw.
   */
  protected prepareFiles(): Promise<void> {
    return Promise.resolve();
  }

  /** `getWorkspace(stub)` reaches the current generation through this door. */
  async __getWorkspaceStub() {
    await this.prepareFiles();
    return (await this.readyWorkspace()).stub();
  }

  /**
   * Backend doors. An attached machine dials in on its public connect path.
   * A container backend's `/ws` upgrade and egress: the platform container's
   * arrive as `/ws` through WorkspaceProxy; an on-box VM's through the
   * verified ingress door as `/__vm/<hostId>/ws`.
   */
  public override fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const dial = localBackendDialPath.exec(url.pathname);
    if (dial !== null)
      return this.#acceptLocalDial(request, dial[2] ?? "", dial[3] ?? "");
    const ownerDial = ownerLocalBackendDialPath.exec(url.pathname);
    if (ownerDial !== null)
      return this.#acceptLocalDial(
        request,
        ownerDial[1] ?? "",
        ownerDial[2] ?? "",
      );
    const vm = vmUpgradePath.exec(url.pathname);
    const id = vm === null ? "container" : `vm-${vm[1] ?? ""}`;
    if (vm !== null) url.pathname = vm[2] ?? "/ws";
    const container = this.#generation?.containers.get(id);
    if (container === undefined)
      return Promise.resolve(new Response("not found", { status: 404 }));
    return container.handleFetch(new Request(url, request));
  }
}

/** Restart cannot discard the runtime when its required save fails. */
class ComputerRestartSaveFailedError extends Error {
  constructor(
    cause: unknown,
    /** When the files were last confirmed saved, or null if never. */
    readonly lastSavedAt: number | null,
  ) {
    const reason =
      cause instanceof Error ? cause.message : "internal save error";
    super(
      cause instanceof WorkspaceSaveTimedOutError
        ? `Restart cancelled: ${reason}`
        : `Restart cancelled: the Computer's files could not be saved. ${reason}`,
      { cause },
    );
    this.name = "ComputerRestartSaveFailedError";
  }
}

/** What the owner agreed to lose, each only after a Restart was refused for it. */
export type ComputerRestartOptions = Readonly<{
  /** Every change since the last save. */
  withoutSaving?: boolean | undefined;
  /** The files named by the refusal that carried this confirmation. */
  losingFiles?: string | undefined;
  /** After a `repeated` refusal: and anything else that cannot be saved. */
  losingOthers?: boolean | undefined;
  /** Whoever asked cannot answer, so a refusal keeps a person's own question. */
  unanswerable?: boolean | undefined;
}>;

/** One upstream Cloudflare Workspace that advertises and runs its capabilities. */
export class ComputerDO extends ContainerComputer implements ComputerFilesRpc {
  #initializing: Promise<ComputerInitializationResult> | undefined;
  /** The list each backend's last command note was about; a restart may repeat it. */
  readonly #unsavedNotesTold = new Map<string, string>();

  /** Deliver immutable create input and retain its setup outcome across retries. */
  initializeCreation(
    input: ComputerCreateEnvironment,
    context?: ComputerValue,
  ): Promise<ComputerInitializationResult> {
    const environment = this.creationEnvironment();
    environment.install(input);
    if (this.#initializing !== undefined) return this.#initializing;
    const run = async () => {
      if (context !== undefined)
        await this.state.storage.put("computer.create.context", context);
      if (!environment.filesWritten()) {
        const workspace = await this.readyWorkspace();
        for (const file of environment.read().files) {
          const parent = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
          await workspace.fs.mkdir(parent, { recursive: true });
          await workspace.fs.writeFile(
            file.path,
            file.encoding === "base64"
              ? Uint8Array.from(atob(file.content), (character) =>
                  character.charCodeAt(0),
                )
              : file.content,
          );
        }
        environment.finishFiles();
      }
      return await environment.setup(async (script, accept) => {
        const result = await this.executeOperationAfterAcceptance(
          {
            requestId: mintComputerRequestId(),
            command: script,
            timeoutMs: 600_000,
          },
          accept,
          "hosted",
          undefined,
          undefined,
          await this.creationExecutionContext(),
        );
        if (result.status === "succeeded") return { status: "ready" };
        return {
          status: result.status === "failed" ? "failed" : "unknown",
          reason:
            result.status === "failed"
              ? `Computer setup failed with exit code ${String(result.output?.exitCode ?? "unknown")}.${result.output?.stderr.trim() ? ` ${result.output.stderr.trim().slice(0, 1024)}` : ""}`
              : `Computer setup ${result.status}: ${result.cause ?? "the runtime did not establish its outcome"}; it will not run again.`,
        };
      });
    };
    this.#initializing = run().finally(() => {
      this.#initializing = undefined;
    });
    return this.#initializing;
  }

  /** Hosted owners may bind configured Vault references to each command. */
  protected async creationExecutionContext(): Promise<
    ComputerValue | undefined
  > {
    return await this.state.storage.get<ComputerValue>(
      "computer.create.context",
    );
  }
  constructor(ctx: DurableObjectState, env: ComputerEnv) {
    super(ctx, env);
    // Reconstruction revokes unfinished exec authority before the first RPC.
    void this.#executions;
  }

  /** Fungi stopped this backend with its files saved; its running commands ended with it. */
  protected endedByPlannedStop(backendId: string): void {
    this.plainReadBackendStopped(backendId);
    this.#processes.endedByRestart(backendId);
  }

  /** The fleet slept this backend after it sat idle; its running commands ended with it. */
  protected endedByIdleSleep(backendId: string): void {
    this.plainReadBackendStopped(backendId);
    this.#processes.endedByIdleSleep(backendId);
  }

  /** A verified stop releases freshness waits, without inventing a process exit cause. */
  protected plainReadBackendStopped(backendId: string): void {
    this.displayFileReads.stopped(backendId);
  }

  /** Read the durable identity even before this object has connected to the guest. */
  protected async hostedRuntimeState() {
    const route = this.hostedRoute();
    if (!route) return {};
    const host =
      route.backing.kind === "platform-container"
        ? this.getWorkspaceContainer()
        : this.onBoxVmHost(route.backing.hostId);
    const current = await host.status();
    if (!current.running || !current.runtimeId) return {};
    return this.storedRuntimeState(current.runtimeId, route.id);
  }

  /** A metered host already has the generation. Never probe it for a state read. */
  protected async storedRuntimeState(
    runtimeId: string,
    backendId = this.hostedRoute()?.id,
  ) {
    if (!backendId) return { runtimeId };
    const recovery = new RuntimeRecovery(this.state.storage);
    const reason = recovery.reason(backendId, runtimeId);
    const unsaved = recovery.unsavedFiles(backendId);
    const current =
      unsaved?.runtimeId === runtimeId
        ? {
            runtimeId,
            unsavedFiles: unsaved.files,
          }
        : { runtimeId };
    const result =
      (await this.unresponsiveRuntime(backendId)) === runtimeId
        ? { ...current, unresponsive: true as const }
        : current;
    if (reason !== undefined) return { ...result, reason };
    return result;
  }

  private async unresponsiveRuntime(backendId: string) {
    return (
      (await this.state.storage.get<string>(
        "computer:unresponsive:" + backendId,
      )) ??
      (await this.state.storage.get<string>(restoreStalledKey + backendId))
    );
  }

  /** Persist protocol liveness for owner controls, including across eviction. */
  protected async checkWorkspace(
    backendId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const runtimeId = new RuntimeRecovery(this.state.storage).startedRuntimeId(
      backendId,
    );
    const key = "computer:unresponsive:" + backendId;
    const sameRuntime = () =>
      runtimeId !== undefined &&
      new RuntimeRecovery(this.state.storage).startedRuntimeId(backendId) ===
        runtimeId;
    try {
      await this.workspace().check(backendId, options);
    } catch (cause) {
      if (!options.signal?.aborted && sameRuntime())
        await this.state.storage.put(key, runtimeId);
      throw cause;
    }
    if (sameRuntime()) await this.state.storage.delete(key);
  }

  /**
   * Save before the admitted owner restarts the exact generation they
   * confirmed. `withoutSaving` gives up its changes since the last save, and is
   * only accepted once a Restart of this same runtime was refused because that
   * save failed. A save that leaves files behind refuses too, with their names,
   * until the owner confirms that list.
   */
  protected async discardHostedRuntime(
    authority: ComputerGrant,
    runtimeId: string,
    options: ComputerRestartOptions = {},
  ) {
    const computerId = this.computerName();
    if (computerId === undefined) throw new FleetGrantRefused();
    const assertAuthority = () => {
      const now = Date.now();
      for (const action of ["stop", "start"] as const) {
        if (
          checkComputerGrant(authority, { computerId, action, now }).kind !==
          "admitted"
        )
          throw new FleetGrantRefused();
      }
    };
    assertAuthority();
    const route = this.hostedRoute();
    if (!route || !runtimeId) return false;
    // Nothing would boot after the stop, so the runtime that runs is kept.
    if (hostedComputerContainersPaused(this.bindings.HOSTED_COMPUTERS))
      throw new ComputerContainersPausedError();
    const recovery = new RuntimeRecovery(this.state.storage);
    const withoutSaving = options.withoutSaving === true;
    if (withoutSaving && !recovery.restartRefused(route.backing, runtimeId))
      return false;
    const refused = (cause: unknown) => {
      recovery.refuseRestart(route.backing, runtimeId);
      return new ComputerRestartSaveFailedError(
        cause,
        recovery.lastSavedAt(route.backing),
      );
    };
    // What the container host's stop did with the files, once it asked.
    let containerStop: "saved" | "unsaved-by-choice" | undefined;
    // The container host saves behind a write barrier the guest holds.
    const saveWorkspace = async (savingRuntimeId: string) => {
      if (withoutSaving) {
        containerStop = "unsaved-by-choice";
        return {
          assertHeld: assertAuthority,
          [Symbol.dispose]: () => undefined,
        };
      }
      let checkpoint: WorkspaceWriteBarrier;
      try {
        checkpoint = await this.saveTerminalWorkspace(
          route.backing,
          savingRuntimeId,
          { holdWrites: true },
        );
      } catch (cause) {
        throw refused(cause);
      }
      try {
        assertAuthority();
        containerStop = "saved";
        return {
          assertHeld() {
            assertAuthority();
            try {
              checkpoint.assertHeld();
            } catch (cause) {
              throw refused(cause);
            }
          },
          [Symbol.dispose]() {
            checkpoint[Symbol.dispose]();
          },
        };
      } catch (cause) {
        checkpoint[Symbol.dispose]();
        throw cause;
      }
    };
    const host =
      route.backing.kind === "platform-container"
        ? {
            kind: "container" as const,
            value: this.getWorkspaceContainer({ saveWorkspace }),
          }
        : {
            kind: "vm" as const,
            value: this.onBoxVmHost(route.backing.hostId),
          };
    let current = await host.value.status();
    if (host.kind === "vm" && current.running && current.runtimeId === null) {
      const named = await readNamedVmState((signal) =>
        host.value.state(signal),
      );
      current = { ...named, healthy: named.running && named.healthy !== false };
    }
    if (
      !current.running &&
      (current.runtimeId === runtimeId ||
        (route.backing.kind === "on-box-vm" && current.runtimeId === null))
    ) {
      // The guest is already gone. Start follows the ordinary recovery path;
      // do not demand a save from a dead guest or discard a VM disk here.
      assertAuthority();
      this.#processes.endedByRestart(route.id);
      await this.workspace().close();
      return true;
    }
    if (current.runtimeId !== runtimeId) return false;
    if (
      current.healthy &&
      (await this.unresponsiveRuntime(route.id)) !== runtimeId
    )
      return false;
    if (host.kind === "container") {
      // The container host owns its save gate, so no caller can bypass it.
      assertAuthority();
      if (!(await host.value.discardForRestart(runtimeId))) return false;
      // An exited runtime keeps its identity and was asked for nothing. Read
      // afterwards: it may have become healthy, or ended, since the look above.
      const afterStop = await host.value.status();
      if (
        afterStop.running &&
        (afterStop.runtimeId === null || afterStop.runtimeId === runtimeId)
      )
        throw new ComputerRestartNotEndedError(runtimeId);
      if (afterStop.runtimeId !== runtimeId)
        recovery.recordStop(
          route.backing,
          runtimeId,
          // Only a runtime that was never healthy is destroyed without a save.
          containerStop ?? "never-healthy",
          "owner restart",
        );
    } else {
      // The guest kernel cannot pause writes, so a VM saves like any other
      // planned stop: twice, then a stop fenced to this runtime.
      if (current.healthy && !withoutSaving) {
        const operation = this.beginWorkspaceSave();
        try {
          await saveTwice(
            () =>
              this.saveTerminalWorkspace(route.backing, runtimeId, {
                asksOwner: true,
              }),
            assertAuthority,
          );
        } catch (cause) {
          if (cause instanceof FleetGrantRefused) throw cause;
          // Another runtime took its place meanwhile: nothing of it was asked.
          const now = await host.value.status();
          if (now.running && now.runtimeId !== runtimeId) return false;
          throw refused(cause);
        } finally {
          operation?.[Symbol.dispose]();
        }
      }
      if (current.healthy && !withoutSaving)
        await requireAgreedLoss(
          recovery,
          { backendId: route.id, runtimeId },
          "Restart",
          options,
        );
      let outcome: "saved" | "never-healthy" | "unsaved-by-choice" = "saved";
      if (!current.healthy) outcome = "never-healthy";
      else if (withoutSaving) outcome = "unsaved-by-choice";
      const stopped = await stopRecordedVm({
        host: host.value,
        recovery,
        transaction: (change) => {
          this.state.storage.transactionSync(change);
        },
        backing: route.backing,
        runtimeId,
        outcome,
        beforeStop: assertAuthority,
      });
      if (!stopped) return false;
    }
    this.#processes.endedByRestart(route.id);
    await this.workspace().close();
    return true;
  }

  /** Preserve a refused probe through a failed save as well as a failed Start. */
  protected unresponsiveComputer(cause: unknown) {
    if (cause instanceof ComputerRestartSaveFailedError)
      return {
        error: "save_failed" as const,
        message: cause.message,
        lastSavedAt: cause.lastSavedAt,
      };
    if (cause instanceof ComputerLosesFilesError)
      return {
        error: "unsaved_files" as const,
        message: cause.message,
        runtimeId: cause.runtimeId,
        unsavedFiles: cause.unsavedFiles,
        confirmation: cause.confirmation,
        repeated: cause.repeated,
      };
    if (cause instanceof ComputerContainersPausedError)
      return { error: "computers_paused" as const, message: cause.message };
    const error =
      cause instanceof Error && cause.name === "ComputerSaveFailedError"
        ? cause.cause
        : cause;
    if (error instanceof NoAnswerError && error.service === "Your Computer")
      return {
        error: "computer_unresponsive" as const,
        message: error.message,
      };
    const failure = z
      .object({
        code: z.literal("computer_unresponsive"),
        runtimeId: z.string().min(1).max(128),
        message: z.string(),
      })
      .safeParse(error);
    if (!failure.success) throw cause;
    return {
      error: failure.data.code,
      runtimeId: failure.data.runtimeId,
      message: failure.data.message,
    };
  }

  /** A command still running on this backend keeps the Computer from idling out. */
  protected hasRunningProcesses(backendId: string, since: number): boolean {
    // A restore is work too: nothing may put the Computer to sleep under it.
    if (this.workspace().restoring(backendId) !== null) return true;
    return this.#processes.hasRunning(backendId, since);
  }

  /** Host-admitted settings write; egress reads the current durable value. */
  internetAccess(enabled?: boolean): boolean {
    return computerInternetAccess(this.state.storage.sql, enabled);
  }

  /**
   * Host-admitted Keep awake write. The fleet's idle policy and metering read
   * the durable value; a container's platform backstop follows it.
   */
  async keepAwake(enabled?: boolean): Promise<boolean> {
    const kept = computerKeepAwake(this.state.storage.sql, enabled);
    if (
      enabled !== undefined &&
      this.state.container !== undefined &&
      !hostedComputerContainersPaused(this.bindings.HOSTED_COMPUTERS)
    )
      await configureComputerContainer(this.state.container, kept);
    return kept;
  }

  #binaryFileTail: Promise<undefined> = Promise.resolve(undefined);
  readonly #receivedUpload = createUploadReceipts();
  #operationRecord: ComputerOperationRecord | undefined;
  #processRecord: ComputerProcessInventory | undefined;
  #executionRecord: ComputerExecutionLifecycle | undefined;
  #vaultReferenceRecord: ComputerVaultReferences | undefined;
  readonly #processStarts = new Map<string, PendingProcessStart>();
  readonly #terminalSync = new Map<string, TerminalSync>();

  #serviceRecord: ComputerServiceInventory | undefined;
  #servicesApplied: Promise<void> = Promise.resolve();

  /**
   * The declared services. The process inventory is built first because it
   * owns the exposed-port table a service port is admitted through.
   */
  protected get services(): ComputerServiceInventory {
    void this.#processes;
    this.#serviceRecord ??= new ComputerServiceInventory(
      this.state.storage,
      () => Date.now(),
    );
    return this.#serviceRecord;
  }

  /**
   * Every runtime start (a wake, a recycle's replacement, a bump) brings the
   * declared services back. One apply runs at a time, in start order; a
   * failure is logged with its cause and leaves the next start to try again.
   */
  /**
   * A saved service change did not reach the running Computer. An owner with
   * incident references returns one for the caller to quote.
   */
  protected serviceChangeUnapplied(cause: unknown): string | undefined {
    Effect.runSync(
      Effect.logError(
        "Computer service change was saved but not applied",
        Redacted.make(cause),
      ),
    );
    return undefined;
  }

  /** The declared services' view of this Computer: awake or not, and a command run on it. */
  #servicesRuntime(backend?: string): ServicesRuntime {
    return {
      awake: async () => {
        const route = this.hostedRoute();
        return (
          route !== undefined && (await this.containerRunning(route.backing))
        );
      },
      run: async (command) => {
        const target = backend ?? this.requireHostedRoute().id;
        const workspace = await this.readyWorkspace();
        using run = await workspace.runtime.exec(command, {
          backend: target,
          encoding: "utf8",
          // Longer than fungi-services may take for a service that will not
          // stop: up to 40 s for its lock, then about as long for the stop
          // grace, the kill and the supervisors' end.
          timeoutMs: 90_000,
        });
        const { status, exitCode, stdout, stderr } = await run.result();
        return { status, exitCode, stdout, stderr };
      },
      // The detail is the service's own output, the customer's: never logged.
      report: ({ name, failure }) => {
        Effect.runSync(
          Effect.logError("Computer service was not applied", {
            name,
            failure,
          }),
        );
      },
      unapplied: (cause) => this.serviceChangeUnapplied(cause),
    };
  }

  /**
   * Everything that renders or controls the services runs here, one at a time
   * in arrival order, and reads the declarations only when its turn comes. A
   * wake's apply and a tool's apply therefore never race: the later one always
   * carries the newer declarations.
   */
  #serialServices<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#servicesApplied.then(work);
    this.#servicesApplied = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  protected override hostedRuntimeStarted(backing: HostedBacking): void {
    const runtime = this.#servicesRuntime(attachedBackendId(backing));
    const applied = this.#serialServices(async () => {
      try {
        await applyDeclaredServices({
          inventory: this.services,
          run: runtime.run,
          report: runtime.report,
        });
      } catch (cause) {
        Effect.runSync(
          Effect.logError(
            "Computer declared services were not applied",
            Redacted.make(cause),
          ),
        );
      }
    });
    this.state.waitUntil(applied);
  }

  /** The Agent tools for declared services, once the host accepts the call. */
  async serviceToolAfterAcceptance(
    tool: string,
    input: ComputerValue,
    accept: () => void,
  ): Promise<ComputerValue> {
    accept();
    return await this.#serialServices(() => this.#serviceTool(tool, input));
  }

  async #serviceTool(
    tool: string,
    input: ComputerValue,
  ): Promise<ComputerValue> {
    const runtime = this.#servicesRuntime();
    const inventory = this.services;
    switch (tool) {
      case "declare_service":
        return computerValueSchema.parse(
          await declareService(
            inventory,
            runtime,
            computerServiceDeclarationSchema.parse(input),
            "agent",
          ),
        );
      case "list_services":
        return computerValueSchema.parse(
          await listServices(inventory, runtime),
        );
      case "service_logs":
        return computerValueSchema.parse(
          await serviceLogs(
            inventory,
            runtime,
            serviceLogsInputSchema.parse(input),
          ),
        );
      case "stop_service":
        return computerValueSchema.parse(
          await setServiceEnabled(
            inventory,
            runtime,
            serviceNameInputSchema.parse(input).name,
            false,
          ),
        );
      case "start_service":
        return computerValueSchema.parse(
          await setServiceEnabled(
            inventory,
            runtime,
            serviceNameInputSchema.parse(input).name,
            true,
          ),
        );
      case "restart_service":
        return computerValueSchema.parse(
          await restartService(
            inventory,
            runtime,
            serviceNameInputSchema.parse(input).name,
          ),
        );
      case "remove_service":
        return computerValueSchema.parse(
          await removeService(
            inventory,
            runtime,
            serviceNameInputSchema.parse(input).name,
          ),
        );
      default:
        throw new Error(`Computer capability is unavailable: ${tool}`);
    }
  }

  get #processes(): ComputerProcessInventory {
    this.#processRecord ??= new ComputerProcessInventory(
      this.state.storage,
      () => Date.now(),
    );
    return this.#processRecord;
  }

  get #operations(): ComputerOperationRecord {
    this.#operationRecord ??= new ComputerOperationRecord(
      this.state.storage,
      () => Date.now(),
    );
    return this.#operationRecord;
  }

  /** Ordinary Computers have no credential host; resource hosts override it. */
  protected executionHooks(): ComputerExecutionHostHooks | undefined {
    return undefined;
  }

  get #vaultReferences(): ComputerVaultReferences {
    return (this.#vaultReferenceRecord ??= createComputerVaultReferences(
      this.state.storage,
    ));
  }

  /**
   * The hooks that put an Agent command's Vault references in its
   * environment, beside the host's own (see `withVaultExecution`).
   */
  protected vaultExecutionHooks(
    port: VaultGrantPort,
  ): ComputerExecutionHostHooks {
    return vaultExecutionHooks(this.#vaultReferences, port);
  }

  /**
   * What a reference this Computer's gateway intercepted names, only while
   * the command it was given to is actually live; otherwise nothing.
   */
  async admitVaultReference(
    reference: string,
  ): Promise<VaultReferenceAdmission | null> {
    const admission = await this.#vaultReferences.find(reference);
    if (admission === null) return null;
    return (await this.executionIsLive(admission.invocationId))
      ? admission
      : null;
  }

  get #executions(): ComputerExecutionLifecycle {
    if (this.#executionRecord === undefined) {
      // Initialize the existing retention owners before their dependent table.
      void this.#operations;
      void this.#processes;
      const executions = createComputerExecutionLifecycle(this.state.storage);
      this.#executionRecord = executions;
      for (const interrupted of executions.reconstructed) {
        if (interrupted.invocation.kind === "process") {
          // An opening process never crossed the synchronous SDK fence.
          const { id } = processIdInputSchema.parse({
            id: interrupted.invocation.id,
          });
          this.#processes.release(id);
        }
        this.state.waitUntil(
          Promise.resolve().then(() =>
            this.#deliverExecutionClose(interrupted, "reconstructed"),
          ),
        );
      }
    }
    return this.#executionRecord;
  }

  async #deliverExecutionClose(
    record: ComputerExecutionRecord,
    reason: ComputerExecutionCloseReason,
    hooks?: ComputerExecutionHostHooks,
  ): Promise<void> {
    try {
      await (hooks ?? this.executionHooks())?.close(
        record.invocation,
        record.context,
        reason,
      );
    } catch (cause) {
      // A host error may contain credential-bearing transport data.
      Effect.runSync(
        Effect.logError(
          "Computer host execution close is unavailable",
          Redacted.make(cause),
        ),
      );
    }
  }

  async #closeExecution(
    id: string,
    reason: ComputerExecutionCloseReason,
    hooks?: ComputerExecutionHostHooks,
  ): Promise<void> {
    const record = this.#executions.close(id, reason);
    if (record !== undefined)
      await this.#deliverExecutionClose(record, reason, hooks);
  }

  /**
   * Admission observes the actual native subscriber, never App completion,
   * output silence, an accepted signal or this isolate's warm state.
   */
  async executionIsLive(invocationId: string): Promise<boolean> {
    const record = this.#executions.get(invocationId);
    // Native exec can reach egress before its SDK reply reaches this owner.
    // Dispatch alone grants nothing: the subscriber probe below must prove it live.
    if (
      record === undefined ||
      record.phase === "closed" ||
      record.phase === "opening" ||
      (record.phase === "open" && !record.nativeOpened) ||
      (record.phase === "dispatching" &&
        record.invocation.kind === "process" &&
        this.#processStarts.has(invocationId))
    )
      return false;
    let route: Readonly<{ id: string; backing: HostedBacking }>;
    try {
      const selected = this.hostedRoute(record.backend);
      if (selected === undefined)
        throw new ComputerBackendUnavailableError("no_backend");
      route = selected;
    } catch {
      await this.#closeExecution(invocationId, "unknown");
      return false;
    }
    let workspace: Workspace;
    try {
      // Host inventory can be absent or older than a newer native subscriber
      // observation. It denies this check, but cannot prove this invocation
      // exited. Only native exit evidence or its owning caller retires it.
      if (!(await this.containerRunning(route.backing))) return false;
      workspace = await this.readyWorkspace();
    } catch {
      return false;
    }
    const runtime = processRuntime(workspace, route.id);
    let observed: ProcessObservation;
    let archivedExit = false;
    try {
      // Hold both handles unread. A live execution admits only one subscriber;
      // two successful gets therefore prove archived native completion.
      using first = await runtime.getExec(invocationId, { resume: "tail" });
      void first;
      using second = await runtime.getExec(invocationId, { resume: "tail" });
      void second;
      archivedExit = true;
      observed = { state: "exited", exitCode: null, sync: "unknown" };
    } catch (cause) {
      observed = failedObservation(cause instanceof Error ? cause : undefined);
    }
    if (observed.state === "running") {
      this.#executions.opened(invocationId);
      return this.#executions.get(invocationId)?.phase === "open";
    }
    if (observed.state === "exited" && (record.nativeOpened || archivedExit))
      await this.#closeExecution(invocationId, "native_exit");
    return false;
  }

  /** Caller-driven renewal only; a Git HTTP liveness check never renews. */
  async #renewExecution(invocationId: string): Promise<void> {
    const record = this.#executions.get(invocationId);
    if (record === undefined || !(await this.executionIsLive(invocationId)))
      return;
    try {
      await this.executionHooks()?.renew(record.invocation, record.context);
    } catch (cause) {
      await this.#closeExecution(invocationId, "unknown");
      Effect.runSync(
        Effect.logError(
          "Computer host execution renewal is unavailable",
          Redacted.make(cause),
        ),
      );
    }
  }

  #ensureExposedPorts(): void {
    void this.#processes;
  }

  #readExposedPorts(): number[] {
    this.#ensureExposedPorts();
    const rows = this.state.storage.sql
      .exec<{ port: number }>(
        "SELECT port FROM computer_exposed_ports ORDER BY port",
      )
      .toArray();
    // Rows admitted before a port became reserved stay removable but are
    // never presented as previewable.
    return computerPortsOutputSchema.parse({
      ports: rows
        .map(({ port }) => port)
        .filter((port) => !isComputerReservedPort(port)),
    }).ports;
  }

  /** Persist the bounded set of ports admitted for preview on this Computer. */
  exposePort(input: {
    port: number;
  }): Promise<{ port: number; exposed: boolean }> {
    return this.exposePortAfterAcceptance(input, () => undefined);
  }

  /** Host checks current authority at the write boundary. */
  protected exposePortAfterAcceptance(
    input: { port: number },
    accept: () => void,
  ): Promise<{ port: number; exposed: boolean }> {
    const { port } = computerPortInputSchema.parse(input);
    if (isComputerReservedPort(port)) throw new ComputerPortReservedError(port);
    this.#ensureExposedPorts();
    const exposed = this.state.storage.transactionSync(() => {
      accept();
      const existing =
        this.state.storage.sql
          .exec<{ port: number }>(
            "SELECT port FROM computer_exposed_ports WHERE port = ?",
            port,
          )
          .toArray().length > 0;
      if (!existing) {
        const count = this.state.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM computer_exposed_ports",
          )
          .toArray()[0]?.count;
        if (count === undefined || count >= maximumExposedPorts) {
          throw new ComputerPortLimitError();
        }
      }
      this.state.storage.sql.exec(
        "INSERT INTO computer_exposed_ports (port, process_id) VALUES (?, NULL) ON CONFLICT(port) DO UPDATE SET process_id = NULL",
        port,
      );
      return true;
    });
    return Promise.resolve(computerPortOutputSchema.parse({ port, exposed }));
  }

  /** List only the durable port-admission metadata for this Computer. */
  listPorts(): Promise<{ ports: number[] }> {
    return this.listPortsAfterAcceptance(() => undefined);
  }

  /**
   * The number that rises with every change to the saved files, whoever made
   * it. Read from the Workspace alone: it never reaches a running guest, so
   * asking often neither wakes a Computer nor keeps one awake.
   */
  protected async fileRevisionAfterAcceptance(
    accept: () => void,
  ): Promise<number> {
    const workspace = await this.readyWorkspace();
    accept();
    return currentRev(workspace.fs.db);
  }

  /** Host checks current authority before returning the admitted port set. */
  protected listPortsAfterAcceptance(
    accept: () => void,
  ): Promise<{ ports: number[] }> {
    this.#ensureExposedPorts();
    accept();
    return Promise.resolve(
      computerPortsOutputSchema.parse({
        ports: this.#readExposedPorts(),
      }),
    );
  }

  /** Remove one port from the Computer's durable preview admission set. */
  unexposePort(input: {
    port: number;
  }): Promise<{ port: number; removed: boolean }> {
    return this.unexposePortAfterAcceptance(input, () => undefined);
  }

  /** Host checks current authority at the write boundary. */
  protected unexposePortAfterAcceptance(
    input: { port: number },
    accept: () => void,
  ): Promise<{ port: number; removed: boolean }> {
    const { port } = computerPortInputSchema.parse(input);
    this.#ensureExposedPorts();
    const exposed = this.state.storage.transactionSync(() => {
      accept();
      const rows = this.state.storage.sql.exec(
        "DELETE FROM computer_exposed_ports WHERE port = ? RETURNING port",
        port,
      );
      return rows.toArray().length > 0;
    });
    return Promise.resolve(
      computerPortRemovalOutputSchema.parse({ port, removed: exposed }),
    );
  }

  /**
   * Proxy one admitted request to this Computer's container. The host must
   * pass a Request whose URL is service-relative, using the `http://localhost`
   * placeholder origin and a path/query with the Hub route prefix removed.
   */
  protected async portPreviewAfterAcceptance(
    portInput: number,
    request: Request,
    accept: () => void,
  ): Promise<Response> {
    const port = computerPortSchema.parse(portInput);
    if (isComputerReservedPort(port)) {
      return Response.json({ error: "port is reserved" }, { status: 400 });
    }
    const incoming = new URL(request.url);
    if (incoming.origin !== "http://localhost") {
      return Response.json(
        { error: "preview request must use a service-relative URL" },
        { status: 400 },
      );
    }
    const target = new URL("http://localhost");
    target.pathname = incoming.pathname;
    target.search = incoming.search;
    this.#ensureExposedPorts();
    const exposed = this.state.storage.transactionSync(() => {
      const found =
        this.state.storage.sql
          .exec<{ port: number }>(
            "SELECT port FROM computer_exposed_ports WHERE port = ?",
            port,
          )
          .toArray().length > 0;
      if (found) accept();
      return found;
    });
    if (!exposed)
      return Response.json({ error: "port is not exposed" }, { status: 404 });

    try {
      const headers = new Headers(request.headers);
      for (const name of [
        "authorization",
        "cookie",
        "proxy-authorization",
        "cf-access-jwt-assertion",
        "cf-access-client-id",
        "cf-access-client-secret",
        "cf-access-authenticated-user-email",
        "x-authenticated-user",
        "x-authenticated-email",
        "x-auth-request-user",
        "x-auth-request-email",
        "x-user-id",
        "x-user-email",
        "x-forwarded-user",
        "x-forwarded-email",
      ])
        headers.delete(name);
      const forwarded = new Request(target, request);
      const hosted = this.hostedRoute();
      if (hosted === undefined)
        throw new ComputerBackendUnavailableError("no_backend");
      // A declared, enabled service on this port is still starting after a wake
      // while the port is closed: wait for it, up to 20 s.
      const service = this.services
        .list()
        .find(({ enabled, port: owned }) => enabled && owned === port);
      return await forwardPreviewWaitingForPort({
        service:
          service === undefined ? undefined : { name: service.name, port },
        port,
        request,
        attempt: () =>
          this.withHostedResponse(hosted.backing, () =>
            this.hostedContainerHost(hosted.backing)
              .port(port)
              .fetch(new Request(forwarded, { headers })),
          ),
      });
    } catch (cause) {
      console.error("Computer runtime operation failed", cause);
      return await portPreviewFailure("unreachable", request, port);
    }
  }

  async #withBinaryFile<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#binaryFileTail;
    const next = Promise.withResolvers<undefined>();
    this.#binaryFileTail = next.promise;
    await previous;
    try {
      return await operation();
    } finally {
      next.resolve(undefined);
    }
  }

  /**
   * Move changes between the Workspace and a hosted runtime that is already
   * running, through the library's own sync cursors. It never boots one: a
   * stopped runtime catches up in its next command or terminal bracket. A
   * failure leaves the cursor in place for the next sync and is logged, not
   * thrown, because the Workspace operation itself has committed.
   */
  async #syncRunningHosted(direction: "push" | "read"): Promise<void> {
    const hosted = this.hostedRoute();
    if (hosted === undefined) return;
    if (!(await this.containerRunning(hosted.backing))) return;
    await this.#syncHosted(direction, hosted.id);
  }

  /** One sync with a runtime known to run; a failure is logged, not thrown. */
  async #syncHosted(direction: "push" | "read", id: string): Promise<void> {
    try {
      const workspace = await this.readyWorkspace();
      if (direction === "push") await workspace.push(id);
      else await this.pullUnlessRestoring(workspace, id);
    } catch (cause) {
      reportCatchFailure(
        `workspace.${direction === "push" ? "push" : "pull"}`,
        cause,
        this.logIds(),
      );
    }
  }

  /**
   * Pull before a plain file read. A host that cannot say whether the runtime
   * runs (its VM is booting, a dropped connection) does not take the saved
   * files away: the failure is logged and returned, so the read can answer
   * with the saved file and still refuse to call an unseen file absent. Never
   * for a write, a save or a stop: they need the real answer.
   */
  async #pullForRead(): Promise<Error | null> {
    const hosted = this.hostedRoute();
    if (hosted === undefined) return null;
    try {
      if (!(await this.containerRunning(hosted.backing))) return null;
    } catch (cause) {
      const failure = cause instanceof Error ? cause : new Error(String(cause));
      // The message is the vmd status call's own: no credential, no file bytes.
      console.error(
        `Computer runtime state is unknown before a file read: ${failure.message}`,
        failure,
      );
      return failure;
    }
    await this.#syncHosted("read", hosted.id);
    return null;
  }

  /** Display impatience is not permission to shorten an ordinary read. */
  async #pullForDisplay(signal?: AbortSignal): Promise<Error | null> {
    const hosted = this.hostedRoute();
    if (hosted === undefined) return null;
    return this.displayFileReads.read(
      hosted.id,
      (statusSignal, workSignal) => {
        const work = this.#observeDisplayPull(hosted, statusSignal, workSignal);
        this.state.waitUntil(
          work.catch((cause: unknown) => {
            reportCatchFailure("workspace.pull", cause, this.logIds());
          }),
        );
        return work;
      },
      signal,
    );
  }

  /** Status belongs to the short wait; a started pull owns its progress bound. */
  async #observeDisplayPull(
    hosted: Readonly<{ id: string; backing: HostedBacking }>,
    statusSignal: AbortSignal,
    workSignal: AbortSignal,
  ): Promise<void> {
    if (!(await this.containerRunning(hosted.backing, statusSignal))) return;
    statusSignal.throwIfAborted();
    const workspace = await this.readyWorkspace();
    await withWorkspaceSaveDeadline(
      () => workspace.syncProgressedAt(hosted.id),
      (deadline) =>
        workspace.pull(hosted.id, {
          signal: AbortSignal.any([workSignal, deadline]),
        }),
    );
  }

  /**
   * What says the hosted runtime holds nothing newer than the saved files.
   * Publication holds the file queue here, so it never waits out a restore.
   */
  async #hostedProof(
    workspace: Workspace,
    hosted: Readonly<{ id: string; backing: HostedBacking }>,
  ): Promise<FilePull> {
    try {
      if (!(await this.containerRunning(hosted.backing)))
        return this.#leftByStop(hosted);
      const pulled = await this.pullUnlessRestoring(workspace, hosted.id);
      if (pulled !== null) return filePullReport(pulled.report);
    } catch (cause) {
      if (cause instanceof ComputerFileFreshnessError) throw cause;
      reportCatchFailure("publication.pull", cause, this.logIds());
      return {
        failure: cause instanceof Error ? cause : new Error(String(cause)),
      };
    }
    throw new ComputerFileFreshnessError("pull_failed", {
      message:
        "The Computer is still putting its saved files back on its disk, so its newest files cannot be checked yet. Try again when that has finished.",
    });
  }

  /** A stopped runtime cannot be asked; what it left behind is on record. */
  #leftByStop({
    id,
    backing,
  }: Readonly<{ id: string; backing: HostedBacking }>): FilePull {
    if (new PendingPulls(this.state.storage).notCopied(id))
      throw new ComputerFileFreshnessError("pull_failed", {
        message:
          "The Computer stopped before the files its last command wrote were copied back, so its saved copies may be older. Start the Computer, check the files, then publish again.",
      });
    // It may have written files that no pull or list ever heard of.
    if (endedWithoutSave(this.state.storage, backing))
      throw new ComputerFileFreshnessError("pull_failed", {
        message:
          "The Computer ended before its latest changes were saved, so its saved files may be older than what it wrote. Start the Computer, check the files, then publish again.",
      });
    const left = new RuntimeRecovery(this.state.storage).unsavedFiles(id);
    return {
      stopped: true,
      ...(left !== null && {
        unsavedFiles: {
          paths: [...left.files.paths],
          total: left.files.total,
        },
      }),
    };
  }

  /** Publication alone needs the actual reports; ordinary sync/read/write paths stay unchanged. */
  async #pullForPublication(
    workspace: Workspace,
    path: string,
    input: Readonly<{
      entry?: string | undefined;
      includeIgnored?: boolean | undefined;
    }>,
  ): Promise<FilePull> {
    const hosted = this.hostedRoute();
    const report =
      hosted === undefined ? {} : await this.#hostedProof(workspace, hosted);
    if (await needsLocalFolder(workspace, path, input)) {
      const member = this.attachedBackends().find(
        (backend) => backend.kind === "local",
      );
      if (member !== undefined)
        throw new ComputerFileFreshnessError("pull_failed", {
          // No machine or folder name: an Agent may repeat this to a visitor.
          message:
            "Publishing can't check files while a folder on a member's machine is attached to this Computer. Only the member who linked that folder can detach it. To publish now, wait until your latest changes show in the Computer's Files, have that member detach the folder, then publish again.",
        });
    }
    return report;
  }

  /**
   * Pull every attached guest into the Workspace, so what a machine or a
   * running runtime holds is seen before a write that must not replace it.
   * A runtime that is not running holds nothing newer and is skipped. Every
   * guest is tried; the answer is the first one whose state could not be read
   * (an attached machine that is offline, or a pull that fails or takes too
   * long), with its label when it has one and the pull's own failure, or null
   * when every guest was read.
   */
  async #pullAttached(
    operation: string,
  ): Promise<Readonly<{ machine?: string; cause?: unknown }> | null> {
    const workspace = await this.readyWorkspace();
    let unread: Readonly<{ machine?: string; cause?: unknown }> | null = null;
    for (const backend of this.attachedBackends()) {
      const id = attachedBackendId(backend);
      try {
        if (backend.kind === "local") {
          if (!this.localConnections.online(id)) {
            unread ??= labelled(backend);
            continue;
          }
        } else if (!(await this.containerRunning(backend))) continue;
        // A guest that stops answering is given up, with that as the cause; one
        // still moving files is waited for.
        await withWorkspaceSaveDeadline(
          () => workspace.syncProgressedAt(id),
          (signal) => workspace.pull(id, { signal }),
        );
      } catch (cause) {
        console.error(
          `Computer Workspace pull before a ${operation} failed`,
          cause,
        );
        unread ??= { ...labelled(backend), cause };
      }
    }
    return unread;
  }

  /**
   * Copy one Workspace file to a path nothing occupies, keeping the original,
   * and say what it found. It runs in the file queue and first pulls every
   * attached guest, so a guest that is ahead of the Workspace is seen before
   * the copy and the next push cannot overwrite what the guest changed. A guest
   * whose state cannot be read (a runtime whose pull fails, or an attached
   * machine that is offline) makes the answer "unknown": nothing is copied.
   */
  protected async copyWorkspaceFileIfFree(
    from: string,
    to: string,
  ): Promise<"copied" | "absent" | "conflict" | "unknown"> {
    await this.beforeFileQueue();
    return await this.#withBinaryFile(async () => {
      const workspace = await this.readyWorkspace();
      if ((await this.#pullAttached("copy")) !== null) return "unknown";
      const provider = new SQLiteWorkspaceProvider(workspace.fs.db);
      const outcome = this.state.storage.transactionSync(() => {
        if (!workspaceFileExists(provider, from)) return "absent" as const;
        if (workspaceFileExists(provider, to)) return "conflict" as const;
        const stat = provider.statSync(from);
        if (!stat.isFile()) return "absent" as const;
        provider.writeFileSync(
          to,
          new Uint8Array(provider.readRangeSync(from, 0, stat.size)),
        );
        return "copied" as const;
      });
      if (outcome === "copied") await this.#syncRunningHosted("push");
      return outcome;
    });
  }

  /** A shared save cadence for every terminal or SSH socket on this backend. */
  protected terminalAttached(
    backing: HostedBacking,
    runtimeId?: () => string | undefined,
  ): Readonly<{
    traffic: () => void;
    detach: () => void;
  }> {
    const id = attachedBackendId(backing);
    let sync = this.#terminalSync.get(id);
    if (sync === undefined) {
      sync = new TerminalSync(
        // Async, so a throw from the getter lands in TerminalSync like any save failure.
        async () => {
          await this.saveTerminalWorkspace(backing, runtimeId?.());
        },
        (work) => {
          this.state.waitUntil(work);
        },
      );
      this.#terminalSync.set(id, sync);
    }
    return sync.attach();
  }

  getCapabilities() {
    return Promise.resolve(computerCapabilities());
  }

  /** Read bounded native bytes before releasing the single-owner Workspace. */
  async readFile(
    input: ComputerFileReadInput,
  ): Promise<ReadableStream<Uint8Array>> {
    // The stream carries no saved-copy mark, so this read cannot be a showing one.
    const read = readBytesInputSchema.parse(input);
    return (await this.readFileAfterAcceptance(read, () => undefined)).body;
  }

  /** Resource hosts inspect file metadata under the same queue, Workspace sync and acceptance fence as byte reads. */
  protected async statFileAfterAcceptance(
    input: ComputerFileReadInput,
    accept: () => void,
  ): Promise<{ size: number } | null> {
    const { path } = readInputSchema.parse(input);
    await this.prepareFiles();
    return this.#withBinaryFile(async () => {
      const workspace = await this.readyWorkspace();
      accept();
      await this.#syncRunningHosted("read");
      const stat = await workspace.fs.stat(path);
      accept();
      return stat.isFile ? { size: stat.size } : null;
    });
  }

  /**
   * The identity of the file at `path` while it holds exactly the bytes behind
   * `sha256`; null for another file or none. Sees what a running guest holds.
   */
  async storedFileAt(
    input: Readonly<{ path: string; sha256: string }>,
  ): Promise<StoredFile | null> {
    await this.prepareFiles();
    return this.#withBinaryFile(async () => {
      const workspace = await this.readyWorkspace();
      await this.#syncRunningHosted("read");
      try {
        return storedFileAt(
          new SQLiteWorkspaceProvider(workspace.fs.db),
          workspace.fs.db,
          { ...input, path: agentWorkspacePath(input.path) },
        );
      } catch (cause) {
        if (isMissing.safeParse(cause).success) return null;
        throw cause;
      }
    });
  }

  /**
   * Whether that file is still in the Workspace, under any name. Reads the
   * saved Workspace only: it never waits for, asks or starts a guest.
   */
  async holdsStoredFile(file: StoredFile): Promise<boolean> {
    const workspace = await this.readyWorkspace();
    return holdsStoredFile(workspace.fs.db, storedFileSchema.parse(file));
  }

  /** Ask the Computer briefly, then answer from what is saved, marked if old. */
  async #readForDisplay(
    read: ComputerFileByteReadInput,
    accept: () => void,
    maximumBytes: number,
    signal?: AbortSignal,
  ) {
    accept();
    let unknown = await this.#pullForDisplay(signal);
    const workspace = await this.readyWorkspace();
    const hosted = this.hostedRoute();
    if (
      unknown !== null &&
      hosted !== undefined &&
      workspace.restoring(hosted.id) !== null
    )
      unknown = new NoSavedVersionError(
        "Your Computer is waking. Try again in a moment.",
      );
    return readSavedFile(
      new SQLiteWorkspaceProvider(workspace.fs.db),
      read,
      maximumBytes,
      unknown === null || unknown instanceof NoAnswerError
        ? unknown
        : new ComputerBackendUnavailableError("backend_unavailable"),
      accept,
      signal,
    );
  }

  /** Only an explicitly showing read may bypass a waiting file operation. */
  protected async readFileAfterAcceptance(
    input: ComputerPublicationByteReadInput,
    accept: () => void,
    maximumBytes = maximumFileBytes,
    signal?: AbortSignal,
  ): Promise<{
    offset: number;
    total: number;
    length: number;
    savedCopy: boolean;
    version?: string;
    current?: true;
    body: ReadableStream<Uint8Array>;
  }> {
    const read = publicationReadBytesInputSchema.parse(input);
    const { path, byteOffset = 0, byteLength, requireCurrent } = read;
    signal?.throwIfAborted();
    await this.prepareFiles();
    // A showing read may answer with a saved copy; publication never may.
    if (read.purpose === "display" && requireCurrent !== true)
      return await this.#readForDisplay(read, accept, maximumBytes, signal);
    if (requireCurrent === true) await this.beforeFileQueue();
    return await this.#withBinaryFile(async () => {
      const workspace = await this.readyWorkspace();
      accept();
      let unknown: Error | null = null;
      if (requireCurrent === true) {
        const scope = {
          entry: posix.basename(path),
          includeIgnored: true,
        };
        const parent = posix.dirname(agentWorkspacePath(path));
        const pulled = await this.#pullForPublication(workspace, parent, scope);
        const uncertain = await fileReadUncertainty(
          workspace,
          pulled,
          agentWorkspacePath(path),
        );
        if (uncertain !== null) throw uncertain;
      } else unknown = await this.#pullForRead();
      if (read.unlinked === true) {
        const { total, bytes } = readUnlinkedWorkspaceBytes(
          new SQLiteWorkspaceProvider(workspace.fs.db),
          path,
          byteOffset,
          byteLength,
          maximumBytes,
        );
        signal?.throwIfAborted();
        return {
          offset: byteOffset,
          total,
          length: bytes.byteLength,
          savedCopy: unknown !== null,
          ...(requireCurrent === true && { current: true as const }),
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
        };
      }
      const stat = await workspace.fs.stat(path).catch((cause: unknown) => {
        throw unknown ?? cause;
      });
      if (!stat.isFile) throw new Error("Computer path is not a file");
      if (byteOffset > stat.size)
        throw unknown ?? new ComputerFileRangeError(stat.size);
      const size = Math.min(byteLength ?? stat.size, stat.size - byteOffset);
      if (size > maximumBytes) throw new ComputerFileTooLargeError();
      accept();
      const source = await workspace.fs.readFile(path, {
        byteOffset,
        byteLength: size,
      });
      const reader = source.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      let done = false;
      try {
        while (!done) {
          const next = await reader.read();
          done = next.done;
          if (next.done) continue;
          length += next.value.byteLength;
          if (length > maximumBytes) {
            await reader.cancel("File exceeds the Computer read bound");
            throw new ComputerFileTooLargeError();
          }
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (length !== size) throw new Error("File changed during byte read");
      return {
        offset: byteOffset,
        total: stat.size,
        length,
        version: `${String(stat.inode)}:${String(stat.size)}:${String(stat.mtime)}`,
        /** The runtime could not be asked, so it may hold newer bytes. */
        savedCopy: unknown !== null,
        ...(requireCurrent === true && { current: true as const }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    });
  }

  /**
   * Completion means the maintained Workspace writer consumed and committed
   * the stream. For a trusted host's own content, which may be larger than
   * memory: it holds the file lane while the stream arrives.
   */
  async writeFile(
    input: ComputerFileWriteBytesInput,
    content: ReadableStream<Uint8Array>,
  ): Promise<void> {
    await this.writeFileAfterAcceptance(
      input,
      content,
      () => undefined,
      "stream",
    );
  }

  /**
   * A sender's file arrives whole before the file queue is taken, so a slow
   * sender delays nobody else's files. Resource hosts may accept authority
   * after the queue and Workspace are ready. An `exclusive` write stages its body, then pulls every attached
   * guest and refuses as `unsynced` when one cannot be read; the Workspace
   * checks the path again in the transaction that commits the file.
   */
  protected async writeFileAfterAcceptance(
    input: ComputerFileWriteBytesInput,
    content: ReadableStream<Uint8Array>,
    accept: () => void,
    arrival: "receive" | "stream" = "receive",
  ): Promise<void> {
    const parsed = writeBytesInputSchema.parse(input);
    if (arrival === "stream") await this.#writeContent(parsed, content, accept);
    else
      await this.#receivedUpload(content, (held) =>
        this.#writeContent(parsed, held, accept),
      );
  }

  async #writeContent(
    { path, exclusive = false }: z.output<typeof writeBytesInputSchema>,
    content: ReadableStream<Uint8Array>,
    accept: () => void,
  ): Promise<void> {
    await this.prepareFiles();
    if (exclusive) await this.beforeFileQueue();
    await this.#withBinaryFile(async () => {
      const workspace = await this.readyWorkspace();
      accept();
      // A create looks once its whole body has arrived: an attached machine
      // could otherwise write the name while the body streams.
      const body = exclusive
        ? endingWith(content, async () => {
            const unread = await this.#pullAttached("create");
            if (unread !== null)
              throw new ComputerFileWriteError("unsynced", unread);
          })
        : content;
      try {
        await workspace.fs.writeFile(path, body, { exclusive });
      } catch (cause) {
        throw refusedWrite(path, cause) ?? cause;
      }
    });
    await this.#syncRunningHosted("push");
  }

  /** Keep one Workspace lease around one authorized structured Files operation. */
  protected async withFilesAfterAcceptance<A>(
    accept: () => void,
    operation: (
      files: ReturnType<typeof createWorkspaceFilesPort>,
    ) => Promise<A>,
  ): Promise<A> {
    await this.prepareFiles();
    const workspace = await this.readyWorkspace();
    accept();
    await this.#syncRunningHosted("read");
    return await operation(createWorkspaceFilesPort(workspace, this));
  }

  /** A Files write uses the packaged native engine and the ordinary metered backend. */
  protected async applyPatchAfterAcceptance(
    input: { patch: string },
    accept: () => void,
  ) {
    const route = this.routeBackend(undefined, "hosted");
    return await this.runOnBackend(route, async () => {
      const workspace = await this.readyWorkspace();
      accept();
      return await applyWorkspacePatch(workspace, route.id, input);
    });
  }

  /** Write bounded UTF-8 text after the resource host accepts local authority. */
  protected async writeTextAfterAcceptance(
    input: z.output<typeof writeInputSchema>,
    accept: () => void,
  ): Promise<z.output<typeof writeOutputSchema>> {
    const workspace = await this.readyWorkspace();
    accept();
    const result = await write(workspace, input);
    await this.#syncRunningHosted("push");
    return result;
  }

  async call(
    capabilityId: ComputerValue,
    input: ComputerValue,
  ): Promise<ComputerValue> {
    if (capabilityNameSchema.parse(capabilityId) === "start_process") {
      const toolInput = processStartToolInputSchema.parse(input);
      return await this.startProcessAfterAcceptance(
        computerValueSchema.parse({
          ...toolInput,
          requestId: mintComputerRequestId(),
          requestScope: "native-tool",
        }),
        () => undefined,
      );
    }
    return await this.callAfterAcceptance(capabilityId, input, () => undefined);
  }

  /** Resource hosts may accept authority once the Workspace is ready to dispatch. */
  protected async callAfterAcceptance(
    capabilityId: ComputerValue,
    input: ComputerValue,
    accept: () => void,
    executionContext?: ComputerValue,
  ): Promise<ComputerValue> {
    const selected = capabilityNameSchema.parse(capabilityId);
    if (selected === "bash" || selected === "exec") {
      accept();
      // The native call is one tool invocation with no host retry: mint here.
      return computerToolResult(
        await this.executeOperationAfterAcceptance(
          {
            ...execInputSchema.parse(input),
            requestId: mintComputerRequestId(),
          },
          () => undefined,
          selected,
          undefined,
          undefined,
          executionContext,
        ),
      );
    }
    switch (selected) {
      case "start_process":
        return await this.startProcessAfterAcceptance(
          input,
          accept,
          executionContext,
        );
      case "list_processes":
        return await this.listProcessesAfterAcceptance(accept);
      case "kill_process":
        return await this.killProcessAfterAcceptance(input, accept);
      case "process_logs":
        return this.processLogsAfterAcceptance(input, accept);
      case "wait_process":
        return await this.waitProcessAfterAcceptance(input, accept);
      case "declare_service":
      case "list_services":
      case "service_logs":
      case "stop_service":
      case "start_service":
      case "restart_service":
      case "remove_service":
        return await this.serviceToolAfterAcceptance(selected, input, accept);
    }
    await this.prepareFiles();
    const workspace = await this.readyWorkspace();
    accept();
    switch (selected) {
      case "read":
        await this.#syncRunningHosted("read");
        return await read(workspace, input);
      case "list": {
        const parsed = publicationListInputSchema.parse(input);
        if (parsed.requireCurrent === true) {
          await this.beforeFileQueue();
          return await this.#withBinaryFile(async () => {
            accept();
            const path = agentWorkspacePath(parsed.path);
            const pulled = await this.#pullForPublication(
              workspace,
              path,
              parsed,
            );
            const uncertain = await listingUncertainty(
              workspace,
              pulled,
              path,
              parsed,
            );
            if (uncertain !== null) throw uncertain;
            const result = listOutputSchema.parse(
              await listWorkspaceFiles(workspace, parsed),
            );
            accept();
            return computerValueSchema.parse({ ...result, current: true });
          });
        }
        await this.#syncRunningHosted("read");
        return computerValueSchema.parse(await list(workspace, input));
      }
      case "mkdir": {
        const result = await mkdir(workspace, input);
        await this.#syncRunningHosted("push");
        return result;
      }
      case "write": {
        const result = await write(workspace, input);
        await this.#syncRunningHosted("push");
        return result;
      }
      case "move": {
        // Best effort, like remove: a destination an attached machine
        // holds is seen as taken; one that is away is not waited for.
        await this.#pullAttached("move");
        const result = this.state.storage.transactionSync(() =>
          move(workspace, input),
        );
        await this.#syncRunningHosted("push");
        return result;
      }
      case "remove": {
        // Best effort: a person deletes what they see, and a machine that
        // is away learns of the delete when it is back.
        await this.#pullAttached("remove");
        const result = await remove(workspace, input);
        await this.#syncRunningHosted("push");
        return result;
      }
      default:
        throw new Error(`Computer capability is unavailable: ${selected}`);
    }
  }

  /**
   * Execute a host request once, after the host accepts current authority.
   * `exec` runs on the Workspace's built-in Worker shell unless it names an
   * attached backend; `bash` always runs on an attached backend, the named one
   * or the first available in the default order. Host-only `hosted` execution
   * excludes local backends, including an explicitly named local backend.
   */
  protected async executeOperationAfterAcceptance(
    input: ComputerExecRequest,
    accept: () => void,
    kind: "exec" | "bash" | "hosted",
    budget: ComputerExecutionBudget = genericComputerExecutionBudget,
    signal?: AbortSignal,
    requestedContext?: ComputerValue,
    resultOptions?: WorkspaceRuntimeResultOptions,
  ): Promise<ComputerOperationResult> {
    const { requestId, ...command } =
      computerExecutionRequestSchema(budget).parse(input);
    const route =
      kind === "exec" && command.backend === undefined
        ? undefined
        : this.routeBackend(
            command.backend,
            kind === "hosted" ? "hosted" : "exec",
          );
    // Only a hosted backend's gateway resolves Vault references: a member's
    // own machine runs the Agent's command as before, with none.
    const executionContext =
      requestedContext !== undefined &&
      isVaultExecutionContext(requestedContext) &&
      (route === undefined || this.hostedRoute(route.id) === undefined)
        ? undefined
        : requestedContext;
    if (executionContext !== undefined) {
      if (route === undefined)
        throw new Error("Host execution requires a hosted native backend");
      // Keep the selected backend; never redirect credential-bearing work from
      // a local backend to a different hosted one.
      this.routeBackend(route.id, "hosted");
    }
    const run = async () => {
      const inputHash = await sha256(
        JSON.stringify({
          kind,
          command: command.command,
          cwd: command.cwd ?? null,
          timeoutMs: command.timeoutMs,
          backend: command.backend ?? null,
        }),
      );
      const operations: ComputerOperationRecord = this.#operations;
      signal?.throwIfAborted();
      const recorded = operations.admit(requestId, inputHash, accept);
      if (recorded !== undefined) {
        if (executionContext !== undefined)
          await this.#renewExecution(`exec:${requestId}`);
        return recorded;
      }
      operations.markRunning(requestId);
      let hooks: ComputerExecutionHostHooks | undefined;
      const invocation: ComputerExecutionInvocation = {
        id: `exec:${requestId}`,
        kind: "exec",
      };
      let completed = false;
      let stage: CommandStage = "preparing";
      let opening = false;
      let secrets: readonly string[] = [];
      try {
        const workspace = await this.readyWorkspace();
        hooks =
          executionContext === undefined ? undefined : this.executionHooks();
        let execution;
        if (executionContext !== undefined) {
          if (hooks === undefined || route === undefined)
            throw new Error("Computer host execution is unavailable");
          this.#executions.begin(invocation, route.id, executionContext);
          // The host's last awaited authority fence follows NEW admission.
          opening = true;
          const carriage = await hooks.open(invocation, executionContext);
          opening = false;
          secrets = Object.values(carriage.env ?? {});
          execution = {
            invocation,
            carriage,
            dispatch: () => {
              signal?.throwIfAborted();
              this.#executions.dispatch(invocation.id);
            },
            opened: () => {
              this.#executions.opened(invocation.id);
            },
          };
        }
        stage = "dispatched";
        const output = await exec(
          workspace,
          command,
          route?.id,
          signal,
          execution,
          resultOptions,
          this.creationEnvironment().plain(),
          // Nobody reads stderr from a build, a setup or the Git changes view,
          // so they must not use up the note.
          kind === "hosted" || command.command === gitChangesCommand
            ? undefined
            : () => this.#unsavedFilesNotice(route?.id),
        );
        completed = true;
        operations.settle(requestId, output);
      } catch (cause) {
        // A host authority error may carry credential-bearing transport data:
        // name only what failed there, never its message.
        const reported =
          opening && cause instanceof Error
            ? new Error(`host authority was refused (${cause.name})`)
            : cause;
        const failure = describeCommandFailure({
          stage,
          cause: reported,
          secrets,
          hosted: executionContext !== undefined,
        });
        if (failure.kind === "not_started") {
          operations.settle(requestId, failure.output);
        } else {
          operations.settleUnknown(requestId, failure.cause);
        }
      } finally {
        if (hooks !== undefined && executionContext !== undefined) {
          const phase = this.#executions.get(invocation.id)?.phase;
          await this.#closeExecution(
            invocation.id,
            completed
              ? "native_exit"
              : phase === "dispatching" || phase === "open"
                ? "unknown"
                : "refused_start",
            hooks,
          );
        }
      }
      return operations.status(requestId, () => undefined);
    };
    return route === undefined
      ? await run()
      : await this.runOnBackend(route, run);
  }

  /**
   * Tells whoever ran a command, an Agent above all, that files on the running
   * Computer can't be saved, once for each change of the list. A count, never
   * names. The command has already finished, so a failure here adds no note.
   */
  async #unsavedFilesNotice(
    backend: string | undefined,
  ): Promise<string | null> {
    try {
      const route = this.hostedRoute(backend);
      if (route === undefined) return null;
      const left = new RuntimeRecovery(this.state.storage).unsavedFiles(
        route.id,
      );
      if (left === null) {
        this.#unsavedNotesTold.delete(route.id);
        return null;
      }
      // The list outlives its runtime; after that the files are not at risk.
      const now = await this.runningRuntime(route.backing);
      if (!now.running || now.runtimeId !== left.runtimeId) return null;
      const about = JSON.stringify([left.runtimeId, left.files]);
      if (this.#unsavedNotesTold.get(route.id) === about) return null;
      this.#unsavedNotesTold.set(route.id, about);
      return `${computerNotePrefix}, not an error from this command: ${computerUnsavedCountSentence(left.files)}. The Computers page shows which files.`;
    } catch (cause) {
      reportCatchFailure("command.unsaved_files_note", cause, this.logIds());
      return null;
    }
  }

  /**
   * Run one command on a routed backend. Owners admit and meter hosted
   * backends here; a member's own machine is neither reserved nor metered.
   */
  protected async runOnBackend<T>(
    route: Extract<BackendRoute, { kind: "routed" }>,
    run: () => Promise<T>,
  ): Promise<T> {
    void route;
    return await run();
  }

  /** Start one long-running container process with a durable identity. */
  async startProcess(input: ComputerValue): Promise<ComputerProcess> {
    return await this.startProcessAfterAcceptance(input, () => undefined);
  }

  /** The host accepts authority when the running slot is reserved. */
  protected async startProcessAfterAcceptance(
    input: ComputerValue,
    accept: () => void,
    requestedContext?: ComputerValue,
  ): Promise<ComputerProcess> {
    const start = processStartInputSchema.parse(input);
    const { command, cwd } = start;
    const contextForBackend = (backend: string | undefined) =>
      requestedContext !== undefined &&
      isVaultExecutionContext(requestedContext) &&
      (backend === undefined || this.hostedRoute(backend) === undefined)
        ? undefined
        : requestedContext;
    const inputHash = await sha256(
      JSON.stringify({ command, cwd: cwd ?? null, port: start.port ?? null }),
    );
    const replay = this.#processes.replay(start, inputHash, accept);
    if (replay !== undefined) {
      const executionContext = contextForBackend(
        this.#processes.backend(replay.id),
      );
      if (executionContext !== undefined) await this.#renewExecution(replay.id);
      return this.#processReceipt(replay, executionContext !== undefined);
    }
    if (start.port !== undefined && isComputerReservedPort(start.port))
      throw new ComputerPortReservedError(start.port);
    const backend = this.routeBackend(undefined, "exec").id;
    const executionContext = contextForBackend(backend);
    const workspace = await this.readyWorkspace();
    const admission = this.#processes.admit(backend, start, inputHash, accept);
    if (!admission.created) {
      if (executionContext !== undefined)
        await this.#renewExecution(admission.process.id);
      return this.#processReceipt(
        admission.process,
        executionContext !== undefined,
      );
    }
    const admitted = admission.process;
    const id = admitted.id;
    const invocation: ComputerExecutionInvocation = { id, kind: "process" };
    const control: PendingProcessStart = { cancelled: false };
    this.#processStarts.set(id, control);
    let hooks: ComputerExecutionHostHooks | undefined;
    let dispatched = false;
    let run: WorkspaceRuntimeExecHandle<"utf8">;
    let unprinted = passRedaction(undefined);
    try {
      // timeoutMs 0 disables computerd's default 320 s command deadline.
      const options: WorkspaceRuntimeExecOptions<"utf8"> = {
        id,
        backend,
        env: this.creationEnvironment().plain(),
        encoding: "utf8",
        timeoutMs: 0,
      };
      if (cwd !== undefined) options.cwd = cwd;
      if (executionContext !== undefined) {
        hooks = this.executionHooks();
        if (hooks === undefined)
          throw new Error("Computer host execution is unavailable");
        this.#executions.begin(invocation, backend, executionContext);
        const carriage = await hooks.open(invocation, executionContext);
        unprinted = passRedaction(carriage.env);
        if (carriage.env !== undefined)
          options.env = { ...options.env, ...carriage.env };
        if (carriage.stdin !== undefined) options.stdin = carriage.stdin;
      }
      // No awaited work belongs between this fence and the SDK invocation.
      if (control.cancelled)
        throw new Error("Computer process start was cancelled");
      if (executionContext !== undefined) this.#executions.dispatch(id);
      dispatched = true;
      control.dispatch = workspace.runtime.exec(command, options);
      run = await control.dispatch;
      if (executionContext !== undefined) this.#executions.opened(id);
    } catch (error) {
      // Nothing was sent: this host cannot run a Computer.
      if (computersUnavailable(error)) dispatched = false;
      if (executionContext !== undefined) {
        await this.#closeExecution(
          id,
          dispatched ? "unknown" : "refused_start",
          hooks,
        );
        if (!dispatched) {
          this.#processes.release(id);
          throw error;
        }
        // A failed dispatch reply is not proof that native spawn failed.
        return this.#settle(id, { state: "uncertain" });
      }
      if (computersUnavailable(error)) {
        this.#processes.release(id);
        throw error;
      }
      // A transport failure after dispatch may still have started it.
      const observed = await observeProcess(
        processRuntime(workspace, backend),
        id,
      );
      if (observed.state === "exited" && observed.exitCode === null) {
        this.#processes.release(id);
        throw error;
      }
      return this.#settle(id, observed);
    } finally {
      this.#processStarts.delete(id);
    }
    this.state.waitUntil(this.#watchProcess(id, run, unprinted));
    return admitted;
  }

  #processReceipt(
    process: ComputerProcess,
    requiresContext = false,
  ): ComputerProcess {
    const execution = this.#executions.get(process.id);
    return process.state === "running" &&
      (execution?.phase === "closed" ||
        (requiresContext && execution === undefined))
      ? { ...process, state: "uncertain" }
      : process;
  }

  /** List this Computer's processes, reconciling live ones with computerd. */
  async listProcesses(): Promise<{ processes: ComputerProcess[] }> {
    return await this.listProcessesAfterAcceptance(() => undefined);
  }

  protected async listProcessesAfterAcceptance(
    accept: () => void,
  ): Promise<{ processes: ComputerProcess[] }> {
    accept();
    const rows = this.#processes.list();
    const running = rows.filter((row) => row.state === "running");
    if (running.length === 0)
      return processListOutputSchema.parse({
        processes: rows.slice(0, maximumProcessRecords),
      });
    const observed = new Map(
      await Promise.all(
        running.map(
          async (row) =>
            [row.id, await this.#observeOwnedProcess(row)] as const,
        ),
      ),
    );
    return processListOutputSchema.parse({
      processes: rows
        .slice(0, maximumProcessRecords)
        .map((row) => observed.get(row.id) ?? row),
    });
  }

  async #processBackend(id: string) {
    const backend = this.#processes.backend(id);
    if (backend === undefined) return undefined;
    let route;
    try {
      route = this.routeBackend(backend, "exec");
    } catch (cause) {
      if (cause instanceof ComputerBackendUnavailableError) return undefined;
      throw cause;
    }
    return route.backend.kind === "local" ||
      (await this.containerRunning(route.backend))
      ? route
      : undefined;
  }

  async #observeOwnedProcess(row: ComputerProcess): Promise<ComputerProcess> {
    // A reservation or unresolved SDK preparation is not a native exit.
    if (this.#processStarts.has(row.id)) return { ...row, state: "uncertain" };
    const execution = this.#executions.get(row.id);
    const hosted = await this.#processBackend(row.id);
    if (execution !== undefined && hosted === undefined) {
      await this.#closeExecution(row.id, "unknown");
      return { ...row, state: "uncertain" };
    }
    if (hosted === undefined) {
      // Never wake a stopped backend. Absence before a known native handle
      // cannot settle a dispatch whose reply was lost.
      if (execution !== undefined && !execution.nativeOpened)
        return { ...row, state: "uncertain" };
      return this.#settle(row.id, {
        state: "exited",
        exitCode: null,
        sync: "unknown",
      });
    }
    const workspace = await this.readyWorkspace();
    const observed = await observeProcess(
      processRuntime(workspace, hosted.id),
      row.id,
    );
    if (
      execution !== undefined &&
      !execution.nativeOpened &&
      observed.state === "exited" &&
      observed.exitCode === null &&
      observed.sync === "unknown"
    )
      return { ...row, state: "uncertain" };
    const process = this.#settle(row.id, observed);
    if (observed.state === "running") await this.#renewExecution(row.id);
    return process;
  }

  /** The retained last output lines of one process, with its record. */
  processLogs(input: ComputerValue): z.output<typeof processLogsOutputSchema> {
    return this.processLogsAfterAcceptance(input, () => undefined);
  }

  protected processLogsAfterAcceptance(
    input: ComputerValue,
    accept: () => void,
  ): z.output<typeof processLogsOutputSchema> {
    const { id, lines } = processLogsInputSchema.parse(input);
    accept();
    const row = this.#processes.get(id);
    const log = this.#processes.logOf(id);
    if (row === undefined || log === undefined)
      throw new ComputerProcessNotFoundError(id);
    const wanted = lines ?? maximumProcessLogLines;
    return processLogsOutputSchema.parse({
      process: this.#processReceipt(row),
      lines: log.lines.slice(-wanted),
      truncated: log.truncated || log.lines.length > wanted,
    });
  }

  /**
   * Wait up to a bound for one process to exit, then return its record and
   * retained output tail. The process keeps running past a timed-out wait.
   */
  async waitProcess(
    input: ComputerValue,
  ): Promise<z.output<typeof processWaitOutputSchema>> {
    return await this.waitProcessAfterAcceptance(input, () => undefined);
  }

  protected async waitProcessAfterAcceptance(
    input: ComputerValue,
    accept: () => void,
  ): Promise<z.output<typeof processWaitOutputSchema>> {
    const { id, timeoutMs } = processWaitInputSchema.parse(input);
    accept();
    const waited = await waitForProcessExit({
      read: () => {
        const row = this.#processes.get(id);
        if (row === undefined) throw new ComputerProcessNotFoundError(id);
        return row;
      },
      observe: (row) => this.#observeOwnedProcess(row),
      now: Date.now,
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      timeoutMs,
    });
    const log = this.#processes.logOf(id);
    return processWaitOutputSchema.parse({
      process: this.#processReceipt(waited.process),
      lines: (log?.lines ?? []).slice(-maximumProcessLogLines),
      truncated: log?.truncated ?? false,
      timedOut: waited.timedOut,
    });
  }

  /** Send SIGTERM to one running process; its exit is recorded when observed. */
  async killProcess(
    input: ComputerValue,
  ): Promise<{ process: ComputerProcess; signalled: boolean }> {
    return await this.killProcessAfterAcceptance(input, () => undefined);
  }

  protected async killProcessAfterAcceptance(
    input: ComputerValue,
    accept: () => void,
  ): Promise<{ process: ComputerProcess; signalled: boolean }> {
    const { id } = processIdInputSchema.parse(input);
    accept();
    const row = this.#processes.get(id);
    if (row === undefined) throw new ComputerProcessNotFoundError(id);
    if (row.state !== "running")
      return processKillOutputSchema.parse({ process: row, signalled: false });
    const pending = this.#processStarts.get(id);
    if (pending !== undefined) {
      pending.cancelled = true;
      const dispatch = pending.dispatch;
      if (dispatch === undefined) {
        await this.#closeExecution(id, "refused_start");
        this.#processes.release(id);
        return processKillOutputSchema.parse({
          process: this.#processes.get(id),
          signalled: false,
        });
      }
      // Preparation can still be in flight. Await its actual native handle,
      // then signal that same invocation; never infer exit from acceptance.
      pending.signal ??= (async () => {
        try {
          const native = await dispatch;
          await native.kill("SIGTERM");
          return true;
        } catch {
          return false;
        }
      })();
      const signalled = await pending.signal;
      return processKillOutputSchema.parse({
        process: this.#processReceipt(this.#processes.get(id) ?? row),
        signalled,
      });
    }
    const execution = this.#executions.get(id);
    const hosted = await this.#processBackend(row.id);
    if (execution !== undefined && hosted === undefined) {
      await this.#closeExecution(id, "unknown");
      return processKillOutputSchema.parse({
        process: { ...row, state: "uncertain" },
        signalled: false,
      });
    }
    if (hosted === undefined)
      return processKillOutputSchema.parse({
        process:
          execution !== undefined && !execution.nativeOpened
            ? { ...row, state: "uncertain" }
            : this.#settle(id, {
                state: "exited",
                exitCode: null,
                sync: "unknown",
              }),
        signalled: false,
      });
    const workspace = await this.readyWorkspace();
    try {
      await workspace.runtime.killExec(id, {
        backend: hosted.id,
        signal: "SIGTERM",
      });
    } catch (cause) {
      if (execution === undefined)
        console.error("Computer runtime operation failed", cause);
      else console.error("Computer hosted process signal was not confirmed");

      return processKillOutputSchema.parse({
        process:
          execution === undefined
            ? this.#settle(
                id,
                await observeProcess(processRuntime(workspace, hosted.id), id),
              )
            : await this.#observeOwnedProcess(row),
        signalled: false,
      });
    }
    return processKillOutputSchema.parse({
      process: this.#processReceipt(this.#processes.get(id) ?? row),
      signalled: true,
    });
  }

  /**
   * A "pending" verdict's background continuation keeps the host alive
   * until it resolves (a stuck transport cannot keep this running past
   * that drain's own completion, success or not) and then upgrades the
   * row: pending rows must be updatable, not only running ones.
   */
  #watchResync(
    id: ComputerProcessId,
    settleLater: Promise<ComputerProcessSync>,
  ): void {
    this.state.waitUntil(
      settleLater.then((sync) => {
        this.#processes.resync(id, sync);
      }),
    );
  }

  /** Persist a proven exit; report an unreachable check without storing it. */
  #settle(
    id: ComputerProcessId,
    observed: ProcessObservation,
  ): ComputerProcess {
    if (observed.state === "exited") {
      if (observed.settleLater !== undefined)
        this.#watchResync(id, observed.settleLater);
      const process = this.#processes.exited(
        id,
        observed.exitCode,
        observed.sync,
      );
      const execution = this.#executions.close(id, "native_exit");
      if (execution !== undefined)
        this.state.waitUntil(
          this.#deliverExecutionClose(execution, "native_exit"),
        );
      return process;
    }
    const row = this.#processes.get(id);
    if (row === undefined) throw new ComputerProcessNotFoundError(id);
    return observed.state === "uncertain"
      ? { ...row, state: "uncertain" }
      : row;
  }

  /**
   * Record a started process's exit once `drainProcessExit` observes it:
   * that function is the tested implementation (it also backs
   * `process-inventory-proof.mjs`'s direct coverage of this drain), so
   * this method is a thin, DO-specific wrapper around it.
   */
  async #watchProcess(
    id: ComputerProcessId,
    run: WorkspaceRuntimeExecHandle<"utf8">,
    unprinted: (text: string) => string,
  ): Promise<void> {
    try {
      const tail = new ProcessLogTail(unprinted);
      let lastSaved = 0;
      const settled = await drainProcessExit(run, (text) => {
        tail.push(text);
        // Output is saved at most once a second while the process runs.
        const now = Date.now();
        if (now - lastSaved >= 1_000) {
          lastSaved = now;
          this.#processes.setLog(id, tail.snapshot());
        }
      });
      this.#processes.setLog(id, tail.snapshot());
      if (settled !== undefined) {
        this.#settle(id, {
          state: "exited",
          ...settled,
        });
      } else await this.#closeExecution(id, "unknown");
    } catch (cause) {
      if (this.#executions.get(id) === undefined)
        console.error("Computer runtime operation failed", cause);
      else {
        await this.#closeExecution(id, "unknown");
        console.error("Computer hosted process observation is unavailable");
      }

      // The stream broke (eviction, transport); list reconciles later.
    }
  }

  protected getOperationStatusAfterAcceptance(
    requestId: string,
    accept: () => void,
  ): ComputerOperationResult {
    return this.#operations.status(requestId, accept);
  }

  /**
   * Relay one authorized terminal upgrade to this Computer's own terminal
   * server, which keeps the PTY for `session` across socket reconnects.
   */
  protected async terminalAfterAcceptance(
    request: Request,
    principalKey: string,
    accept: () => void,
  ): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const incoming = new URL(request.url);
    const query = terminalQuerySchema.safeParse({
      session: incoming.searchParams.get("session") ?? undefined,
      cols: incoming.searchParams.get("cols"),
      rows: incoming.searchParams.get("rows"),
    });
    if (!query.success) {
      return Response.json(
        { error: "invalid terminal options" },
        { status: 400 },
      );
    }
    // A browser cannot read an HTTP error body from a refused upgrade.
    // Use the terminal server's error frame so an admitted App sees the cause
    // even when optional setup facts are unavailable to its caller.
    if (this.hostedRoute() === undefined) {
      accept();
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      server.accept();
      server.send(
        JSON.stringify({ type: "error", message: localTerminalUnavailable }),
      );
      server.close(1008, "No hosted terminal");
      return new Response(null, { status: 101, webSocket: client });
    }
    return await this.#terminalServerUpgrade(request, accept, async () => {
      const target = new URL("http://localhost/pty");
      target.search = new URLSearchParams({
        ...(await this.terminalDisplayEnvironment()),
        session: await sha256(
          JSON.stringify([principalKey, query.data.session]),
        ),
        cols: String(query.data.cols),
        rows: String(query.data.rows),
      }).toString();
      return target;
    });
  }

  /**
   * Relay one authorized SSH transport to the guest terminal server's `/ssh`
   * upgrade, which runs one `sshd -i` per connection as the runtime user. The
   * SSH stream rides the WebSocket's binary frames; sshd authenticates it.
   */
  protected async sshAfterAcceptance(
    request: Request,
    accept: () => void,
  ): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected WebSocket upgrade", { status: 426 });
    return await this.#terminalServerUpgrade(request, accept, () =>
      Promise.resolve(new URL("http://localhost/ssh")),
    );
  }

  /**
   * Ask this Computer's VM host to sign `publicKey` for its guest sshd. The
   * caller decided who may; the host names this VM as the only principal.
   */
  protected async sshCertificateAfterAcceptance(
    input: Readonly<{ publicKey: string; keyId: string }>,
    accept: () => void,
  ): Promise<OnBoxVmSshCertificate & { principal: string }> {
    const hosted = this.hostedRoute();
    if (hosted?.backing.kind !== "on-box-vm")
      throw new ComputerSshUnavailableError();
    accept();
    const signed = await this.onBoxVmHost(hosted.backing.hostId).sshCertificate(
      input,
    );
    return { ...signed, principal: this.state.id.toString() };
  }

  /** The hosted terminal server's upgrade, once the runtime answers a probe. */
  async #terminalServerUpgrade(
    request: Request,
    accept: () => void,
    target: () => Promise<URL>,
  ): Promise<Response> {
    const hosted = this.hostedRoute();
    if (hosted === undefined)
      return Response.json(
        { error: localTerminalUnavailable },
        { status: 409 },
      );
    try {
      const workspace = await this.readyWorkspace();
      using readiness = await workspace.runtime.exec("true", {
        backend: hosted.id,
        encoding: "utf8",
        timeoutMs: 10_000,
      });
      const result = await readiness.result();
      if (result.status !== "completed" || result.exitCode !== 0) {
        return Response.json(
          { error: "Computer container is unavailable" },
          { status: 502 },
        );
      }
    } catch (cause) {
      console.error("Computer runtime operation failed", cause);

      return Response.json(
        {
          error:
            cause instanceof NoAnswerError
              ? "Your Computer does not answer. Saved files are safe; unsaved changes have not been discarded."
              : "Computer container is unavailable",
        },
        { status: 502 },
      );
    }

    // Hub rechecks current Computer/operation authority at the dispatch seam.
    accept();

    try {
      const url = await target();
      // A person's terminal is attached; a preview or App socket is not.
      const port = this.hostedContainerHost(hosted.backing).port(
        computerTerminalPort,
      );
      const upgrade = new Request(url, request);
      const response = await this.withTerminalResponse(hosted.backing, () => {
        // The VM port already owns its response limit. The platform port has
        // none; bound its upgrade answer, never the live terminal afterwards.
        if (hosted.backing.kind === "on-box-vm") return port.fetch(upgrade);
        return answerWithin(
          {
            service: "Your Computer",
            ms: 30_000,
            signal: request.signal,
            note: "Your Computer does not answer. Saved files are safe; unsaved changes have not been discarded.",
          },
          (signal) => port.fetch(new Request(upgrade, { signal })),
        );
      });
      return response;
    } catch (cause) {
      console.error("Computer runtime operation failed", cause);

      return Response.json(
        {
          error:
            cause instanceof NoAnswerError
              ? "Your Computer does not answer. Saved files are safe; unsaved changes have not been discarded."
              : "Failed to reach the Computer terminal service",
        },
        { status: 502 },
      );
    }
  }

  protected withHostedResponse(
    _backing: HostedBacking,
    run: () => Promise<Response>,
  ): Promise<Response> {
    return run();
  }

  /** Private authenticated daemon door, exactly once; never Workspace exec. */
  protected guestRoomFetch(
    request: Request,
    runningOnly = false,
  ): Promise<Response> {
    const hosted = this.requireHostedRoute();
    const fetch = () =>
      this.hostedContainerHost(hosted.backing).port(8080).fetch(request);
    // Probes and cleanup carry no start grant: never enter Fleet.run's cold-start path.
    return runningOnly
      ? fetch()
      : this.withHostedResponse(hosted.backing, fetch);
  }

  /** The terminal's upgrade: a person is attached for as long as it stays open. */
  protected async withTerminalResponse(
    backing: HostedBacking,
    run: () => Promise<Response>,
  ): Promise<Response> {
    return trackComputerResponse(await this.withHostedResponse(backing, run), {
      terminal: () =>
        this.terminalAttached(backing, () => this.knownRuntimeId(backing)),
    });
  }

  /** Host-owned display labels only; never credentials or provider URLs. */
  protected terminalDisplayEnvironment(): Promise<Record<string, string>> {
    return Promise.resolve({
      FUNGI_COMPUTER_NAME: this.computerName() ?? "Computer",
    });
  }

  /** Atomically replace one bounded file only when its raw contents still match. */
  async replaceFileIfUnchanged(
    input: ComputerFileReplacement,
  ): Promise<ComputerFileReplacementResult> {
    return await this.replaceFileIfUnchangedAfterAcceptance(
      input,
      () => undefined,
    );
  }

  /** Stale-safe replacement with authority checked at the transaction boundary. */
  protected async replaceFileIfUnchangedAfterAcceptance(
    input: ComputerFileReplacement,
    accept: () => void,
  ): Promise<ComputerFileReplacementResult> {
    const replacement = replaceInputSchema.parse(input);
    await this.prepareFiles();
    const workspace = await this.readyWorkspace();
    // The comparison below must see what every attached guest holds, or a
    // save would replace a change made there.
    const unread = await this.#pullAttached("save");
    if (unread !== null) throw new ComputerFileWriteError("unsynced", unread);
    const provider = new SQLiteWorkspaceProvider(workspace.fs.db);
    const replaced = {
      path: replacement.path,
      bytes: utf8.encode(replacement.content).byteLength,
    };
    const commit = () =>
      this.state.storage.transactionSync(() => {
        accept();
        if (replacement.unlinked === true)
          assertUnlinkedWorkspacePath(provider, replacement.path);
        if (replacement.expectedContent === null) {
          if (workspaceFileExists(provider, replacement.path))
            throw new ComputerFileConflict();
        } else {
          const current = readBoundedWorkspaceText(
            provider,
            replacement.path,
            maximumEditableTextBytes,
          );
          // A caller that lost the reply saves again: the file already holds it.
          if (current === replacement.content) return replaced;
          if (current !== replacement.expectedContent)
            throw new ComputerFileConflict();
        }
        provider.writeFileSync(replacement.path, replacement.content);
        return replaced;
      });
    let result: ComputerFileReplacementResult;
    try {
      result = writeOutputSchema.parse(commit());
    } catch (cause) {
      throw refusedWrite(replacement.path, cause) ?? cause;
    }
    await this.#syncRunningHosted("push");
    return result;
  }
}

// Runtime backends reach the authoritative Workspace through these loopback
// entrypoints. The consuming Worker must re-export both from its main module.
export { WorkspaceProxy, WorkspaceServiceProxy };
export { computerName, learnComputerName } from "./computer-name.js";
export {
  OnBoxVmContainerHost,
  OnBoxVmHostUnregisteredError,
  OnBoxVmTimeoutError,
  OnBoxVmUnavailableError,
  OnBoxVmUnreachableError,
  onBoxVmPlacement,
  onBoxVmIngress,
  onBoxVmExitEventSchema,
  type OnBoxVmExitEvent,
  type OnBoxVmInventory,
  type OnBoxVmEnv,
  type OnBoxVmOperation,
  type OnBoxVmSshCertificate,
  type OnBoxVmState,
} from "./on-box-vm.js";
export { computerContainerSleepAfterMs } from "./container-policy.js";
export {
  isVaultExecutionContext,
  vaultExecutionContext,
  vaultExecutionContextForSubject,
  withVaultExecution,
  type VaultGrantPort,
  type VaultHolder,
  type VaultReferenceAdmission,
  type VaultSecretGrant,
  type VaultSubject,
} from "./vault-references.js";
export * from "./computer-backends.js";
export {
  LocalBackendOfflineError,
  localBackendAudience,
  localBackendDialPath,
  ownerLocalBackendDialPath,
  verifyLocalBackendDial,
} from "./local-backend.js";
/** Keep each native Workspace lease inside the operation that uses it. */
export function createComputerFilesPort(
  computer: ComputerFilesRpc | Rpc.Provider<ComputerFilesRpc>,
  shrinkImage?: ShrinkImage,
): FilesPort {
  async function withFiles<A>(
    operation: (
      files: ReturnType<typeof createWorkspaceFilesPort>,
    ) => Promise<A>,
  ) {
    using workspace = await getWorkspace(computer);
    return await operation(
      createWorkspaceFilesPort(workspace, computer, shrinkImage),
    );
  }
  return {
    read: (input) => withFiles((files) => files.read(input)),
    list: (input) => withFiles((files) => files.list(input)),
    glob: (input) => withFiles((files) => files.glob(input)),
    grep: (input) => withFiles((files) => files.grep(input)),
    replace: async (input, context) => {
      context.signal.throwIfAborted();
      return await computer.replaceFileIfUnchanged({
        ...input,
        path: agentWorkspacePath(input.path),
      });
    },
  };
}

export { createWorkspaceFilesPort, type WorkspaceFilesOwner } from "./files.js";
export {
  ComputerOperationConflictError,
  ComputerRequestInvalidError,
} from "./operation-record.js";

export type { ContainerComputer };

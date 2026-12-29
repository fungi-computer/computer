import {
  ComputerServiceNotFoundError,
  computerServiceViewSchema,
  computerServiceNameSchema,
  maximumProcessLogLines,
  serviceLogsOutputSchema,
  type serviceListOutputSchema,
  type serviceRemoveOutputSchema,
} from "@fungi.computer/computer-contract";
import { z } from "zod";
import {
  applyDeclaredServices,
  ComputerServicesApplyError,
  ComputerServicesCommandError,
  servicesFailureOf,
  type FailedComputerService,
  type ServicesCommandResult,
} from "./services-apply.js";
import type {
  ComputerService,
  ComputerServiceDeclaration,
  ComputerServiceInventory,
} from "./services.js";

/** What the Agent tools need of a Computer: whether it is awake, and a command run on it. */
export type ServicesRuntime = Readonly<{
  /** True only while a hosted runtime is running; asking never starts one. */
  awake: () => Promise<boolean>;
  run: (command: string) => Promise<ServicesCommandResult>;
  /** Record a service that could not be stopped or started, by name. */
  report: (failed: FailedComputerService) => void;
  /**
   * Record why a saved change could not be applied to the running Computer,
   * and return the owner's incident reference when it keeps one.
   */
  unapplied: (cause: unknown) => string | undefined;
}>;

export type ComputerServiceView = z.output<typeof computerServiceViewSchema>;
export type ComputerServiceList = z.output<typeof serviceListOutputSchema>;

const supervisorStatus = z.strictObject({
  services: z.record(
    computerServiceNameSchema,
    z.strictObject({
      state: z.enum(["up", "restarting", "down"]),
      pid: z.number().int().positive().optional(),
      seconds: z.number().int().nonnegative().optional(),
    }),
  ),
});
const logTail = serviceLogsOutputSchema;

async function command(
  runtime: ServicesRuntime,
  operation: string,
  text: string,
  service?: string,
): Promise<string> {
  const result = await runtime.run(text);
  if (result.status !== "completed" || result.exitCode !== 0)
    throw new ComputerServicesCommandError(operation, result, service);
  return result.stdout;
}

/** Render and start what is declared, now, but only on a runtime that already runs. */
async function applyWhileAwake(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
  service: string,
): Promise<boolean> {
  if (!(await runtime.awake())) return false;
  await applyDeclaredServices({
    inventory,
    run: (text) => runtime.run(text),
    report: (failed) => {
      runtime.report(failed);
    },
    service,
    whenEmpty: "run",
  });
  return true;
}

async function views(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
): Promise<readonly ComputerServiceView[]> {
  const declared = inventory.list();
  const awake = await runtime.awake();
  const live = awake
    ? supervisorStatus.parse(
        JSON.parse(await command(runtime, "status", "fungi-services status")),
      ).services
    : {};
  return declared.map((service) =>
    computerServiceViewSchema.parse({
      ...service,
      status: !awake
        ? { state: "asleep" }
        : (live[service.name] ??
            // Declared and enabled but not rendered yet, or stopped and not rendered.
            { state: service.enabled ? "restarting" : "down" }),
    }),
  );
}

async function viewOf(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
  service: ComputerService,
): Promise<ComputerServiceView> {
  const found = (await views(inventory, runtime)).find(
    (view) => view.name === service.name,
  );
  if (found === undefined) throw new ComputerServiceNotFoundError(service.name);
  return found;
}

/** `list_services`: every declaration with its live status; reading never wakes the Computer. */
export async function listServices(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
): Promise<ComputerServiceList> {
  return { services: [...(await views(inventory, runtime))] };
}

/** `declare_service`: save, then start now if the Computer is awake. */
export async function declareService(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
  input: ComputerServiceDeclaration,
  declaredBy: string,
): Promise<ComputerServiceView> {
  const service = inventory.declare(input, declaredBy);
  await applyWhileAwake(inventory, runtime, service.name);
  return viewOf(inventory, runtime, service);
}

/** `stop_service` and `start_service`: change whether it is declared as running. */
export async function setServiceEnabled(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
  name: string,
  enabled: boolean,
): Promise<ComputerServiceView> {
  const service = inventory.setEnabled(name, enabled);
  await applyWhileAwake(inventory, runtime, name);
  return viewOf(inventory, runtime, service);
}

/** `restart_service`: apply first, then restart one that was already declared to run. */
export async function restartService(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
  name: string,
): Promise<ComputerServiceView> {
  const before = inventory.get(name);
  if (before === undefined) throw new ComputerServiceNotFoundError(name);
  const service = inventory.setEnabled(name, true);
  if (await applyWhileAwake(inventory, runtime, name))
    if (before.enabled)
      await command(runtime, "restart", `fungi-services restart ${name}`, name);
  return viewOf(inventory, runtime, service);
}

/** Why an apply failed, as a closed set: command output stays in the log. */
function notStoppedReason(cause: unknown, name: string) {
  if (!(cause instanceof ComputerServicesApplyError)) return "unreachable";
  const { failure } = servicesFailureOf(cause.result, name);
  return failure === "other" && cause.result.status === "timeout"
    ? "timeout"
    : failure;
}

/**
 * `remove_service`: forget it, stopping it if the Computer is awake. The
 * removal is durable first, so a failed stop is part of the answer, never a
 * refusal of the removal. Until the Computer next restarts, the running copy
 * may keep running or restart; the next start applies what is declared.
 */
export async function removeService(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
  name: string,
): Promise<z.output<typeof serviceRemoveOutputSchema>> {
  inventory.remove(name);
  try {
    await applyWhileAwake(inventory, runtime, name);
  } catch (cause) {
    const ref = runtime.unapplied(cause);
    return {
      name,
      removed: true,
      notStopped: {
        reason: notStoppedReason(cause, name),
        ...(ref !== undefined && { ref }),
      },
    };
  }
  return { name, removed: true };
}

/** `service_logs`: the newest lines, kept only while the Computer is awake. */
export async function serviceLogs(
  inventory: ComputerServiceInventory,
  runtime: ServicesRuntime,
  input: { name: string; lines?: number | undefined },
): Promise<z.output<typeof serviceLogsOutputSchema>> {
  if (inventory.get(input.name) === undefined)
    throw new ComputerServiceNotFoundError(input.name);
  if (!(await runtime.awake()))
    return { name: input.name, lines: [], truncated: false };
  const lines = input.lines ?? maximumProcessLogLines;
  return logTail.parse(
    JSON.parse(
      await command(
        runtime,
        "logs",
        `fungi-services logs ${input.name} ${String(lines)}`,
      ),
    ),
  );
}

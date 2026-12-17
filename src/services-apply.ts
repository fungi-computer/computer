import { z } from "zod";
import type {
  ComputerServiceInventory,
  ComputerServicesApply,
} from "./services.js";

/** The command result `applyDeclaredServices` needs from the Computer's exec path. */
export type ServicesCommandResult = Readonly<{
  status: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}>;

const servicesFailureSchema = z.strictObject({
  failure: z.enum(["refused", "missing", "timeout", "stuck", "other"]),
  detail: z.string(),
});
/** How a `fungi-services` command failed: its kind, and the last line it wrote. */
export type ComputerServicesFailure = z.output<typeof servicesFailureSchema>;

const failedServiceSchema = servicesFailureSchema.extend({ name: z.string() });
/** One service `fungi-services` could not stop or start; the others were applied. */
export type FailedComputerService = z.output<typeof failedServiceSchema>;

const reportSchema = z.union([
  servicesFailureSchema,
  z.strictObject({ failed: z.array(failedServiceSchema).min(1) }),
]);

/**
 * What `fungi-services` reported on stderr's last line. A command that reported
 * nothing (a crash, a stopped runtime) is `other`, with the last line it wrote.
 */
function reportOf(
  result: ServicesCommandResult,
): z.output<typeof reportSchema> {
  const last = result.stderr.trim().split("\n").at(-1) ?? "";
  try {
    return reportSchema.parse(JSON.parse(last));
  } catch {
    return { failure: "other", detail: last };
  }
}

/** The services a command failed on by name; none when the whole command failed. */
function failedServicesOf(
  result: ServicesCommandResult,
): readonly FailedComputerService[] {
  const report = reportOf(result);
  return "failed" in report ? report.failed : [];
}

/** Why a command failed: the named service's own failure, or the whole command's. */
export function servicesFailureOf(
  result: ServicesCommandResult,
  service?: string,
): ComputerServicesFailure {
  const report = reportOf(result);
  if (!("failed" in report)) return report;
  const own =
    report.failed.find(({ name }) => name === service) ?? report.failed[0];
  return own === undefined
    ? { failure: "other", detail: "" }
    : { failure: own.failure, detail: own.detail };
}

const describe = (result: ServicesCommandResult, service?: string) => {
  const { failure, detail } = servicesFailureOf(result, service);
  return `(${result.status}, exit ${String(result.exitCode)}, ${failure}): ${detail.slice(0, 500)}`;
};

/** `fungi-services apply` failed, as a whole or for the service it was run for. */
export class ComputerServicesApplyError extends Error {
  constructor(
    readonly result: ServicesCommandResult,
    readonly service?: string,
  ) {
    super(
      `${service === undefined ? "Computer services" : `Computer service ${service}`} could not be applied ${describe(result, service)}`,
    );
    this.name = "ComputerServicesApplyError";
  }
}

/** A read or control command of `fungi-services` did not finish. */
export class ComputerServicesCommandError extends Error {
  constructor(
    operation: string,
    readonly result: ServicesCommandResult,
    readonly service?: string,
  ) {
    super(
      `Computer ${service === undefined ? "services" : `service ${service}`} ${operation} failed ${describe(result, service)}`,
    );
    this.name = "ComputerServicesCommandError";
  }
}

/**
 * The shell command that hands `fungi-services apply` the declarations. The
 * JSON travels as base64, which holds only characters a single-quoted word
 * keeps literal, so no declared byte reaches the shell as syntax.
 */
export function servicesApplyCommand(payload: ComputerServicesApply): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(payload)))
    binary += String.fromCharCode(byte);
  const encoded = btoa(binary);
  return `printf %s '${encoded}' | base64 -d | fungi-services apply`;
}

/**
 * Bring a runtime to the declared services: re-admit their ports, then render
 * and start them. On a fresh runtime a Computer with nothing declared runs
 * nothing, because its scan directory is already empty; a live runtime that
 * just lost its last declaration still needs the apply that stops it, so a
 * caller that changed a declaration passes `whenEmpty: "run"`.
 *
 * One service that fails never holds up the others. Each is reported by name,
 * and the apply itself fails only for the `service` it was run for.
 */
export async function applyDeclaredServices(options: {
  inventory: ComputerServiceInventory;
  run: (command: string) => Promise<ServicesCommandResult>;
  report: (failed: FailedComputerService) => void;
  service?: string | undefined;
  whenEmpty?: "run" | "skip";
}): Promise<"applied" | "none"> {
  options.inventory.ensurePorts();
  const payload = options.inventory.applyPayload();
  if (payload.services.length === 0 && options.whenEmpty !== "run")
    return "none";
  const result = await options.run(servicesApplyCommand(payload));
  if (result.status === "completed" && result.exitCode === 0) return "applied";
  const failed = failedServicesOf(result);
  for (const service of failed) options.report(service);
  if (
    failed.length === 0 ||
    failed.some(({ name }) => name === options.service)
  )
    throw new ComputerServicesApplyError(result, options.service);
  return "applied";
}

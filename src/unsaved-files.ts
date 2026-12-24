import {
  computerUnsavedFilesSchema,
  type ComputerUnsavedFiles,
} from "@fungi.computer/agar/computer-contracts";
import type { WorkspacePulled } from "@fungi.computer/cloudflare-computer";
import { z } from "zod";
import type { RuntimeRecovery } from "./runtime-recovery.js";

/** What a guest may send; its own daemon stays far inside these bounds. */
const guestReport = z.object({
  paths: z.array(z.string().min(1)).max(20),
  total: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative().optional(),
});
const longestName = 1_024;

/**
 * Read one guest's report, typed by the daemon we ship but sent by whatever runs
 * there, as names a page can print: control and direction
 * characters are replaced, and an overlong path keeps its end.
 */
export function readUnsavedFiles(
  report: WorkspacePulled["unsavedFiles"],
): ComputerUnsavedFiles | null {
  if (report === undefined) return null;
  const { paths, total, failed = 0 } = guestReport.parse(report);
  if (paths.length === 0) return null;
  const left = {
    paths: paths.map((path) => clip(path.replace(/\p{C}/gu, "�"), longestName)),
    total: Math.max(total, paths.length),
  };
  return computerUnsavedFilesSchema.parse(
    failed === 0 ? left : { ...left, failed },
  );
}

function clip(path: string, longest: number): string {
  return path.length <= longest ? path : `…${path.slice(1 - longest)}`;
}

/** Names exactly this list, so a confirmation cannot cover a later one. */
async function unsavedFilesConfirmation(
  files: ComputerUnsavedFiles,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([files.total, files.failed ?? 0, ...files.paths]),
    ),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The save took what it could, but the Computer failed to store the rest. */
export class ComputerFilesNotStoredError extends Error {
  constructor(failed: number) {
    // An error may be logged, so it counts the files and never names them.
    super(
      `The Computer could not store ${failed === 1 ? "1 changed file" : `${String(failed)} changed files`}. Its disk may be full.`,
    );
    this.name = "ComputerFilesNotStoredError";
  }
}

/** Everything else is saved; these files the owner has not agreed to lose. */
export class ComputerLosesFilesError extends Error {
  constructor(
    action: "Restart" | "Stop",
    readonly runtimeId: string,
    readonly unsavedFiles: ComputerUnsavedFiles,
    /** Sent back to confirm exactly this list. */
    readonly confirmation: string,
    /**
     * The list changed again after it was confirmed, so the owner may also give
     * up whatever else turns out not to be saved.
     */
    readonly repeated: boolean,
  ) {
    super(
      `${action} would lose ${unsavedFiles.total === 1 ? "a file that" : `${String(unsavedFiles.total)} files that`} cannot be saved. The Computer is still running.`,
    );
    this.name = "ComputerLosesFilesError";
  }
}

/** The owner's answer to a refusal, for the runtime it named. */
export type ComputerLossAnswer = Readonly<{
  /** That refusal's `confirmation`: give up exactly the files it named. */
  losingFiles?: string | undefined;
  /** After a `repeated` refusal: and anything else that cannot be saved. */
  losingOthers?: boolean | undefined;
  /**
   * Whoever asked cannot answer: a Team key, an App or a retry. Their refusal
   * is not a question, so it never replaces the one a person was shown.
   */
  unanswerable?: boolean | undefined;
}>;

/**
 * Right after a save: refuse to end this runtime while that save left files
 * behind, unless the owner confirmed exactly this list. A list that changes at
 * every save must not hold the Computer forever, so once a confirmed list was
 * refused the owner may confirm the newest one together with anything else.
 */
export async function requireAgreedLoss(
  recovery: RuntimeRecovery,
  runtime: Readonly<{ backendId: string; runtimeId: string }>,
  action: "Restart" | "Stop",
  answer: ComputerLossAnswer,
): Promise<void> {
  const { backendId, runtimeId } = runtime;
  const left = recovery.unsavedFiles(backendId);
  if (left?.runtimeId !== runtimeId) return;
  const confirmation = await unsavedFilesConfirmation(left.files);
  if (answer.losingFiles === confirmation) return;
  const last = recovery.lossRefused(backendId, runtimeId);
  const answered =
    last !== null && answer.losingFiles === last.confirmation ? last : null;
  if (answered?.repeated === true && answer.losingOthers === true) return;
  const repeated = answered !== null;
  if (answer.unanswerable !== true)
    recovery.refuseLoss(backendId, runtimeId, { confirmation, repeated });
  throw new ComputerLosesFilesError(
    action,
    runtimeId,
    left.files,
    confirmation,
    repeated,
  );
}

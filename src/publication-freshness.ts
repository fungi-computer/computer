import { posix } from "node:path";
import { z } from "zod";
import { ComputerFileFreshnessError } from "@fungi.computer/computer-contract";
import {
  workspacePathsOf,
  type Workspace,
} from "@fungi.computer/cloudflare-computer";
import { agentWorkspacePath, workspaceRoot } from "./files.js";

// Workspace.pull's public type omits these runtime fields. Decode the actual
// serialized producer report, without the UI's clipped/sanitized path names.
const pullReportSchema = z.object({
  unsavedFiles: z
    .object({
      paths: z.array(z.string().min(1)).max(20),
      total: z.number().int().nonnegative(),
    })
    .optional(),
});

export type FilePull = z.output<typeof pullReportSchema> & {
  failure?: Error;
  /** The runtime is not running: the report is what its last stop recorded. */
  stopped?: true;
};

export function filePullReport(result: unknown): FilePull {
  return pullReportSchema.parse(result);
}

/**
 * One request's scope, not the Computer's health. Producer paths use default
 * JS string order before truncation (rpc/interface.ts and shim.listed).
 */
function unsavedAt(
  pulled: FilePull,
  path: string,
  scope: "entry" | "directory" = "entry",
): ComputerFileFreshnessError | null {
  const report = pulled.unsavedFiles;
  if (report === undefined || report.total === 0) return null;
  const refusal = () =>
    new ComputerFileFreshnessError(
      "unsaved",
      pulled.stopped === true
        ? {
            message:
              "The Computer stopped with changes to these files that it had not saved, so its saved copies may be older. Start the Computer and check the files.",
          }
        : undefined,
    );
  const target = posix.resolve("/", path);
  const below = target === "/" ? "/" : `${target}/`;
  for (const named of report.paths) {
    const saved = posix.resolve("/", named);
    if (
      saved === target ||
      saved === "/" ||
      target.startsWith(`${saved}/`) ||
      (scope === "directory" && named.startsWith(below))
    )
      return refusal();
  }
  if (report.total > report.paths.length) {
    const last = report.paths.at(-1);
    // Unknown names occupy the lexical tail. A subtree's exclusive upper
    // bound replaces its final "/" with "0", the next UTF-16 code unit.
    if (
      last === undefined ||
      `${target}/` > last ||
      (scope === "directory" && (target === "/" || `${target}0` > last))
    )
      return refusal();
  }
  return null;
}

function inLocalFolder(path: string): boolean {
  return path === workspaceRoot || path.startsWith(`${workspaceRoot}/`);
}

function failureAt(pulled: FilePull): ComputerFileFreshnessError | null {
  return pulled.failure === undefined
    ? null
    : new ComputerFileFreshnessError("pull_failed", { cause: pulled.failure });
}

const absentPath = z.object({ code: z.enum(["ENOENT", "ENOTDIR"]) });

/** Reuse the filesystem's resolver and inode names, never walk links here. */
async function pathsRead(
  workspace: Workspace,
  path: string,
): Promise<string[]> {
  const target = agentWorkspacePath(path);
  try {
    const stat = await workspace.fs.stat(target);
    return [target, ...workspacePathsOf(workspace.fs.db, stat.inode)];
  } catch (cause) {
    if (absentPath.safeParse(cause).success) return [target];
    throw cause;
  }
}

export async function fileReadUncertainty(
  workspace: Workspace,
  pulled: FilePull,
  path: string,
  scope: "entry" | "directory" = "entry",
): Promise<ComputerFileFreshnessError | null> {
  for (const read of await pathsRead(workspace, path)) {
    const failure = failureAt(pulled);
    if (failure !== null) return failure;
    const unsaved = unsavedAt(pulled, read, scope);
    if (unsaved !== null) return unsaved;
  }
  return null;
}

/** Ignore files are inputs to visibility, including those above the source. */
export async function listingUncertainty(
  workspace: Workspace,
  pulled: FilePull,
  path: string,
  input: Readonly<{
    entry?: string | undefined;
    includeIgnored?: boolean | undefined;
  }>,
): Promise<ComputerFileFreshnessError | null> {
  const uncertain = await fileReadUncertainty(
    workspace,
    pulled,
    input.entry === undefined ? path : posix.join(path, input.entry),
    input.entry === undefined ? "directory" : "entry",
  );
  if (uncertain !== null || input.includeIgnored === true) return uncertain;
  for (let folder = path; ; folder = posix.dirname(folder)) {
    const ignore = await fileReadUncertainty(
      workspace,
      pulled,
      posix.join(folder, ".gitignore"),
    );
    if (ignore !== null) return ignore;
    if (folder === "/") return null;
  }
}

/** Only ask a member's machine when the requested data or its ignore inputs use it. */
export async function needsLocalFolder(
  workspace: Workspace,
  path: string,
  input: Readonly<{
    entry?: string | undefined;
    includeIgnored?: boolean | undefined;
  }>,
): Promise<boolean> {
  const inputs = [
    input.entry === undefined ? path : posix.join(path, input.entry),
  ];
  if (input.includeIgnored !== true)
    for (let folder = path; ; folder = posix.dirname(folder)) {
      inputs.push(posix.join(folder, ".gitignore"));
      if (folder === "/") break;
    }
  for (const candidate of inputs)
    if ((await pathsRead(workspace, candidate)).some(inLocalFolder))
      return true;
  return false;
}

import type {
  SQLiteWorkspaceProvider,
  WorkspaceClient,
} from "@fungi.computer/cloudflare-computer";
import { posix } from "node:path";
import { z } from "zod";
import { SearchVisibility } from "@fungi.computer/knapsack/files-search";

/** Files need only the Workspace filesystem, local or leased through a stub. */
export type WorkspaceFiles = Pick<WorkspaceClient, "fs">;
import type { FilesPort } from "@fungi.computer/knapsack";
import {
  imageReadResult,
  imageSniffBytes,
  imageTooLargeMessage,
  maximumImageBytes,
  maximumShrinkableImageBytes,
  sniffImageMimeType,
  type ShrinkImage,
} from "@fungi.computer/knapsack/files-read";
import {
  replaceOutputSchema,
  readInputSchema,
  ComputerFileRangeError,
  ComputerFileTooLargeError,
  type ComputerFileGlobInput,
  type ComputerFileGrepInput,
  type ComputerFileListInput,
  type ComputerPublicationListInput,
  type ComputerFileReplacement,
  type ComputerFileReplacementResult,
} from "@fungi.computer/computer-contract";
const utf8 = new TextEncoder();

/**
 * The guest's mount of the Workspace filesystem, and the working directory of
 * exec and apply_patch. It is the one root an Agent's relative path means.
 */
export const workspaceRoot = "/workspace";

/**
 * The Workspace path an Agent's Files path names: what a shell in
 * {@link workspaceRoot} would resolve. Absolute paths pass through unchanged.
 */
export function agentWorkspacePath(path: string): string {
  return posix.resolve(workspaceRoot, path);
}

type GrepOptions = NonNullable<Parameters<WorkspaceFiles["fs"]["grep"]>[2]>;

export type WorkspaceFilesOwner = Readonly<{
  replaceFileIfUnchanged: (
    input: ComputerFileReplacement,
  ) => Promise<ComputerFileReplacementResult>;
}>;

export type Utf8Page = Readonly<{ content: string; byteLength: number }>;
type ByteReadOptions = Readonly<{
  byteOffset: number;
  byteLength: number;
}>;

function entryType(entry: {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}): "file" | "directory" | "symlink" {
  if (entry.isSymbolicLink) return "symlink";
  if (entry.isFile) return "file";
  if (entry.isDirectory) return "directory";
  return "symlink";
}

function childPath(parent: string, name: string): string {
  return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

function decodeUtf8(bytes: Uint8Array, path: string): string {
  return decodeUtf8Page(bytes, path, false).content;
}

/** Decode a bounded byte page without consuming an incomplete final UTF-8 character. */
export function decodeUtf8Page(
  bytes: Uint8Array,
  path: string,
  moreBytesRemain: boolean,
): Utf8Page {
  try {
    const content = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes, { stream: moreBytesRemain });
    const byteLength = utf8.encode(content).byteLength;
    if (byteLength === 0 && bytes.byteLength > 0) {
      throw new Error(`Files read cannot advance a UTF-8 page: ${path}`);
    }
    return { content, byteLength };
  } catch (cause) {
    throw new Error(`Files path is not valid UTF-8: ${path}`, { cause });
  }
}

async function readBytes(
  workspace: WorkspaceFiles,
  path: string,
  byteOffset: number,
  byteLength: number,
): Promise<Uint8Array> {
  const options: ByteReadOptions = {
    byteOffset,
    byteLength,
  };
  const source = await workspace.fs.readFile(path, options);
  return new Uint8Array(await new Response(source).arrayBuffer());
}

/**
 * Whether anything holds the name `path`, a link included even when what it
 * points at is gone; any other stat failure reaches the caller.
 */
export function workspaceFileExists(
  provider: SQLiteWorkspaceProvider,
  path: string,
): boolean {
  try {
    provider.lstatSync(path);
    return true;
  } catch (error) {
    if (missingSchema.safeParse(error).success) return false;
    throw error;
  }
}

/**
 * Read raw bounded bytes without Workspace.fs's BOM-stripping UTF-8 path; null
 * when the file is larger than the bound.
 */
export function readBoundedWorkspaceText(
  provider: SQLiteWorkspaceProvider,
  path: string,
  maximumBytes: number,
): string | null {
  const stat = provider.statSync(path);
  if (!stat.isFile()) throw new Error(`Files path is not a file: ${path}`);
  if (stat.size > maximumBytes) return null;
  return decodeUtf8(
    new Uint8Array(provider.readRangeSync(path, 0, stat.size)),
    path,
  );
}

/**
 * A bounded, already-parsed absolute path. Use the provider's lstat, not a
 * hand-written path resolver. Missing suffixes cannot hold links; existing
 * components are checked from root to leaf before any file data is read.
 * A multiply-linked file could alias a different index, so it is refused too.
 */
export function assertUnlinkedWorkspacePath(
  provider: SQLiteWorkspaceProvider,
  path: string,
): void {
  const parsed = readInputSchema.parse({ path });
  const ancestors: string[] = [];
  for (let at = parsed.path; ; at = posix.dirname(at)) {
    ancestors.push(at);
    if (at === "/") break;
  }
  for (const at of ancestors.reverse()) {
    let stat;
    try {
      stat = provider.lstatSync(at);
    } catch (cause) {
      if (missingSchema.safeParse(cause).success) return;
      throw cause;
    }
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1))
      throw Object.assign(
        new Error("This operation needs an ordinary file path, not a link."),
        { code: "ELOOP" },
      );
  }
}

/** Guard and read the byte window in one synchronous SQLite observation. */
export function readUnlinkedWorkspaceBytes(
  provider: SQLiteWorkspaceProvider,
  path: string,
  offset: number,
  limit: number | undefined,
  maximumBytes: number,
) {
  assertUnlinkedWorkspacePath(provider, path);
  const stat = provider.statSync(path);
  if (!stat.isFile()) throw new Error("Computer path is not a file");
  if (offset > stat.size) throw new ComputerFileRangeError(stat.size);
  const size = Math.min(limit ?? stat.size, stat.size - offset);
  if (size > maximumBytes) throw new ComputerFileTooLargeError();
  return {
    total: stat.size,
    bytes: new Uint8Array(provider.readRangeSync(path, offset, size)),
  };
}

/** Adapt native Workspace.fs at the one real file boundary. */
export function createWorkspaceFilesPort(
  workspace: WorkspaceFiles,
  owner: WorkspaceFilesOwner,
  shrinkImage?: ShrinkImage,
) {
  const port = {
    async read(input) {
      const target = agentWorkspacePath(input.path);
      const stat = await workspace.fs.stat(target);
      if (!stat.isFile)
        throw new Error(`Files path is not a file: ${input.path}`);
      if (input.offset > stat.size) {
        throw new Error(`Files read offset exceeds file size: ${input.path}`);
      }
      if (input.offset === stat.size) {
        return {
          path: input.path,
          content: "",
          offset: input.offset,
          nextOffset: null,
          truncated: false,
        };
      }
      // The first read covers the sniff window whatever the caller's limit.
      const windowBytes = await readBytes(
        workspace,
        target,
        input.offset,
        Math.min(
          input.offset === 0
            ? Math.max(input.limit, imageSniffBytes)
            : input.limit,
          stat.size - input.offset,
        ),
      );
      if (windowBytes.byteLength === 0) {
        throw new Error(`Files path changed during read: ${input.path}`);
      }
      const mimeType =
        input.offset === 0 ? sniffImageMimeType(windowBytes) : undefined;
      if (mimeType !== undefined) {
        if (stat.size > maximumImageBytes) {
          const smaller =
            stat.size > maximumShrinkableImageBytes
              ? undefined
              : await shrinkImage?.(
                  await readBytes(workspace, target, 0, stat.size),
                );
          if (smaller === undefined)
            throw new Error(
              imageTooLargeMessage(
                input.path,
                stat.size,
                shrinkImage === undefined
                  ? maximumImageBytes
                  : maximumShrinkableImageBytes,
              ),
            );
          return imageReadResult(
            input.path,
            smaller.mimeType,
            smaller.bytes,
            smaller.shrunk,
          );
        }
        return imageReadResult(
          input.path,
          mimeType,
          windowBytes.byteLength === stat.size
            ? windowBytes
            : await readBytes(workspace, target, 0, stat.size),
        );
      }
      const pageBytes = windowBytes.subarray(0, input.limit);
      const page = decodeUtf8Page(
        pageBytes,
        input.path,
        input.offset + pageBytes.byteLength < stat.size,
      );
      const nextOffset = input.offset + page.byteLength;
      return {
        path: input.path,
        content: page.content,
        offset: input.offset,
        nextOffset: nextOffset < stat.size ? nextOffset : null,
        truncated: nextOffset < stat.size,
      };
    },
    async list(input, context?: Parameters<FilesPort["list"]>[1]) {
      const output = await searchWorkspaceDirectory(
        workspace,
        { ...input, offset: 0 },
        context?.signal,
      );
      return {
        path: input.path,
        ...output,
        results: output.results.map((entry) => ({
          path: entry.path,
          type: entryType(entry),
        })),
      };
    },
    async glob(input, context?: Parameters<FilesPort["glob"]>[1]) {
      const output = await visibleSearch(
        workspace,
        agentWorkspacePath(input.path),
        input.limit,
        (options) =>
          workspace.fs.find(
            agentWorkspacePath(input.path),
            input.pattern,
            options,
          ),
        (entry) => entry.type === "dir",
        context?.signal,
      );
      return {
        path: input.path,
        ...output,
        results: output.results.map((row) => ({
          path: row.path,
          type: row.type === "dir" ? "directory" : "file",
        })),
      };
    },
    async grep(input, context?: Parameters<FilesPort["grep"]>[1]) {
      const options: GrepOptions = {
        regex: input.regex,
        ignoreCase: input.ignoreCase,
        limit: input.limit + 1,
      };
      if (input.include !== undefined) options.include = input.include;
      const output = await visibleSearch(
        workspace,
        agentWorkspacePath(input.path),
        input.limit,
        (page) =>
          workspace.fs.grep(input.pattern, agentWorkspacePath(input.path), {
            ...options,
            ...page,
          }),
        () => false,
        context?.signal,
      );
      return {
        path: input.path,
        ...output,
        results: output.results.map((row) => ({
          path: row.path,
          line: row.line,
          text: row.text,
        })),
      };
    },
    async replace(input) {
      return replaceOutputSchema.parse(
        await owner.replaceFileIfUnchanged({
          ...input,
          path: agentWorkspacePath(input.path),
        }),
      );
    },
  } satisfies FilesPort;
  return Object.freeze({
    ...port,
    // The Computer REST contract keeps its own path and content searches for
    // Apps and Hub routes; its matches/boolean results are not Agent results.
    rest: Object.freeze({
      list: (input: ComputerFileListInput) =>
        listWorkspaceFiles(workspace, input),
      async glob(input: ComputerFileGlobInput) {
        const output = await port.glob(input);
        return {
          path: input.path,
          matches: output.results.map((entry) => entry.path),
          truncated: output.truncated !== null,
        };
      },
      async grep(input: ComputerFileGrepInput) {
        const output = await port.grep(input);
        return {
          path: input.path,
          matches: output.results,
          truncated: output.truncated !== null,
        };
      },
    }),
  });
}

function searchWorkspaceDirectory(
  workspace: WorkspaceFiles,
  input: ComputerFileListInput,
  signal?: AbortSignal,
) {
  const path = agentWorkspacePath(input.path);
  return visibleSearch(
    workspace,
    path,
    input.limit,
    async (options) =>
      (await workspace.fs.readdir(path, options)).map((entry) => ({
        ...entry,
        path: childPath(path, entry.name),
      })),
    (entry) => entry.isDirectory,
    signal,
    input.offset,
    input.includeIgnored,
  );
}

/** Shared REST listing: offsets count visible entries, never ignored candidates. */
export async function listWorkspaceFiles(
  workspace: WorkspaceFiles,
  input: ComputerPublicationListInput,
) {
  if (input.entry !== undefined) {
    if (input.offset !== 0)
      throw new Error("An exact entry lookup has no offset");
    const path = agentWorkspacePath(input.path);
    const target = posix.join(path, input.entry);
    const rules = input.includeIgnored
      ? new SearchVisibility(() => Promise.resolve(undefined))
      : workspaceSearchVisibility(workspace);
    let stat;
    try {
      stat = await workspace.fs.lstat(target);
    } catch (error) {
      if (!missingSchema.safeParse(error).success) throw error;
      return { path: input.path, entries: [], nextOffset: null };
    }
    const visible = await rules.visible(
      searchRelativePath(target),
      stat.isDirectory,
    );
    return {
      path: input.path,
      entries: visible
        ? [
            {
              name: input.entry,
              size: stat.size,
              modifiedAt: stat.mtime,
              type: entryType(stat),
            },
          ]
        : [],
      nextOffset: null,
    };
  }
  const output = await searchWorkspaceDirectory(workspace, input);
  // The existing list wire has no scan-reason field. Do not disguise an
  // exhausted scan as an empty finished page or a fabricated next offset.
  if (output.truncated === "scan")
    throw new Error("Files listing reached the search scan bound; narrow path");
  return {
    path: input.path,
    entries: output.results.map((entry) => ({
      name: entry.name,
      size: entry.size,
      modifiedAt: entry.mtime,
      type: entryType(entry),
    })),
    nextOffset:
      output.truncated === null ? null : input.offset + output.results.length,
  };
}

const missingSchema = z.object({ code: z.literal("ENOENT") });

/** A regular file's stat, or null when the path is absent or not a file. */
async function fileStat(
  workspace: WorkspaceFiles,
  path: string,
): Promise<{ size: number } | null> {
  try {
    const stat = await workspace.fs.stat(path);
    return stat.isFile ? stat : null;
  } catch (error) {
    if (missingSchema.safeParse(error).success) return null;
    throw error;
  }
}

/** Storage adapter only; shared Files policy owns visibility and grammar. */
function workspaceSearchVisibility(
  workspace: WorkspaceFiles,
): SearchVisibility {
  let bytes = 0;
  return new SearchVisibility(async (directory) => {
    const path = posix.join("/", directory, ".gitignore");
    const stat = await fileStat(workspace, path);
    if (stat !== null) {
      // Match Local's bounded text reads; never silently omit unreadable rules.
      if (stat.size > 128 * 1_024 || bytes + stat.size > 64 * 1_024 * 1_024)
        throw new Error(
          `Files ignore rules exceed the search byte bound: ${path}`,
        );
      bytes += stat.size;
      return decodeUtf8(await readBytes(workspace, path, 0, stat.size), path);
    }
    return undefined;
  });
}

function searchRelativePath(path: string): string {
  return posix.relative("/", posix.resolve("/", path));
}

/** Page the SDK's traversal; filtering must not spend the visible-result limit. */
async function visibleSearch<Row extends { path: string }>(
  workspace: WorkspaceFiles,
  root: string,
  limit: number,
  page: (options: { limit: number; offset?: number }) => Promise<Row[]>,
  isDirectory: (row: Row) => boolean,
  signal?: AbortSignal,
  visibleOffset = 0,
  includeIgnored = false,
): Promise<{ results: Row[]; truncated: "limit" | "scan" | null }> {
  const rules = includeIgnored
    ? new SearchVisibility(() => Promise.resolve(undefined))
    : workspaceSearchVisibility(workspace);
  const results: Row[] = [];
  signal?.throwIfAborted();
  const metadata = await workspace.fs.stat(root);
  if (!(await rules.visible(searchRelativePath(root), metadata.isDirectory)))
    return { results, truncated: null };
  const maximumCandidates = 50_000;
  let offset = 0;
  while (offset < maximumCandidates) {
    signal?.throwIfAborted();
    const count = Math.min(
      offset === 0 ? limit + 1 : Math.max(128, limit + 1),
      maximumCandidates - offset,
    );
    const rows = await page(
      offset === 0 ? { limit: count } : { limit: count, offset },
    );
    for (const row of rows) {
      signal?.throwIfAborted();
      if (
        !(await rules.visible(searchRelativePath(row.path), isDirectory(row)))
      )
        continue;
      if (visibleOffset > 0) {
        visibleOffset--;
        continue;
      }
      if (results.length === limit) return { results, truncated: "limit" };
      results.push(row);
    }
    if (rows.length < count) return { results, truncated: null };
    offset += rows.length;
  }
  return { results, truncated: "scan" };
}

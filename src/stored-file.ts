import { createHash } from "node:crypto";
import type {
  SQLiteWorkspaceProvider,
  Workspace,
} from "@fungi.computer/cloudflare-computer";
import { z } from "zod";

export type WorkspaceDatabase = Workspace["fs"]["db"];

/** Reads of a file that is checked against its hash, one part at a time. */
const partBytes = 1024 * 1024;

/**
 * One stored file, whatever it is called: the Workspace never reuses an inode,
 * so a move keeps this identity and a file made again later has another.
 */
export const storedFileSchema = z.strictObject({
  inode: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  /** SHA-256 over the ordered hashes of its stored parts. */
  content: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type StoredFile = z.output<typeof storedFileSchema>;

const partRow = z.object({ hash: z.instanceof(Uint8Array) });

/** What an inode holds now; null when no folder names it any more. */
function contentOf(database: WorkspaceDatabase, inode: number): string | null {
  const named = database.one(
    `SELECT 1 AS named FROM vfs_nodes n
     WHERE n.inode = ? AND n.type = 'file'
       AND EXISTS (SELECT 1 FROM vfs_dirents d WHERE d.child_inode = n.inode)`,
    inode,
  );
  if (named === undefined) return null;
  const content = createHash("sha256");
  for (const row of database.all(
    "SELECT hash FROM vfs_chunks WHERE inode = ? ORDER BY idx",
    inode,
  ))
    content.update(partRow.parse(row).hash);
  return content.digest("hex");
}

/** The file at `path`, when it holds exactly the bytes behind `sha256`. */
export function storedFileAt(
  provider: SQLiteWorkspaceProvider,
  database: WorkspaceDatabase,
  input: Readonly<{ path: string; sha256: string }>,
): StoredFile | null {
  const stat = provider.statSync(input.path);
  if (!stat.isFile()) return null;
  const bytes = createHash("sha256");
  for (let offset = 0; offset < stat.size; offset += partBytes)
    bytes.update(
      provider.readRangeSync(
        input.path,
        offset,
        Math.min(partBytes, stat.size - offset),
      ),
    );
  if (bytes.digest("hex") !== input.sha256) return null;
  const content = contentOf(database, stat.ino);
  return content === null ? null : { inode: stat.ino, content };
}

/** Whether that same file is still here, unchanged, under any name. */
export function holdsStoredFile(
  database: WorkspaceDatabase,
  file: StoredFile,
): boolean {
  return contentOf(database, file.inode) === file.content;
}

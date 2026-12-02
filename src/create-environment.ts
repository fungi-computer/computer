import { z } from "zod";
import { posix } from "node:path";
import { workspaceRoot } from "./files.js";
import {
  pathSchema,
  maximumCommandCharacters,
} from "@fungi.computer/computer-contract";
import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";

const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const environmentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u);
const environmentEntry = z.discriminatedUnion("secret", [
  z.strictObject({
    secret: z.literal(false),
    value: z.string().refine((value) => !value.includes("\0")),
  }),
  z.strictObject({
    secret: z.literal(true),
    connectionId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u),
  }),
]);

const initialFileBytes = (file: {
  content: string;
  encoding?: "utf8" | "base64" | undefined;
}) =>
  file.encoding === "base64"
    ? z.base64().safeParse(file.content).success
      ? atob(file.content).length
      : Infinity
    : bytes(file.content);

/** Creation payload limits, independent of the runtime's command limits. */
export const computerCreateEnvironmentSchema = z.strictObject({
  env: z
    .record(environmentName, environmentEntry)
    .refine(
      (env) =>
        Object.keys(env).length <= 100 && bytes(JSON.stringify(env)) <= 65_536,
      "Environment must have at most 100 entries and 64 KiB",
    )
    .default({}),
  files: z
    .array(
      z
        .strictObject({
          path: pathSchema.refine(
            (path) =>
              path.startsWith(`${workspaceRoot}/`) &&
              posix.normalize(path) === path &&
              !path.endsWith("/"),
            "Initial file paths must be canonical paths under /workspace",
          ),
          content: z.string().max(174_764),
          encoding: z.enum(["utf8", "base64"]).optional(),
        })
        .refine(
          (file) => initialFileBytes(file) <= 131_072,
          "File must contain valid content of at most 128 KiB",
        ),
    )
    .max(100, { abort: true })
    .refine(
      (files) =>
        new Set(files.map((file) => file.path)).size === files.length &&
        files.every(
          (file) =>
            !files.some((other) => other.path.startsWith(`${file.path}/`)),
        ) &&
        files.reduce((total, file) => total + initialFileBytes(file), 0) <=
          1_048_576,
      "Initial files must have unique, non-overlapping file paths and total at most 1 MiB",
    )
    .default([]),
  setupScript: z
    .string()
    .min(1)
    .max(maximumCommandCharacters)
    .refine(
      (script) => !script.includes("\0"),
      "Setup script cannot contain NUL",
    )
    .optional(),
});
export type ComputerCreateEnvironment = z.output<
  typeof computerCreateEnvironmentSchema
>;
export type ComputerInitializationResult = Readonly<
  { status: "ready" } | { status: "failed" | "unknown"; reason: string }
>;
export class ComputerInitializationError extends Error {
  constructor(
    readonly result: Exclude<ComputerInitializationResult, { status: "ready" }>,
  ) {
    super(result.reason);
    this.name = "ComputerInitializationError";
  }
}

/** Stable replay identity: map order is not part of an environment's meaning. */
export function computerCreateEnvironmentIdentity(
  input: ComputerCreateEnvironment,
): string {
  return JSON.stringify({
    env: Object.fromEntries(
      Object.entries(input.env).sort(([a], [b]) => a.localeCompare(b)),
    ),
    files: [...input.files].sort((a, b) => a.path.localeCompare(b.path)),
    setupScript: input.setupScript ?? null,
  });
}

/** A named refusal carries metadata only, never a secret or submitted value. */
export class ComputerEnvironmentError extends Error {
  constructor(
    readonly reason:
      "not_found" | "denied" | "unavailable" | "not_http" | "not_ready",
    readonly secret: string,
  ) {
    super(
      `Vault secret ${secret}: ${{ not_found: "does not exist", denied: "you cannot use it", unavailable: "authorization is unavailable", not_http: "is not a destination-bound HTTP secret", not_ready: "has no active credential; reconnect it in the Vault" }[reason]}.`,
    );
    this.name = "ComputerEnvironmentError";
  }
}

/** Immutable initialization in the Computer's own store; file delivery can resume. */
export function createComputerEnvironment(sql: WatchdogSqliteOwner["sql"]) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS computer_create_environment (singleton INTEGER PRIMARY KEY CHECK(singleton=1), input_json TEXT NOT NULL, files_written INTEGER NOT NULL DEFAULT 0) STRICT",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS computer_setup (singleton INTEGER PRIMARY KEY CHECK(singleton=1), status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','unknown')), detail TEXT NOT NULL) STRICT",
  );
  const row = () =>
    z
      .object({ input_json: z.string(), files_written: z.number() })
      .optional()
      .parse(
        sql
          .exec(
            "SELECT input_json,files_written FROM computer_create_environment WHERE singleton=1",
          )
          .toArray()[0],
      );
  const read = (): ComputerCreateEnvironment => {
    const stored = row();
    return computerCreateEnvironmentSchema.parse(
      stored === undefined ? {} : JSON.parse(stored.input_json),
    );
  };
  return {
    read,
    install(input: ComputerCreateEnvironment) {
      const parsed = computerCreateEnvironmentSchema.parse(input);
      const identity = computerCreateEnvironmentIdentity(parsed);
      const stored = row();
      if (
        stored !== undefined &&
        computerCreateEnvironmentIdentity(read()) !== identity
      )
        throw new Error(
          "Computer initialization conflicts with its original creation request",
        );
      if (stored === undefined)
        sql.exec(
          "INSERT INTO computer_create_environment(singleton,input_json) VALUES(1,?)",
          JSON.stringify(parsed),
        );
    },
    filesWritten: () => row()?.files_written === 1,
    finishFiles: () => {
      sql.exec(
        "UPDATE computer_create_environment SET files_written=1 WHERE singleton=1",
      );
    },
    async setup(
      run: (
        script: string,
        accept: () => void,
      ) => Promise<ComputerInitializationResult>,
    ): Promise<ComputerInitializationResult> {
      const script = read().setupScript;
      if (script === undefined) return { status: "ready" };
      const previous = z
        .object({
          status: z.enum(["running", "succeeded", "failed", "unknown"]),
          detail: z.string(),
        })
        .optional()
        .parse(
          sql
            .exec("SELECT status,detail FROM computer_setup WHERE singleton=1")
            .toArray()[0],
        );
      if (previous?.status === "succeeded") return { status: "ready" };
      if (previous !== undefined)
        return {
          status: previous.status === "running" ? "unknown" : previous.status,
          reason:
            previous.status === "running"
              ? "Computer setup was interrupted; its outcome is unknown and it will not run again."
              : previous.detail,
        };
      // Admission fences dispatch. Refusal before acceptance remains retryable;
      // reconstruction never repeats an accepted script after receipt expiry.
      const result = await run(script, () => {
        sql.exec("INSERT INTO computer_setup VALUES(1,'running','')");
      });
      if (
        sql
          .exec("SELECT singleton FROM computer_setup WHERE singleton=1")
          .toArray().length === 0
      )
        throw new Error("Computer setup execution did not accept the request");
      sql.exec(
        "UPDATE computer_setup SET status=?,detail=? WHERE singleton=1",
        result.status === "ready" ? "succeeded" : result.status,
        result.status === "ready" ? "" : result.reason,
      );
      return result;
    },
    plain: () =>
      Object.fromEntries(
        Object.entries(read().env).flatMap(([name, entry]) =>
          entry.secret ? [] : [[name, entry.value]],
        ),
      ),
  };
}

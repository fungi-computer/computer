import type { WatchdogSqliteOwner } from "@fungi.computer/watchdog";
import { Option, Schema } from "effect";
import {
  attachedBackendId,
  type AttachedBackend,
} from "../computer-backends.js";
import { RuntimeRecovery } from "../runtime-recovery.js";
import {
  plannedStopCauseSchema,
  saveAndStopSchema,
  type SaveAndStopInput,
  type SaveAndStopResult,
} from "./lifecycle.js";

/** What a VM host may ask for: one runtime, and only for the host's own reasons. */
const hostSaveStopSchema = saveAndStopSchema.omit({ hostId: true }).extend({
  cause: plannedStopCauseSchema.extract(["host-update", "runtime-limit"]),
});
const hostSaveStopPath = /^\/__vm\/([a-z0-9][a-z0-9-]{0,62})\/save-stop$/;
const hostTrustEndingPath = /^\/__vm\/([a-z0-9][a-z0-9-]{0,62})\/trust-ending$/;
const trustEndingSchema = Schema.fromJsonString(
  Schema.Struct({
    runtimeId: Schema.String.pipe(
      Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    ),
    endsAt: Schema.NullOr(
      Schema.Int.pipe(
        Schema.check(Schema.isBetween({ minimum: 0, maximum: 8.64e15 })),
      ),
    ),
  }),
);

/**
 * A VM host says this Computer's runtime could not take its renewed HTTPS
 * certificate (`endsAt` is when the last one it has ends), or with null that it
 * since did. The owner reads it on the running Computer. Admitted as
 * `answerHostSaveStop` is. Null when the request is something else.
 */
export async function answerHostTrustEnding(
  request: Request,
  backends: readonly AttachedBackend[],
  storage: WatchdogSqliteOwner,
): Promise<Response | null> {
  const hostId = hostTrustEndingPath.exec(new URL(request.url).pathname)?.[1];
  if (hostId === undefined) return null;
  const backing = backends.find(
    (each) => each.kind === "on-box-vm" && each.hostId === hostId,
  );
  if (request.method !== "POST" || backing === undefined)
    return new Response(null, { status: 404 });
  const input = Schema.decodeUnknownOption(trustEndingSchema)(
    await request.text(),
  );
  if (Option.isNone(input)) return new Response(null, { status: 404 });
  new RuntimeRecovery(storage).trustEnding(
    attachedBackendId(backing),
    input.value.runtimeId,
    input.value.endsAt,
  );
  return new Response(null, { status: 204 });
}

/**
 * A VM host asks one of its Computers to save its files and stop. The ingress
 * door has already verified the host's signature over this exact body and
 * refused a replay; `hostId` is the host that signed. A Computer that is not
 * on that host answers 404, and only the named runtime can be ended. Null when
 * the request is something else.
 */
export async function answerHostSaveStop(
  request: Request,
  backends: readonly AttachedBackend[],
  saveAndStop: (
    input: SaveAndStopInput,
  ) => Promise<SaveAndStopResult | "save-failed">,
): Promise<Response | null> {
  const hostId = hostSaveStopPath.exec(new URL(request.url).pathname)?.[1];
  if (hostId === undefined) return null;
  if (
    request.method !== "POST" ||
    !backends.some(
      (backing) => backing.kind === "on-box-vm" && backing.hostId === hostId,
    )
  )
    return new Response(null, { status: 404 });
  const body = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Unknown),
  )(await request.text());
  const input = hostSaveStopSchema.safeParse(Option.getOrNull(body));
  if (!input.success) return new Response(null, { status: 404 });
  return Response.json({
    outcome: await saveAndStop({ ...input.data, hostId }),
  });
}

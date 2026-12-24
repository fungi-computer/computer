import { Option, Schema } from "effect";
import type { AttachedBackend } from "../computer-backends.js";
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

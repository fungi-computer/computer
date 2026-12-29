import {
  execTruncationMarker,
  maximumStreamBytes,
  truncationMarkerReserveBytes,
  utf8Prefix,
  type ComputerExecTruncation,
} from "@fungi.computer/computer-contract";

const utf8 = new TextEncoder();
const noTruncation: readonly ComputerExecTruncation[] = [];

/**
 * Keep one command stream within `maximumStreamBytes`. A cut stream ends with
 * a visible marker line (counted inside the bound, excluded from the totals)
 * and reports a typed entry.
 */
export function boundExecStream(value: string, stream: "stdout" | "stderr") {
  const bytes = utf8.encode(value);
  if (bytes.byteLength <= maximumStreamBytes) {
    return { value, truncation: noTruncation };
  }
  const kept = utf8Prefix(
    bytes,
    maximumStreamBytes - truncationMarkerReserveBytes,
  );
  const entry = {
    stream,
    keptBytes: kept.byteLength,
    totalBytes: bytes.byteLength,
  };
  return {
    value: `${new TextDecoder().decode(kept)}${execTruncationMarker(entry)}`,
    truncation: [entry],
  };
}

/** Blanks the bearer passes this command was handed, wherever it printed them. */
export function passRedaction(
  env: Readonly<Record<string, string>> | undefined,
) {
  const passes = Object.values(env ?? {}).flatMap((value) => {
    const pass = /^Authorization: Bearer (\S+)$/u.exec(value)?.[1];
    return pass === undefined ? [] : [pass];
  });
  return (text: string) =>
    passes.reduce(
      (redacted, pass) => redacted.replaceAll(pass, "[redacted]"),
      text,
    );
}

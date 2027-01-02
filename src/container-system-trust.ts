import { z } from "zod";
import { answerWithin } from "@fungi.computer/cairn/deadline";
import type { BackendHandle } from "@fungi.computer/cloudflare-computer";
import {
  CloudflareContainerBackend,
  type CloudflareContainerBackendOptions,
} from "@fungi.computer/cloudflare-computer/backends/container";

function withinTrustAnswer<T>(call: (signal: AbortSignal) => Promise<T>) {
  return answerWithin(
    {
      service: "Your Computer",
      ms: 30_000,
      note: "Your Computer does not answer. Saved files are safe; unsaved changes have not been discarded.",
    },
    call,
  );
}

/** Prepare intercepted HTTPS trust after the native backend installs its CA. */
export class SystemTrustContainerBackend extends CloudflareContainerBackend {
  readonly #intercepted: boolean;

  constructor(
    options: CloudflareContainerBackendOptions,
    private readonly storage: DurableObjectStorage,
  ) {
    super(options);
    this.#intercepted = options.egress?.mode === "http-gateway";
  }

  override async connect(): Promise<BackendHandle> {
    const key = "computer:unresponsive:" + this.id;
    let handle: BackendHandle;
    try {
      handle = await super.connect();
    } catch (cause) {
      const failure = z
        .object({
          code: z.literal("computer_unresponsive"),
          runtimeId: z.string(),
        })
        .safeParse(cause);
      if (failure.success) await this.storage.put(key, failure.data.runtimeId);
      throw cause;
    }
    await this.storage.delete(key);
    if (!this.#intercepted) return handle;
    try {
      await withinTrustAnswer((signal) =>
        installContainerSystemTrust(handle.rpc.shell, signal),
      );
      return handle;
    } catch (error) {
      await withinTrustAnswer(() => handle.close()).catch((cause: unknown) => {
        console.error("Computer trust setup cleanup failed", cause);
        return undefined;
      });
      throw error;
    }
  }
}

async function installContainerSystemTrust(
  shell: BackendHandle["rpc"]["shell"],
  signal: AbortSignal,
): Promise<void> {
  // computerd runs without root, so create its OpenSSL bundle in /tmp. The
  // atomic rename lets simultaneous connections prepare the same CA safely.
  // Await it before Workspace can dispatch caller commands.
  const execution = await shell.exec({
    source:
      "set -eu; " +
      "test -r /etc/cloudflare/certs/cloudflare-containers-ca.crt || exit 78; " +
      "trust_tmp=$(mktemp /tmp/fungi-ca-XXXXXX); " +
      'cat /etc/ssl/certs/ca-certificates.crt /etc/cloudflare/certs/cloudflare-containers-ca.crt > "$trust_tmp"; ' +
      'chmod 0644 "$trust_tmp"; ' +
      'mv "$trust_tmp" /tmp/fungi-ca-bundle.crt',
    cwd: "/",
    timeoutMs: 10_000,
  });
  const reader = execution.events.getReader();
  const cancel = () => {
    void reader.cancel(signal.reason).catch((cause: unknown) => {
      console.error("Computer trust setup stream cancellation failed", cause);
    });
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  let succeeded = false;
  try {
    signal.throwIfAborted();
    let exitCode: number | undefined;
    for (;;) {
      const event = await reader.read();
      signal.throwIfAborted();
      if (event.done) break;
      if (event.value.name === "exit") exitCode = event.value.code;
    }
    if (exitCode === 78)
      throw new Error(
        "Computer runtime interception CA is missing or unreadable",
      );
    if (exitCode !== 0)
      throw new Error(
        `Computer intercepted HTTPS trust setup failed (exit ${String(exitCode)})`,
      );
    succeeded = true;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
    await withinTrustAnswer(() =>
      shell.disposeExec({ id: execution.id }),
    ).catch((cause: unknown) => {
      if (succeeded) throw cause;
      console.error("Computer trust setup cleanup failed", cause);
      return undefined;
    });
  }
}

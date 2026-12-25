import type {
  IWorkspaceContainerAPI,
  WorkspaceRef,
} from "@fungi.computer/cloudflare-computer/backends/container";
import type {
  ComputerSize,
  ContainerRuntimeStart,
  HostedBacking,
} from "./computer-backends.js";

/**
 * A container host that reports each runtime it starts. Every other call
 * passes through unchanged, so the container backend cannot tell it apart
 * from the host it wraps.
 */
export class MeteredContainerHost implements IWorkspaceContainerAPI {
  readonly #host: IWorkspaceContainerAPI;
  readonly #backing: HostedBacking;
  readonly #size: () => ComputerSize;
  readonly #started: (start: ContainerRuntimeStart) => void | Promise<void>;
  readonly #environment: () => Readonly<Record<string, string>>;

  constructor(
    host: IWorkspaceContainerAPI,
    backing: HostedBacking,
    size: () => ComputerSize,
    started: (start: ContainerRuntimeStart) => void | Promise<void>,
    environment: () => Readonly<Record<string, string>> = () => ({}),
    private readonly reconnectOnly?: (
      action: "start" | "restart",
    ) => Promise<{ runtimeId: string }> | undefined,
    /** Decides whether `boot` runs while starts are paused; its answer is metered. */
    private readonly whilePaused?: (
      action: "start" | "restart",
      boot: () => ReturnType<IWorkspaceContainerAPI["start"]>,
    ) => ReturnType<IWorkspaceContainerAPI["start"]> | undefined,
  ) {
    this.#host = host;
    this.#backing = backing;
    this.#size = size;
    this.#started = started;
    this.#environment = environment;
  }

  async #report(
    action: "start" | "restart",
    boot: () => ReturnType<IWorkspaceContainerAPI["start"]>,
  ) {
    const runtime = await (this.whilePaused?.(action, boot) ?? boot());
    let start: ContainerRuntimeStart = {
      runtimeId: runtime.runtimeId,
      backing: this.#backing,
      size: this.#size(),
      startedAt: Date.now(),
    };
    if (runtime.recoveredFrom)
      start = { ...start, recoveredFrom: runtime.recoveredFrom };
    await this.#started(start);
    return runtime;
  }

  start(env: Record<string, string>, enableInternet: boolean) {
    const reconnect = this.reconnectOnly?.("start");
    if (reconnect !== undefined) return reconnect;
    return this.#report("start", () =>
      this.#host.start({ ...this.#environment(), ...env }, enableInternet),
    );
  }

  markHealthy(runtimeId: string) {
    return this.#host.markHealthy(runtimeId);
  }

  restart(
    env: Record<string, string>,
    enableInternet: boolean,
    runtimeId: string,
  ) {
    const reconnect = this.reconnectOnly?.("restart");
    if (reconnect !== undefined) return reconnect;
    return this.#report("restart", () =>
      this.#host.restart(
        { ...this.#environment(), ...env },
        enableInternet,
        runtimeId,
      ),
    );
  }

  status(): ReturnType<IWorkspaceContainerAPI["status"]> {
    return this.#host.status();
  }

  exitInfo(): ReturnType<IWorkspaceContainerAPI["exitInfo"]> {
    return this.#host.exitInfo();
  }

  interceptOutboundHttp(host: string, workspace: WorkspaceRef) {
    return this.#host.interceptOutboundHttp(host, workspace);
  }

  interceptAllOutboundHttp(workspace: WorkspaceRef, token: string) {
    return this.#host.interceptAllOutboundHttp(workspace, token);
  }

  fetchPort(port: number, input: RequestInfo | URL, init?: RequestInit) {
    return this.#host.fetchPort(port, input, init);
  }

  port(port: number) {
    return this.#host.port(port);
  }
}

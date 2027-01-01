import { DurableObject } from "cloudflare:workers";
import { ComputerDO } from "../src/index.js";
import { createComputerExecutionLifecycle } from "../src/execution-lifecycle.js";

/** The native getExec boundary supplies busy or archived handles, never timers. */
class ControlledComputer extends ComputerDO {
  running = () => Promise.resolve(true);
  closes = [];
  native = "running";
  routeAvailable = true;
  hostedRoute() {
    return this.routeAvailable
      ? { id: "container", backing: { kind: "platform-container" } }
      : undefined;
  }
  containerRunning() {
    return this.running();
  }
  executionHooks() {
    return {
      open: () => Promise.resolve({}),
      close: (_invocation, _context, reason) => {
        this.closes.push(reason);
      },
    };
  }
  readyWorkspace() {
    return Promise.resolve({
      runtime: {
        getExec: async () => {
          if (this.native === "running") {
            throw Object.assign(new Error("Native subscriber busy"), {
              code: "EEXEC_BUSY",
            });
          }
          if (this.native !== "archived") {
            throw Object.assign(new Error("Native execution is gone"), {
              code: this.native,
            });
          }
          const events = new globalThis.ReadableStream({
            start(controller) {
              controller.close();
            },
          });
          events[Symbol.dispose] = () => undefined;
          return events;
        },
      },
    });
  }
}

export class LivenessComputer extends DurableObject {
  initialize() {
    const computer = new ControlledComputer(this.ctx, this.env);
    const lifecycle = createComputerExecutionLifecycle(this.ctx.storage);
    const invocation = { id: "exec:controlled", kind: "exec" };
    lifecycle.begin(invocation, "container", {});
    lifecycle.dispatch(invocation.id);
    lifecycle.opened(invocation.id);
    return { computer, invocation };
  }
  async delayedNegative() {
    const { computer, invocation } = this.initialize();
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    computer.running = () => {
      entered.resolve();
      return pending.promise;
    };
    const older = computer.executionIsLive(invocation.id);
    await entered.promise;
    computer.running = () => Promise.resolve(true);
    const newer = await computer.executionIsLive(invocation.id);
    pending.resolve(false);
    const olderResult = await older;
    return {
      newer,
      olderResult,
      after: await computer.executionIsLive(invocation.id),
      closes: computer.closes,
    };
  }
  async uncertainHost() {
    const { computer, invocation } = this.initialize();
    computer.running = () =>
      Promise.reject(new Error("Host status unavailable"));
    const unavailable = await computer.executionIsLive(invocation.id);
    computer.running = () => Promise.resolve(false);
    const absent = await computer.executionIsLive(invocation.id);
    computer.running = () => Promise.resolve(true);
    return {
      unavailable,
      absent,
      after: await computer.executionIsLive(invocation.id),
      closes: computer.closes,
    };
  }
  async confirmedExit(kind) {
    const { computer, invocation } = this.initialize();
    computer.native = kind;
    const exited = await computer.executionIsLive(invocation.id);
    computer.native = "running";
    return {
      exited,
      after: await computer.executionIsLive(invocation.id),
      closes: computer.closes,
    };
  }
  async removedBackend() {
    const { computer, invocation } = this.initialize();
    computer.routeAvailable = false;
    const removed = await computer.executionIsLive(invocation.id);
    computer.routeAvailable = true;
    return {
      removed,
      after: await computer.executionIsLive(invocation.id),
      closes: computer.closes,
    };
  }
}
export default {
  async fetch(request, env) {
    const path = new globalThis.URL(request.url).pathname;
    const computer = env.COMPUTER.getByName(path);
    switch (path) {
      case "/delayed-negative":
        return globalThis.Response.json(await computer.delayedNegative());
      case "/uncertain-host":
        return globalThis.Response.json(await computer.uncertainHost());
      case "/removed-backend":
        return globalThis.Response.json(await computer.removedBackend());
      case "/archived":
        return globalThis.Response.json(
          await computer.confirmedExit("archived"),
        );
      case "/ENOENT":
        return globalThis.Response.json(await computer.confirmedExit("ENOENT"));
      case "/EEXEC_LOST":
        return globalThis.Response.json(
          await computer.confirmedExit("EEXEC_LOST"),
        );
      default:
        return new globalThis.Response(null, { status: 404 });
    }
  },
};

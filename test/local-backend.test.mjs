/* global Event, EventTarget, queueMicrotask */
import assert from "node:assert/strict";
import { ReadableStream } from "node:stream/web";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { newWebSocketRpcSession, RpcTarget } from "@fungi.computer/capnweb";
import { tsImport } from "tsx/esm/api";

const { LocalBackendConnections, LocalWorkspaceBackend } = await tsImport(
  "../src/local-backend.ts",
  import.meta.url,
);
const { computerTransportBackend } = await tsImport(
  "../src/transport-backend.ts",
  import.meta.url,
);

/** One end of a connection. As in workerd, `close` waits for the other end. */
class Socket extends EventTarget {
  readyState = 1;
  silent = false;
  accept = () => undefined;
  send(data) {
    if (this.silent || this.other.silent) return;
    queueMicrotask(() =>
      this.other.dispatchEvent(Object.assign(new Event("message"), { data })),
    );
  }
  close() {
    this.readyState = 2;
    if (this.silent || this.other.silent) return;
    queueMicrotask(() => {
      for (const end of [this, this.other])
        end.dispatchEvent(Object.assign(new Event("close"), { code: 1000 }));
    });
  }
}

class Sync extends RpcTarget {
  watermarks() {
    return { currentRev: 7 };
  }
  fetchChanges() {
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue("first");
        },
      }),
    };
  }
}
class Machine extends RpcTarget {
  get sync() {
    return new Sync();
  }
}

function dial(connections) {
  const [hub, machine] = [new Socket(), new Socket()];
  hub.other = machine;
  machine.other = hub;
  newWebSocketRpcSession(machine, new Machine());
  connections.park("local-a", hub);
  return { hub, machine };
}

const within = (work) =>
  Promise.race([
    work,
    setTimeout(1_000).then(() => {
      throw new Error("still waiting");
    }),
  ]);

test("a machine that dials again ends what waits on its silent old connection", async () => {
  const connections = new LocalBackendConnections();
  const backend = computerTransportBackend(
    new LocalWorkspaceBackend({ kind: "local", deviceId: "a" }, connections),
  );
  const { machine } = dial(connections);
  const old = await backend.connect();
  assert.equal((await old.rpc.sync.watermarks()).currentRev, 7);
  const reader = (await old.rpc.sync.fetchChanges({})).stream.getReader();
  assert.equal((await within(reader.read())).value, "first");
  machine.silent = true;
  const cut = assert.rejects(reader.read());
  const ended = assert.rejects(old.rpc.sync.watermarks(), /WebSocket closed/u);

  const { hub } = dial(connections);
  await within(ended);
  await within(cut);
  await within(old.closed);
  // Workspace drops the old handle only now; that must not end the new one.
  await old.close();
  assert.equal(connections.socket("local-a"), hub);
  const next = await backend.connect();
  assert.equal((await within(next.rpc.sync.watermarks())).currentRev, 7);
  await next.close();
  assert.equal(connections.online("local-a"), false);
});

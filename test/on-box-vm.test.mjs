/* global AbortController, DOMException */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { URL } from "node:url";
import { setImmediate } from "node:timers/promises";
import {
  importSeamSigner,
  seamBodyDigest,
  seamHeader,
  signSeamRequest,
  unsignedPayload,
} from "@fungi.computer/seam";
import { OnBoxVmContainerHost, onBoxVmIngress } from "../dist/on-box-vm.js";

const { privateKey } = generateKeyPairSync("ed25519");
const env = {
  COMPUTER_VM_SIGNING_KEY: `platform-1:${privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}`,
};
const host = new OnBoxVmContainerHost(
  { hostId: "hel1", origin: "https://box.example" },
  env,
  "a".repeat(64),
);

test("ending a caller's status checks ends every signed VM status fetch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let outstanding = 0;
  const entered = Promise.withResolvers();
  const signals = [];
  t.mock.method(globalThis, "fetch", (_url, init) => {
    outstanding++;
    signals.push(init.signal);
    if (signals.length === 7) entered.resolve();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => {
          outstanding--;
          reject(init.signal.reason);
        },
        { once: true },
      );
    });
  });
  const caller = new AbortController();
  const reason = new DOMException("Display reader left", "AbortError");
  const outcomes = [];
  const checks = Array.from({ length: 7 }, () =>
    host.running(caller.signal).catch((cause) => {
      outcomes.push(cause);
    }),
  );
  await entered.promise;
  caller.abort(reason);
  await setImmediate();
  try {
    assert.equal(
      outstanding,
      0,
      "ended readers must retain zero status fetches",
    );
    assert.ok(signals.every((signal) => signal.aborted));
    assert.equal(outcomes.length, 7);
    assert.ok(
      outcomes.every((cause) => cause === reason),
      "cancel is not a VM timeout",
    );
  } finally {
    t.mock.timers.tick(60_000);
    await Promise.all(checks);
  }
});

test("an expired VM destroy request is a typed timeout, not an offline observation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.ok(init.signal, "the host request must carry its deadline");
    t.mock.timers.tick(60_000);
    init.signal.throwIfAborted();
    throw new Error("an expired request must not execute");
  });
  await assert.rejects(host.destroy(), (cause) => {
    assert.equal(cause._tag, "OnBoxVmTimeoutError");
    assert.equal(cause.operation, "destroy");
    assert.ok(Number.isSafeInteger(cause.timeoutMs) && cause.timeoutMs > 0);
    return true;
  });
});

test("host refusal and network failure are not relabeled as timeouts", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () => new globalThis.Response("host unavailable", { status: 503 }),
  );
  await assert.rejects(host.state(), {
    name: "OnBoxVmUnavailableError",
  });
  const offline = new TypeError("fetch failed: connection refused");
  t.mock.method(globalThis, "fetch", async () => {
    throw offline;
  });
  await assert.rejects(host.destroy(), (cause) => {
    assert.equal(cause.name, "OnBoxVmUnreachableError");
    assert.equal(cause.operation, "destroy");
    assert.equal(cause.cause, offline);
    return true;
  });
});

test("a host refusal carries its typed code, and an untyped one carries none", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    globalThis.Response.json(
      { error: "scratch pool is low", code: "scratch_capacity" },
      { status: 503 },
    ),
  );
  await assert.rejects(host.state(), (cause) => {
    assert.equal(cause.name, "OnBoxVmUnavailableError");
    assert.equal(cause.hostCode, "scratch_capacity");
    return true;
  });
  t.mock.method(
    globalThis,
    "fetch",
    async () => new globalThis.Response("host unavailable", { status: 503 }),
  );
  await assert.rejects(host.state(), (cause) => cause.hostCode === null);
});

test("inventory uses the same deadline and preserves its host-wide signed GET", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://box.example/vms");
    assert.equal(init.method, "GET");
    assert.ok(init.signal);
    assert.ok(init.headers.has(seamHeader));
    return globalThis.Response.json([]);
  });
  assert.deepEqual(await host.inventory(), []);
});

test("the host's room comes with its inventory; a host that names none sets no number", async (t) => {
  const answer = (headers) =>
    t.mock.method(globalThis, "fetch", async () =>
      globalThis.Response.json([], { headers }),
    );
  answer({ "x-computer-vm-starts-left": "3" });
  assert.deepEqual(await host.room(), { vms: [], startsLeft: 3 });
  answer({
    "x-computer-vm-starts-left": "1",
    "x-computer-vm-memory-room-bytes": String(6 * 1024 ** 3),
  });
  assert.deepEqual(await host.room(), {
    vms: [],
    startsLeft: 1,
    memoryRoomBytes: 6 * 1024 ** 3,
  });
  answer({ "x-computer-vm-memory-room-bytes": "max" });
  assert.deepEqual(await host.room(), {
    vms: [],
    startsLeft: null,
    memoryRoomBytes: null,
  });
  answer({});
  assert.deepEqual(await host.room(), { vms: [], startsLeft: null });
});

test("the deadline covers successful and error response bodies, not only headers", async (t) => {
  const nativeFetch = globalThis.fetch;
  // Mocked once: a second mock of the same method would outlive this test.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (...args) => {
    const response = await nativeFetch(...args);
    t.mock.timers.tick(60_000);
    return response;
  });
  for (const status of [200, 503]) {
    const server = createServer((_request, response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.flushHeaders();
      // A real host can send headers and then stall its body indefinitely.
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
    const address = server.address();
    assert.ok(address);
    const local = new OnBoxVmContainerHost(
      { hostId: "hel1", origin: `http://127.0.0.1:${address.port}` },
      env,
      "a".repeat(64),
    );
    await assert.rejects(local.state(), (cause) => {
      assert.equal(cause._tag, "OnBoxVmTimeoutError");
      assert.equal(cause.operation, "status");
      return true;
    });
  }
});

test("a VM boots with vmd's sleep timer at its maximum and the Computer's size", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.headers.get("x-computer-vm-health"), "1");
    if (init.method === "GET")
      return globalThis.Response.json({
        running: true,
        runtimeId: "runtime-one",
        healthy: false,
        exit: null,
      });
    bodies.push(JSON.parse(new globalThis.TextDecoder().decode(init.body)));
    return globalThis.Response.json({ runtimeId: "runtime-one" });
  });
  let size = "large";
  const sized = new OnBoxVmContainerHost(
    { hostId: "hel1", origin: "https://box.example" },
    env,
    "a".repeat(64),
    () => size,
  );
  assert.deepEqual(await sized.start({}, false), { runtimeId: "runtime-one" });
  size = "small";
  assert.deepEqual(await sized.restart({}, false, "runtime-one"), {
    runtimeId: "runtime-one",
  });
  assert.deepEqual(bodies, [
    { env: {}, enableInternet: false, sleepAfterMs: 86_400_000, size: "large" },
    {
      env: {},
      enableInternet: false,
      sleepAfterMs: 86_400_000,
      size: "small",
      expectedRuntimeId: "runtime-one",
    },
  ]);
});

test("an SSH certificate is a signed POST for this VM, and a host refusal keeps its words", async (t) => {
  const calls = [];
  const certificate = {
    certificate: "ssh-ed25519-cert-v01@openssh.com AAAAcert",
    serial: "42",
    hostKey: "ssh-ed25519 AAAAhost",
  };
  // The host's line carries the VM id as its comment; the Hub drops it.
  let reply = globalThis.Response.json({
    ...certificate,
    hostKey: `${certificate.hostKey} ${"a".repeat(64)}`,
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({
      url,
      method: init.method,
      signed: new globalThis.Headers(init.headers).has(seamHeader),
      body: JSON.parse(new globalThis.TextDecoder().decode(init.body)),
    });
    return reply;
  });
  const input = {
    publicKey: "ssh-ed25519 AAAAuser",
    keyId: "user:u team:t computer:c login:l",
  };
  assert.deepEqual(await host.sshCertificate(input), certificate);
  assert.deepEqual(calls, [
    {
      url: `https://box.example/vms/${"a".repeat(64)}/ssh-certificate`,
      method: "POST",
      signed: true,
      body: input,
    },
  ]);
  reply = globalThis.Response.json(
    { error: "SSH certificates disabled: CA unreadable at /etc/x: missing" },
    { status: 503 },
  );
  await assert.rejects(host.sshCertificate(input), (cause) => {
    assert.equal(cause.status, 503);
    assert.match(cause.detail, /SSH certificates disabled/u);
    return true;
  });
});

test("a host built to read and stop VMs cannot boot one", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("a boot without a size must not reach the host");
  });
  await assert.rejects(host.start({}, false), /without a Computer size/);
});

function hostPair(hostId) {
  const pair = generateKeyPairSync("ed25519");
  return {
    secret: `${hostId}:${pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}`,
    publicKey: Buffer.from(
      pair.publicKey.export({ format: "jwk" }).x,
      "base64url",
    ).toString("base64"),
  };
}

test("one VM's guest filling its replay history never refuses another VM's ingress", async (t) => {
  t.mock.method(globalThis.console, "error", () => undefined);
  const hel1 = hostPair("hel1");
  const hel2 = hostPair("hel2");
  const ingressEnv = {
    COMPUTER_VM_HOSTS: JSON.stringify({
      hel1: { origin: "https://hel1.example", publicKey: hel1.publicKey },
      hel2: { origin: "https://hel2.example", publicKey: hel2.publicKey },
    }),
  };
  const signers = {
    hel1: await importSeamSigner(hel1.secret),
    hel2: await importSeamSigner(hel2.secret),
  };
  const reached = [];
  const computers = {
    idFromString: (id) => id,
    get: (id) => ({
      fetch: async (request) => {
        reached.push(`${id}:${new globalThis.URL(request.url).pathname}`);
        return new globalThis.Response("connected");
      },
    }),
  };
  const ingress = async (hostId, vmId, path, body) => {
    const url = `https://hub.example/__computer-vm/${vmId}${path}`;
    const method = body === undefined ? "GET" : "POST";
    const headers = new globalThis.Headers({
      [seamHeader]: await signSeamRequest(
        signers[hostId],
        "computer-vm-ingress",
        method,
        url,
        body === undefined
          ? unsignedPayload
          : await seamBodyDigest(Buffer.from(body)),
      ),
    });
    const response = await onBoxVmIngress(
      new globalThis.Request(url, { method, headers, body }),
      ingressEnv,
      computers,
    );
    return response.status;
  };
  const attacker = "a".repeat(64);
  const victim = "c".repeat(64);
  // The guest's own health loop exhausts the 10,000-nonce window of its VM.
  for (let index = 0; index < 10_000; index += 1)
    assert.equal(await ingress("hel1", attacker, "/health"), 200);
  assert.equal(
    await ingress("hel1", attacker, "/health"),
    404,
    "the flooding VM is refused inside its own partition",
  );
  // Its host can still have it saved, and say that it ended.
  assert.equal(await ingress("hel1", attacker, "/save-stop", "{}"), 200);
  assert.equal(await ingress("hel1", attacker, "/exited", "{}"), 200);
  assert.equal(await ingress("hel1", victim, "/ws"), 200);
  assert.equal(await ingress("hel2", victim, "/ws"), 200);
  assert.deepEqual(reached, [
    `${attacker}:/__vm/hel1/save-stop`,
    `${attacker}:/__vm/hel1/exited`,
    `${victim}:/__vm/hel1/ws`,
    `${victim}:/__vm/hel2/ws`,
  ]);
});

test("the signed host status preserves the scratch-pool stop code and named cause", async (t) => {
  const exit = {
    code: "scratch_pool_full",
    reason: "Scratch pool full: Computer alpha used 15032385536 bytes",
    exitedAt: 1000,
  };
  t.mock.method(globalThis, "fetch", async () =>
    globalThis.Response.json({ running: false, runtimeId: null, exit }),
  );
  assert.deepEqual(await host.exitInfo(), exit);
  assert.deepEqual(await host.status(), {
    running: false,
    exit,
    healthy: false,
    runtimeId: null,
  });
});

test("a VM restart refuses a different generation before sending a mutation", async (t) => {
  const methods = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    methods.push(init.method);
    return globalThis.Response.json({
      running: true,
      runtimeId: "new",
      healthy: false,
      exit: null,
    });
  });
  const sized = new OnBoxVmContainerHost(
    { hostId: "hel1", origin: "https://box.example" },
    env,
    "a".repeat(64),
    () => "small",
  );
  await assert.rejects(sized.restart({}, false, "old"), /changed/);
  assert.deepEqual(methods, ["GET"]);
});

test("a worker can connect to an old supervisor but cannot discard there", async (t) => {
  let status = 404;
  let checkpointChecks = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init.method === "GET") {
      assert.equal(init.headers.get("x-computer-vm-health"), "1");
      return globalThis.Response.json({
        running: true,
        exit: null,
        runtimeId: "first",
      });
    }
    return new globalThis.Response(null, { status });
  });
  await host.markHealthy("first");
  assert.equal(
    await host.discardForRestart("first", () => {
      checkpointChecks++;
    }),
    false,
  );
  assert.equal((await host.status()).healthy, true);
  status = 503;
  await assert.rejects(host.markHealthy("first"), { status });
  await assert.rejects(
    host.discardForRestart("first", () => {
      checkpointChecks++;
    }),
    { status },
  );
  assert.equal(checkpointChecks, 2);
});

test("a health-aware supervisor refusing the signed health update blocks connect", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(init.method);
    if (init.method === "POST") {
      assert.ok(url.endsWith("/healthy"));
      return new globalThis.Response(null, { status: 404 });
    }
    assert.equal(init.headers.get("x-computer-vm-health"), "1");
    return globalThis.Response.json({
      running: true,
      runtimeId: "first",
      healthy: false,
      exit: null,
    });
  });
  await assert.rejects(host.markHealthy("first"), {
    name: "OnBoxVmUnavailableError",
    operation: "healthy",
    status: 404,
  });
  assert.deepEqual(calls, ["POST", "GET"]);
});

test("Restart rechecks its file checkpoint after signing and before sending discard", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    return globalThis.Response.json({ ok: true });
  });
  await assert.rejects(
    host.discardForRestart("first", () => {
      throw new Error("file checkpoint connection closed");
    }),
    /checkpoint connection closed/,
  );
  assert.deepEqual(requests, []);
});

test("starting an exited VM preserves its named recovery cause and never asks to discard its disk", async (t) => {
  const requests = [];
  const exit = { reason: "VMM exited", exitedAt: 1234 };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([new URL(url).pathname, init.method]);
    return globalThis.Response.json(
      init.method === "GET"
        ? { running: false, runtimeId: null, exit }
        : { runtimeId: "replacement" },
    );
  });
  const sized = new OnBoxVmContainerHost(
    { hostId: "hel1", origin: "https://box.example" },
    env,
    "a".repeat(64),
    () => "small",
  );
  assert.deepEqual(await sized.start({}, false), {
    runtimeId: "replacement",
    recoveredFrom: exit,
  });
  assert.deepEqual(requests, [
    [`/vms/${"a".repeat(64)}`, "GET"],
    [`/vms/${"a".repeat(64)}/start`, "POST"],
  ]);
});

test("a never-healthy owner Restart uses the host's cold-discard fence and never falls back", async (t) => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    paths.push(new URL(url).pathname);
    return new globalThis.Response(null, { status: 404 });
  });
  await assert.rejects(
    host.discardForRestart("first", () => undefined, true),
    (cause) => {
      assert.equal(cause.code, "computer_unresponsive");
      assert.match(cause.message, /host needs an update/u);
      return true;
    },
  );
  assert.deepEqual(paths, [`/vms/${"a".repeat(64)}/discard-cold`]);
});

test("restore acknowledgment is negotiated with the host and sent once for the exact runtime", async (t) => {
  const calls = [];
  const headers = { "x-computer-vm-memory-room-bytes": "2" };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({
      url,
      body: JSON.parse(
        init.body === undefined
          ? "null"
          : Buffer.from(init.body).toString() || "null",
      ),
    });
    return new globalThis.Response(
      JSON.stringify(
        url.endsWith("/healthy")
          ? { ok: true }
          : {
              running: true,
              healthy: true,
              runtimeId: "boot.7",
              exit: null,
            },
      ),
      { headers },
    );
  });
  const current = new OnBoxVmContainerHost(
    { hostId: "hel1", origin: "https://box.example" },
    env,
    "a".repeat(64),
  );
  await current.markRestored("boot.7");
  await current.markRestored("boot.7");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { runtimeId: "boot.7", restored: true });
});

test("new Hub with an old host never sends the new restore field", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return new globalThis.Response(
      JSON.stringify({
        running: true,
        healthy: true,
        runtimeId: "boot.7",
        exit: null,
      }),
    );
  });
  const old = new OnBoxVmContainerHost(
    { hostId: "hel1", origin: "https://box.example" },
    env,
    "a".repeat(64),
  );
  await old.markRestored("boot.7");
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].endsWith("/healthy"));
});

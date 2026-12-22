import { RuntimeRecovery } from "../dist/runtime-recovery.js";
/* global Response, TransformStream */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  checkComputerGrant,
  createFleetInventory,
} from "../dist/fleet/index.js";
import { DatabaseSync } from "node:sqlite";
import { fromNodeSqlite } from "@fungi.computer/watchdog/node-sqlite";
import { computerInternetAccess } from "../dist/internet-access.js";
import {
  computerCreateEnvironmentSchema,
  createComputerEnvironment,
} from "../dist/create-environment.js";

test("creation accepts only bounded values or named Vault references, never a secret value", () => {
  const parse = (input) =>
    computerCreateEnvironmentSchema.safeParse(input).success;
  assert.equal(
    parse({
      env: {
        TOKEN: { secret: true, connectionId: "secret_one" },
        MODE: { secret: false, value: "test" },
      },
    }),
    true,
  );
  assert.equal(
    parse({ env: { TOKEN: { secret: true, value: "raw-canary" } } }),
    false,
  );
  assert.equal(
    parse({
      env: {
        TOKEN: {
          secret: true,
          connectionId: "secret_one",
          value: "raw-canary",
        },
      },
    }),
    false,
  );
  assert.equal(parse({ env: { MODE: { secret: false, value: "\0" } } }), false);
  assert.equal(
    parse({
      env: Object.fromEntries(
        Array.from({ length: 101 }, (_, i) => [
          `V${i}`,
          { secret: false, value: "x" },
        ]),
      ),
    }),
    false,
  );
  assert.equal(
    parse({ env: { VALUE: { secret: false, value: "é".repeat(32_768) } } }),
    false,
  );
  assert.equal(
    parse({
      files: [
        { path: "/workspace/a", content: "a" },
        { path: "/workspace/a", content: "b" },
      ],
    }),
    false,
  );
  assert.equal(
    parse({ files: [{ path: "/workspace/../a", content: "a" }] }),
    false,
  );
  assert.equal(
    parse({ files: [{ path: "/workspace/a", content: "x".repeat(131_073) }] }),
    false,
  );
});

test("initial file bytes use a maintained base64 decoder and decoded size bounds", () => {
  const parse = (content) =>
    computerCreateEnvironmentSchema.safeParse({
      files: [{ path: "/workspace/binary", encoding: "base64", content }],
    }).success;
  assert.equal(parse(Buffer.from([0, 255, 128]).toString("base64")), true);
  assert.equal(parse("invalid base64"), false);
  assert.equal(parse(Buffer.alloc(131_073).toString("base64")), false);
});

test("initial files must live in the subtree mounted into the guest", () => {
  assert.equal(
    computerCreateEnvironmentSchema.safeParse({
      files: [
        { path: "/workspace/a", content: "a" },
        { path: "/workspace/a/b", content: "b" },
      ],
    }).success,
    false,
  );
  for (const path of ["/tmp/config", "/workspace-other/config", "/workspace"]) {
    assert.equal(
      computerCreateEnvironmentSchema.safeParse({
        files: [{ path, content: "config" }],
      }).success,
      false,
    );
  }
});

test("an oversized initial file list refuses before checking path overlaps", () => {
  const result = computerCreateEnvironmentSchema.safeParse({
    files: Array.from({ length: 101 }, () => ({
      path: "/workspace/repeated",
      content: "",
    })),
  });
  assert.equal(result.success, false);
  assert.deepEqual(
    result.error.issues.map(({ code }) => code),
    ["too_big"],
  );
});

test("a creation replay binds env, files and setup and ignores environment map order", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const inventory = createFleetInventory(fromNodeSqlite(db));
    inventory.ensure();
    const actor = { kind: "user", id: "owner" };
    const request = {
      requestId: "create-one",
      env: {
        A: { secret: false, value: "a" },
        B: { secret: true, connectionId: "secret_b" },
      },
      files: [{ path: "/workspace/a", content: "a" }],
      setupScript: "echo init",
    };
    const first = inventory.create(actor, request);
    assert.deepEqual(
      inventory.create(actor, {
        ...request,
        env: { B: request.env.B, A: request.env.A },
      }),
      first,
    );
    for (const change of [
      { env: {} },
      { files: [] },
      { setupScript: "echo changed" },
    ])
      assert.throws(
        () => inventory.create(actor, { ...request, ...change }),
        /request_conflict/,
      );
    assert.equal(inventory.count(), 1);
  } finally {
    db.close();
  }
});

test("creation setup and initial files survive reconstruction without rerunning setup", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const sql = fromNodeSqlite(db).sql;
    const input = computerCreateEnvironmentSchema.parse({
      env: {
        TOKEN: { secret: true, connectionId: "secret_one" },
        MODE: { secret: false, value: "test" },
      },
      setupScript: "do-setup",
    });
    const state = createComputerEnvironment(sql);
    state.install(input);
    assert.deepEqual(state.plain(), { MODE: "test" });
    state.finishFiles();
    let runs = 0;
    const execute = async (script, accept) => {
      assert.equal(script, "do-setup");
      accept();
      runs++;
      return { status: "ready" };
    };
    assert.deepEqual(await state.setup(execute), { status: "ready" });
    const reconstructed = createComputerEnvironment(sql);
    reconstructed.install(input);
    assert.equal(reconstructed.filesWritten(), true);
    assert.deepEqual(await reconstructed.setup(execute), { status: "ready" });
    assert.equal(runs, 1);
    assert.throws(
      () => reconstructed.install({ ...input, setupScript: "different" }),
      /conflicts/,
    );
  } finally {
    db.close();
  }
});

test("setup remains retryable when backend admission refuses before accepting it", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const state = createComputerEnvironment(fromNodeSqlite(db).sql);
    state.install(
      computerCreateEnvironmentSchema.parse({
        setupScript: "create-side-effect",
      }),
    );
    await assert.rejects(
      state.setup(async () => {
        throw new Error("No hosted backend is available");
      }),
      /No hosted backend/,
    );
    assert.deepEqual(
      await state.setup(async (_script, accept) => {
        accept();
        return { status: "ready" };
      }),
      { status: "ready" },
    );
  } finally {
    db.close();
  }
});

test("an interrupted or failed setup never becomes permission to repeat its side effects", async () => {
  for (const interrupted of [false, true]) {
    const db = new DatabaseSync(":memory:");
    try {
      const state = createComputerEnvironment(fromNodeSqlite(db).sql);
      state.install(
        computerCreateEnvironmentSchema.parse({
          setupScript: "create-side-effect",
        }),
      );
      let runs = 0;
      const execute = async (_script, accept) => {
        accept();
        runs++;
        if (interrupted) throw new Error("lost process");
        return {
          status: "failed",
          reason: "Computer setup failed with exit code 7.",
        };
      };
      if (interrupted)
        await assert.rejects(state.setup(execute), /lost process/);
      else assert.equal((await state.setup(execute)).status, "failed");
      const result = await createComputerEnvironment(
        fromNodeSqlite(db).sql,
      ).setup(execute);
      assert.equal(result.status, interrupted ? "unknown" : "failed");
      assert.equal(runs, 1);
    } finally {
      db.close();
    }
  }
});

test("a Computer's Internet access defaults on and persists off independently of other Computers", () => {
  const first = new DatabaseSync(":memory:");
  const second = new DatabaseSync(":memory:");
  try {
    const firstSql = fromNodeSqlite(first).sql;
    const secondSql = fromNodeSqlite(second).sql;
    assert.equal(computerInternetAccess(firstSql), true);
    assert.equal(computerInternetAccess(secondSql), true);
    assert.equal(computerInternetAccess(firstSql, false), false);
    // A new storage adapter observes the persisted value, not process state.
    assert.equal(computerInternetAccess(fromNodeSqlite(first).sql), false);
    assert.equal(computerInternetAccess(secondSql), true);
    assert.equal(computerInternetAccess(firstSql, true), true);
  } finally {
    first.close();
    second.close();
  }
});

test("usage facts keep their Computer and provenance through delivery acknowledgment", async () => {
  const { ComputerRuntimeUsage } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const usage = new ComputerRuntimeUsage(
      fromNodeSqlite(database).sql,
      60_000,
    );
    usage.started({
      runtimeId: "runtime-one",
      backing: { kind: "platform-container" },
      size: "default",
      startedAt: 1_000,
    });
    usage.observe("runtime-one", { running: false, at: 2_000 });
    const facts = usage.pendingFacts("computer-one", { actor: "computer-one" });
    assert.deepEqual(facts, [
      {
        kind: "interval",
        computerId: "computer-one",
        provenance: { actor: "computer-one" },
        runtimeId: "runtime-one",
        backing: { kind: "platform-container" },
        size: "default",
        startedAt: 1_000,
        observedAt: 2_000,
        ended: true,
      },
    ]);
    assert.deepEqual(
      usage.pendingFacts("computer-one", { actor: "computer-one" }),
      facts,
    );
    usage.acknowledge(facts);
    assert.deepEqual(
      usage.pendingFacts("computer-one", { actor: "computer-one" }),
      [],
    );
  } finally {
    database.close();
  }
});

test("a host grant admits only its Computer, action and lifetime", () => {
  const grant = {
    computerId: "computer-one",
    actions: new Set(["exec", "files.read"]),
    expiresAt: 2_000,
    provenance: { actor: "owner-one", via: "invocation-one" },
  };
  const request = { computerId: "computer-one", action: "exec", now: 1_000 };
  assert.deepEqual(checkComputerGrant(grant, request), { kind: "admitted" });
  assert.deepEqual(
    checkComputerGrant(grant, { ...request, computerId: "computer-two" }),
    { kind: "Refused", reason: "computer" },
  );
  assert.deepEqual(
    checkComputerGrant(grant, { ...request, action: "files.write" }),
    { kind: "Refused", reason: "action" },
  );
  assert.deepEqual(checkComputerGrant(grant, { ...request, now: 2_000 }), {
    kind: "Refused",
    reason: "expired",
  });
});

test("backing is recorded at creation and survives an owner reconstruction", async () => {
  const { createFleetBacking } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const owner = fromNodeSqlite(database);
    const backing = createFleetBacking(owner);
    backing.ensure();
    const configured = [{ kind: "platform-container" }];
    assert.deepEqual(backing.computerCreated("one", configured), {
      computerId: "one",
      revision: 0,
      backends: [{ kind: "platform-container" }],
    });
    // A later configuration value cannot rewrite an already-created Computer.
    configured.splice(0, 1, { kind: "on-box-vm", hostId: "host-one" });
    backing.computerCreated("one", configured);
    backing.computerCreated("two", configured);
    const resumed = createFleetBacking(owner);
    assert.deepEqual(resumed.resolve("one"), [{ kind: "platform-container" }]);
    assert.deepEqual(resumed.resolve("two"), [
      { kind: "on-box-vm", hostId: "host-one" },
    ]);
  } finally {
    database.close();
  }
});

test("grant authority has no paid-usage budget or command timeout", async () => {
  const { computerGrantSchema } = await import("../dist/fleet/index.js");
  const grant = {
    computerId: "computer-one",
    actions: new Set(["exec"]),
    expiresAt: 30_000,
    provenance: { actor: "owner-one" },
  };
  assert.equal(computerGrantSchema.safeParse(grant).success, true);
  assert.equal(
    computerGrantSchema.safeParse({
      ...grant,
      budget: { maximumTimeMs: 5_000 },
    }).success,
    false,
  );
  assert.equal(
    computerGrantSchema.safeParse({ ...grant, timeoutMs: 5_000 }).success,
    false,
  );
  assert.deepEqual(
    checkComputerGrant(grant, {
      computerId: "computer-one",
      action: "exec",
      now: 1_000,
    }),
    { kind: "admitted" },
  );
});

test("explicit backing changes return whole revisions without a host callback", async () => {
  const { createFleetBacking } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const backing = createFleetBacking(fromNodeSqlite(database));
    backing.ensure();
    backing.computerCreated("one", [{ kind: "platform-container" }]);
    backing.computerCreated("two", []);
    const config = {
      offered: new Set(["platform-container", "on-box-vm"]),
      computerIds: ["one", "two"],
    };
    const vm = { kind: "on-box-vm", hostId: "host-one" };
    assert.deepEqual(backing.change("owner", { backings: [vm] }, config), {
      revision: 1,
      projections: [
        { computerId: "one", revision: 1, backends: [vm] },
        { computerId: "two", revision: 1, backends: [vm] },
      ],
    });
    backing.change("owner", { computerId: "one", backings: [] }, config);
    assert.deepEqual(backing.resolve("one"), []);
    backing.change("owner", { computerId: "one", backings: null }, config);
    assert.deepEqual(backing.resolve("one"), [vm]);
    assert.throws(
      () =>
        backing.change(
          "owner",
          { backings: [{ kind: "platform-container" }] },
          {
            ...config,
            offered: new Set(["on-box-vm"]),
          },
        ),
      { code: "not_enabled" },
    );
    assert.deepEqual(backing.resolve("two"), [vm]);
  } finally {
    database.close();
  }
});

test("local attachment replay, ownership and cancellation survive reconstruction", async () => {
  const { createFleetBacking } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const owner = fromNodeSqlite(database);
    const backing = createFleetBacking(owner);
    backing.ensure();
    backing.computerCreated("one", []);
    const input = {
      computerId: "one",
      requestId: "attach-one",
      publicKey: Buffer.alloc(32, 7).toString("base64"),
      hostLabel: "Laptop",
      folderLabel: "Project",
    };
    const attached = backing.attachLocal("owner", input);
    assert.equal(attached.projections.length, 1);
    assert.equal(attached.projections[0].revision, 1);
    assert.equal(attached.projections[0].backends[0].hostLabel, "Laptop");
    const resumed = createFleetBacking(owner);
    assert.deepEqual(resumed.attachLocal("owner", input), {
      backendId: attached.backendId,
      projections: [],
    });
    assert.throws(
      () =>
        resumed.attachLocal("owner", { ...input, folderLabel: "Elsewhere" }),
      { code: "request_conflict" },
    );
    assert.throws(
      () =>
        resumed.detachLocal("someone-else", {
          computerId: "one",
          backendId: attached.backendId,
        }),
      { code: "not_owner" },
    );
    assert.deepEqual(
      resumed.detachLocal("owner", {
        computerId: "one",
        requestId: "attach-one",
      }),
      {
        detached: true,
        projections: [{ computerId: "one", revision: 2, backends: [] }],
      },
    );
    assert.throws(() => backing.attachLocal("owner", input), {
      code: "request_conflict",
    });
  } finally {
    database.close();
  }
});

test("usage facts retain provenance and runtime interval identity for host settlement", async () => {
  const { computerFactSchema } = await import("../dist/fleet/index.js");
  const fact = {
    kind: "interval",
    computerId: "one",
    provenance: { actor: "owner", via: "invocation-one" },
    runtimeId: "runtime-one",
    backing: { kind: "platform-container" },
    size: "default",
    startedAt: 1_000,
    observedAt: 2_000,
    ended: false,
  };
  assert.deepEqual(
    computerFactSchema.parse(JSON.parse(JSON.stringify(fact))),
    fact,
  );
  const unattributed = globalThis.structuredClone(fact);
  delete unattributed.provenance;
  assert.equal(computerFactSchema.safeParse(unattributed).success, false);
});

test("a host withdrawal removes only that actor's machines across the fleet", async () => {
  const { createFleetBacking } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const backing = createFleetBacking(fromNodeSqlite(database));
    backing.ensure();
    for (const computerId of ["one", "two"]) {
      backing.computerCreated(computerId, []);
      backing.attachLocal("departed", {
        computerId,
        requestId: computerId,
        publicKey: Buffer.alloc(32, 7).toString("base64"),
        hostLabel: "Laptop",
        folderLabel: "Project",
      });
    }
    const retained = backing.attachLocal("retained", {
      computerId: "one",
      requestId: "retained",
      publicKey: Buffer.alloc(32, 8).toString("base64"),
      hostLabel: "Other",
      folderLabel: "Project",
    });
    const result = backing.detachActorLocal("departed");
    assert.equal(result.detached, 2);
    assert.deepEqual(
      result.projections.map(({ computerId, revision }) => ({
        computerId,
        revision,
      })),
      [
        { computerId: "one", revision: 4 },
        { computerId: "two", revision: 4 },
      ],
    );
    assert.deepEqual(
      [...backing.localOwners("one")],
      [[retained.backendId, "retained"]],
    );
    assert.deepEqual(backing.resolve("two"), []);
    assert.deepEqual(backing.detachActorLocal("departed"), {
      detached: 0,
      projections: [],
    });
  } finally {
    database.close();
  }
});

test("fleet inventory preserves create identity and exposes replay before host admission", async () => {
  const { createFleetInventory } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const owner = fromNodeSqlite(database);
    const inventory = createFleetInventory(owner);
    inventory.ensure();
    const actor = { kind: "owner", id: "one" };
    const request = { name: "Cedar", requestId: "create-one" };
    assert.equal(inventory.replay(actor, request), null);
    const created = inventory.create(actor, request);
    const reopened = createFleetInventory(owner);
    assert.deepEqual(reopened.replay(actor, request), created);
    assert.equal(reopened.count(), 1);
    assert.deepEqual(reopened.list({}), {
      computers: [created],
      nextOffset: null,
    });
    assert.throws(
      () => reopened.replay({ kind: "owner", id: "two" }, request),
      {
        code: "request_conflict",
      },
    );
    assert.throws(() => reopened.replay(actor, { ...request, name: "Birch" }), {
      code: "request_conflict",
    });
  } finally {
    database.close();
  }
});

test("fleet inventory retires a Computer once, freeing its name and refusing its replay", async () => {
  const { createFleetInventory } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const inventory = createFleetInventory(fromNodeSqlite(database));
    inventory.ensure();
    const actor = { kind: "user", id: "one" };
    const request = { name: "Cedar", requestId: "create-one" };
    const created = inventory.create(actor, request);
    assert.deepEqual(inventory.creator(created.computerId), actor);
    assert.equal(inventory.retire(created.computerId), "retired");
    assert.equal(inventory.retire(created.computerId), "already_retired");
    assert.equal(inventory.retire("computer_unknown"), null);
    assert.equal(inventory.read(created.computerId), null);
    assert.equal(inventory.creator(created.computerId), null);
    assert.deepEqual(inventory.ids(), []);
    assert.throws(() => inventory.replay(actor, request), {
      code: "request_conflict",
    });
    const renamed = inventory.create(actor, {
      name: "Cedar",
      requestId: "create-two",
    });
    assert.equal(renamed.name, "Cedar");
    assert.notEqual(renamed.computerId, created.computerId);
  } finally {
    database.close();
  }
});

test("fleet slots retain idempotent reservation and report unavailable storage as data", async () => {
  const { createFleetSlots } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const slots = createFleetSlots(fromNodeSqlite(database), {
      limit: 2,
      retryAfterSeconds: 30,
    });
    database.exec(
      "CREATE TABLE hub_team_running_computers(computer_id TEXT PRIMARY KEY) STRICT; INSERT INTO hub_team_running_computers VALUES ('retained')",
    );
    slots.ensure();
    assert.equal(slots.count(), 1);
    slots.release("retained", "retained");
    const first = slots.reserve("one", "original");
    const next = slots.reserve("one", "replacement");
    assert.equal(first.kind, "reserved");
    assert.equal(next.kind, "reserved");
    assert.equal(first.token, "original");
    assert.equal(next.token, "replacement");
    assert.deepEqual(slots.reserve("one", "replacement"), next);
    assert.equal(next.runningComputers, 1);
    const second = slots.reserve("two", "slot-two");
    assert.equal(second.kind, "reserved");
    assert.equal(second.runningComputers, 2);
    slots.release("one", first.token);
    slots.release("two", next.token);
    assert.deepEqual(slots.reserve("three", "slot-three"), {
      kind: "capacity",
      runningComputers: 2,
      limit: 2,
      retryAfterSeconds: 30,
    });
    slots.release("one", next.token);
    slots.release("one", next.token);
    const third = slots.reserve("three", "slot-three");
    assert.equal(third.kind, "reserved");
    assert.equal(third.runningComputers, 2);
    database.close();
    const failed = slots.reserve("four", "slot-four");
    assert.equal(failed.kind, "unavailable");
    assert.ok(failed.cause instanceof Error);
  } finally {
    if (database.isOpen) database.close();
  }
});

test("ambiguous slot cleanup survives reopening and cannot clear a later attempt", async () => {
  const { ComputerRuntimeUsage } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const open = () =>
      new ComputerRuntimeUsage(fromNodeSqlite(database).sql, 60_000);
    const usage = open();
    usage.recordAmbiguousReservation(null, "initial");
    usage.recordAmbiguousReservation(open().slotToken(), "retry");
    const initial = open().releaseTokens("retry");
    assert.deepEqual(initial, ["initial", "retry"]);
    usage.acknowledgeRelease(initial);
    assert.deepEqual(open().releaseTokens("initial"), ["initial"]);
    usage.recordReservation("held");
    usage.recordAmbiguousReservation("held", "first");
    const releasing = open().releaseTokens("first");
    assert.deepEqual(releasing, ["held", "first"]);
    usage.recordAmbiguousReservation("held", "second");
    assert.deepEqual(open().releaseTokens("held"), ["held", "first", "second"]);
    usage.acknowledgeRelease(releasing);
    assert.deepEqual(open().releaseTokens("held"), ["held", "second"]);
    assert.deepEqual(open().releaseTokens("stale"), ["stale"]);
    usage.recordReservation("replacement");
    assert.deepEqual(open().releaseTokens("held"), ["held"]);
    assert.deepEqual(open().releaseTokens("replacement"), ["replacement"]);
  } finally {
    database.close();
  }
});

test("fleet lifecycle checks its grant before native execution and returns release facts", async () => {
  const { FleetLifecycle, FleetGrantRefused } =
    await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const fleet = new FleetLifecycle({
      storage: fromNodeSqlite(database),
      computerId: "one",
      backend: { state: { container: { running: false } } },
    });
    const backing = { kind: "platform-container" };
    const grant = {
      computerId: "one",
      actions: new Set(["start"]),
      expiresAt: Date.now() + 60_000,
      provenance: { actor: "owner" },
    };
    let executed = 0;
    const run = async () => {
      executed++;
      return "native result";
    };
    await assert.rejects(
      fleet.run({ ...grant, computerId: "two" }, backing, run),
      FleetGrantRefused,
    );
    await assert.rejects(
      fleet.run({ ...grant, actions: new Set() }, backing, run),
      FleetGrantRefused,
    );
    assert.equal(executed, 0);
    fleet.usage.recordReservation("first");
    const result = fleet.run(grant, backing, run);
    fleet.usage.recordReservation("second");
    assert.equal(await result, "native result");
    assert.equal(executed, 1);
    assert.deepEqual(fleet.takeFacts(), [
      { kind: "reservation.release", token: "first" },
    ]);
    assert.deepEqual(fleet.takeFacts(), []);
  } finally {
    database.close();
  }
});

test("an empty runtime roster does not hide an in-flight hosted operation", async () => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let running;
  try {
    const fleet = new FleetLifecycle({
      storage: fromNodeSqlite(database),
      computerId: "pending",
      backend: { state: { container: { running: false } } },
    });
    assert.equal(fleet.hasPendingOperations, false);
    running = fleet.run(
      {
        computerId: "pending",
        actions: new Set(["start"]),
        expiresAt: Date.now() + 60_000,
        provenance: { actor: "owner" },
      },
      { kind: "platform-container" },
      async () => {
        entered.resolve();
        await finish.promise;
      },
    );
    await entered.promise;
    assert.deepEqual(await fleet.stopAll("retirement"), []);
    assert.equal(fleet.hasPendingOperations, true);
    finish.resolve();
    await running;
    assert.equal(fleet.hasPendingOperations, false);
  } finally {
    finish.resolve();
    await running;
    database.close();
  }
});

test("a recycling restart stays pending across stop readback until its late boot is stopped", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  const database = new DatabaseSync(":memory:");
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const watches = [];
  let recycling;
  let current = { running: true, runtimeId: "old", exit: null };
  const backing = { kind: "on-box-vm", hostId: "host-one" };
  try {
    const fleet = new FleetLifecycle({
      storage: {
        ...fromNodeSqlite(database),
        getAlarm: async () => null,
        deleteAlarm: async () => undefined,
        transaction: async (body) => body(),
        setAlarm: async () => undefined,
      },
      alarm: { waitUntil: (work) => watches.push(work) },
      computerId: "recycling",
      backend: {
        state: { id: { toString: () => "recycling" } },
        onBoxVmHost: () => ({
          inventory: async () => [
            {
              id: "recycling",
              running: true,
              runtimeId: "old",
              lastActive: 1_000,
            },
          ],
          state: async () => current,
          destroy: async () => {
            current = { running: false, runtimeId: null, exit: null };
          },
        }),
        containerRunning: async () => current.running,
        syncRecycledWorkspace: async () => undefined,
        hostedContainerHost: () => ({
          restart: async () => {
            entered.resolve();
            await finish.promise;
            current = { running: true, runtimeId: "replacement", exit: null };
            return { runtimeId: "replacement" };
          },
        }),
      },
    });
    fleet.containerRuntimeStarted({
      runtimeId: "old",
      backing,
      size: "default",
      startedAt: now,
    });
    await Promise.all(watches);
    now += 24 * 60 * 60_000;
    recycling = fleet.recycle({
      computerId: "recycling",
      actions: new Set(["start"]),
      expiresAt: now + 60_000,
      provenance: { actor: "owner" },
    });
    await entered.promise;
    assert.deepEqual(await fleet.stopAll("retirement"), []);
    assert.equal(fleet.hasPendingOperations, true);
    finish.resolve();
    await recycling;
    assert.equal(fleet.hasPendingOperations, false);
    assert.deepEqual(await fleet.stopAll("retirement retry"), []);
    assert.equal(current.running, false);
  } finally {
    finish.resolve();
    await recycling;
    await Promise.all(watches);
    database.close();
  }
});

test("multiple Computers start through the same fleet owner without crossing backend identities", async () => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  for (const computerId of ["A", "B"]) {
    const database = new DatabaseSync(":memory:");
    try {
      const calls = [];
      const backing = { kind: "platform-container" };
      const fleet = new FleetLifecycle({
        storage: fromNodeSqlite(database),
        computerId,
        backend: {
          requireHostedRoute: () => ({ backing, id: computerId }),
          workspace: () => ({
            push: async (id) => {
              calls.push(id);
              return 0;
            },
          }),
          containerRunning: async () => true,
        },
      });
      const admitted = async (selected, run) => {
        assert.deepEqual(selected, backing);
        return run();
      };
      assert.deepEqual(await fleet.startHostedComputer(admitted), {
        state: "running",
      });
      assert.deepEqual(calls, [computerId]);
      await assert.rejects(
        fleet.startHostedComputer(async () => {
          throw new Error("unfunded");
        }),
        /unfunded/,
      );
      assert.deepEqual(calls, [computerId]);
    } finally {
      database.close();
    }
  }
});

test("fleet creation commits inventory and backing together and returns projections once", async () => {
  const { createFleetComputers } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const fleet = createFleetComputers(fromNodeSqlite(database), {
      limit: 2,
      retryAfterSeconds: 30,
    });
    fleet.ensure();
    const actor = { kind: "owner", id: "one" };
    const request = { name: "Cedar", requestId: "create-one" };
    const created = fleet.create(actor, request, [
      { kind: "platform-container" },
    ]);
    assert.deepEqual(created.projections, [
      {
        computerId: created.computer.computerId,
        revision: 0,
        backends: [{ kind: "platform-container" }],
      },
    ]);
    assert.deepEqual(fleet.readBacking(created.computer.computerId), [
      { kind: "platform-container" },
    ]);
    assert.deepEqual(fleet.create(actor, request, []), {
      computer: created.computer,
      projections: [],
    });
    assert.throws(() =>
      fleet.create(actor, { requestId: "invalid", name: "Birch" }, [
        { kind: "unknown" },
      ]),
    );
    assert.equal(fleet.count(), 1);
  } finally {
    database.close();
  }
});

const minute = 60_000;
const { computerContainerSleepAfterMs: sleepWindow } =
  await import("../dist/container-policy.js");
// Idle checkpoints before the window passes, a minute apart.
const quietSteps = sleepWindow / minute - 1;
const hostGrant = (computerId) => ({
  computerId,
  actions: new Set(["start"]),
  expiresAt: Number.MAX_SAFE_INTEGER,
  provenance: { actor: "owner" },
});

/** One Computer on a fake clock; `vm` selects the on-box VM backing. */
function idleFleet(
  t,
  FleetLifecycle,
  {
    vm,
    beforeStop = () => Promise.resolve(),
    backend = {},
    destroyKeepsRunning = false,
  },
) {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const database = new DatabaseSync(":memory:");
  const backing = vm
    ? { kind: "on-box-vm", hostId: "host-one" }
    : { kind: "platform-container" };
  const runtime = {
    running: true,
    runtimeId: "runtime-one",
    exit: null,
  };
  const destroyed = [];
  const slept = [];
  const saved = [];
  const stop = async (reason) => {
    await beforeStop();
    destroyed.push(reason);
    runtime.running = destroyKeepsRunning;
    runtime.exit = { reason, exitedAt: clock.now };
  };
  const fleet = new FleetLifecycle({
    storage: {
      ...fromNodeSqlite(database),
      getAlarm: async () => null,
      deleteAlarm: async () => undefined,
      transaction: async (body) => body(),
      setAlarm: async () => undefined,
    },
    alarm: { waitUntil: () => undefined },
    computerId: "sleeper",
    backend: {
      containerRunning: async () => runtime.running,
      // Every stop saves the files first; a test that cares overrides this.
      syncRecycledWorkspace: async (stopping) => {
        saved.push(stopping);
      },
      ...backend,
      endedByIdleSleep: (backendId) => slept.push(backendId),
      hasRunningProcesses: () => false,
      state: {
        id: { toString: () => "sleeper" },
        container: {
          get running() {
            return runtime.running;
          },
          destroy: async (error) => stop(error.message),
        },
      },
      onBoxVmHost: () => ({
        state: async () => ({ ...runtime }),
        // The host saw no traffic to this VM.
        inventory: async () => [],
        destroy: async () => {
          await stop("destroyed");
          return { ok: true };
        },
        // vmd's `discard`: it ends only the runtime it was asked for.
        discardForRestart: async (runtimeId, beforeDiscard) => {
          beforeDiscard();
          if (!runtime.running || runtime.runtimeId !== runtimeId) return false;
          await stop("owner restart");
          return true;
        },
      }),
    },
  });
  fleet.containerRuntimeStarted({
    runtimeId: "runtime-one",
    backing,
    size: "default",
    startedAt: clock.now,
  });
  const interval = () =>
    fleet.usage.pending().find((row) => row.runtimeId === "runtime-one");
  return {
    clock,
    database,
    backing,
    runtime,
    destroyed,
    slept,
    fleet,
    interval,
  };
}

for (const vm of [false, true]) {
  const name = vm ? "an on-box VM" : "a platform container";
  test(`a command arriving while ${name} sleeps waits for shutdown and the ended interval`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const stopping = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    const { clock, database, backing, runtime, fleet, interval } = idleFleet(
      t,
      FleetLifecycle,
      {
        vm,
        beforeStop: async () => {
          stopping.resolve();
          await stopped.promise;
        },
      },
    );
    let observation;
    let command;
    let entered = false;
    try {
      const lastActivity = clock.now;
      clock.now += sleepWindow;
      observation = fleet.observe();
      await stopping.promise;
      command = fleet.run(hostGrant("sleeper"), backing, async () => {
        entered = true;
        assert.equal(runtime.running, false);
        assert.equal(interval().ended, true);
        // The ordinary Workspace callback can now boot a replacement runtime.
        runtime.running = true;
        runtime.runtimeId = "runtime-two";
        fleet.containerRuntimeStarted({
          runtimeId: runtime.runtimeId,
          backing,
          size: "default",
          startedAt: clock.now,
        });
        return "command completed";
      });
      // Observe a rejection without leaving an unhandled promise during cleanup.
      const result = command.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await setImmediate();
      assert.equal(entered, false, "execution must wait for the idle stop");
      stopped.resolve();
      await observation;
      assert.deepEqual(await result, { value: "command completed" });
      assert.equal(interval().observedAt, lastActivity);
      assert.equal(runtime.running, true);
    } finally {
      stopped.resolve();
      await Promise.allSettled([observation, command]);
      database.close();
    }
  });

  test(`${name} sleeps after the idle window and is metered only to its last activity`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const { clock, database, backing, destroyed, slept, fleet, interval } =
      idleFleet(t, FleetLifecycle, { vm });
    try {
      const startedAt = clock.now;
      clock.now += 2 * minute;
      await fleet.run(hostGrant("sleeper"), backing, async () => "ls");
      const lastActivity = clock.now;
      // Idle checkpoints never run ahead of the last activity.
      for (let step = 0; step < quietSteps - 2; step++) {
        clock.now += minute;
        await fleet.observe();
        assert.equal(interval().observedAt, lastActivity);
        assert.equal(interval().ended, false);
      }
      assert.deepEqual(destroyed, []);
      clock.now = lastActivity + sleepWindow;
      await fleet.observe();
      assert.equal(destroyed.length, 1);
      // The process record is told which backend slept, once, after the stop.
      assert.deepEqual(slept, [vm ? "vm-host-one" : "container"]);
      assert.deepEqual(interval(), {
        runtimeId: "runtime-one",
        backing,
        size: "default",
        startedAt,
        observedAt: lastActivity,
        ended: true,
      });
    } finally {
      database.close();
    }
  });

  test(`${name} still sleeps on schedule with declared services running, metered only to its last activity`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const { ComputerServiceInventory } = await import("../dist/services.js");
    const { clock, database, backing, destroyed, fleet, interval } = idleFleet(
      t,
      FleetLifecycle,
      { vm },
    );
    try {
      // Enabled services restart on every wake; they are not hosted work. A
      // program that runs for days must not hold the Computer open or add to
      // what the Team pays for.
      const services = new ComputerServiceInventory(
        fromNodeSqlite(database),
        () => clock.now,
      );
      services.declare({ name: "web", command: "node server.js" }, "owner:a");
      services.declare({ name: "worker", command: "node w.js" }, "agent");
      assert.equal(
        services.list().every((service) => service.enabled),
        true,
      );
      clock.now += 2 * minute;
      await fleet.run(hostGrant("sleeper"), backing, async () => "ls");
      const lastActivity = clock.now;
      for (let step = 0; step < quietSteps - 2; step++) {
        clock.now += minute;
        await fleet.observe();
        assert.equal(interval().observedAt, lastActivity);
        assert.equal(interval().ended, false);
      }
      assert.deepEqual(destroyed, []);
      clock.now = lastActivity + sleepWindow;
      await fleet.observe();
      assert.equal(destroyed.length, 1, "the idle window ends the runtime");
      assert.equal(interval().ended, true);
      assert.equal(interval().observedAt, lastActivity);
      // Declaring or stopping a service while it sleeps changes nothing about the sleep.
      services.setEnabled("web", false);
      assert.equal(destroyed.length, 1);
    } finally {
      database.close();
    }
  });

  test(`${name} stays awake and metered while a dispatch is in flight`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const { clock, database, backing, destroyed, fleet, interval } = idleFleet(
      t,
      FleetLifecycle,
      { vm },
    );
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let operation;
    try {
      operation = fleet.run(hostGrant("sleeper"), backing, async () => {
        entered.resolve();
        await finish.promise;
      });
      await entered.promise;
      clock.now += 2 * sleepWindow;
      await fleet.observe();
      assert.deepEqual(destroyed, []);
      assert.equal(interval().observedAt, clock.now);
      finish.resolve();
      await operation;
      const finishedAt = clock.now;
      clock.now = finishedAt + sleepWindow;
      await fleet.observe();
      assert.equal(destroyed.length, 1);
      assert.equal(interval().observedAt, finishedAt);
      assert.equal(interval().ended, true);
    } finally {
      finish.resolve();
      await operation;
      database.close();
    }
  });

  test(`${name} stopped by its host is still metered only to its last activity`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const { clock, database, backing, runtime, fleet, interval } = idleFleet(
      t,
      FleetLifecycle,
      { vm },
    );
    try {
      clock.now += minute;
      await fleet.run(hostGrant("sleeper"), backing, async () => "ls");
      const lastActivity = clock.now;
      // The platform or vmd backstop stops it at its own deadline.
      clock.now += sleepWindow;
      runtime.running = false;
      runtime.exit = { reason: "sleep", exitedAt: clock.now };
      clock.now += minute;
      await fleet.observe();
      assert.equal(interval().observedAt, lastActivity);
      assert.equal(interval().ended, true);
    } finally {
      database.close();
    }
  });
}

test("the owner's Stop syncs the workspace home, ends the runtime and closes the metered interval", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const order = [];
  const { backing, destroyed, slept, fleet, interval, database, runtime } =
    idleFleet(t, FleetLifecycle, {
      vm: false,
      backend: {
        requireHostedRoute: () => ({
          id: "container",
          backing: runtimeBacking,
        }),
        containerRunning: async () => runtime.running,
        syncRecycledWorkspace: async () => {
          order.push("sync");
        },
      },
    });
  const runtimeBacking = backing;
  try {
    assert.deepEqual(await fleet.stopHostedComputer(), { state: "sleeping" });
    assert.deepEqual(order, ["sync"]);
    assert.equal(destroyed.length, 1);
    assert.match(destroyed[0], /stopped by its owner/u);
    assert.deepEqual(slept, ["container"]);
    assert.equal(interval().ended, true);
    // A second Stop on a sleeping Computer syncs and destroys nothing more.
    assert.deepEqual(await fleet.stopHostedComputer(), { state: "sleeping" });
    assert.deepEqual(order, ["sync"]);
    assert.equal(destroyed.length, 1);
  } finally {
    database.close();
  }
});

for (const vm of [false, true]) {
  test(`owner Stop preserves the running ${vm ? "VM" : "platform"} when saving rejects`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const failure = new Error("Workspace unavailable");
    const fixture = idleFleet(t, FleetLifecycle, {
      vm,
      backend: {
        requireHostedRoute: () => ({ backing: fixture.backing, id: "hosted" }),
        syncRecycledWorkspace: () => Promise.reject(failure),
      },
    });
    try {
      fixture.fleet.takeFacts();
      await assert.rejects(fixture.fleet.stopHostedComputer(), {
        name: "ComputerSaveFailedError",
        cause: failure,
      });
      assert.equal(fixture.runtime.running, true);
      assert.deepEqual(fixture.destroyed, []);
      assert.equal(
        fixture.fleet
          .takeFacts()
          .some((fact) => fact.kind === "reservation.release"),
        false,
      );
    } finally {
      fixture.database.close();
    }
  });
}

test("enforcement confirmation does not begin another idle save while destruction is settling", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let saves = 0;
  const fixture = idleFleet(t, FleetLifecycle, {
    vm: false,
    destroyKeepsRunning: true,
    backend: {
      syncRecycledWorkspace: async () => {
        saves++;
        throw new Error("guest refused pull");
      },
    },
  });
  try {
    fixture.clock.now += sleepWindow + minute;
    fixture.fleet.takeFacts();
    assert.deepEqual(await fixture.fleet.stopAll("Team suspension"), [
      fixture.backing,
    ]);
    assert.equal(saves, 1);
    assert.equal(fixture.destroyed.length, 1);
    assert.equal(
      fixture.fleet
        .takeFacts()
        .some((fact) => fact.kind === "reservation.release"),
      false,
    );
  } finally {
    fixture.database.close();
  }
});

for (const mode of ["usage", "suspension", "erasure"]) {
  for (const failure of ["rejecting", "hanging"]) {
    for (const vm of [false, true]) {
      test(`${mode} enforcement destroys and releases after a ${failure} save (${vm ? "VM" : "platform"})`, async (t) => {
        const { FleetLifecycle } = await import("../dist/fleet/index.js");
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const lostSave = new Error("guest refused Workspace pull");
        const pending = Promise.withResolvers();
        const { fleet, backing, runtime, database } = idleFleet(
          t,
          FleetLifecycle,
          {
            vm,
            backend: {
              syncRecycledWorkspace: () =>
                failure === "rejecting"
                  ? Promise.reject(lostSave)
                  : pending.promise,
            },
          },
        );
        try {
          fleet.takeFacts();
          // Erasure uses the same suspension stop path in ComputerDO.eraseForTeam.
          const stopped =
            mode === "usage"
              ? fleet.stop([backing])
              : fleet.stopAll("Team suspension");
          await setImmediate();
          if (failure === "hanging") {
            t.mock.timers.tick(9_999);
            await setImmediate();
            assert.equal(runtime.running, true);
            t.mock.timers.tick(1);
            await setImmediate();
          }
          assert.equal(runtime.running, false);
          await stopped;
          const facts = fleet.takeFacts();
          assert.ok(facts.some((fact) => fact.kind === "reservation.release"));
          const diagnostic = facts.find(
            (fact) =>
              fact.kind === "diagnostic" &&
              fact.event === "computer_enforcement_save_lost",
          );
          assert.ok(diagnostic);
          if (failure === "rejecting") assert.equal(diagnostic.cause, lostSave);
          else
            assert.match(
              diagnostic.cause.message,
              /save timed out after 10000 ms/,
            );
          // A late guest failure is consumed, not an unhandled rejection.
          if (failure === "hanging") pending.reject(lostSave);
          await setImmediate();
          assert.equal(runtime.running, false);
        } finally {
          database.close();
        }
      });
    }
  }
}

for (const mode of ["usage", "suspension"]) {
  test(`${mode} stop saves the last terminal edit before destroying the runtime`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    let guestFile = "last terminal edit";
    let workspaceFile;
    const { fleet, backing, runtime, database } = idleFleet(t, FleetLifecycle, {
      vm: true,
      backend: {
        containerRunning: async () => runtime.running,
        syncRecycledWorkspace: async () => {
          workspaceFile = guestFile;
        },
      },
      beforeStop: async () => {
        guestFile = undefined;
      },
    });
    try {
      if (mode === "usage") await fleet.stop([backing]);
      else await fleet.stopAll("Team suspension");
      assert.equal(runtime.running, false);
      assert.equal(workspaceFile, "last terminal edit");
    } finally {
      database.close();
    }
  });
}

test("terminal and preview traffic count as on-box VM activity", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { clock, database, backing, destroyed, fleet, interval } = idleFleet(
    t,
    FleetLifecycle,
    { vm: true },
  );
  try {
    const source = new TransformStream();
    const response = fleet.trackResponse(
      backing,
      new Response(source.readable),
    );
    const reader = response.body.getReader();
    const writer = source.writable.getWriter();
    for (let step = 0; step < 20; step++) {
      clock.now += minute;
      await Promise.all([writer.write(new Uint8Array([1])), reader.read()]);
      await fleet.observe();
      assert.deepEqual(destroyed, []);
    }
    const lastActivity = clock.now;
    assert.equal(interval().observedAt, lastActivity);
    await Promise.all([writer.close(), reader.read()]);
    clock.now = lastActivity + sleepWindow;
    await fleet.observe();
    assert.equal(destroyed.length, 1);
    assert.equal(interval().observedAt, lastActivity);
  } finally {
    database.close();
  }
});

test("a terminal save is given the usage ledger's runtime identity for its backend", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { database, backing, fleet, runtime } = idleFleet(t, FleetLifecycle, {
    vm: false,
  });
  try {
    // A rebuilt DO has only the ledger to say which runtime is running.
    assert.equal(fleet.openRuntimeId(backing), runtime.runtimeId);
    assert.equal(
      fleet.openRuntimeId({ kind: "on-box-vm", hostId: "other" }),
      undefined,
    );
  } finally {
    database.close();
  }
});

for (const vm of [false, true]) {
  const name = vm ? "an on-box VM" : "a platform container";
  test(`Keep awake holds ${name} up and metered until it is turned off`, async (t) => {
    const { FleetLifecycle, computerKeepAwake } =
      await import("../dist/fleet/index.js");
    const { clock, database, backing, destroyed, fleet, interval } = idleFleet(
      t,
      FleetLifecycle,
      { vm },
    );
    const sql = () => fromNodeSqlite(database).sql;
    try {
      assert.equal(computerKeepAwake(sql()), false);
      clock.now += minute;
      await fleet.run(hostGrant("sleeper"), backing, async () => "ls");
      const lastActivity = clock.now;
      assert.equal(computerKeepAwake(sql(), true), true);
      for (let step = 0; step < 40; step++) {
        clock.now += 2 * minute;
        await fleet.observe();
        assert.deepEqual(destroyed, []);
        assert.equal(interval().observedAt, clock.now);
      }
      const keptUntil = clock.now;
      // Off again, a Computer idle past its window sleeps at the next watch,
      // and the kept-awake time it was charged is not taken back.
      assert.equal(computerKeepAwake(sql(), false), false);
      assert.ok(keptUntil > lastActivity + sleepWindow);
      clock.now += minute;
      await fleet.observe();
      assert.equal(destroyed.length, 1);
      assert.equal(interval().observedAt, keptUntil);
      assert.equal(interval().ended, true);
    } finally {
      database.close();
    }
  });
}

test("a Computer store from before Computer sizes upgrades in place and keeps its Computers", async () => {
  const { createFleetInventory } = await import("../dist/fleet/index.js");
  const { defineIdFamily } = await import("@fungi.computer/cairn/id");
  const computerId = defineIdFamily({
    family: "computer",
    version: 1,
    kinds: { computer: { prefix: "computer" } },
  }).computer.generate();
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(
      "CREATE TABLE hub_team_computers (computer_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT",
    );
    database
      .prepare(
        "INSERT INTO hub_team_computers (computer_id,name,actor_kind,actor_id,active,created_at,updated_at) VALUES (?,?,?,?,1,1,1)",
      )
      .run(computerId, "mossy-ledge", "owner", "owner-one");
    const owner = fromNodeSqlite(database);
    const inventory = createFleetInventory(owner);
    inventory.ensure();
    inventory.ensure();
    const page = inventory.list({ limit: 10, offset: 0 });
    assert.deepEqual(
      page.computers.map(({ name, size }) => ({ name, size })),
      [{ name: "mossy-ledge", size: "default" }],
    );
  } finally {
    database.close();
  }
});

test("a save that keeps failing keeps the Computer up and says so loudly on the third failure", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { clock, destroyed, fleet } = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      syncRecycledWorkspace: async () => {
        throw new Error("workspace store unavailable");
      },
    },
  });
  clock.now += sleepWindow + minute;
  const events = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    await fleet.observe();
    events.push(
      fleet
        .takeFacts()
        .filter((fact) => fact.kind === "diagnostic")
        .map((fact) => fact.event),
    );
    clock.now += minute;
  }
  // Never stopped unsaved, and only the third failure is the loud one.
  assert.deepEqual(destroyed, []);
  assert.deepEqual(events, [
    ["computer_idle_stop_failed"],
    ["computer_idle_stop_failed"],
    ["computer_idle_stop_failed", "computer_idle_stop_stuck"],
  ]);
});

test("the owner sees the pool-full cause while the Computer sleeps, and a new runtime clears it", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/lifecycle.js");
  const backing = { kind: "on-box-vm", hostId: "host-one" };
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: {
      attachedBackends: () => [backing],
      describeBackends: () => [
        {
          id: "vm-host-one",
          kind: "on-box-vm",
          hostId: "host-one",
          status: "ready",
        },
      ],
      vmQueuePosition: async () => null,
    },
  });
  try {
    const reason = "Scratch pool full: Computer alpha used 15032385536 bytes";
    f.runtime.running = false;
    f.runtime.runtimeId = null;
    f.runtime.exit = {
      code: "scratch_pool_full",
      reason,
      exitedAt: f.clock.now,
    };
    const sleeping = {
      state: "sleeping",
      reason:
        "this server ran low on space. Saved Workspace files are safe. Unsaved work was lost.",
    };
    assert.deepEqual(await f.fleet.readComputerState(), sleeping);
    await f.fleet.observe();
    assert.equal(f.fleet.usage.exit(f.backing)?.reason, reason);
    assert.deepEqual(f.fleet.readObservedComputerState(), sleeping);
    f.runtime.running = true;
    f.runtime.runtimeId = "runtime-two";
    f.runtime.exit = null;
    assert.deepEqual(await f.fleet.readComputerState(), { state: "running" });
  } finally {
    f.database.close();
  }
});

/** A guest with one file, saved and then held the way Restart holds it. */
function bumpedFleet(t, FleetLifecycle, { save, ...options } = {}) {
  const files = { guest: "last terminal edit", workspace: undefined };
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    ...options,
    backend: {
      describeBackends: () => [],
      attachedBackends: () => [],
      syncRecycledWorkspace: async () => {
        const { guest } = files;
        await save?.({ ...f, files });
        files.workspace = guest;
      },
    },
  });
  t.after(() => f.database.close());
  const ended = [];
  const bump = (input) =>
    f.fleet.saveAndStopForBump(
      {
        hostId: "host-one",
        runtimeId: "runtime-one",
        deadlineAt: f.clock.now + 40_000,
        ...input,
      },
      (id) => ended.push(id),
    );
  return { ...f, files, ended, bump };
}
const running = { state: "running" };
const madeRoom = {
  state: "sleeping",
  reason:
    "its server was full and a Pro Team's Computer needed the room. Your files were saved. Programs that were running have ended.",
};

test("a bump saves before it stops, says why, and the next wake clears it", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async ({ files }) => (files.guest = "written during the save"),
    beforeStop: async () =>
      assert.equal(f.files.workspace, "written during the save"),
  });
  assert.equal(await f.bump(), "stopped");
  assert.deepEqual(f.destroyed, ["owner restart"]);
  assert.deepEqual(f.ended, ["vm-host-one"]);
  assert.equal(f.interval().ended, true);
  assert.deepEqual(f.fleet.readObservedComputerState(), madeRoom);
  assert.equal(await f.bump(), "superseded", "a repeated bump stops nothing");
  f.fleet.containerRuntimeStarted({
    runtimeId: "runtime-two",
    backing: f.backing,
    size: "default",
    startedAt: f.clock.now,
  });
  assert.deepEqual(f.fleet.readObservedComputerState(), running);
});

for (const [name, expected, options, input] of [
  [
    "its save fails",
    /Workspace unavailable/,
    { save: () => Promise.reject(new Error("Workspace unavailable")) },
  ],
  [
    "its save runs past the deadline",
    "expired",
    { save: async (f) => (f.clock.now += 40_000) },
  ],
  ["the bump arrives too late", "expired", {}, { deadlineAt: 0 }],
  ["it names another host", "superseded", {}, { hostId: "host-two" }],
  ["it names another runtime", "superseded", {}, { runtimeId: "runtime-old" }],
  [
    "its VM was replaced during the save",
    "superseded",
    { save: async (f) => (f.runtime.runtimeId = "runtime-two") },
  ],
])
  test(`a bumped Computer keeps running when ${name}`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const f = bumpedFleet(t, FleetLifecycle, options);
    const bump = f.bump(input);
    if (expected instanceof RegExp) await assert.rejects(bump, expected);
    else assert.equal(await bump, expected);
    assert.deepEqual(f.destroyed, []);
    assert.equal(f.runtime.running, true);
    assert.deepEqual(f.fleet.readObservedComputerState(), running);
    assert.equal(f.fleet.usage.stoppedByBump(), false);
  });

test("a command in flight keeps its Computer, and one sent during the save waits and then runs", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const saving = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async () => {
      saving.resolve();
      await saved.promise;
    },
  });
  await f.fleet.run(hostGrant("sleeper"), f.backing, async () => {
    assert.equal(await f.bump(), "busy");
  });
  const bump = f.bump();
  await saving.promise;
  const seen = [];
  const command = f.fleet.run(hostGrant("sleeper"), f.backing, async () => {
    // The files are saved and the meter closed: this command boots a new VM.
    seen.push(f.runtime.running, f.interval().ended, f.files.workspace);
  });
  await setImmediate();
  assert.deepEqual(seen, []);
  saved.resolve();
  assert.equal(await bump, "stopped");
  await command;
  assert.deepEqual(seen, [false, true, "last terminal edit"]);
});

test("a command sent while a bump's save fails runs on the same Computer", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const saving = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async () => {
      saving.resolve();
      await failed.promise;
    },
  });
  const bump = f.bump();
  await saving.promise;
  const command = f.fleet.run(
    hostGrant("sleeper"),
    f.backing,
    async () => f.runtime.runtimeId,
  );
  failed.reject(new Error("Workspace unavailable"));
  await assert.rejects(bump, /Workspace unavailable/);
  assert.equal(await command, "runtime-one");
});

for (const died of [true, false])
  test(`a lost answer to a bump's stop is settled by asking the host: ${died ? "gone" : "running"}`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const f = bumpedFleet(t, FleetLifecycle, {
      destroyKeepsRunning: !died,
      beforeStop: () => {
        if (died) f.runtime.running = false;
        return Promise.reject(new Error("answer lost"));
      },
    });
    if (died) assert.equal(await f.bump(), "stopped");
    else await assert.rejects(f.bump(), /answer lost/);
    assert.deepEqual(
      f.fleet.readObservedComputerState(),
      died ? madeRoom : running,
    );
  });

test("a Computer object that dies around its bump's stop still tells the truth", async (t) => {
  const { FleetLifecycle, ComputerRuntimeUsage } =
    await import("../dist/fleet/index.js");
  const f = bumpedFleet(t, FleetLifecycle);
  // What a dead object leaves: why it was about to stop, and an open meter.
  new ComputerRuntimeUsage(fromNodeSqlite(f.database).sql, 60_000).bumping(
    "runtime-one",
  );
  // The stop never left: the VM is seen running, so nothing made room.
  await f.fleet.observe();
  assert.equal(f.fleet.usage.stoppedByBump(), false);
  // The stop did leave: the VM is gone and its owner reads why.
  f.fleet.usage.bumping("runtime-one");
  f.runtime.running = false;
  await f.fleet.observe();
  assert.deepEqual(f.fleet.readObservedComputerState(), madeRoom);
});

test("a bump leaves a Computer another stop is already ending", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const stopping = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const f = bumpedFleet(t, FleetLifecycle, {
    beforeStop: async () => {
      stopping.resolve();
      await stopped.promise;
    },
  });
  const stop = f.fleet.stop([f.backing]);
  await stopping.promise;
  assert.equal(await f.bump(), "busy");
  stopped.resolve();
  await stop;
  assert.deepEqual(f.destroyed, ["destroyed"]);
  assert.deepEqual(f.fleet.readObservedComputerState(), { state: "sleeping" });
});

test("a terminal save reconnect never boots a runtime stopped during its pull", async () => {
  const { reconnectForSave } = await import("../dist/fleet/lifecycle.js");
  const { MeteredContainerHost } =
    await import("../dist/metered-container-host.js");
  let running = true;
  let boots = 0;
  const host = {
    state: async () => ({ running, runtimeId: "terminal-runtime" }),
    start: async () => {
      boots++;
      return { runtimeId: "replacement" };
    },
    restart: async () => {
      boots++;
      return { runtimeId: "replacement" };
    },
  };
  const lease = new Set([{ runtimeId: "terminal-runtime" }]);
  const metered = new MeteredContainerHost(
    host,
    { kind: "platform-container" },
    () => "default",
    () => assert.fail("a save must not report a new runtime"),
    () => ({}),
    (action) => reconnectForSave(host, lease, action),
  );
  assert.deepEqual(await metered.start({}, false), {
    runtimeId: "terminal-runtime",
  });
  running = false;
  await assert.rejects(metered.start({}, false), /no longer available/);
  await assert.rejects(metered.restart({}, false), /cannot restart/);
  assert.equal(boots, 0);
});
test("adding durable exit observations preserves seeded usage and activity rows", async () => {
  const { ComputerRuntimeUsage } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(
      "CREATE TABLE hub_computer_runtime_usage (runtime_id TEXT PRIMARY KEY, backing TEXT NOT NULL, size TEXT NOT NULL CHECK (size IN ('small','default','large')), started_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, ended INTEGER NOT NULL CHECK (ended IN (0,1)), delivered_at INTEGER NOT NULL DEFAULT -1) STRICT",
    );
    database.exec(
      "CREATE TABLE hub_computer_runtime_activity (runtime_id TEXT PRIMARY KEY, last_activity_at INTEGER NOT NULL) STRICT",
    );
    const backing = { kind: "on-box-vm", hostId: "lab" };
    database
      .prepare("INSERT INTO hub_computer_runtime_usage VALUES (?,?,?,?,?,?,?)")
      .run(
        "old-runtime",
        JSON.stringify(backing),
        "default",
        1000,
        2000,
        0,
        1500,
      );
    database
      .prepare("INSERT INTO hub_computer_runtime_activity VALUES (?,?)")
      .run("old-runtime", 1800);
    const rows = () => ({
      usage: database.prepare("SELECT * FROM hub_computer_runtime_usage").all(),
      activity: database
        .prepare("SELECT * FROM hub_computer_runtime_activity")
        .all(),
    });
    const before = rows();
    const usage = new ComputerRuntimeUsage(fromNodeSqlite(database).sql, 60000);
    usage.ensure();
    usage.ensure();
    assert.deepEqual(rows(), before);
    const event = {
      runtimeId: "old-runtime",
      reason: "scratch pressure",
      code: "scratch_pool_full",
      exitedAt: 2100,
    };
    usage.recordExit(backing, event);
    const reopened = new ComputerRuntimeUsage(
      fromNodeSqlite(database).sql,
      60000,
    );
    assert.deepEqual(reopened.exit(backing), event);
    reopened.recordExit(backing, { ...event, exitedAt: 2200 });
    assert.deepEqual(reopened.exit(backing), event);
    assert.deepEqual(rows(), before);
    assert.match(
      database
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM hub_computer_runtime_exit WHERE backing=?",
        )
        .get(JSON.stringify(backing)).detail,
      /USING INDEX/,
    );
    reopened.started({
      runtimeId: "next-runtime",
      backing,
      size: "default",
      startedAt: 3000,
    });
    assert.equal(reopened.exit(backing), null);
  } finally {
    database.close();
  }
});

for (const vm of [false, true]) {
  for (const durable of [false, true]) {
    test(`idle stop saves exactly once (${vm ? "VM" : "platform"}, ${durable ? "durable job" : "direct"})`, async (t) => {
      const { FleetLifecycle } = await import("../dist/fleet/index.js");
      let saves = 0;
      const fixture = idleFleet(t, FleetLifecycle, {
        vm,
        backend: {
          syncRecycledWorkspace: async () => {
            saves++;
          },
        },
      });
      try {
        fixture.clock.now += sleepWindow + minute;
        if (durable)
          await fixture.fleet.stopIdleRuntime(fixture.interval().runtimeId);
        else await fixture.fleet.observe();
        assert.equal(saves, 1);
        assert.equal(fixture.destroyed.length, 1);
      } finally {
        fixture.database.close();
      }
    });
  }
}

test("a recovered runtime carries its exit cause and waits for durable notice recording before use", async () => {
  const { MeteredContainerHost } =
    await import("../dist/metered-container-host.js");
  const recoveredFrom = {
    reason: "container exited with code 137",
    exitedAt: 1234,
  };
  const recording = Promise.withResolvers();
  let received;
  let ready = false;
  const metered = new MeteredContainerHost(
    { start: async () => ({ runtimeId: "replacement", recoveredFrom }) },
    { kind: "platform-container" },
    () => "default",
    async (start) => {
      received = start;
      await recording.promise;
    },
  );
  const started = metered.start({}, false).then(() => {
    ready = true;
  });
  try {
    await setImmediate();
    assert.deepEqual(received.recoveredFrom, recoveredFrom);
    assert.equal(
      ready,
      false,
      "the recovery cause must be durable before the caller can use the replacement",
    );
  } finally {
    recording.resolve();
    await started;
  }
});

for (const backing of [
  { kind: "platform-container" },
  { kind: "on-box-vm", hostId: "lab" },
]) {
  for (const saved of [true, false]) {
    test(`${backing.kind} ${saved ? "saved" : "failed-save"} planned stop has accurate recovery copy after reconstruction`, () => {
      const db = new DatabaseSync(":memory:");
      try {
        const storage = fromNodeSqlite(db);
        const first = {
          runtimeId: "first",
          backing,
          size: "small",
          startedAt: 1,
        };
        new RuntimeRecovery(storage).started(first);
        if (saved) new RuntimeRecovery(storage).saved(backing, "first");
        new RuntimeRecovery(storage).recordStop(
          backing,
          "first",
          saved ? "saved" : "save-failed",
          backing.kind === "on-box-vm" ? "destroyed" : "Computer idle timeout",
        );
        const recovered = {
          ...first,
          runtimeId: "second",
          recoveredFrom: {
            reason:
              backing.kind === "platform-container"
                ? "Computer idle timeout"
                : "destroyed",
            exitedAt: 2,
          },
        };
        new RuntimeRecovery(storage).started(recovered);
        const id =
          backing.kind === "platform-container" ? "container" : "vm-lab";
        const reason = new RuntimeRecovery(storage).reason(id, "second");
        if (saved) assert.equal(reason, undefined);
        else
          assert.match(
            reason,
            /before its files could be saved.*Unsaved writes may be lost/su,
          );
        new RuntimeRecovery(storage).started(recovered);
        assert.equal(new RuntimeRecovery(storage).reason(id, "second"), reason);
        assert.equal(
          new RuntimeRecovery(storage).reason(id, "first"),
          undefined,
        );
      } finally {
        db.close();
      }
    });
  }
}

test("recovery omits host paths and never promises an atomic saved snapshot", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const recovery = new RuntimeRecovery(fromNodeSqlite(db));
    const start = {
      runtimeId: "first",
      backing: { kind: "platform-container" },
      size: "small",
      startedAt: 1,
    };
    recovery.started(start);
    recovery.started({
      ...start,
      runtimeId: "second",
      recoveredFrom: {
        reason: "start failed: /srv/private/guests/bad-image.ext4",
        exitedAt: 2,
      },
    });
    const reason = recovery.reason("container", "second");
    assert.match(reason, /^The Computer could not start\./u);
    assert.match(reason, /already synchronized/u);
    assert.doesNotMatch(reason, /\/srv|private|ext4|last saved/u);
    recovery.recordStop(
      start.backing,
      "first",
      "saved",
      "Computer stopped by its owner",
    );
    recovery.started({
      ...start,
      runtimeId: "third",
      recoveredFrom: {
        reason: "Container exited with unexpected exit code: 137",
        exitedAt: 3,
      },
    });
    assert.match(
      recovery.reason("container", "third"),
      /^The Computer was killed\./u,
    );
  } finally {
    db.close();
  }
});

test("a failed cold launch after a saved Stop retains its own named recovery", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const recovery = new RuntimeRecovery(fromNodeSqlite(db));
    const first = {
      runtimeId: "before-stop",
      backing: { kind: "platform-container" },
      size: "small",
      startedAt: 1,
    };
    recovery.started(first);
    recovery.saved(first.backing, first.runtimeId);
    recovery.recordStop(
      first.backing,
      first.runtimeId,
      "saved",
      "Computer stopped by its owner",
    );
    // The failed launch never returns a start receipt. Its exit is the next
    // successful start's recovery basis, rather than the earlier planned stop.
    recovery.started({
      ...first,
      runtimeId: "after-failed-launch",
      recoveredFrom: {
        reason: "Launch failed: platform refused start",
        exitedAt: 3,
      },
    });
    assert.match(
      recovery.reason("container", "after-failed-launch"),
      /^The Computer could not start\./u,
    );
  } finally {
    db.close();
  }
});

test("a saved VM bump records its planned stop before the next wake", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async (fleet) => {
      const recovery = new RuntimeRecovery(fromNodeSqlite(fleet.database));
      recovery.saved(fleet.backing, "runtime-one");
    },
  });
  assert.equal(await f.bump(), "stopped");
  const recovery = new RuntimeRecovery(fromNodeSqlite(f.database));
  recovery.started({
    runtimeId: "replacement",
    backing: f.backing,
    size: "default",
    startedAt: f.clock.now,
    recoveredFrom: f.runtime.exit,
  });
  assert.equal(recovery.reason("vm-host-one", "replacement"), undefined);
});

for (const outcome of ["saved", "never-healthy"]) {
  test(`legacy VM ${outcome} Restart records a safe stop before any new-version start receipt`, () => {
    const database = new DatabaseSync(":memory:");
    try {
      const recovery = new RuntimeRecovery(fromNodeSqlite(database));
      const backing = { kind: "on-box-vm", hostId: "legacy" };
      if (outcome === "saved") recovery.saved(backing, "legacy-runtime");
      recovery.recordStop(backing, "legacy-runtime", outcome, "owner restart");
      recovery.started({
        runtimeId: "replacement",
        backing,
        size: "default",
        startedAt: 2,
        recoveredFrom: { reason: "owner restart", exitedAt: 2 },
      });
      assert.equal(recovery.reason("vm-legacy", "replacement"), undefined);
    } finally {
      database.close();
    }
  });
}

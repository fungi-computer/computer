import {
  guestWorkspaceFixture,
  settle,
  storeBytes,
} from "./guest-workspace.fixture.mjs";
import { computerReasonWithoutNames } from "@fungi.computer/agar/computer-contracts";
import { RuntimeRecovery } from "../dist/runtime-recovery.js";
import { PullPendingTracker } from "../dist/pull-pending.js";
import { DurableWakes } from "@fungi.computer/watchdog/cloudflare";
/* global EventTarget, Headers, MessageEvent, Response, TransformStream, WebSocket */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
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

test("an erased Computer's meters end at once, and a late boot is never billed", async () => {
  const { ComputerRuntimeUsage } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  try {
    const usage = new ComputerRuntimeUsage(
      fromNodeSqlite(database).sql,
      60_000,
    );
    const runtime = {
      backing: { kind: "platform-container" },
      size: "default",
    };
    usage.started({ ...runtime, runtimeId: "running", startedAt: 1_000 });
    usage.closeForErasure(5_000);
    usage.observe("running", { running: true, at: 900_000 });
    usage.started({ ...runtime, runtimeId: "late", startedAt: 9_000 });
    assert.deepEqual(
      usage
        .pending()
        .map(({ runtimeId, startedAt, observedAt, ended }) => [
          runtimeId,
          observedAt - startedAt,
          ended,
        ]),
      [
        ["running", 4_000, true],
        ["late", 0, true],
      ],
    );
    assert.deepEqual(usage.open(), []);
  } finally {
    database.close();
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
    const slots = createFleetSlots(fromNodeSqlite(database));
    // The owner's rule, here: room beside at most one other.
    const admits = (running) => running.length < 2;
    database.exec(
      "CREATE TABLE hub_team_running_computers(computer_id TEXT PRIMARY KEY) STRICT; INSERT INTO hub_team_running_computers VALUES ('retained')",
    );
    slots.ensure();
    assert.equal(slots.count(), 1);
    slots.release("retained", "retained");
    const first = slots.reserve("one", "original", admits);
    const next = slots.reserve("one", "replacement", admits);
    assert.equal(first.kind, "reserved");
    assert.equal(next.kind, "reserved");
    assert.equal(first.token, "original");
    assert.equal(next.token, "replacement");
    assert.deepEqual(slots.reserve("one", "replacement", admits), next);
    assert.equal(next.runningComputers, 1);
    const second = slots.reserve("two", "slot-two", admits);
    assert.equal(second.kind, "reserved");
    assert.equal(second.runningComputers, 2);
    slots.release("one", first.token);
    slots.release("two", next.token);
    assert.deepEqual(slots.reserve("three", "slot-three", admits), {
      kind: "refused",
      runningComputers: 2,
    });
    slots.release("one", next.token);
    slots.release("one", next.token);
    const third = slots.reserve("three", "slot-three", admits);
    assert.equal(third.kind, "reserved");
    assert.equal(third.runningComputers, 2);
    database.close();
    const failed = slots.reserve("four", "slot-four", admits);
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
            check: async () => undefined,
            close: async () => undefined,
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

const { emptyGuest: stuckStartingGuest } = guestWorkspaceFixture();

test("owner Stop is no longer busy after a frozen guest's start exceeds every sync and queued-start limit", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const held = Promise.withResolvers();
  let reconciling = false;
  const guest = await stuckStartingGuest(t, {
    watermarks: () => {
      reconciling = true;
      return held.promise;
    },
  });
  guest.connect();
  guest.releaseAll();
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => guest.workspace,
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
      describeBackends: () => [],
      attachedBackends: () => [{ kind: "platform-container" }],
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waking = f.fleet
    .startHostedComputer((backing, run) =>
      f.fleet.run(hostGrant("sleeper"), backing, run, "start"),
    )
    .catch((cause) => cause);
  try {
    await settle();
    assert.equal(
      reconciling,
      true,
      "real Workspace is waiting on guest watermarks",
    );
    assert.equal((await f.fleet.readComputerState()).state, "starting");
    assert.equal(f.fleet.hasPendingOperations, true);
    f.clock.now += 31 * minute;
    t.mock.timers.tick(31 * minute);
    await settle();
    const stop = await f.fleet.stopHostedComputer();
    assert.notDeepEqual(
      stop,
      { error: "busy" },
      "Stop still refuses after 31 minutes: watermark reconciliation has no deadline",
    );
    assert.match((await waking).message, /Your Computer does not answer/u);
  } finally {
    held.resolve();
    await waking;
    f.database.close();
  }
});

test("owner Stop cancels a frozen guest's waiting Start without waiting for its deadline", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const guest = await stuckStartingGuest(t, {
    watermarks: () => {
      entered.resolve();
      return held.promise;
    },
  });
  guest.connect();
  guest.releaseAll();
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => guest.workspace,
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
      describeBackends: () => [],
      attachedBackends: () => [{ kind: "platform-container" }],
    },
  });
  const starting = f.fleet
    .startHostedComputer((backing, run) =>
      f.fleet.run(hostGrant("sleeper"), backing, run, "start"),
    )
    .catch((cause) => cause);
  try {
    await entered.promise;
    assert.deepEqual(await f.fleet.stopHostedComputer(), { state: "sleeping" });
    assert.equal((await starting).name, "ComputerStartCancelledError");
    assert.equal(f.fleet.hasPendingOperations, false);
    assert.equal(f.runtime.running, false);
    held.resolve();
    await settle();
    assert.equal((await f.fleet.readComputerState()).state, "sleeping");
  } finally {
    held.resolve();
    await starting;
    f.database.close();
  }
});

/** One Computer on a fake clock; `vm` selects the on-box VM backing. */
function idleFleet(
  t,
  FleetLifecycle,
  {
    vm,
    beforeStop = () => Promise.resolve(),
    // Runs once the runtime is gone; throwing loses the host's answer.
    afterStop = () => undefined,
    backend = {},
    destroyKeepsRunning = false,
    // The host saw no traffic to this VM.
    inventory = async () => [],
    alarmSlot = {},
    // Throws for a host the deployment does not name.
    hostFor = () => undefined,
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
  const ended = [];
  const processes = { running: false };
  const saved = [];
  const stop = async (reason) => {
    await beforeStop();
    destroyed.push(reason);
    runtime.running = destroyKeepsRunning;
    runtime.exit = { reason, exitedAt: clock.now };
    afterStop();
  };
  const fleet = new FleetLifecycle({
    storage: {
      ...fromNodeSqlite(database),
      getAlarm: async () => null,
      deleteAlarm: async () => undefined,
      transaction: async (body) => body(),
      setAlarm: async () => undefined,
      ...alarmSlot,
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
      endedByPlannedStop: (backendId) => ended.push(backendId),
      hasRunningProcesses: () => processes.running,
      state: {
        id: { toString: () => "sleeper" },
        container: {
          get running() {
            return runtime.running;
          },
          destroy: async (error) => stop(error.message),
        },
      },
      onBoxVmHost: (hostId) => {
        hostFor(hostId);
        return {
          state: async () => {
            if (runtime.unreadable) throw new Error("VM host unreachable");
            return { ...runtime };
          },
          inventory,
          destroy: async () => {
            await stop("destroyed");
            return { ok: true };
          },
          // vmd's `discard`: it ends only the runtime it was asked for.
          discardForRestart: async (runtimeId, beforeDiscard) => {
            beforeDiscard();
            if (!runtime.running || runtime.runtimeId !== runtimeId)
              return false;
            await stop("owner restart");
            return true;
          },
        };
      },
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
    ended,
    processes,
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
    // The first failure keeps it up; two hours on, the stop goes ahead.
    await fixture.fleet.stopAll("Team suspension");
    fixture.clock.now += forcedSaveCeiling;
    saves = 0;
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

const forcedSaveCeiling = 2 * 60 * minute;
const lostSaves = (facts) =>
  facts.filter((fact) => fact.event === "computer_enforcement_save_lost");

for (const vm of [false, true]) {
  const host = vm ? "VM" : "platform";

  test(`a forced stop keeps a ${host} runtime whose save fails, until it has failed for 2 hours`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const lostSave = new Error("guest refused Workspace pull");
    const f = idleFleet(t, FleetLifecycle, {
      vm,
      backend: { syncRecycledWorkspace: () => Promise.reject(lostSave) },
    });
    try {
      f.fleet.takeFacts();
      assert.deepEqual(await f.fleet.stopAll("Team unpaid"), [f.backing]);
      f.clock.now += forcedSaveCeiling - minute;
      assert.deepEqual(await f.fleet.stopAll("Team unpaid"), [f.backing]);
      assert.equal(f.runtime.running, true);
      assert.deepEqual(lostSaves(f.fleet.takeFacts()), []);
      f.clock.now += minute;
      assert.deepEqual(await f.fleet.stopAll("Team unpaid"), []);
      assert.equal(f.runtime.running, false);
      const facts = f.fleet.takeFacts();
      assert.ok(facts.some((fact) => fact.kind === "reservation.release"));
      assert.equal(lostSaves(facts)[0]?.cause, lostSave);
    } finally {
      f.database.close();
    }
  });

  test(`a forced stop waits for a ${host} save longer than 10s, and no longer than 2 hours`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    for (const finishes of [true, false]) {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const pending = Promise.withResolvers();
      const f = idleFleet(t, FleetLifecycle, {
        vm,
        backend: { syncRecycledWorkspace: () => pending.promise },
      });
      try {
        f.fleet.takeFacts();
        const stopped = f.fleet.stopAll("Team unpaid");
        await setImmediate();
        t.mock.timers.tick(10_000);
        assert.deepEqual(await stopped, [f.backing]);
        t.mock.timers.tick(10 * minute);
        await setImmediate();
        assert.equal(f.runtime.running, true);
        if (finishes) pending.resolve();
        else {
          f.clock.now += forcedSaveCeiling;
          t.mock.timers.tick(forcedSaveCeiling);
        }
        await setImmediate();
        assert.equal(f.runtime.running, false);
        const lost = lostSaves(f.fleet.takeFacts());
        assert.equal(lost.length, finishes ? 0 : 1);
        if (!finishes)
          assert.match(lost[0].cause.message, /did not end in time/);
      } finally {
        f.database.close();
        t.mock.timers.reset();
      }
    }
  });
}

test("a stop does not hold its caller while a long save runs, and ends the runtime after it", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  let saves = 0;
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: {
      syncRecycledWorkspace: () => {
        saves++;
        return pending.promise;
      },
    },
  });
  try {
    const until = f.clock.now + 15 * minute;
    for (const attempt of [1, 2]) {
      const asked = f.fleet.stopAll("Team suspension", until);
      await setImmediate();
      t.mock.timers.tick(10_000);
      assert.deepEqual(await asked, [f.backing], `ask ${attempt} answered`);
    }
    assert.equal(saves, 1, "the second ask joins the save under way");
    assert.equal(f.runtime.running, true);
    pending.resolve();
    await setImmediate();
    assert.equal(f.runtime.running, false);
  } finally {
    f.database.close();
  }
});

test("no command is admitted while a long idle save's runtime is being ended", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    beforeStop: async () => {
      closing.resolve();
      await gate.promise;
    },
    backend: { syncRecycledWorkspace: () => pending.promise },
  });
  try {
    f.clock.now += 60 * minute;
    const looked = f.fleet.observe();
    await setImmediate();
    t.mock.timers.tick(10_000);
    await looked;
    pending.resolve();
    await closing.promise;
    const seen = [];
    const command = f.fleet.run(
      hostGrant("sleeper"),
      f.backing,
      async () => void seen.push(f.runtime.running, f.interval().ended),
    );
    await setImmediate();
    assert.deepEqual(seen, [], "it ran on the runtime being ended");
    gate.resolve();
    await command;
    assert.deepEqual(seen, [false, true]);
  } finally {
    f.database.close();
  }
});

test("a long forced save is followed by a second before the runtime ends", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = Promise.withResolvers();
  let saves = 0;
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: {
      syncRecycledWorkspace: () =>
        ++saves === 1 ? first.promise : Promise.resolve(),
    },
  });
  try {
    const asked = f.fleet.stopAll("Team suspension", f.clock.now);
    await setImmediate();
    t.mock.timers.tick(10_000);
    await asked;
    f.clock.now += 60 * minute;
    first.resolve();
    await setImmediate();
    assert.equal(saves, 2);
    assert.equal(f.runtime.running, false);
  } finally {
    f.database.close();
  }
});

test("the Team does not pay for a save whose transfer keeps the guest busy", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const guest = { lastActive: 0 };
  const changes = { unsaved: true };
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    inventory: async () => [
      { id: "sleeper", runtimeId: "runtime-one", ...guest },
    ],
    backend: {
      // Five minutes over the tap: vmd reads it as the guest at work.
      syncRecycledWorkspace: async () => {
        if (!changes.unsaved) return;
        f.clock.now += 5 * minute;
        guest.lastActive = f.clock.now;
      },
    },
  });
  try {
    f.clock.now += 60 * minute;
    const savedFrom = f.clock.now;
    await f.fleet.stopIdleRuntime("runtime-one");
    changes.unsaved = false;
    f.clock.now += 18_000;
    await f.fleet.stopIdleRuntime("runtime-one");
    assert.equal(f.runtime.running, false, "its own save kept it awake");
    assert.ok(f.interval().observedAt <= savedFrom, "the save was billed");
  } finally {
    f.database.close();
  }
});

/**
 * An idle Computer on a vmd that reads its guest once a second, so what it says
 * is a second old. `working` is whether the guest moves its clock now.
 */
function laggingGuest(t, FleetLifecycle, { save }) {
  const guest = { working: false, lastActive: 0 };
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    inventory: async () => {
      if (guest.working) guest.lastActive = f.clock.now - 1000;
      return [
        {
          id: "sleeper",
          runtimeId: "runtime-one",
          lastActive: guest.lastActive,
        },
      ];
    },
    backend: { syncRecycledWorkspace: async () => save({ f, guest }) },
  });
  const asked = [];
  t.mock.method(f.fleet, "armRuntimeWatch", async (due) => {
    asked.push(due);
  });
  /** The next look, exactly when the idle stop asked for it. */
  const look = async () => {
    const due = Math.min(...asked.filter((at) => at > f.clock.now));
    assert.ok(Number.isFinite(due), "no further look was asked for");
    f.clock.now = due;
    await f.fleet.observe();
  };
  f.clock.now += 60 * minute;
  return { ...f, guest, look };
}

test("work the guest starts during an idle save keeps the Computer up", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = laggingGuest(t, FleetLifecycle, {
    // Only the first copy is long: a later one finds nothing to send.
    save: ({ f, guest }) => {
      if (!guest.working) f.clock.now += minute;
      guest.working = true;
    },
  });
  try {
    await f.fleet.stopIdleRuntime("runtime-one");
    assert.equal(f.runtime.running, true, "the save's window hid the job");
    await f.look();
    assert.equal(f.runtime.running, true, "a second-old reading ended it");
  } finally {
    f.database.close();
  }
});

for (const seconds of [6, 60]) {
  test(`a job started mid-save survives ${seconds}s saves, whoever wakes the Computer`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const guest = { working: false, lastActive: 0 };
    let saves = 0;
    const f = idleFleet(t, FleetLifecycle, {
      vm: true,
      inventory: async () => {
        if (guest.working) guest.lastActive = f.clock.now - 1000;
        return [
          {
            id: "sleeper",
            runtimeId: "runtime-one",
            lastActive: guest.lastActive,
          },
        ];
      },
      backend: {
        syncRecycledWorkspace: () => {
          saves++;
          guest.working = true;
          return new Promise((done) =>
            globalThis.setTimeout(done, seconds * 1000),
          );
        },
      },
    });
    const wakes = [];
    t.mock.method(f.fleet, "armRuntimeWatch", async (due) => {
      wakes.push(due);
    });
    try {
      f.clock.now += 60 * minute;
      wakes.push(f.clock.now);
      const looks = [];
      for (let second = 0; second < 600; second++) {
        const due = wakes.findIndex((at) => at <= f.clock.now);
        if (due >= 0) {
          wakes.splice(due, 1);
          looks.push(f.fleet.observe());
        }
        for (let turn = 0; turn < 5; turn++) await setImmediate();
        f.clock.now += 1000;
        t.mock.timers.tick(1000);
      }
      await Promise.all(looks);
      assert.equal(f.runtime.running, true, `ended after ${saves} saves`);
      assert.equal(saves, 2, "only the pass the job began in saves");
    } finally {
      f.database.close();
    }
  });
}

test("no idle pass or idle-only stop begins before a held reading can be judged", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let saves = 0;
  const f = laggingGuest(t, FleetLifecycle, {
    save: ({ f, guest }) => {
      saves++;
      f.clock.now += minute;
      guest.lastActive = f.clock.now;
    },
  });
  try {
    await f.fleet.stopIdleRuntime("runtime-one");
    const held = saves;
    await f.fleet.observe();
    await f.fleet.stopIdleRuntime("runtime-one");
    assert.equal(
      await f.fleet.saveAndStop({
        hostId: "host-one",
        runtimeId: "runtime-one",
        deadlineAt: f.clock.now + 40_000,
        cause: "made-room",
        onlyIfIdle: true,
      }),
      "in-use",
    );
    assert.equal(saves, held);
    assert.equal(f.runtime.running, true);
    await f.look();
    assert.ok(saves > held, "the pass it asked for runs");
  } finally {
    f.database.close();
  }
});

test("a Computer whose every save reads as work still sleeps, unbilled", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let saves = 0;
  const f = laggingGuest(t, FleetLifecycle, {
    save: ({ f, guest }) => {
      saves++;
      f.clock.now += 5 * minute;
      guest.lastActive = f.clock.now;
    },
  });
  try {
    const savedFrom = f.clock.now;
    await f.fleet.stopIdleRuntime("runtime-one");
    for (let looks = 0; looks < 10 && f.runtime.running; looks++)
      await f.look();
    assert.equal(f.runtime.running, false);
    assert.equal(saves, 8, "the first pass and three more, twice each");
    assert.ok(f.interval().observedAt <= savedFrom, "a save was billed");
    assert.equal(
      f.fleet
        .takeFacts()
        .filter((fact) => fact.event === "computer_idle_stop_deferred_out")
        .length,
      1,
    );
  } finally {
    f.database.close();
  }
});

test("a Team resumed while its Computer saves keeps the Computer", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const pending = Promise.withResolvers();
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: { syncRecycledWorkspace: () => pending.promise },
  });
  try {
    let suspended = true;
    const stopped = f.fleet.stopAll(
      "Team suspension",
      f.clock.now,
      () => suspended,
    );
    await setImmediate();
    suspended = false;
    pending.resolve();
    assert.deepEqual(await stopped, [f.backing]);
    assert.equal(f.runtime.running, true);
  } finally {
    f.database.close();
  }
});

test("a forced stop's two hours count from the grace's end, across restarts", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const lostSave = new Error("guest refused Workspace pull");
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: { syncRecycledWorkspace: () => Promise.reject(lostSave) },
  });
  try {
    // As after a restart: nothing remembers an earlier try.
    const graceEnded = f.clock.now - forcedSaveCeiling;
    assert.deepEqual(await f.fleet.stopAll("Team unpaid", graceEnded), []);
    assert.equal(f.runtime.running, false);
    assert.equal(lostSaves(f.fleet.takeFacts())[0]?.cause, lostSave);
  } finally {
    f.database.close();
  }
});

test("a stop that must save first keeps the runtime up until its time is over", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const refused = new Error("guest refused Workspace pull");
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: { syncRecycledWorkspace: () => Promise.reject(refused) },
  });
  try {
    const until = f.clock.now + 15 * minute;
    f.fleet.takeFacts();
    assert.deepEqual(await f.fleet.stopAll("Team suspension", until), [
      f.backing,
    ]);
    assert.equal(f.runtime.running, true);
    const facts = f.fleet.takeFacts();
    assert.equal(
      facts.find((fact) => fact.event === "computer_enforcement_save_retry")
        ?.cause,
      refused,
    );
    assert.ok(!facts.some((fact) => fact.kind === "reservation.release"));
    // Its time over, a failing save still has its two hours.
    f.clock.now = until;
    assert.deepEqual(await f.fleet.stopAll("Team suspension", until), [
      f.backing,
    ]);
    f.clock.now += forcedSaveCeiling;
    assert.deepEqual(await f.fleet.stopAll("Team suspension", until), []);
    assert.equal(f.runtime.running, false);
  } finally {
    f.database.close();
  }
});

test("suspension stop saves the last terminal edit before destroying the runtime", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let guestFile = "last terminal edit";
  let workspaceFile;
  const { fleet, runtime, database } = idleFleet(t, FleetLifecycle, {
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
    await fleet.stopAll("Team suspension");
    assert.equal(runtime.running, false);
    assert.equal(workspaceFile, "last terminal edit");
  } finally {
    database.close();
  }
});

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
  // Never stopped unsaved.
  assert.deepEqual(destroyed, []);
  assert.deepEqual(events, [
    ["computer_idle_stop_failed"],
    ["computer_idle_stop_failed"],
    ["computer_idle_stop_failed"],
  ]);
});

test("a save that keeps failing names its cause and time, and is told once a day until one works", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { ComputerFilesNotStoredError } =
    await import("../dist/unsaved-files.js");
  const { WorkspaceSaveTimedOutError } =
    await import("../dist/workspace-save-deadline.js");
  let failure = new ComputerFilesNotStoredError(2);
  const { clock, database, fleet } = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: {
      syncRecycledWorkspace: async () => {
        if (failure !== null) throw failure;
      },
    },
  });
  const recovery = new RuntimeRecovery(fromNodeSqlite(database));
  const notice = () => recovery.reason("vm-host-one", "runtime-one");
  const watch = async (minutes) => {
    for (let passed = 0; passed < minutes; passed += 10) {
      clock.now += 10 * minute;
      await fleet.observe();
    }
  };
  clock.now += sleepWindow;
  await watch(10);
  const since = clock.now;
  assert.match(notice(), /not been saved yet\..*its disk may be full/u);
  await watch(50);
  assert.deepEqual(fleet.takeStuckSaves(), []);
  await watch(10);
  assert.deepEqual(fleet.takeStuckSaves(), [{ cause: "disk", since }]);
  await watch(20 * 60);
  assert.deepEqual(fleet.takeStuckSaves(), []);
  failure = new WorkspaceSaveTimedOutError();
  await watch(4 * 60);
  assert.deepEqual(fleet.takeStuckSaves(), [{ cause: "slow", since }]);
  assert.match(notice(), /Saving stopped moving/u);
  // A failure nobody repeated says nothing about now.
  clock.now += 25 * 60 * minute;
  assert.deepEqual(fleet.takeStuckSaves(), []);
  failure = null;
  await watch(10);
  assert.equal(notice(), undefined);
  assert.deepEqual(fleet.takeStuckSaves(), []);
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

/** A guest with one file, asked to save and stop. */
function bumpedFleet(t, FleetLifecycle, { save, ...options } = {}) {
  const files = { guest: "last terminal edit", workspace: undefined };
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    beforeStop: () => Promise.resolve(),
    ...options,
    backend: {
      describeBackends: () => [],
      attachedBackends: () => [f.backing],
      requireHostedRoute: () => ({ backing: f.backing, id: "vm-host-one" }),
      syncRecycledWorkspace: async (backing, runtimeId, options) => {
        const { guest } = files;
        await save?.({ ...f, files }, options);
        files.workspace = guest;
        // As the real save does: only a recorded save makes the stop a safe one.
        new RuntimeRecovery(fromNodeSqlite(f.database)).saved(
          backing,
          runtimeId,
        );
      },
    },
  });
  t.after(() => f.database.close());
  const bump = (input) =>
    f.fleet.saveAndStop({
      hostId: "host-one",
      runtimeId: "runtime-one",
      deadlineAt: f.clock.now + 40_000,
      cause: "made-room",
      onlyIfIdle: false,
      ...input,
    });
  return { ...f, files, bump };
}
const running = { state: "running" };
const madeRoom = {
  state: "sleeping",
  reason:
    "a paying Team needed the room on its full server, so it was put to sleep. Your files were saved. Programs that were running have ended. Start it again when you like: it starts when there is room, and with added credit it goes first.",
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

test("a save check saves once and leaves the Computer running, or says it cannot", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const saves = [];
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async (_files, options) => void saves.push(options),
  });
  const check = { cause: "host-update", saveOnly: true };
  assert.equal(await f.bump(check), "saved");
  // A planned stop asks for the save with one total bound.
  assert.deepEqual(saves, [{ planned: true }]);
  assert.equal(f.files.workspace, "last terminal edit");
  assert.equal(await f.bump({ ...check, runtimeId: "old" }), "superseded");
  assert.deepEqual(f.destroyed, []);
  assert.deepEqual(f.fleet.readObservedComputerState(), running);
  const broken = bumpedFleet(t, FleetLifecycle, {
    save: () => Promise.reject(new Error("Workspace unavailable")),
  });
  await assert.rejects(broken.bump(check), /Workspace unavailable/);
  assert.equal(broken.runtime.running, true);
});

test("a Computer an operator gave up says what was lost, and since when", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { RuntimeRecovery } = await import("../dist/runtime-recovery.js");
  const f = bumpedFleet(t, FleetLifecycle);
  const ended = {
    runtimeId: "runtime-one",
    reason: "ended for a host update: its files could not be saved",
    code: "host_update_unsaved",
    exitedAt: f.clock.now,
  };
  f.runtime.running = false;
  assert.equal(f.fleet.runtimeExited("host-one", ended), true);
  await f.fleet.observe();
  assert.deepEqual(f.fleet.readObservedComputerState(), {
    state: "sleeping",
    reason:
      "its server had to be updated and this Computer's files could not be saved. No save is recorded, so work since it started can be lost.",
  });
  const recovery = new RuntimeRecovery(fromNodeSqlite(f.database));
  recovery.saved(f.backing, "runtime-one");
  const at = new Date(recovery.lastSavedAt(f.backing)).toUTCString();
  assert.deepEqual(f.fleet.readObservedComputerState(), {
    state: "sleeping",
    reason: `its server had to be updated and this Computer's files could not be saved. Changes since the last save, on ${at}, were lost.`,
  });
  recovery.started({
    runtimeId: "runtime-two",
    backing: f.backing,
    size: "default",
    startedAt: f.clock.now,
    recoveredFrom: { reason: ended.reason },
  });
  assert.match(
    recovery.reason("vm-host-one", "runtime-two"),
    /^The Computer was ended for a server update/,
  );
});

test("a crashed Computer says so while it is stopped, and a saved stop does not", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { RuntimeRecovery } = await import("../dist/runtime-recovery.js");
  const f = bumpedFleet(t, FleetLifecycle);
  const recovery = new RuntimeRecovery(fromNodeSqlite(f.database));
  recovery.started({
    runtimeId: "runtime-one",
    backing: f.backing,
    size: "default",
    startedAt: f.clock.now,
  });
  recovery.saved(f.backing, "runtime-one");
  const crash = {
    runtimeId: "runtime-one",
    reason: "VMM exited",
    exitedAt: f.clock.now,
  };
  f.runtime.running = false;
  assert.equal(f.fleet.runtimeExited("host-one", crash), true);
  await f.fleet.observe();
  const at = new Date(recovery.lastSavedAt(f.backing)).toUTCString();
  const sleeping = {
    state: "sleeping",
    reason: `it stopped unexpectedly. Changes since its last confirmed save, on ${at}, may be lost. Start it to go on with the saved files.`,
  };
  assert.deepEqual(f.fleet.readObservedComputerState(), sleeping);
  // The same exit after a stop that saved is the stop's own, not a crash.
  recovery.recordStop(f.backing, "runtime-one", "saved", crash.reason);
  assert.deepEqual(f.fleet.readObservedComputerState(), { state: "sleeping" });
  // An exit of a runtime this Computer never saw run claims nothing.
  assert.equal(
    recovery.endedUnsaved(f.backing, { ...crash, runtimeId: "other" }),
    undefined,
  );
  assert.match(
    recovery.endedUnsaved(f.backing, {
      ...crash,
      reason: "runtime deadline after 86400000 ms",
    }),
    /^it reached its time limit before its files/u,
  );
});

/** A Computer whose one runtime started, and saved once, on a VM host. */
async function savedRuntime(t, options) {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = bumpedFleet(t, FleetLifecycle, options);
  const recovery = new RuntimeRecovery(fromNodeSqlite(f.database));
  const started = (runtimeId) =>
    recovery.started({
      runtimeId,
      backing: f.backing,
      size: "default",
      startedAt: f.clock.now,
    });
  started("runtime-one");
  recovery.saved(f.backing, "runtime-one");
  return { ...f, recovery, started };
}
const mayBeLost =
  /^The server it ran on stopped unexpectedly\. Changes since its last confirmed save, on .+, may be lost\./u;

test("a runtime that vanished with its VM host is no saved stop", async (t) => {
  const f = await savedRuntime(t);
  // A restarted vmd knows nothing of the VMs that ended with it.
  Object.assign(f.runtime, { running: false, runtimeId: null, exit: null });
  assert.match((await f.fleet.readComputerState()).reason, mayBeLost);
  await f.fleet.observe();
  assert.match(f.fleet.readObservedComputerState().reason, mayBeLost);
  f.started("runtime-two");
  assert.match(
    f.recovery.reason("vm-host-one", "runtime-two"),
    /^The server it ran on stopped unexpectedly\..*Unsaved writes may be lost/u,
  );
});

test("a VM host that forgot a saved stop, or never ran the Computer, claims no loss", async (t) => {
  const f = await savedRuntime(t);
  const never = new RuntimeRecovery(
    fromNodeSqlite(new DatabaseSync(":memory:")),
  );
  never.started({
    runtimeId: "first",
    backing: f.backing,
    size: "default",
    startedAt: f.clock.now,
  });
  assert.equal(never.reason("vm-host-one", "first"), undefined);
  assert.equal(await f.bump(), "stopped");
  Object.assign(f.runtime, { running: false, runtimeId: null, exit: null });
  await f.fleet.observe();
  assert.deepEqual(f.fleet.readObservedComputerState(), madeRoom);
  assert.deepEqual(await f.fleet.readComputerState(), { state: "sleeping" });
  f.started("runtime-two");
  assert.equal(f.recovery.reason("vm-host-one", "runtime-two"), undefined);
});

test("a container host that tells of no end claims no loss", () => {
  const recovery = new RuntimeRecovery(
    fromNodeSqlite(new DatabaseSync(":memory:")),
  );
  const backing = { kind: "platform-container" };
  const start = { backing, size: "default", startedAt: 1 };
  recovery.started({ ...start, runtimeId: "first" });
  assert.equal(recovery.endedUnsaved(backing, null), undefined);
  // Its owner gave up what was unsaved and restarted it.
  recovery.started({ ...start, runtimeId: "second" });
  assert.equal(recovery.reason("platform-container", "second"), undefined);
});

test("a live host that names no stopped runtime still tells of the crash, not of a failed start", async (t) => {
  const f = await savedRuntime(t);
  Object.assign(f.runtime, {
    running: false,
    runtimeId: null,
    exit: { reason: "VMM exited", exitedAt: f.clock.now },
  });
  assert.match(
    (await f.fleet.readComputerState()).reason,
    /^it stopped unexpectedly\. Changes since/u,
  );
  f.recovery.recordStop(f.backing, "runtime-one", "saved", "destroyed");
  f.runtime.exit.reason = "Launch failed: no memory";
  assert.deepEqual(await f.fleet.readComputerState(), { state: "sleeping" });
});

test("a crash keeps the names of the files known to be unsaved", async (t) => {
  const f = await savedRuntime(t);
  const files = { paths: ["/workspace/disk.img"], total: 1 };
  f.recovery.leftUnsaved("vm-host-one", "runtime-one", files);
  Object.assign(f.runtime, {
    running: false,
    runtimeId: null,
    exit: { reason: "VMM exited", exitedAt: f.clock.now },
  });
  await f.fleet.observe();
  for (const state of [
    f.fleet.readObservedComputerState(),
    await f.fleet.readComputerState(),
  ]) {
    assert.deepEqual(state.unsavedFiles, files);
    assert.match(
      state.reason,
      /^it stopped unexpectedly\..*\/workspace\/disk\.img/u,
    );
    const nameless = computerReasonWithoutNames(state.reason);
    assert.match(nameless, /^it stopped unexpectedly\./u);
    assert.doesNotMatch(nameless, /disk\.img/u);
  }
});

test("a saved stop whose answer was lost stays a saved stop", async (t) => {
  const lost = () => {
    throw new Error("connection closed");
  };
  const f = await savedRuntime(t, { afterStop: lost });
  assert.deepEqual(await f.fleet.stopHostedComputer(), { state: "sleeping" });
  assert.deepEqual(f.fleet.readObservedComputerState(), { state: "sleeping" });

  // The host cannot be asked either: the stop fails, and the record stands.
  const silent = await savedRuntime(t, {
    afterStop: () => {
      silent.runtime.unreadable = true;
      lost();
    },
  });
  await assert.rejects(silent.fleet.stopHostedComputer(), /connection closed/u);
  silent.runtime.unreadable = false;
  await silent.fleet.observe();
  assert.deepEqual(silent.fleet.readObservedComputerState(), {
    state: "sleeping",
  });
});

for (const unreadable of [false, true])
  test(`a stop that never happened saves nothing for a later end${unreadable ? ", also when the host could not say so" : ""}`, async (t) => {
    const f = await savedRuntime(t, {
      destroyKeepsRunning: true,
      afterStop: () => {
        Object.assign(f.runtime, { exit: null, unreadable });
        throw new Error("connection closed");
      },
    });
    await assert.rejects(f.fleet.stopHostedComputer(), /connection closed/u);
    f.runtime.unreadable = false;
    // Only a host that could not answer has to be asked again.
    if (unreadable) await f.fleet.observe();
    assert.deepEqual(f.fleet.readObservedComputerState(), running);
    Object.assign(f.runtime, { running: false, runtimeId: null, exit: null });
    await f.fleet.observe();
    assert.match(f.fleet.readObservedComputerState().reason, mayBeLost);
  });

for (const later of ["save", "command"])
  test(`a ${later} after a stop nobody answered means that stop saved nothing for a later crash`, async (t) => {
    const f = await savedRuntime(t, {
      destroyKeepsRunning: true,
      afterStop: () => {
        Object.assign(f.runtime, { exit: null, unreadable: true });
        throw new Error("connection closed");
      },
    });
    await assert.rejects(f.fleet.stopHostedComputer(), /connection closed/u);
    f.runtime.unreadable = false;
    // The guest answers before the watch looks at the host again.
    if (later === "save") f.recovery.saved(f.backing, "runtime-one");
    else
      await f.fleet.run(hostGrant("sleeper"), f.backing, () =>
        Promise.resolve(f.runtime.runtimeId),
      );
    Object.assign(f.runtime, { running: false, runtimeId: null, exit: null });
    await f.fleet.observe();
    assert.match(f.fleet.readObservedComputerState().reason, mayBeLost);
  });

test("nobody pays for the hours a VM host was down", async (t) => {
  const { FleetLifecycle, computerKeepAwake } =
    await import("../dist/fleet/index.js");
  const { clock, database, backing, runtime, fleet, interval } = idleFleet(
    t,
    FleetLifecycle,
    { vm: true },
  );
  computerKeepAwake(fromNodeSqlite(database).sql, true);
  clock.now += 2 * minute;
  await fleet.observe();
  const lastSeen = clock.now;
  assert.equal(interval().observedAt, lastSeen);
  // Nobody can say when in these hours it ended, and it did not run in them.
  runtime.unreadable = true;
  clock.now += 5 * 60 * minute;
  fleet.usage.touchActivity(backing, clock.now);
  await assert.rejects(fleet.observe(), /VM host unreachable/u);
  Object.assign(runtime, {
    unreadable: false,
    running: false,
    runtimeId: null,
    exit: null,
  });
  await fleet.observe();
  assert.equal(interval().ended, true);
  assert.equal(interval().observedAt, lastSeen);
  // An owner's Restart closes the meter itself, at the same time.
  assert.equal(await fleet.endedAt("runtime-one", backing), lastSeen);
});

test("a host that was only out of reach still bills the time the Computer ran", async (t) => {
  const { FleetLifecycle, computerKeepAwake } =
    await import("../dist/fleet/index.js");
  const { clock, database, backing, runtime, fleet, interval } = idleFleet(
    t,
    FleetLifecycle,
    { vm: true },
  );
  computerKeepAwake(fromNodeSqlite(database).sql, true);
  runtime.unreadable = true;
  clock.now += 60 * minute;
  await assert.rejects(fleet.observe(), /VM host unreachable/u);
  runtime.unreadable = false;
  assert.equal(await fleet.endedAt("runtime-one", backing), null);
  await fleet.observe();
  assert.equal(interval().ended, false);
  assert.equal(interval().observedAt, clock.now);
});

test("stops waiting behind a third run one at a time and keep the owner's reason", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const saving = { now: 0, most: 0 };
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async () => {
      saving.most = Math.max(saving.most, ++saving.now);
      await setImmediate();
      saving.now--;
      if (saves++ === 0) throw new Error("Workspace unavailable");
    },
  });
  let saves = 0;
  const first = f.bump();
  const waiting = [f.bump(), f.bump()];
  await assert.rejects(first, /Workspace unavailable/);
  assert.deepEqual(await Promise.all(waiting), ["stopped", "superseded"]);
  assert.equal(saving.most, 1, "two stops never save at once");
  assert.deepEqual(f.destroyed, ["owner restart"]);
  assert.deepEqual(f.fleet.readObservedComputerState(), madeRoom);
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
    assert.equal(f.fleet.usage.plannedStopCause(), null);
  });

for (const [how, end, reason] of [
  [
    "a start's own time limit",
    (f) => f.bump({ cause: "runtime-limit" }),
    "it reached the longest time one run can last. Your files were saved, except: /workspace/a.raw, /workspace/b.raw, /workspace/c.raw and 22 more. Programs that were running have ended.",
  ],
  [
    "a Team key's Stop, which nobody can answer for,",
    (f) => f.fleet.stopHostedComputer({ leavesSkippedFiles: true }),
    "Your files were saved, except: /workspace/a.raw, /workspace/b.raw, /workspace/c.raw and 22 more.",
  ],
  [
    "idle Sleep",
    (f) => {
      f.clock.now += 24 * 60 * 60_000;
      return f.fleet.stopIdleRuntime("runtime-one");
    },
    "Your files were saved, except: /workspace/a.raw, /workspace/b.raw, /workspace/c.raw and 22 more.",
  ],
])
  test(`${how} goes ahead and names the files it could not save`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const { RuntimeRecovery } = await import("../dist/runtime-recovery.js");
    const unsavedFiles = {
      paths: ["a", "b", "c", "d"].map((name) => `/workspace/${name}.raw`),
      total: 25,
    };
    const f = bumpedFleet(t, FleetLifecycle, {
      save: async (fleet) => {
        const recovery = new RuntimeRecovery(fromNodeSqlite(fleet.database));
        recovery.saved(fleet.backing, "runtime-one");
        recovery.leftUnsaved("vm-host-one", "runtime-one", unsavedFiles);
      },
    });
    await end(f);
    assert.equal(f.runtime.running, false);
    assert.deepEqual(f.fleet.readObservedComputerState(), {
      state: "sleeping",
      reason,
      unsavedFiles,
    });
    // The next runtime starts with a clean list and says once what was lost.
    const recovery = new RuntimeRecovery(fromNodeSqlite(f.database));
    recovery.started({
      runtimeId: "runtime-two",
      backing: f.backing,
      size: "default",
      startedAt: f.clock.now,
    });
    assert.equal(recovery.unsavedFiles("vm-host-one"), null);
    assert.equal(
      recovery.reason("vm-host-one", "runtime-two"),
      "These files could not be saved when it last stopped and are gone: /workspace/a.raw, /workspace/b.raw, /workspace/c.raw and 22 more.",
    );
  });

test("saved files that only miss the Computer's own disk are named while it runs, and no stop asks or tells of a loss", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { RuntimeRecovery } = await import("../dist/runtime-recovery.js");
  const files = { paths: ["/workspace/rows.db"], total: 1 };
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async (fleet) => {
      const recovery = new RuntimeRecovery(fromNodeSqlite(fleet.database));
      recovery.leftUnplaced("vm-host-one", "runtime-one", files);
      recovery.saved(fleet.backing, "runtime-one");
    },
  });
  const recovery = new RuntimeRecovery(fromNodeSqlite(f.database));
  recovery.leftUnplaced("vm-host-one", "runtime-one", files);
  assert.equal(
    recovery.reason("vm-host-one", "runtime-one"),
    "These files are saved, but could not be put on this Computer's disk, which may be full: /workspace/rows.db.",
  );
  assert.equal(recovery.unsavedFiles("vm-host-one"), null);
  // A person's Stop goes ahead without a question.
  assert.deepEqual(await f.fleet.stopHostedComputer(), { state: "sleeping" });
  assert.deepEqual(f.fleet.readObservedComputerState(), { state: "sleeping" });
  const start = {
    backing: f.backing,
    size: "default",
    startedAt: f.clock.now,
  };
  recovery.started({ ...start, runtimeId: "runtime-two" });
  assert.equal(recovery.reason("vm-host-one", "runtime-two"), undefined);

  // Beside lost files with long names, a reason keeps within its bound.
  const long = {
    paths: ["a", "b", "c"].map((name) => `/${name.repeat(400)}`),
    total: 3,
  };
  recovery.leftUnsaved("vm-host-one", "runtime-two", long);
  recovery.started({ ...start, runtimeId: "runtime-three" });
  recovery.leftUnplaced("vm-host-one", "runtime-three", long);
  const both = recovery.reason("vm-host-one", "runtime-three");
  assert.match(both, /are gone: .*Some files are saved, but could not/u);
  assert.ok(both.length <= 1_024);
  recovery.leftUnplaced("vm-host-one", "runtime-three", null);
  assert.match(
    recovery.reason("vm-host-one", "runtime-three"),
    /are gone: [^:]*\.$/u,
  );
});

test("a save that failed to store files ends nothing but an agreed Stop, a suspension, or the host", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { RuntimeRecovery } = await import("../dist/runtime-recovery.js");
  const { ComputerFilesNotStoredError } =
    await import("../dist/unsaved-files.js");
  const failing = {
    save: async (fleet, options) => {
      const files = { paths: ["/workspace/a.db"], total: 1, failed: 1 };
      const recovery = new RuntimeRecovery(fromNodeSqlite(fleet.database));
      recovery.leftUnsaved("vm-host-one", "runtime-one", files);
      if (options?.asksOwner !== true) throw new ComputerFilesNotStoredError(1);
      recovery.saved(fleet.backing, "runtime-one");
    },
  };
  const f = bumpedFleet(t, FleetLifecycle, failing);
  f.clock.now += 24 * 60 * 60_000;
  await assert.rejects(f.fleet.stopIdleRuntime("runtime-one"));
  await assert.rejects(f.bump({ cause: "runtime-limit" }));
  assert.deepEqual(f.destroyed, []);
  const refused = await f.fleet.stopHostedComputer().catch((error) => error);
  assert.equal(refused.name, "ComputerLosesFilesError");
  assert.deepEqual(f.destroyed, []);
  assert.deepEqual(
    await f.fleet.stopHostedComputer({
      agreed: {
        runtimeId: "runtime-one",
        losingFiles: refused.confirmation,
      },
    }),
    { state: "sleeping" },
  );
  assert.equal(f.runtime.running, false);
  assert.equal(
    f.fleet.readObservedComputerState().reason,
    "Your files were saved, except: /workspace/a.db.",
  );

  // Suspension saves what it can, and ends it after two hours of that.
  const suspended = bumpedFleet(t, FleetLifecycle, failing);
  t.mock.method(console, "error", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  await suspended.fleet.stopAll("Team suspended");
  assert.equal(suspended.runtime.running, true);
  suspended.clock.now += forcedSaveCeiling;
  assert.deepEqual(await suspended.fleet.stopAll("Team suspended"), []);
  assert.equal(suspended.runtime.running, false);

  // The VM host's own end at a start's time limit asks nobody.
  const ended = bumpedFleet(t, FleetLifecycle, failing);
  await assert.rejects(ended.bump({ cause: "runtime-limit" }));
  ended.runtime.running = false;
  assert.equal(
    ended.fleet.runtimeExited("host-one", {
      runtimeId: "runtime-one",
      reason: "destroyed",
      exitedAt: ended.clock.now,
    }),
    true,
  );
  await ended.fleet.observe();
  assert.equal(
    ended.fleet.readObservedComputerState().reason,
    "These files were not saved: /workspace/a.db.",
  );
});

test("a guest's report is bounded and printable, and a bad one is refused", async () => {
  const { readUnsavedFiles } = await import("../dist/unsaved-files.js");
  const { computerUnsavedFilesText } =
    await import("@fungi.computer/agar/computer-contracts");
  assert.equal(readUnsavedFiles(undefined), null);
  assert.equal(readUnsavedFiles({ paths: [], total: 0 }), null);
  const long = `/workspace/${"x".repeat(5_000)}/end.raw`;
  const files = readUnsavedFiles({
    paths: ["/workspace/a\u202Eb\n.raw", long],
    total: 1,
  });
  assert.equal(files.paths[0], "/workspace/a\uFFFDb\uFFFD.raw");
  assert.equal(files.paths[1].length, 1_024);
  assert.match(files.paths[1], /\/end\.raw$/u);
  assert.equal(files.total, 2);
  assert.ok(computerUnsavedFilesText(files).length < 1_024);
  assert.throws(() =>
    readUnsavedFiles({ paths: Array(21).fill("/workspace/a"), total: 21 }),
  );
});

for (const [cause, reason] of [
  ["host-update", "it was stopped for an update."],
  ["runtime-limit", "it reached the longest time one run can last."],
  [
    "usage-refused",
    "its usage could not be charged to the Team. Check the Team's credit.",
  ],
  ["usage-unrecorded", "Fungi could not record its usage."],
])
  test(`a planned stop for ${cause} says so and is never read as a crash`, async (t) => {
    const { FleetLifecycle } = await import("../dist/fleet/index.js");
    const { RuntimeRecovery } = await import("../dist/runtime-recovery.js");
    const f = bumpedFleet(t, FleetLifecycle);
    const recovery = new RuntimeRecovery(fromNodeSqlite(f.database));
    recovery.saved(f.backing, "runtime-one");
    assert.equal(await f.bump({ cause }), "stopped");
    assert.deepEqual(f.fleet.readObservedComputerState(), {
      state: "sleeping",
      reason: `${reason} Your files were saved. Programs that were running have ended.`,
    });
    // vmd's exit words reach the next start; a saved stop is not a crash.
    recovery.started({
      runtimeId: "runtime-two",
      backing: f.backing,
      recoveredFrom: { reason: f.destroyed[0], exitedAt: f.clock.now },
    });
    assert.equal(recovery.reason("vm-host-one", "runtime-two"), undefined);
  });

test("only an idle Computer is stopped when others could make the room", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let saves = 0;
  const f = bumpedFleet(t, FleetLifecycle, { save: async () => void saves++ });
  const ask = () => f.bump({ onlyIfIdle: true });
  assert.equal(await ask(), "in-use", "it was used a moment ago");
  f.clock.now += 11 * minute;
  f.processes.running = true;
  assert.equal(await ask(), "in-use", "a command is still running");
  f.processes.running = false;
  const { computerKeepAwake } = await import("../dist/fleet/keep-awake.js");
  computerKeepAwake(fromNodeSqlite(f.database).sql, true);
  assert.equal(
    await f.bump({ onlyIfIdle: true, cause: "host-update" }),
    "in-use",
    "Keep awake still holds it against a stop that waits for idle",
  );
  assert.equal(saves, 0, "a declined ask never saves");
  assert.equal(await ask(), "stopped", "but not against a paying Team's room");
  assert.equal(saves, 2);
});

/** A terminal or SSH upgrade as the Worker relays it, with both ends in view. */
function attachSession(t, fleet, backing) {
  class End extends EventTarget {
    readyState = WebSocket.OPEN;
    closed = undefined;
    frames = [];
    accept() {
      this.accepted = true;
    }
    send(frame) {
      this.frames.push(frame);
    }
    close(code, reason) {
      this.readyState = WebSocket.CLOSED;
      this.closed = { code, reason };
    }
  }
  const guest = new End();
  const ends = [new End(), new End()];
  const NativeResponse = Response;
  globalThis.WebSocketPair = class {
    0 = ends[0];
    1 = ends[1];
  };
  // Node's Response takes no 101; the relay only hands this one back.
  globalThis.Response = function (body, init) {
    return { ...init, body };
  };
  t.after(() => delete globalThis.WebSocketPair);
  try {
    fleet.trackResponse(
      backing,
      { webSocket: guest, body: null, headers: new Headers() },
      { terminal: true },
    );
  } finally {
    globalThis.Response = NativeResponse;
  }
  return {
    traffic: () =>
      ends[1].dispatchEvent(new MessageEvent("message", { data: "ping" })),
    closed: () => ends[1].closed,
  };
}

test("an idle SSH or terminal session with Keep awake does not hold a free Computer's room", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const guest = { lastActive: 0 };
  const f = bumpedFleet(t, FleetLifecycle, {
    inventory: async () => [
      { id: "sleeper", runtimeId: "runtime-one", ...guest },
    ],
  });
  const { computerKeepAwake } = await import("../dist/fleet/keep-awake.js");
  computerKeepAwake(fromNodeSqlite(f.database).sql, true);
  const session = attachSession(t, f.fleet, f.backing);
  f.clock.now += 3 * minute;
  guest.lastActive = f.clock.now;
  assert.equal(
    await f.bump({ onlyIfIdle: true }),
    "in-use",
    "work in the guest still spares it",
  );
  assert.equal(session.closed(), undefined);
  f.clock.now += 2 * minute;
  // ssh's keepalive: traffic on the socket, no work in the guest.
  session.traffic();
  assert.equal(await f.bump({ onlyIfIdle: true }), "stopped");
  assert.equal(f.files.workspace, "last terminal edit");
  assert.deepEqual(session.closed(), {
    code: 4409,
    reason:
      "A paying Team needed the room on this server. Your Workspace is saved.",
  });
});

test("a command that just ended spares a Computer with a session open", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  // A light command never moves the guest's clock.
  const f = bumpedFleet(t, FleetLifecycle, {
    inventory: async () => [
      { id: "sleeper", runtimeId: "runtime-one", lastActive: 0 },
    ],
  });
  attachSession(t, f.fleet, f.backing);
  f.clock.now += 3 * minute;
  await f.fleet.run(hostGrant("sleeper"), f.backing, async () => "read");
  f.clock.now += 30_000;
  assert.equal(await f.bump({ onlyIfIdle: true }), "in-use");
  f.clock.now += 2 * minute;
  assert.equal(await f.bump({ onlyIfIdle: true }), "stopped");
});

test("a Computer gives way to a paying Team after two idle minutes, not before", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { plannedStopReason } = await import("../dist/fleet/lifecycle.js");
  const f = bumpedFleet(t, FleetLifecycle);
  f.clock.now += 2 * minute - 1_000;
  assert.equal(await f.bump({ onlyIfIdle: true }), "in-use");
  f.clock.now += 1_000;
  assert.equal(await f.bump({ onlyIfIdle: true }), "stopped");
  assert.equal(f.files.workspace, "last terminal edit");
  assert.equal(
    plannedStopReason("made-room"),
    "a paying Team needed the room on its full server, so it was put to sleep. Your files were saved. Programs that were running have ended. Start it again when you like: it starts when there is room, and with added credit it goes first.",
  );
});

test("a Computer whose guest cannot say whether it works never gives way", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let unread = true;
  const f = bumpedFleet(t, FleetLifecycle, {
    inventory: async () => {
      if (unread) throw new Error("The VM host did not answer");
      return [];
    },
  });
  f.clock.now += 3 * minute;
  assert.equal(await f.bump({ onlyIfIdle: true }), "in-use");
  assert.deepEqual(f.destroyed, []);
  unread = false;
  assert.equal(await f.bump({ onlyIfIdle: true }), "stopped");
});

test("a stop that no longer waits for idle interrupts a command, with its files saved", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = bumpedFleet(t, FleetLifecycle);
  await f.fleet.run(hostGrant("sleeper"), f.backing, async () => {
    assert.equal(await f.bump({ onlyIfIdle: true }), "in-use");
    assert.equal(await f.bump(), "stopped");
  });
  assert.equal(f.files.workspace, "last terminal edit");
});

test("a container is saved and ended for unrecorded usage without a VM host", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = bumpedFleet(t, FleetLifecycle, { vm: false });
  assert.equal(await f.bump({ cause: "made-room" }), "superseded");
  assert.equal(
    await f.bump({ cause: "usage-unrecorded", hostId: undefined }),
    "stopped",
  );
  assert.equal(f.files.workspace, "last terminal edit");
  assert.equal(f.runtime.running, false);
});

test("running time nobody recorded grows until a usage fact is taken", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = bumpedFleet(t, FleetLifecycle);
  f.processes.running = true;
  f.clock.now += 9 * minute;
  await f.fleet.observe();
  assert.equal(f.fleet.usage.unmeteredMs("runtime-one"), 9 * minute);
  f.fleet.usage.acknowledge(f.fleet.usage.pending());
  assert.equal(f.fleet.usage.unmeteredMs("runtime-one"), 0);
  f.clock.now += 2 * minute;
  await f.fleet.observe();
  assert.equal(f.fleet.usage.unmeteredMs("runtime-one"), 2 * minute);
  assert.equal(f.fleet.usage.unmeteredMs("runtime-gone"), 0);
});

test("a command sent during the save waits and then runs", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const saving = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const f = bumpedFleet(t, FleetLifecycle, {
    save: async () => {
      saving.resolve();
      await saved.promise;
    },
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
  new ComputerRuntimeUsage(fromNodeSqlite(f.database).sql, 60_000).plannedStop(
    "runtime-one",
    "made-room",
  );
  // The stop never left: the VM is seen running, so nothing made room.
  await f.fleet.observe();
  assert.equal(f.fleet.usage.plannedStopCause(), null);
  // The stop did leave: the VM is gone and its owner reads why.
  f.fleet.usage.plannedStop("runtime-one", "made-room");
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
  const stop = f.fleet.stopAll("Team suspension");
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
test("a runtime answered while starts are paused is metered like any other", async () => {
  const sent = [];
  const { MeteredContainerHost } =
    await import("../dist/metered-container-host.js");
  const reported = [];
  const host = {
    start: async (env, enableInternet) => {
      sent.push({ env, enableInternet });
      return { runtimeId: "let-through" };
    },
  };
  let answer = (_action, boot) => boot();
  const metered = new MeteredContainerHost(
    host,
    { kind: "on-box-vm", hostId: "lab" },
    () => "default",
    ({ runtimeId }) => void reported.push(runtimeId),
    () => ({ SETTING: "own" }),
    undefined,
    (action, boot) => answer(action, boot),
  );
  await metered.start({ ASKED: "too" }, true);
  assert.deepEqual(sent, [
    { env: { SETTING: "own", ASKED: "too" }, enableInternet: true },
  ]);
  // One that ran already, whose boot nobody saw end.
  answer = async () => ({ runtimeId: "ran-already" });
  await metered.start({}, false);
  answer = () => Promise.reject(new Error("waits"));
  await assert.rejects(metered.start({}, false), /waits/);
  assert.equal(sent.length, 1);
  assert.deepEqual(reported, ["let-through", "ran-already"]);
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
    test(`idle stop saves twice (${vm ? "VM" : "platform"}, ${durable ? "durable job" : "direct"})`, async (t) => {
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
        assert.equal(saves, 2);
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

test("the one native alarm serves the runtime watch and a copy retry, neither starving the other", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let alarm = null;
  const slot = {
    getAlarm: async () => alarm,
    setAlarm: async (due) => {
      alarm = due;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    transaction: async (body) => body(),
  };
  const fixture = idleFleet(t, FleetLifecycle, { vm: true, alarmSlot: slot });
  const tracker = new PullPendingTracker(
    fromNodeSqlite(fixture.database),
    (due) => new DurableWakes({ storage: slot, sources: [] }).poke(due),
  );
  let retries = 0;
  /** What the Hub's alarm does; the platform has consumed the alarm by then. */
  const fire = async () => {
    fixture.clock.now = alarm;
    alarm = null;
    await fixture.fleet.keepRuntimeWatch();
    await tracker.runDue(async () => {
      retries++;
      tracker.scheduler.clear("vm-host-one");
      return null;
    });
  };
  const retryAt = (notBefore) =>
    tracker.scheduler.schedule({
      backend: "vm-host-one",
      attempt: 1,
      notBefore,
    });
  try {
    await fixture.fleet.keepRuntimeWatch();
    const watchEvery = alarm - fixture.clock.now;

    // A retry due before the watch brings the alarm forward.
    const early = fixture.clock.now + 1;
    await retryAt(early);
    assert.equal(alarm, early);
    await fire();
    assert.equal(retries, 1);
    assert.equal(alarm, early + watchEvery, "the watch is armed again");

    // A retry due after the watch waits, and survives the watch's firing.
    const late = alarm + 1;
    await retryAt(late);
    assert.equal(alarm, late - 1);
    await fire();
    assert.equal(retries, 1);
    assert.equal(alarm, late, "the retry is armed again");
    await fire();
    assert.equal(retries, 2);
    assert.equal(alarm, late + watchEvery);
  } finally {
    fixture.database.close();
  }
});

test("a host's word that a certificate could not be renewed reaches the owner", async (t) => {
  const { answerHostTrustEnding } = await import("../dist/fleet/index.js");
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  const storage = fromNodeSqlite(database);
  const backends = [{ kind: "on-box-vm", hostId: "one" }];
  const tell = (endsAt, hostId = "one") =>
    answerHostTrustEnding(
      new globalThis.Request(
        `https://computer.test/__vm/${hostId}/trust-ending`,
        {
          method: "POST",
          body: JSON.stringify({ runtimeId: "runtime-one", endsAt }),
        },
      ),
      backends,
      storage,
    );
  const recovery = new RuntimeRecovery(storage);
  const notice = (runtimeId = "runtime-one") =>
    recovery.reason("vm-one", runtimeId);

  assert.equal((await tell(Date.UTC(2027, 0, 24), "two")).status, 404);
  assert.equal(notice(), undefined);
  assert.equal((await tell(Date.UTC(2099, 0, 24))).status, 204);
  assert.match(
    notice(),
    /could not be renewed while it runs and stops working on .* 2099 .*Restart this Computer/u,
  );
  // A restart is a new runtime with the current certificate.
  assert.equal(notice("runtime-two"), undefined);
  await tell(null);
  assert.equal(notice(), undefined);
});

test("a Computer attached to a retired VM host can be deleted once no VM is on record there", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { OnBoxVmHostUnregisteredError } = await import("../dist/on-box-vm.js");
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: {
      attachedBackends: () => [
        { kind: "on-box-vm", hostId: "host-one" },
        { kind: "on-box-vm", hostId: "host-retired" },
      ],
    },
    hostFor: (hostId) => {
      if (hostId === "host-retired")
        throw new OnBoxVmHostUnregisteredError(hostId);
    },
  });
  try {
    assert.deepEqual(await f.fleet.stopAll("Team erasure", "no-save"), []);
    assert.deepEqual(f.destroyed, ["destroyed"]);
    assert.deepEqual(
      f.fleet
        .takeFacts()
        .flatMap((fact) => (fact.kind === "diagnostic" ? [fact.event] : [])),
      ["computer_erasure_host_retired"],
    );
  } finally {
    f.database.close();
  }
});

test("a delete finishes without a retired VM host that still has a VM on record, and says so", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { OnBoxVmHostUnregisteredError } = await import("../dist/on-box-vm.js");
  const f = idleFleet(t, FleetLifecycle, {
    vm: true,
    backend: {
      attachedBackends: () => [{ kind: "on-box-vm", hostId: "host-one" }],
    },
    hostFor: (hostId) => {
      throw new OnBoxVmHostUnregisteredError(hostId);
    },
  });
  try {
    assert.deepEqual(await f.fleet.stopAll("Team erasure", "no-save"), []);
    assert.deepEqual(f.fleet.usage.open(), []);
    assert.ok(
      f.fleet
        .takeFacts()
        .some((fact) => fact.event === "computer_erasure_vm_left_behind"),
    );
  } finally {
    f.database.close();
  }
});

test("a busy Stop leaves a running command and waiting Start unchanged", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const entered = Promise.withResolvers();
  const releaseCommand = Promise.withResolvers();
  const releaseStart = Promise.withResolvers();
  let startSignal;
  let closes = 0;
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => ({
        push: (_id, { signal }) => {
          startSignal = signal;
          entered.resolve();
          return new Promise((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
            void releaseStart.promise.then(resolve, reject);
          });
        },
        check: async () => undefined,
        close: async () => {
          closes++;
        },
      }),
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
    },
  });
  const command = f.fleet.run(
    hostGrant("sleeper"),
    f.backing,
    () => releaseCommand.promise,
  );
  const starting = f.fleet
    .startHostedComputer((_backing, run) => run())
    .catch((cause) => cause);
  try {
    await entered.promise;
    assert.deepEqual(await f.fleet.stopHostedComputer(), { error: "busy" });
    assert.equal(startSignal.aborted, false);
    releaseStart.resolve();
    assert.deepEqual(await starting, { state: "running" });
    assert.equal(
      closes,
      0,
      "a busy refusal must not cut another command's transport",
    );
    assert.deepEqual(f.destroyed, []);
    assert.equal(f.runtime.running, true);
  } finally {
    releaseStart.resolve();
    releaseCommand.resolve();
    await command;
    await starting;
    f.database.close();
  }
});

for (const [label, saveOnly] of [
  ["checkpoint", true],
  ["double save", false],
]) {
  test(
    "a held " + label + " is pending hosted work until its real save finishes",
    async (t) => {
      const { FleetLifecycle } = await import("../dist/fleet/index.js");
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const f = bumpedFleet(t, FleetLifecycle, {
        save: async () => {
          entered.resolve();
          await release.promise;
        },
      });
      const saving = f.bump(saveOnly ? { saveOnly: true } : {});
      try {
        await entered.promise;
        assert.equal(
          f.fleet.hasPendingOperations,
          true,
          "Stop/cancel must see the save as hosted work, not cut its Workspace",
        );
      } finally {
        release.resolve();
        await saving;
      }
      assert.equal(f.fleet.hasPendingOperations, false);
    },
  );
}

test("a cancelled partial restore never turns unsent saved files into tombstones", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const guest = await stuckStartingGuest(t);
  guest.connect();
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => guest.workspace,
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
      describeBackends: () => [],
      attachedBackends: () => [{ kind: "platform-container" }],
    },
  });
  const paths = ["/workspace/AGENTS.md"];
  for (let file = 0; file * 8 * 1024 * 1024 < storeBytes; file++)
    paths.push("/workspace/large-" + file);
  const saved = async () =>
    Promise.all(
      paths.map(
        async (path) =>
          new Uint8Array(
            await new Response(
              await guest.workspace.fs.readFile(path),
            ).arrayBuffer(),
          ),
      ),
    );
  const before = await saved();
  const deletions = () =>
    guest.workspace.db.all(
      "SELECT rev, path FROM vfs_changes WHERE op = 'delete' ORDER BY rev, path",
    );
  assert.deepEqual(deletions(), []);
  const starting = f.fleet
    .startHostedComputer((backing, run) =>
      f.fleet.run(hostGrant("sleeper"), backing, run, "start"),
    )
    .catch((cause) => cause);
  const releaseCommand = Promise.withResolvers();
  let command;
  try {
    for (
      let turn = 0;
      turn < 512 &&
      guest.guestCopiedBytes() < Math.min(storeBytes / 2, 8 * 1024 * 1024);
      turn++
    ) {
      guest.release();
      await settle(2);
    }
    assert.ok(
      guest.guestCopiedBytes() >= Math.min(storeBytes / 2, 8 * 1024 * 1024),
      "real guest received part of the restore's objects",
    );
    assert.ok(guest.guestCopiedBytes() < storeBytes, "restore is not complete");
    assert.throws(
      () => guest.guestText("/workspace/AGENTS.md"),
      { code: "ENOENT" },
      "paths are committed only after the object stream",
    );
    command = f.fleet.run(
      hostGrant("sleeper"),
      f.backing,
      () => releaseCommand.promise,
    );
    // Exercise an already-admitted cancellation, not a new busy refusal.
    await f.fleet.cancelStarting();
    assert.equal((await starting).name, "ComputerStartCancelledError");
    assert.equal(f.runtime.running, true);
    await guest.workspace.pull("container");
    assert.ok(
      guest.guestCopiedBytes() < storeBytes,
      "pull did not first finish the restore",
    );
    assert.throws(() => guest.guestText("/workspace/AGENTS.md"), {
      code: "ENOENT",
    });
    assert.deepEqual(
      await saved(),
      before,
      "a later pull cannot delete or replace any saved file",
    );
    assert.deepEqual(deletions(), [], "no unsent path became a host tombstone");
    assert.equal(f.runtime.running, true);
  } finally {
    guest.releaseAll();
    releaseCommand.resolve();
    await command;
    await starting;
    f.database.close();
  }
});

test("a metered replacement records its open runtime id before Start resolves", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const { MeteredContainerHost } =
    await import("../dist/metered-container-host.js");
  const report = Promise.withResolvers();
  let settled = false;
  let metered;
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => ({
        push: async () => {
          await metered.start({}, false);
        },
        check: async () => undefined,
        close: async () => undefined,
      }),
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
    },
  });
  f.fleet.usage.endForRestart("runtime-one", f.clock.now);
  metered = new MeteredContainerHost(
    { start: async () => ({ runtimeId: "replacement-runtime" }) },
    f.backing,
    () => "default",
    async (start) => {
      await report.promise;
      f.fleet.containerRuntimeStarted(start);
    },
  );
  const starting = f.fleet
    .startHostedComputer((_backing, run) => run())
    .then((state) => {
      settled = true;
      assert.equal(f.fleet.openRuntimeId(f.backing), "replacement-runtime");
      return state;
    });
  try {
    await settle();
    assert.equal(
      settled,
      false,
      "Start waits for the real metered host's report",
    );
    report.resolve();
    assert.deepEqual(await starting, { state: "running" });
  } finally {
    report.resolve();
    await starting;
    f.database.close();
  }
});

test("a returned checkpoint keeps its save scope until the write barrier is released", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const guest = await stuckStartingGuest(t);
  guest.connect();
  guest.releaseAll();
  const f = idleFleet(t, FleetLifecycle, { vm: false });
  // The same protected lifetime hook supplied by Hub's Computer runtime.
  guest.computer.beginWorkspaceSave = () => f.fleet.beginWorkspaceSave();
  const checkpoint = await guest.computer.save({ holdWrites: true });
  try {
    assert.equal(
      f.fleet.hasPendingOperations,
      true,
      "a returned checkpoint is still held work",
    );
    checkpoint.assertHeld();
  } finally {
    checkpoint[Symbol.dispose]();
    f.database.close();
  }
  assert.equal(f.fleet.hasPendingOperations, false);
});

test("a cancelled Start can unwind after Stop claims maintenance before admission", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const admitted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => ({ close: async () => undefined }),
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
      describeBackends: () => [],
      attachedBackends: () => [{ kind: "platform-container" }],
    },
  });
  const starting = f.fleet
    .startHostedComputer(async (backing, run) => {
      admitted.resolve();
      await release.promise;
      return f.fleet.run(hostGrant("sleeper"), backing, run, "start");
    })
    .catch((cause) => cause);
  await admitted.promise;
  const stopping = f.fleet.stopHostedComputer({});
  release.resolve();
  try {
    assert.equal((await starting).name, "ComputerStartCancelledError");
    assert.deepEqual(await stopping, { state: "sleeping" });
  } finally {
    f.database.close();
  }
});

test("an unnamed live VM observation keeps the old meter and reservation even during a save", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const f = idleFleet(t, FleetLifecycle, { vm: true });
  const save = f.fleet.beginWorkspaceSave();
  f.fleet.takeFacts();
  f.runtime.runtimeId = null;
  try {
    assert.deepEqual(await f.fleet.observe(), [f.backing]);
    assert.equal(f.fleet.openRuntimeId(f.backing), "runtime-one");
    assert.equal(await f.fleet.endedAt("runtime-one", f.backing), null);
    assert.equal(
      f.fleet.takeFacts().some((fact) => fact.kind === "reservation.release"),
      false,
    );
    f.runtime.runtimeId = "replacement-runtime";
    assert.deepEqual(await f.fleet.observe(), []);
    assert.equal(f.fleet.openRuntimeId(f.backing), undefined);
  } finally {
    save[Symbol.dispose]();
    f.database.close();
  }
});

test("owner Stop waits for its real save behind a terminal save and keeps the guest bytes", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  let held;
  const guest = await stuckStartingGuest(t, { scan: () => held?.promise });
  guest.connect();
  guest.releaseAll();
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => guest.workspace,
      syncRecycledWorkspace: (_backing, _runtimeId, options) =>
        guest.computer.save(options),
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
      describeBackends: () => [],
      attachedBackends: () => [{ kind: "platform-container" }],
    },
  });
  guest.computer.beginWorkspaceSave = () => f.fleet.beginWorkspaceSave();
  await guest.computer.save();
  held = Promise.withResolvers();
  guest.guestWrite("/workspace/terminal.txt", "typed before Stop");
  const saving = guest.computer.save();
  await settle(40);
  const stopping = f.fleet.stopHostedComputer();
  try {
    await settle(40);
    assert.equal(f.fleet.hasPendingCommands(), false);
    assert.equal(f.fleet.hasPendingOperations, true);
    assert.deepEqual(
      f.destroyed,
      [],
      "Stop cannot cut the save it needs before destroying",
    );
    held.resolve();
    held = undefined;
    await saving;
    assert.deepEqual(await stopping, { state: "sleeping" });
    assert.equal(
      await new Response(
        await guest.workspace.fs.readFile("/workspace/terminal.txt"),
      ).text(),
      "typed before Stop",
    );
    assert.equal(f.fleet.hasPendingOperations, false);
  } finally {
    held?.resolve();
    await Promise.allSettled([saving, stopping]);
    f.database.close();
  }
});

test("owner Stop cancels a waiting Start while a held save keeps its shared Workspace open", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const entered = Promise.withResolvers();
  let signal;
  let closes = 0;
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => ({
        push: (_id, options) => {
          signal = options.signal;
          entered.resolve();
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
        check: async () => undefined,
        close: async () => {
          closes++;
        },
      }),
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
      describeBackends: () => [],
      attachedBackends: () => [{ kind: "platform-container" }],
    },
  });
  const saving = f.fleet.beginWorkspaceSave();
  const starting = f.fleet
    .startHostedComputer((_backing, run) => run())
    .catch((cause) => cause);
  try {
    await entered.promise;
    assert.deepEqual(await f.fleet.stopHostedComputer(), { state: "sleeping" });
    assert.equal(signal.aborted, true);
    assert.equal((await starting).name, "ComputerStartCancelledError");
    assert.equal(f.fleet.hasPendingOperations, true);
    assert.equal(
      closes,
      0,
      "cancelling Start must not close another save's Workspace",
    );
    assert.equal(f.destroyed.length, 1);
  } finally {
    saving[Symbol.dispose]();
    await starting;
    f.database.close();
  }
});

test("an open terminal with frozen sync never turns repeated saves into running commands", async (t) => {
  const { FleetLifecycle } = await import("../dist/fleet/index.js");
  const guest = await stuckStartingGuest(t);
  guest.connect();
  guest.releaseAll();
  const f = idleFleet(t, FleetLifecycle, {
    vm: false,
    backend: {
      workspace: () => guest.workspace,
      requireHostedRoute: () => ({
        id: "container",
        backing: { kind: "platform-container" },
      }),
      describeBackends: () => [],
      attachedBackends: () => [{ kind: "platform-container" }],
    },
  });
  guest.computer.beginWorkspaceSave = () => f.fleet.beginWorkspaceSave();
  await guest.computer.save();
  guest.freeze();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const terminal = guest.computer.terminalAttached(
    { kind: "platform-container" },
    () => "r1",
  );
  let savingSeconds = 0;
  try {
    for (let second = 0; second < 65; second++) {
      terminal.traffic();
      f.clock.now += 1_000;
      t.mock.timers.tick(1_000);
      await settle(5);
      if (f.fleet.hasPendingOperations) savingSeconds++;
      assert.equal(f.fleet.hasPendingCommands(), false);
    }
    assert.ok(
      savingSeconds > 50,
      "the real TerminalSync must have repeatedly saved the frozen guest",
    );
  } finally {
    terminal.detach();
    await guest.workspace.close();
    for (let turn = 0; turn < 3; turn++) {
      f.clock.now += 30_000;
      t.mock.timers.tick(30_000);
      await settle(20);
    }
    assert.equal(f.fleet.hasPendingOperations, false);
    f.database.close();
  }
});

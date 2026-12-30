/* global fetch */
import { guestDaemonSignalSource } from "./guest-daemon-signal.ts";
import { execFile } from "node:child_process";
import process from "node:process";
import { promisify } from "node:util";
import { fileURLToPath, URL } from "node:url";
import assert from "node:assert/strict";
import console from "node:console";
import { setTimeout as delay } from "node:timers/promises";
import { proofWorkers } from "./proof-worker.mjs";
import { proofClient, proofFailure } from "./proof-client.mjs";

// The actual guest, durable Workspace, and owner Restart seam. No fabricated
// transport result or relaxed service-body assertion participates in this proof.
export async function proveCrashRecovery() {
  const workers = await proofWorkers("computer-crash-recovery");
  let worker;
  const { call, json } = proofClient(() => worker);
  const post = (path, body = {}) =>
    json(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const control = (action, input = {}) =>
    post("/recovery-control", { action, ...input });
  const state = async () => ({
    ...(await json("/recovery-state")),
    ...(await json("/recovery-starts")),
  });
  const bash = async (command) => {
    const result = await call("bash", { command, timeoutMs: 20000 });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    return result.stdout;
  };
  const stopped = async () => {
    const deadline = Date.now() + 20000;
    for (;;) {
      if (!(await json("/container-running")).running) return;
      assert.ok(Date.now() < deadline, "killed guest did not exit");
      await delay(50);
    }
  };
  const evict = async () => {
    const response = await fetch(
      `${worker.baseUrl}/platform-monitor-disconnect`,
      { method: "POST" },
    );
    assert.equal(
      response.status,
      500,
      "the maintained object abort must end the request",
    );
  };
  try {
    worker = await workers.start();
    assert.equal(await bash("printf saved > /workspace/crash-saved.txt"), "");
    assert.equal(
      (
        await control("raw", {
          command: "printf unsaved > /workspace/crash-unsaved.txt",
        })
      ).written,
      true,
    );
    const before = await state();
    await control("kill");
    await stopped();
    assert.equal(
      await bash(
        "cat /workspace/crash-saved.txt; test ! -e /workspace/crash-unsaved.txt",
      ),
      "saved",
    );
    const recovered = await state();
    assert.notEqual(recovered.runtimeId, before.runtimeId);
    assert.match(recovered.reason, /Unsaved writes may be lost/u);
    assert.doesNotMatch(recovered.reason, /last saved|\/srv\/|\.ext4/u);
    assert.deepEqual(
      await state(),
      recovered,
      "one durable recovery fact per replacement",
    );
    const mcp = await promisify(execFile)(process.execPath, [
      fileURLToPath(
        new URL(
          "../../oyster/test/computer-recovery-mcp-proof.mjs",
          import.meta.url,
        ),
      ),
      worker.baseUrl,
    ]);
    assert.match(mcp.stdout, /"state":"running"/u);

    // Owner Stop runs the actual save owner, not a raw container destroy.
    assert.deepEqual(await post("/host-container-stop"), { state: "sleeping" });
    assert.equal(await bash("cat /workspace/crash-saved.txt"), "saved");
    assert.equal((await state()).reason, undefined);
    assert.deepEqual(await post("/host-container-idle"), { running: false });
    assert.equal(await bash("cat /workspace/crash-saved.txt"), "saved");
    assert.equal(
      (await state()).reason,
      undefined,
      "saved idle sleep is not a crash",
    );

    if (workers.runtime === "wrangler") {
      // Somebody else's start needs the room: work written straight into the
      // guest is saved first, and a save that comes too late stops nothing.
      const kept = await state();
      await control("raw", {
        command: "printf unsaved-edit > /workspace/bumped.txt",
      });
      assert.deepEqual(await post("/host-container-bump", { lateStop: true }), {
        outcome: "expired",
        saves: 1,
      });
      assert.equal(
        await bash(
          "cat /workspace/bumped.txt; printf ' and more' >> /workspace/bumped.txt",
        ),
        "unsaved-edit",
        "a kept Computer can write again",
      );
      assert.equal((await state()).runtimeId, kept.runtimeId);
      await control("raw", {
        command: "printf ' and a last edit' >> /workspace/bumped.txt",
      });
      assert.deepEqual(
        await post("/host-container-bump", { lateStop: false }),
        { outcome: "stopped", saves: 2 },
      );
      assert.equal((await json("/container-running")).running, false);
      assert.equal(
        await bash("cat /workspace/bumped.txt"),
        "unsaved-edit and more and a last edit",
      );
      assert.notEqual((await state()).runtimeId, kept.runtimeId);
    }

    if (workers.runtime === "wrangler") {
      // A guest that can no longer answer cannot be saved: Restart keeps it and
      // says when it last was. Only then may its owner give up what is unsaved.
      await control("raw", {
        command: "printf unsaved > /workspace/given-up.txt",
      });
      const { runtimeId } = await control("freeze");
      const giveUp = { runtimeId, withoutSaving: true };
      assert.deepEqual(await control("restart", giveUp), {
        error: "runtime_changed",
      });
      const refused = await control("restart", { runtimeId });
      assert.equal(refused.error, "save_failed");
      assert.ok(
        refused.lastSavedAt > Date.now() - 10 * 60_000 &&
          refused.lastSavedAt < Date.now(),
        JSON.stringify(refused),
      );
      assert.equal((await json("/container-running")).running, true);
      assert.deepEqual(await control("restart", giveUp), { ok: true });
      assert.equal(
        await bash(
          "cat /workspace/crash-saved.txt; test ! -e /workspace/given-up.txt",
        ),
        "saved",
      );
      assert.notEqual((await state()).runtimeId, runtimeId);
      assert.equal(
        (await state()).reason,
        undefined,
        "the owner chose this; it is not a crash",
      );
    }

    if (workers.runtime === "wrangler") {
      // A guest daemon whose own store refuses a file, as on a full disk, saves
      // what it can, fails the save, and stops only for an owner who gives up
      // exactly the rest.
      const big = "/workspace/too-big-for-the-store.bin";
      // Moved into place whole: a save that catches it half written would keep
      // that part as the file's last saved version.
      const writeFile = (source, size) =>
        `head -c ${size} ${source} > /tmp/big && mv /tmp/big ${big}`;
      // Random bytes: the store keeps equal pieces once, and would take zeros.
      // Programs inherit the daemon's limit, so the write lifts its own first.
      const writeBig = `ulimit -S -f unlimited && ${writeFile("/dev/urandom", "64M")}`;
      const { runtimeId } = await state();
      // Set before the write, so that no save in between can store the file.
      await control("limit-file-size", { maxMiB: 32 });
      await control("raw", {
        command: `printf small > /workspace/small.txt; ${writeBig}`,
      });
      const failed = await post("/host-container-stop");
      assert.equal(failed.error, "unsaved_files", JSON.stringify(failed));
      assert.deepEqual(failed.unsavedFiles, {
        paths: [big],
        total: 1,
        failed: 1,
      });
      assert.equal(failed.message.includes("too-big"), false);
      await assert.rejects(control("save"));
      assert.equal((await json("/container-running")).running, true);
      assert.deepEqual((await state()).unsavedFiles, failed.unsavedFiles);
      assert.deepEqual(
        await post("/host-container-stop", {
          runtimeId,
          losingFiles: failed.confirmation,
        }),
        { state: "sleeping" },
      );
      assert.equal((await json("/container-running")).running, false);
      assert.equal(
        await bash(
          `cat /workspace/small.txt; stat -c %s ${big} 2>/dev/null || true`,
        ),
        "small",
        "everything else was saved",
      );
      assert.match((await state()).reason, /could not be saved/u);

      // With room again the same Computer saves all of the file, and an answer
      // that was given to lose it loses nothing.
      await bash("true");
      await control("limit-file-size", { maxMiB: 32 });
      await control("raw", { command: writeBig });
      const again = await post("/host-container-stop");
      assert.equal(again.error, "unsaved_files", JSON.stringify(again));
      await control("limit-file-size", { maxMiB: null });
      assert.deepEqual(
        await post("/host-container-stop", {
          runtimeId: again.runtimeId,
          losingFiles: again.confirmation,
        }),
        { state: "sleeping" },
      );
      assert.equal(await bash(`stat -c %s ${big}; rm ${big}`), "67108864\n");
      assert.equal((await state()).reason, undefined);

      // A file far larger than the memory the daemon may still take is saved
      // whole: the daemon reads it in pieces.
      await control("raw", { command: writeFile("/dev/zero", "700M") });
      await control("limit-memory", { headroomMiB: 160 });
      assert.deepEqual(await post("/host-container-stop"), {
        state: "sleeping",
      });
      assert.equal(await bash(`stat -c %s ${big}; rm ${big}`), "734003200\n");
      assert.equal((await state()).reason, undefined);
    }

    // Kill then reconstruct the JS owner before the next use. The VM variant
    // uses this same maintained DO abort; its guest remains separately owned.
    const reconstructed = await state();
    await control("kill");
    await stopped();
    await evict();
    assert.equal(await bash("cat /workspace/crash-saved.txt"), "saved");
    assert.notEqual((await state()).runtimeId, reconstructed.runtimeId);
    assert.match((await state()).reason, /Unsaved writes may be lost/u);

    const restart = await state();
    await control("kill");
    await stopped();
    assert.deepEqual(
      await control("restart", { runtimeId: restart.runtimeId }),
      { ok: true },
    );
    assert.equal(await bash("cat /workspace/crash-saved.txt"), "saved");
    assert.notEqual((await state()).runtimeId, restart.runtimeId);

    if (workers.runtime === "wrangler") {
      await control("kill");
      await stopped();
      assert.deepEqual((await control("legacy-record")).keys, [
        "exit",
        "healthy",
        "id",
      ]);
      await evict();
      assert.equal(await bash("cat /workspace/crash-saved.txt"), "saved");
      assert.match((await state()).reason, /Unsaved writes may be lost/u);
    }

    await control("raw", {
      command: "printf during-save > /workspace/during-save.txt",
    });
    assert.deepEqual(await control("kill-during-save"), { failed: true });
    await stopped();
    assert.equal(await bash("cat /workspace/crash-saved.txt"), "saved");
    assert.match((await state()).reason, /Unsaved writes may be lost/u);

    await post("/host-container-stop");
    await control("kill-during-start");
    await stopped();
    assert.equal(await bash("cat /workspace/crash-saved.txt"), "saved");
    assert.match((await state()).reason, /Unsaved writes may be lost/u);

    const simultaneous = await state();
    await control("kill");
    await stopped();
    assert.deepEqual(
      await Promise.all([
        bash("cat /workspace/crash-saved.txt"),
        bash("cat /workspace/crash-saved.txt"),
      ]),
      ["saved", "saved"],
    );
    const woke = await state();
    assert.equal(
      woke.starts.length,
      simultaneous.starts.length + 1,
      "two wakes start one generation",
    );

    if (workers.runtime === "wrangler") {
      await post("/host-container-stop");
      const cold = await control("cold-daemon");
      assert.equal(cold.error, "computer_unresponsive");
      assert.match(cold.message, /Choose Restart/u);
      assert.equal(cold.startupDraft, "written while starting");
      assert.deepEqual(
        await control("restart", { runtimeId: cold.runtimeId }),
        { ok: true },
      );
      assert.equal(
        await bash(
          "cat /workspace/crash-saved.txt; test ! -e /workspace/boot-draft",
        ),
        "saved",
      );
    }

    // This Computer image's PID 1 starts computer-init, whose first child is
    // computerd. Validate that owned numeric PID before signalling it; never
    // select or kill a box process by name.
    const killer = `node -e '${guestDaemonSignalSource(9)}'`;
    await post("/host-container-stop");
    await call("declare_service", { name: "crash-loop", command: killer });
    for (let request = 0; request < 2; request++) {
      // Each deliberate use gets one finite attempt sequence; neither this
      // proof nor the owner makes a background retry after callers stop.
      await call("bash", { command: "true", timeoutMs: 20000 });
      await stopped();
      const ended = await state();
      await delay(1000);
      assert.deepEqual(
        await state(),
        ended,
        "crashing service must not restart without a caller",
      );
    }
    await call("remove_service", { name: "crash-loop" });
    console.log(
      JSON.stringify({
        proof: "computer-crash-recovery",
        ok: true,
        runtime: workers.runtime,
      }),
    );
  } catch (cause) {
    throw proofFailure(cause, workers, worker);
  } finally {
    if (worker) await workers.stop(worker);
    await workers.dispose();
  }
}

/* global fetch */
import assert from "node:assert/strict";
import console from "node:console";
import { setTimeout as delay } from "node:timers/promises";
import { proofWorkers } from "./proof-worker.mjs";
import { proofClient, proofFailure } from "./proof-client.mjs";
const workers = await proofWorkers("computer-platform-monitor-observation");
let worker;
const { call, json } = proofClient(() => worker);
const post = (path) => json(path, { method: "POST" });
try {
  worker = await workers.start();
  const started = await call("bash", {
    command: "printf live",
    timeoutMs: 20000,
  });
  assert.equal(started.stdout, "live");
  console.log(
    JSON.stringify({
      event: "monitor-armed",
      ...(await post("/platform-monitor")),
    }),
  );
  await delay(100);
  console.log(
    JSON.stringify({
      event: "before-kill",
      ...(await json("/platform-monitor")),
    }),
  );
  console.log(
    JSON.stringify({ event: "kill-sent", ...(await post("/platform-kill")) }),
  );
  for (const ms of [0, 100, 500, 1000]) {
    await delay(ms);
    console.log(
      JSON.stringify({
        event: "after-kill",
        delayMs: ms,
        ...(await json("/platform-monitor")),
      }),
    );
  }
  const woke = await call("bash", {
    command: "printf awake",
    timeoutMs: 20000,
  });
  assert.equal(woke.stdout, "awake");
  await post("/platform-monitor");
  const response = await fetch(
    `${worker.baseUrl}/platform-monitor-disconnect`,
    { method: "POST" },
  );
  console.log(
    JSON.stringify({
      event: "monitor-isolate-disconnect",
      status: response.status,
    }),
  );
  assert.equal(response.status, 500);
  console.log(
    JSON.stringify({
      event: "after-disconnect-before-rearm",
      ...(await json("/platform-monitor")),
    }),
  );
  console.log(
    JSON.stringify({
      event: "after-disconnect-rearmed",
      ...(await post("/platform-monitor")),
    }),
  );
  await delay(1000);
  const alive = await json("/platform-monitor");
  console.log(
    JSON.stringify({ event: "after-disconnect-one-second", ...alive }),
  );
  assert.equal(alive.running, true);
  assert.equal(alive.monitor.state, "pending");
  const live = await call("bash", {
    command: "printf still-live",
    timeoutMs: 20000,
  });
  assert.equal(live.stdout, "still-live");
} catch (cause) {
  throw proofFailure(cause, workers, worker);
} finally {
  if (worker) await workers.stop(worker);
  await workers.dispose();
}

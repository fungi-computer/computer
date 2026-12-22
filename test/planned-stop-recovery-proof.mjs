import assert from "node:assert/strict";
import console from "node:console";
import { proofWorkers } from "./proof-worker.mjs";
import { proofClient, proofFailure } from "./proof-client.mjs";
const workers = await proofWorkers("computer-planned-stop-recovery");
let worker;
const { call, json } = proofClient(() => worker);
try {
  worker = await workers.start();
  assert.equal(
    (await call("bash", { command: "printf saved > /workspace/planned.txt" }))
      .exitCode,
    0,
  );
  assert.deepEqual(await json("/host-container-stop", { method: "POST" }), {
    state: "sleeping",
  });
  const woke = await call("bash", { command: "cat /workspace/planned.txt" });
  assert.equal(woke.exitCode, 0);
  assert.equal(woke.stdout, "saved");
  assert.equal(
    (await json("/recovery-state")).reason,
    undefined,
    "a successfully saved owner Stop must not report a crash",
  );
  console.log(
    JSON.stringify({
      proof: "computer-planned-stop-recovery",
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

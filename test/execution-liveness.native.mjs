import console from "node:console";
import assert from "node:assert/strict";
import { fileURLToPath, URL } from "node:url";
import { createTestHarness } from "wrangler";

const root = fileURLToPath(new URL("..", import.meta.url));
const harness = createTestHarness({
  root,
  workers: [
    {
      config: {
        name: "computer-execution-liveness",
        main: fileURLToPath(
          new URL("./execution-liveness.worker.mjs", import.meta.url),
        ),
        compatibility_date: "2026-09-02",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: {
          bindings: [{ name: "COMPUTER", class_name: "LivenessComputer" }],
        },
        migrations: [{ tag: "v1", new_sqlite_classes: ["LivenessComputer"] }],
      },
    },
  ],
});
try {
  await harness.listen();
  const answer = await harness
    .getWorker()
    .fetch("https://computer.test/delayed-negative");
  assert.equal(answer.status, 200);
  const result = await answer.json();
  assert.equal(
    result.newer,
    true,
    "The newer native subscriber proves this invocation is live",
  );
  assert.equal(
    result.olderResult,
    false,
    "The host's old negative observation alone admits nothing",
  );
  assert.deepEqual(
    result.closes,
    [],
    "An older host answer must not retire the newer live invocation",
  );
  assert.equal(
    result.after,
    true,
    "The same invocation must still admit after the older answer",
  );
  console.log(
    "PASS older host status cannot retire a newer live native invocation",
  );
  const read = async (path) => {
    const response = await harness
      .getWorker()
      .fetch("https://computer.test/" + path);
    assert.equal(response.status, 200);
    return await response.json();
  };
  assert.deepEqual(await read("uncertain-host"), {
    unavailable: false,
    absent: false,
    after: true,
    closes: [],
  });
  for (const kind of ["archived", "ENOENT", "EEXEC_LOST"]) {
    assert.deepEqual(await read(kind), {
      exited: false,
      after: false,
      closes: ["native_exit"],
    });
  }
  assert.deepEqual(await read("removed-backend"), {
    removed: false,
    after: false,
    closes: ["unknown"],
  });
  console.log(
    "PASS uncertain observations refuse without retirement; confirmed exit and backend removal remain closed",
  );
} finally {
  await harness.close();
}

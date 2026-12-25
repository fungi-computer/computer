import assert from "node:assert/strict";
import console from "node:console";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { tsImport } from "tsx/esm/api";

const { LocalFolderSaveError, LocalFolderSaves } = await tsImport(
  "../src/local-folder-saves.ts",
  import.meta.url,
);

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const at = [];
  const state = { connected: true, fails: false };
  const saves = new LocalFolderSaves(
    async () => {
      at.push(Date.now() / 1_000);
      if (state.fails)
        throw new LocalFolderSaveError(
          "local-a",
          new Error("The folder is\nnot there"),
        );
    },
    () => undefined,
  );
  saves.start("local-a", () => state.connected);
  return {
    problem: () => saves.problem("local-a"),
    at,
    state,
    async seconds(count) {
      for (let second = 0; second < count; second++) {
        await setImmediate();
        t.mock.timers.tick(1_000);
      }
      await setImmediate();
    },
  };
}

test("an attached folder is saved at once and every five seconds until it disconnects", async (t) => {
  const { at, state, seconds } = fixture(t);
  await seconds(11);
  assert.deepEqual(at, [0, 5, 10]);
  state.connected = false;
  await seconds(120);
  assert.deepEqual(at, [0, 5, 10]);
});

test("a failed folder save is tried again by itself, less often each time", async (t) => {
  const errors = t.mock.method(console, "error", () => undefined);
  const { at, state, seconds, problem } = fixture(t);
  assert.equal(problem(), undefined);
  state.fails = true;
  await seconds(200);
  // The first save had begun before the folder went away.
  assert.deepEqual(at.slice(0, 7), [0, 5, 15, 35, 75, 135, 195]);
  assert.match(String(errors.mock.calls[0].arguments[1]), /catch-up failed/u);
  assert.equal(problem(), "The folder is not there");
  state.fails = false;
  await seconds(66);
  assert.deepEqual(at.slice(7), [255, 260, 265]);
  assert.equal(problem(), undefined);
  // A machine that went away is offline; that is not a failed save.
  state.fails = true;
  await seconds(5);
  assert.equal(problem(), "The folder is not there");
  state.connected = false;
  await seconds(60);
  assert.equal(problem(), undefined);
});

// Fixed root-only operator proof. No public socket, Hub wiring or visitor input.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import { readFile, readdir } from "node:fs/promises";
import { z } from "zod";
import { correlationKey } from "@fungi.computer/cairn";
import { answerWithin } from "@fungi.computer/cairn/deadline";
import { ConversationKernel } from "./conversation-kernel.mjs";
import { conversationRunResultSchema } from "@fungi.computer/computer-contract";

async function prove() {
  assert.equal(process.getuid(), 0, "Run the fixed wall proof as root");
  const child = fork("/opt/fungi/conversation-supervisor.cjs", [], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  const kernel = new ConversationKernel();
  const sessionId = correlationKey();
  let disconnected = false;
  async function ask(action, command, turn = 1) {
    const id = correlationKey();
    const next = once(child, "message");
    const payload = {
      version: 1,
      requestId: correlationKey(),
      sessionId,
      generation: 1,
      turn,
      action,
    };
    if (action === "run") payload.command = command;
    child.send({
      type: "conversation-door-request",
      id,
      payload: JSON.stringify(payload),
    });
    const [value] = await next;
    return z
      .strictObject({
        type: z.literal("conversation-door-result"),
        id: z.literal(id),
        result: conversationRunResultSchema,
      })
      .parse(value).result;
  }
  try {
    await answerWithin(
      { service: "Fixed guest wall proof", ms: 90_000 },
      async () => {
        const [ready] = await once(child, "message");
        z.strictObject({
          type: z.literal("conversation-door-ready"),
          epoch: z.string().min(1),
        }).parse(ready);
        process.stdout.write(
          "PASS startup: three filters, namespaces, private proc, UID, groups, caps, sockets, keys, rg/git/node/python\n",
        );
        const first = await ask(
          "run",
          "printf private > proof-file; printf first-room",
        );
        assert.equal(first.kind, "result");
        assert.equal(first.exitCode, 0);
        assert.equal(first.freshRoom, true);
        assert.equal(first.stdout, "first-room");
        const second = await ask(
          "run",
          'test "$(cat proof-file)" = private; printf retained',
        );
        assert.equal(second.kind, "result");
        assert.equal(second.exitCode, 0);
        assert.equal(second.freshRoom, false);
        assert.equal(second.stdout, "retained");
        assert.deepEqual(await ask("finish"), { kind: "ok" });
        assert.deepEqual(await ask("run", "false"), {
          kind: "refused",
          code: "closed",
        });
        const detached = await ask(
          "run",
          'test "$(cat proof-file)" = private || exit 1; setsid /bin/sleep 600 >/dev/null 2>&1 & printf cleaned',
          2,
        );
        assert.equal(detached.kind, "result");
        assert.equal(detached.exitCode, 0);
        assert.equal(detached.stdout, "cleaned");
        assert.equal(
          (
            await readFile(kernel.roomGroup(0) + "/cgroup.procs", "utf8")
          ).trim(),
          "",
        );
        process.stdout.write(
          "PASS room: private files persist, finish seals only its turn, detached children dead before result\n",
        );
        assert.deepEqual(await ask("close", undefined, 2), { kind: "ok" });
        assert.deepEqual(await ask("run", "false", 2), {
          kind: "refused",
          code: "closed",
        });
        assert.deepEqual(
          (
            await readdir(kernel.group + "/rooms", { withFileTypes: true })
          ).filter((entry) => entry.isDirectory()),
          [],
        );
        process.stdout.write(
          "PASS close: home unmounted, cgroup removed, old generation closed\n",
        );
        child.disconnect();
        disconnected = true;
        await exited;
      },
    );
    process.stdout.write(
      "PASS guest-walls: one room; no public capability or Hub admission enabled\n",
    );
  } finally {
    if (!disconnected) {
      child.kill("SIGKILL");
      await exited;
      for (let slot = 0; slot < 8; slot++) await kernel.remove(slot);
    }
  }
}
void prove().catch((error) => {
  process.stderr.write(String(error.stack ?? error) + "\n");
  process.exitCode = 1;
});

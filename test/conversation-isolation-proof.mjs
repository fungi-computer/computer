import assert from "node:assert/strict";
import test from "node:test";
import { ConversationKernel } from "../container/conversation-kernel.mjs";

test("the room stacks workspace, namespace and guest syscall walls", () => {
  const kernel = new ConversationKernel();
  const argv = kernel.argv(0, "true");
  const descriptors = argv.flatMap((value, index) =>
    value === "--add-seccomp-fd" ? [argv[index + 1]] : [],
  );
  assert.deepEqual(descriptors, ["4", "5", "6"]);
  assert.match(kernel.workspaceFilter, /fungi-seccomp-workspace[.]bpf$/);
  assert.match(kernel.namespaceFilter, /fungi-seccomp-namespaces[.]bpf$/);
  assert.match(kernel.socketFilter, /guest-no-sockets[.]bpf$/);
});

test("machine memory admits eight Default rooms and four Small rooms", async () => {
  const { conversationMemoryBudget } =
    await import("../container/conversation-kernel.mjs");
  assert.equal(conversationMemoryBudget(7967 * 1024 * 1024).slots, 8);
  assert.equal(conversationMemoryBudget(3942 * 1024 * 1024).slots, 4);
});

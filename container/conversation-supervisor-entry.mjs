import process from "node:process";
import { ConversationCleanupError } from "./conversation-kernel.mjs";
import { serveConversationSupervisor } from "./conversation-supervisor.mjs";

// Startup is fail-closed. Until every wall passes, the daemon gets no ready
// capability. Never log request bodies, commands, output or foreign causes.
void serveConversationSupervisor().catch((cause) => {
  if (process.connected)
    process.send({ type: "conversation-door-unsupported" });
  process.disconnect?.();
  // An uncertain startup cleanup must end this root process now: its private
  // namespace and die-with-parent children cannot be left waiting on handles.
  if (cause instanceof ConversationCleanupError) process.exit(1);
});

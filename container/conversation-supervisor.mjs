import process from "node:process";
import { Buffer } from "node:buffer";
import timers from "node:timers";
import { correlationKey } from "@fungi.computer/cairn";
import { z } from "zod";
import {
  conversationRunInputSchema,
  conversationRunResultSchema,
  conversationUserLimits as limits,
} from "@fungi.computer/computer-contract";
import {
  ConversationKernel,
  ConversationCleanupError,
} from "./conversation-kernel.mjs";

const refused = (code) => ({ kind: "refused", code });
const ok = Object.freeze({ kind: "ok" });
const requestFrame = z.strictObject({
  type: z.literal("conversation-door-request"),
  id: z.uuid(),
  payload: z.string().max(1024 * 1024),
});

// Only the bounded slot/current-generation state lives here. No run IDs,
// fingerprints, completed promises, outputs, receipts, database or store mount.
export class ConversationSupervisor {
  constructor(kernel) {
    this.kernel = kernel;
    this.rooms = new Map();
    this.active = new Map();
    this.queues = new Map();
    this.timers = new Map();
    this.admission = Promise.resolve();
    this.pending = 0;
  }
  session(name) {
    return this.rooms.get(name);
  }
  runOpen(input) {
    const room = this.session(input.sessionId);
    return (
      room !== undefined &&
      !room.closed &&
      !room.broken &&
      room.generation === input.generation &&
      room.turn === input.turn &&
      !room.finished
    );
  }
  enqueue(session, work) {
    const result = (this.queues.get(session) ?? Promise.resolve()).then(work);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(session, settled);
    void settled.finally(() => {
      if (this.queues.get(session) === settled) this.queues.delete(session);
    });
    return result;
  }
  admit(work) {
    const result = this.admission.then(work);
    this.admission = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  stopTimer(room) {
    timers.clearTimeout(this.timers.get(room.session));
    this.timers.delete(room.session);
  }
  touch(room) {
    this.stopTimer(room);
    room.touched = Date.now();
    this.timers.set(
      room.session,
      timers.setTimeout(() => {
        this.stopTimer(room);
        room.closed = true;
        this.active.get(room.session)?.controller.abort();
        void this.enqueue(room.session, () =>
          this.admit(() => this.remove(room)),
        );
      }, limits.idleMs),
    );
  }
  async remove(room) {
    // Admission may already have evicted this room and reused its slot before
    // a queued close/idle cleanup obtains admission. Its old UID is not ours.
    if (this.session(room.session) !== room) return true;
    this.stopTimer(room);
    try {
      await this.kernel.remove(room.slot);
      room.homeGeneration = undefined;
      room.fresh = true;
      room.broken = false;
      return true;
    } catch {
      // A failed cleanup never licenses UID/slot reuse or a successful close.
      // Quarantine this bounded slot; healthy rooms and their door stay alive.
      room.broken = true;
      room.closed = true;
      return false;
    }
  }
  async allocate(input, job) {
    return this.admit(async () => {
      if (job.controller.signal.aborted) return undefined;
      let room = this.session(input.sessionId);
      if (room === undefined) {
        while (this.rooms.size >= this.kernel.budget.slots) {
          const victim = [...this.rooms.values()]
            .filter((value) => !value.broken && !this.active.has(value.session))
            .sort((a, b) => a.touched - b.touched)[0];
          if (victim === undefined) return undefined;
          if (!(await this.remove(victim))) continue;
          this.rooms.delete(victim.session);
        }
        const used = new Set(
          [...this.rooms.values()].map((value) => value.slot),
        );
        let slot = 0;
        while (used.has(slot)) slot++;
        room = {
          session: input.sessionId,
          generation: input.generation,
          slot,
          turn: input.turn,
          finished: false,
          closed: false,
          broken: false,
          fresh: true,
          touched: Date.now(),
        };
        this.rooms.set(input.sessionId, room);
      }
      if (!this.runOpen(input)) return undefined;
      if (
        room.homeGeneration !== undefined &&
        room.homeGeneration !== room.generation
      )
        if (!(await this.remove(room))) return undefined;
      if (room.homeGeneration === undefined) {
        // Reserve before create: even a partially created home must be cleaned
        // or quarantined before another conversation can ever get this UID.
        room.homeGeneration = room.generation;
        await this.kernel.create(room.slot);
      }
      this.touch(room);
      return room;
    });
  }
  async run(input, job) {
    try {
      const room = await this.allocate(input, job);
      if (room === undefined) {
        const current = this.session(input.sessionId);
        return refused(
          current?.broken
            ? "unavailable"
            : job.controller.signal.aborted
              ? "closed"
              : "limit",
        );
      }
      if (job.controller.signal.aborted || !this.runOpen(input))
        return refused("closed");
      const freshRoom = room.fresh;
      const result = await this.kernel.execute(
        room.slot,
        input,
        job.controller.signal,
      );
      if (!this.runOpen(input)) return refused("closed");
      room.fresh = false;
      return conversationRunResultSchema.parse({ ...result, freshRoom });
    } catch (error) {
      if (
        job.controller.signal.aborted &&
        !(error instanceof ConversationCleanupError)
      )
        return refused("closed");
      const room = this.session(input.sessionId);
      if (room !== undefined) {
        if (room.generation === input.generation && room.turn === input.turn)
          room.closed = true;
        await this.admit(() => this.remove(room));
      }
      return refused("unavailable");
    } finally {
      if (this.active.get(input.sessionId) === job)
        this.active.delete(input.sessionId);
    }
  }
  handle(payload) {
    let input;
    try {
      if (Buffer.byteLength(payload, "utf8") > 1024 * 1024)
        return Promise.resolve(refused("denied"));
      input = conversationRunInputSchema.parse(JSON.parse(payload));
    } catch {
      return Promise.resolve(refused("denied"));
    }
    const room = this.session(input.sessionId);
    const old = this.active.get(input.sessionId);
    if (
      input.generation <
      (room?.generation ?? old?.generation ?? input.generation)
    )
      return Promise.resolve(refused("closed"));
    if (this.pending >= 32) return Promise.resolve(refused("limit"));
    if (room !== undefined && input.generation > room.generation) {
      room.generation = input.generation;
      room.turn = 0;
      room.finished = false;
      room.closed = false;
      old?.controller.abort();
    }
    if (input.action !== "run") {
      if (room === undefined) {
        if (
          input.action === "close" ||
          (old?.generation === input.generation && old.turn === input.turn)
        )
          old?.controller.abort();
        return this.schedule(input.sessionId, async () => ok);
      }
      if (input.action === "close") {
        room.closed = true;
        old?.controller.abort();
      } else {
        if (input.turn === room.turn) room.finished = true;
        if (old?.generation === input.generation && old.turn === input.turn)
          old.controller.abort();
      }
      return this.schedule(input.sessionId, async () =>
        input.action === "finish"
          ? ok
          : this.admit(async () =>
              (await this.remove(room)) ? ok : refused("unavailable"),
            ),
      );
    }
    if (
      room?.closed ||
      room?.broken ||
      (room !== undefined &&
        (input.turn < room.turn || (input.turn === room.turn && room.finished)))
    )
      return Promise.resolve(refused(room?.broken ? "unavailable" : "closed"));
    if (old !== undefined) {
      if (
        input.generation < old.generation ||
        (input.generation === old.generation && input.turn < old.turn)
      )
        return Promise.resolve(refused("closed"));
      if (input.generation === old.generation && input.turn === old.turn)
        return Promise.resolve(refused("limit"));
      old.controller.abort();
    }
    if (room !== undefined) {
      room.turn = input.turn;
      room.finished = false;
    }
    const job = {
      generation: input.generation,
      turn: input.turn,
      controller: new globalThis.AbortController(),
    };
    this.active.set(input.sessionId, job);
    return this.schedule(input.sessionId, () => this.run(input, job));
  }
  schedule(session, work) {
    this.pending++;
    const room = this.session(session);
    return this.enqueue(session, work)
      .catch((cause) => {
        if (
          cause instanceof ConversationCleanupError &&
          room !== undefined &&
          this.session(session) === room
        ) {
          room.broken = true;
          room.closed = true;
        }
        return refused("unavailable");
      })
      .finally(() => {
        this.pending--;
      });
  }
}

/** Private inherited Node IPC only. Never a filesystem or network socket. */
export async function serveConversationSupervisor(
  kernel = new ConversationKernel(),
) {
  if (process.send === undefined || process.getuid() !== 0)
    throw new Error("Supervisor requires its private root entry");
  process.umask(0o077);
  await kernel.initialize();
  await kernel.acceptanceProof();
  const supervisor = new ConversationSupervisor(kernel);
  process.on("message", (value) => {
    const frame = requestFrame.safeParse(value);
    if (!frame.success) return;
    void supervisor.handle(frame.data.payload).then((result) => {
      if (process.connected)
        process.send({
          type: "conversation-door-result",
          id: frame.data.id,
          result,
        });
    });
  });
  process.on("disconnect", () => {
    void Promise.allSettled(
      Array.from({ length: limits.rooms }, (_, slot) => kernel.remove(slot)),
    ).finally(() => process.exit(1));
  });
  process.send({ type: "conversation-door-ready", epoch: correlationKey() });
  return supervisor;
}

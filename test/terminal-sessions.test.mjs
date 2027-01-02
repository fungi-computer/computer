/* global WebSocket, setTimeout, TextDecoder, TextEncoder */
// The real terminal server over real local PTYs: what survives a closed socket,
// what a reload is told, and which shell gives up its place when all are taken.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import {
  sshSessionOptions,
  startTerminalServer,
} from "../container/terminal-server.mjs";
import { maximumSessions } from "../container/terminal-protocol.mjs";

/** node-pty lives only in the image; script(1) owns a real PTY here. */
function scriptPty(_file, _args, { cwd, env }) {
  const child = spawn(
    "script",
    ["-qfec", "exec bash --noprofile --norc -i", "/dev/null"],
    { cwd, env: { ...env, PS1: "$ " }, stdio: ["pipe", "pipe", "ignore"] },
  );
  return {
    // The shell is script's child; its own children are the running jobs.
    get pid() {
      const children = readFileSync(
        `/proc/${String(child.pid)}/task/${String(child.pid)}/children`,
        "utf8",
      );
      return Number(children.trim().split(" ")[0] || child.pid);
    },
    onData: (listener) => child.stdout.on("data", (data) => listener(data)),
    onExit: (listener) =>
      child.on("exit", (code) => listener({ exitCode: code ?? 0 })),
    write: (data) => child.stdin.write(data),
    resize: () => undefined,
    // script(1) can inherit an ignored SIGHUP; the PTY closes when it dies.
    kill: () => {
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
    },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually(check, message) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await delay(25);
  }
  throw new Error(message());
}

function open(port, session) {
  const socket = new WebSocket(
    `ws://127.0.0.1:${String(port)}/pty?session=${session}`,
  );
  socket.binaryType = "arraybuffer";
  const state = { socket, text: "", frames: [], closed: false };
  socket.addEventListener("message", (event) => {
    // Text frames are control JSON; binary frames are PTY bytes.
    if (event.data instanceof ArrayBuffer)
      state.text += new TextDecoder().decode(event.data);
    else state.frames.push(JSON.parse(event.data));
  });
  socket.addEventListener("close", () => {
    state.closed = true;
  });
  return state;
}

async function frame(state, type) {
  await eventually(
    () => state.frames.some((item) => item.type === type),
    () => `no ${type} frame`,
  );
  return state.frames.find((item) => item.type === type);
}

async function run(state, command, needle) {
  state.socket.send(new TextEncoder().encode(`${command}\n`));
  await eventually(
    () => state.text.includes(needle),
    () => `the shell never showed ${needle}: ${state.text.slice(-300)}`,
  );
}

async function close(state) {
  state.socket.close();
  await eventually(
    () => state.closed,
    () => "the socket did not close",
  );
}

async function server(context) {
  const terminal = startTerminalServer(0, scriptPty);
  context.after(() => terminal.close());
  return await terminal.listening;
}

test("a shell and its job outlast a closed tab, however long", async (context) => {
  mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  context.after(() => mock.timers.reset());
  const port = await server(context);
  const first = open(port, "tab");
  const started = await frame(first, "ready");
  assert.equal(started.information.resumed, undefined, "a new shell");
  await run(first, "keep=42; sleep 30 & echo job-$((6*7))", "job-42");
  await close(first);
  // A day with no socket attached.
  for (let hour = 0; hour < 24; hour += 1) mock.timers.tick(3_600_000);
  await delay(200);

  const again = open(port, "tab");
  const resumed = await frame(again, "ready");
  assert.equal(resumed.shell, started.shell, "the same shell");
  assert.deepEqual(resumed.information.resumed, { running: true });
  assert.equal(resumed.replayStart, 0);
  await eventually(
    () => again.text.includes("job-42"),
    () => "the earlier output was not replayed",
  );
  await run(again, "echo still-$keep", "still-42");
});

test("a shell nobody typed in is not called resumed", async (context) => {
  const port = await server(context);
  const first = open(port, "untouched");
  await frame(first, "ready");
  await close(first);
  const again = open(port, "untouched");
  assert.equal((await frame(again, "ready")).information.resumed, undefined);
});

test("when every place is taken the oldest idle shell closes, never a working one", async (context) => {
  const port = await server(context);
  const shells = [];
  for (let index = 0; index < maximumSessions; index += 1) {
    const shell = open(port, `s${String(index)}`);
    shells.push({ shell, id: (await frame(shell, "ready")).shell });
  }
  // The oldest one runs a job; the next is idle.
  await run(shells[0].shell, "sleep 30 & echo job-$((6*7))", "job-42");
  for (const { shell } of shells) await close(shell);

  await frame(open(port, "one-more"), "ready");
  const busy = open(port, "s0");
  assert.equal((await frame(busy, "ready")).shell, shells[0].id);
  const idle = open(port, "s1");
  assert.notEqual((await frame(idle, "ready")).shell, shells[1].id);
});

test("with a job in every shell a new one is refused by name", async (context) => {
  const port = await server(context);
  for (let index = 0; index < maximumSessions; index += 1) {
    const shell = open(port, `job${String(index)}`);
    await frame(shell, "ready");
    await run(shell, "sleep 30 & echo job-$((6*7))", "job-42");
    await close(shell);
  }
  const refused = open(port, "one-more");
  assert.match(
    (await frame(refused, "error")).message,
    /16 terminals open or running jobs\. Exit one, or stop the Computer/u,
  );
});

test("SSH forwards only public image ENV and keeps its cleanup marker in the same OpenSSH option", () => {
  assert.deepEqual(
    sshSessionOptions("17", {
      NODE_EXTRA_CA_CERTS: "/etc/proof/extra-ca.crt",
      SSL_CERT_FILE: "/tmp/proof-ca.crt",
      GIT_SSL_CAINFO: "/tmp/proof-ca.crt",
      PATH: "/workspace/.local/bin:/usr/local/bin:/usr/bin:/bin",
      NODE_VERSION: "24.20.0",
      YARN_VERSION: "1.22.22",
      NPM_CONFIG_PREFIX: "/workspace/.npm-global",
      PNPM_HOME: "/workspace/.local/share/pnpm",
      DAEMON_AUTH_TOKEN: "synthetic-proof-only",
      TEAM_SHARD_ORIGIN: "http://private-proof.invalid",
      NODE_OPTIONS: "--inspect=0",
      LD_PRELOAD: "/tmp/proof-loader.so",
      BASH_ENV: "/tmp/proof-shell.sh",
      SSH_AUTH_SOCK: "/tmp/proof-agent.sock",
      COMPUTER_RUNTIME_PRIVILEGE_MODULE: "/opt/fungi/runtime-privileges.mjs",
    }),
    [
      "-o",
      'SetEnv="FUNGI_SSH_SESSION=17" "NODE_EXTRA_CA_CERTS=/etc/proof/extra-ca.crt" "SSL_CERT_FILE=/tmp/proof-ca.crt" "GIT_SSL_CAINFO=/tmp/proof-ca.crt" "PATH=/workspace/.local/bin:/usr/local/bin:/usr/bin:/bin" "NODE_VERSION=24.20.0" "YARN_VERSION=1.22.22" "NPM_CONFIG_PREFIX=/workspace/.npm-global" "PNPM_HOME=/workspace/.local/share/pnpm"',
    ],
  );
  assert.deepEqual(sshSessionOptions("18", {}), [
    "-o",
    'SetEnv="FUNGI_SSH_SESSION=18"',
  ]);
});

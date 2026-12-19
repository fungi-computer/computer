import { signalCommand } from "../../../tooling/proof-runner/process-group.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { shellWord } from "../container/services-render.mjs";

const run = promisify(execFile);

/** A server that answers with its pid and a message, after running `setup`. */
const program = (message, { setup = "", port = 3000 } = {}) =>
  `node -e '${setup}require("http").createServer((q,r)=>r.end(process.pid+" ${message}")).listen(${String(port)})'`;
const ignoresTerm = 'process.on("SIGTERM",()=>{});';
/** Takes 8 s to save its work to `file` once it is asked to stop. */
const savesTo = (file) =>
  `process.on("SIGTERM",()=>setTimeout(()=>{require("fs").writeFileSync("${file}","saved");process.exit()},8000));`;

/**
 * Commands a TERM to their first process alone does not end: s6 never reaches
 * ./finish for the first three, and the last leaves a child that ignores it.
 */
const stubbornCommands = {
  "a shell trap that waits for its child": (message, port) =>
    `trap 'echo cleanup' TERM; ${program(message, { port })}`,
  "a script with a trap, run by exec": (message, port) =>
    `exec bash -c ${shellWord(`trap 'echo cleanup' TERM; ${program(message, { port })}; echo ended`)}`,
  "a program that ignores TERM, run by exec": (message, port) =>
    `exec ${program(message, { setup: ignoresTerm, port })}`,
  "a shell whose child ignores TERM": (message, port) =>
    `true; ${program(message, { setup: ignoresTerm, port })}; echo ended`,
};

/**
 * Prove declared services on a running Computer container, as its unprivileged
 * user: the supervisor starts them, restarts a killed one, stops and restarts
 * one on declaration, keeps its logs, and removes it. The container's
 * s6-svscan must already run on COMPUTER_SERVICES_DIR.
 */
export async function proveServices(
  container,
  { dir = "/var/cache/fungi-services" } = {},
) {
  const exec = async (script) =>
    (
      await run("docker", [
        "exec",
        "--user",
        "fungi",
        "--env",
        "HOME=/workspace",
        "--env",
        `COMPUTER_SERVICES_DIR=${dir}`,
        container,
        "sh",
        "-c",
        script,
      ])
    ).stdout;
  const apply = (services) =>
    exec(
      `echo ${Buffer.from(JSON.stringify({ services })).toString("base64")} | base64 -d | fungi-services apply`,
    );
  const server = (message) => program(message);
  const answer = async (port = 3000) => {
    try {
      return await exec(
        `node -e 'fetch("http://127.0.0.1:${String(port)}").then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))'`,
      );
    } catch (error) {
      // The probe exits 1 when nothing answers; anything else is a real failure.
      if (error.code !== 1) throw error;
      return null;
    }
  };
  /** Poll to a deadline for the service to answer something new. */
  const answers = async (not, deadlineMs) => {
    const end = Date.now() + deadlineMs;
    for (;;) {
      const text = await answer();
      if (text !== null && text !== not) return text;
      assert.ok(Date.now() < end, "the service did not answer in time");
      await delay(100);
    }
  };
  /** Poll to a deadline for the service to stop answering. */
  const silent = async (deadlineMs) => {
    const end = Date.now() + deadlineMs;
    while ((await answer()) !== null) {
      assert.ok(Date.now() < end, "the service kept answering");
      await delay(100);
    }
  };
  const status = async () => (await exec(`s6-svstat ${dir}/web`)).trim();
  await exec(`pgrep -x s6-svscan >/dev/null`);

  const web = { name: "web", command: server("one"), enabled: true };
  assert.deepEqual(JSON.parse(await apply([web])).applied, ["web"]);
  const first = await answers(null, 10_000);
  assert.match(first, /^\d+ one$/u);
  assert.match(await status(), /^up \(pid \d+/u);

  // kill -9: it is up again within two seconds, with a new pid.
  const pid = first.split(" ")[0];
  await exec(signalCommand(Number(pid), "KILL"));
  const second = await answers(first, 2_000);
  assert.notEqual(second.split(" ")[0], pid);

  // Stopped on declaration: down, and it stays down.
  await apply([{ ...web, enabled: false }]);
  await silent(5_000);
  for (let end = Date.now() + 5_000; !(await status()).startsWith("down ");)
    assert.ok(Date.now() < end, "s6 did not report the service down");
  // Re-enabled with new bytes: the replacement runs.
  await apply([{ ...web, command: server("two") }]);
  assert.match(await answers(null, 10_000), /^\d+ two$/u);

  // Its output is kept by the logger beside it, not in the Workspace.
  await exec(`ls ${dir}/.logs/web/current`);

  // Status is read from s6, never stored: running now, with its pid.
  // The re-enable's replacement may answer a moment before s6 settles on "up"
  // (down but wanted up reads "restarting"): poll, bounded, for the promised state.
  let live;
  for (let end = Date.now() + 10_000; ; await delay(100)) {
    live = JSON.parse(await exec("fungi-services status")).services.web;
    if (live.state === "up") break;
    assert.equal(
      live.state,
      "restarting",
      "status reported an unexpected state",
    );
    assert.ok(Date.now() < end, "the service did not settle up");
  }
  assert.ok(Number.isInteger(live.pid) && live.pid > 0);
  // Logs: the retained tail, newest last.
  await apply([
    {
      ...web,
      command: `echo first; echo "second it's"; ${server("three")}`,
    },
  ]);
  // The replaced process may still answer for a moment: wait for the new run's output.
  let tail;
  for (let end = Date.now() + 10_000; ;) {
    tail = JSON.parse(await exec("fungi-services logs web 200"));
    if (tail.lines.at(-1) === "second it's") break;
    assert.ok(Date.now() < end, "the new run's output was not logged");
    await delay(100);
  }
  assert.deepEqual(tail.lines.slice(-2), ["first", "second it's"]);
  const newest = JSON.parse(await exec("fungi-services logs web 1"));
  assert.deepEqual(newest.lines, ["second it's"]);
  assert.equal(newest.truncated, true);
  await answers(null, 10_000);
  // Restart: a new process replaces the running one.
  const before = await answers(null, 5_000);
  JSON.parse(await exec("fungi-services restart web"));
  assert.notEqual(
    (await answers(before, 10_000)).split(" ")[0],
    before.split(" ")[0],
  );

  // Declared and stopped back to back, before the supervisor has even looked
  // at the first: it must end down, not up.
  const parked = {
    name: "parked",
    command: "sleep 600",
    enabled: true,
  };
  await apply([{ ...web, command: server("two") }, parked]);
  await apply([
    { ...web, command: server("two") },
    { ...parked, enabled: false },
  ]);
  for (let end = Date.now() + 5_000; ;) {
    const state = JSON.parse(await exec("fungi-services status")).services
      .parked?.state;
    if (state === "down") break;
    assert.ok(Date.now() < end, `parked is ${String(state)}, not down`);
    await delay(100);
  }

  // Removed: gone, process and directory.
  await apply([]);
  await silent(5_000);
  await exec(`test ! -e ${dir}/web`);

  // Stops race the supervisor: a TERM can land while the command is starting,
  // and a supervisor told to exit is started again until its directory goes.
  // Neither may leave an old copy on the port, so repeat both.
  for (let round = 0; round < 12; round += 1) {
    await apply([{ ...web, enabled: false, command: server("old") }]);
    await apply([{ ...web, command: server(`old${String(round)}`) }]);
    await apply([{ ...web, command: server(`new${String(round)}`) }]);
    const end = Date.now() + 10_000;
    while (!(await answer())?.endsWith(` new${String(round)}`)) {
      assert.ok(
        Date.now() < end,
        `an old copy kept the port, round ${String(round)}`,
      );
      await delay(100);
    }
    await apply([]);
    await silent(5_000);
  }

  const states = async () =>
    JSON.parse(await exec("fungi-services status")).services;
  const up = async (name) => {
    for (let end = Date.now() + 5_000; ; await delay(100)) {
      const state = (await states())[name]?.state;
      if (state === "up") return;
      assert.ok(Date.now() < end, `${name} is ${String(state)}, not up`);
    }
  };
  const serves = async (message, what, port = 3000) => {
    for (let end = Date.now() + 8_000; ; await delay(100)) {
      const text = await answer(port);
      if (text?.endsWith(` ${message}`)) return text;
      assert.ok(
        Date.now() < end,
        `${what}: ${String(text)} answers, not ${message}`,
      );
    }
  };
  const beside = (name) => ({ name, command: "sleep 600", enabled: true });

  // Change, restart, stop and remove must all end a command that TERM does not,
  // and another service in the same call must get its own change.
  const stubborn = Object.entries(stubbornCommands).map(
    ([what, command], index) => {
      const port = 3001 + index;
      return {
        what,
        port,
        name: `stubborn-${String(index)}`,
        command: (message) => command(message, port),
      };
    },
  );
  const declared = (message, enabled = true) =>
    stubborn.map(({ name, command }) => ({
      name,
      command: command(message),
      enabled,
    }));
  const allServe = (message, when) =>
    Promise.all(
      stubborn.map(({ what, port }) =>
        serves(message, `${what}, ${when}`, port),
      ),
    );
  const noneServe = async (when) => {
    for (const { what, port } of stubborn)
      assert.equal(await answer(port), null, `${what}: answers after ${when}`);
  };
  await apply(declared("v1"));
  await allServe("v1", "declared");
  await apply([...declared("v2"), beside("changed")]);
  const changed = await allServe("v2", "changed");
  await up("changed");
  for (const [index, { what, port, name }] of stubborn.entries()) {
    await exec(`fungi-services restart ${name}`);
    assert.notEqual(
      await serves("v2", `${what}, restarted`, port),
      changed[index],
    );
  }
  await apply([...declared("v2", false), beside("stopped")]);
  await noneServe("a stop");
  for (const { name } of stubborn)
    assert.equal((await states())[name].state, "down");
  await up("stopped");
  await apply(declared("v2"));
  await allServe("v2", "started again");
  await apply([beside("removed")]);
  await noneServe("a removal");
  assert.deepEqual(Object.keys(await states()), ["removed"]);
  await up("removed");
  await apply([]);

  // A program that needs 8 s to save its work gets them, whether s6 signals it
  // or ./finish does. A command sent meanwhile waits its turn.
  const savers = {
    execed: (file) => `exec ${program("saver", { setup: savesTo(file) })}`,
    "in-a-shell": (file) =>
      `cd /workspace && ${program("saver", { setup: savesTo(file), port: 3001 })}`,
  };
  const saving = Object.entries(savers).map(([name, command]) => ({
    name,
    command: command(`/workspace/${name}.saved`),
    enabled: true,
  }));
  await exec("rm -f /workspace/*.saved");
  await apply([...saving, beside("other")]);
  await serves("saver", "execed");
  await serves("saver", "in-a-shell", 3001);
  await up("other");
  const ended = [];
  const stopping = apply([
    ...saving.map((service) => ({ ...service, enabled: false })),
    beside("other"),
  ]).then(() => ended.push("stop"));
  await delay(1_000);
  await exec("fungi-services restart other");
  ended.push("restart");
  await stopping;
  assert.deepEqual(ended, ["stop", "restart"]);
  for (const { name } of saving)
    assert.equal(await exec(`cat /workspace/${name}.saved`), "saved", name);
  await exec("rm /workspace/*.saved");
  await apply([]);

  // A process that left the service's group still holds its output open. The
  // service is removed all the same, and one added again by that name gets a
  // logger that reads, so a program that prints a lot does not block.
  await apply([
    { ...web, command: "setsid sleep 4321 & exec sleep 600", enabled: true },
  ]);
  await exec(
    `for i in $(seq 50); do pgrep -xf "sleep 4321" >/dev/null && exit 0; sleep 0.1; done; exit 1`,
  );
  assert.deepEqual(JSON.parse(await apply([])).removed, ["web"]);
  assert.equal((await exec("pgrep -xc s6-log || true")).trim(), "0");
  await apply([
    {
      ...web,
      command: `exec node -e 'let n=0;setInterval(()=>{const l=String(++n).padStart(1000,".");require("fs").writeSync(1,l+"\\n")},2)'`,
    },
  ]);
  const printed = async () =>
    Number(
      JSON.parse(await exec("fungi-services logs web 1"))
        .lines.at(-1)
        ?.replaceAll(".", "") ?? 0,
    );
  // Well past the 64 KiB a pipe holds with nobody reading it.
  for (let end = Date.now() + 10_000; (await printed()) < 300;)
    assert.ok(Date.now() < end, "the re-added service's output stalled");
  const sleepers = (await exec('pgrep -xf "sleep 4321"')).trim().split("\n");
  for (const sleeper of sleepers)
    await exec(signalCommand(Number(sleeper), "TERM"));
  await apply([]);

  // A service whose supervisor never appears is reported, not called applied.
  const scanner = (await exec("pgrep -x s6-svscan")).trim();
  assert.match(scanner, /^[1-9]\d*$/u);
  await exec(signalCommand(Number(scanner), "STOP"));
  const unsupervised = await apply([beside("late")]).then(
    () => assert.fail("a service that never started was not reported"),
    (error) => error,
  );
  await exec(signalCommand(Number(scanner), "CONT"));
  assert.deepEqual(JSON.parse(unsupervised.stdout).applied, []);
  assert.deepEqual(JSON.parse(unsupervised.stderr.trim().split("\n").at(-1)), {
    failed: [
      {
        failure: "timeout",
        detail: "timed out waiting for the supervisor of late",
        name: "late",
      },
    ],
  });
  await up("late");
  await apply([]);

  // A service that cannot be stopped at all, here because its supervisor is
  // frozen, is reported by name with the reason, and holds up no other.
  await apply([web, beside("other")]);
  await serves("one", "before the freeze");
  const supervisor = (await exec(`pgrep -xf "s6-supervise web"`)).trim();
  assert.match(supervisor, /^[1-9]\d+$/u);
  await exec(signalCommand(Number(supervisor), "STOP"));
  const refusing = apply([
    { ...beside("other"), command: "sleep 601" },
    beside("fresh"),
  ]).then(
    () => assert.fail("a service that could not be stopped was not reported"),
    (error) => error,
  );
  // That takes over 20 s. A command sent meanwhile waits for it.
  await delay(1_000);
  const waiting = exec("fungi-services restart other");
  const refused = await refusing;
  assert.deepEqual(JSON.parse(await waiting), { restarted: "other" });
  assert.equal(refused.code, 1);
  assert.deepEqual(JSON.parse(refused.stderr.trim().split("\n").at(-1)), {
    failed: [
      {
        failure: "stuck",
        detail: "still running after TERM and KILL",
        name: "web",
      },
    ],
  });
  assert.deepEqual(JSON.parse(refused.stdout), {
    applied: ["other", "fresh"],
    removed: [],
  });
  await up("other");
  await up("fresh");
  await exec(`pgrep -xf "sleep 601"`);
  // Once it can be stopped, the next apply finishes the removal.
  await exec(signalCommand(Number(supervisor), "CONT"));
  await apply([]);
  await silent(5_000);
  assert.deepEqual(await states(), {});
  return { restartedWithin: "2s" };
}

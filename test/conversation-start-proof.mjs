import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeGuestConfig } from "../../../tooling/celld-platform/computer-vm/vmd-guest-config.mjs";
import { correlationKey } from "@fungi.computer/cairn";
import { proofImage } from "./proof-image.mjs";
import { ownProofContainers } from "../../../tooling/proof-containers/proof-janitor.mjs";
import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";
import { waitLimitMs } from "../../../tooling/repository/scripts/wait-limit.mjs";

const exec = promisify(execFile);
const image = await proofImage();
const owner = ownProofContainers("conversation-start");
async function docker(...args) {
  return (await exec("docker", args, { timeout: hangLimitMs })).stdout.trim();
}
async function until(read, accepts) {
  const deadline = Date.now() + waitLimitMs;
  let value;
  do {
    value = await read();
    if (accepts(value)) return value;
  } while (Date.now() < deadline);
  assert.fail("Real startup/loss did not converge: " + JSON.stringify(value));
}

test(
  "real init starts the private door and supervisor loss withdraws it without ending the daemon",
  { timeout: hangLimitMs },
  async (t) => {
    // Exercise the same generated Env/Entrypoint/Cmd script that VM stage2
    // executes, rather than a hand-copied invocation of computer-init.
    const configuration = await mkdtemp(join(tmpdir(), "conversation-boot-"));
    const imageConfig = JSON.parse(
      await docker("image", "inspect", image, "--format", "{{json .Config}}"),
    );
    await writeGuestConfig({
      vm: {
        id: "c".repeat(64),
        net: { guest: "10.213.0.2", gateway: "10.213.0.1" },
      },
      input: { env: { FUSE_MOUNT: "none" } },
      cfgDir: configuration,
      imageConfig,
      caBundle: "",
      sshCa: { kind: "unavailable", reason: "local proof" },
      pidsMax: 512,
      run: () => undefined,
    });
    t.after(() => rm(configuration, { recursive: true, force: true }));
    const container = await docker(
      "run",
      "-d",
      ...owner.runLabels,
      "--cpus=4",
      "--memory=8g",
      "--pids-limit=512",
      "--cgroupns=private",
      "--cap-add=SYS_ADMIN",
      "--cap-add=NET_ADMIN",
      "--security-opt",
      "apparmor=unconfined",
      "--security-opt",
      "seccomp=unconfined",
      "--mount",
      "type=bind,source=" +
        join(configuration, "tree") +
        ",target=/run/fungi-vm,readonly",
      "-p",
      "127.0.0.1::8080",
      "--entrypoint",
      "/bin/bash",
      image,
      "-euc",
      "mount -o remount,rw /sys/fs/cgroup; mkdir /sys/fs/cgroup/computer; echo $$ > /sys/fs/cgroup/computer/cgroup.procs; exec env -i /bin/sh /run/fungi-vm/start.sh",
    );
    try {
      const address = (await docker("port", container, "8080/tcp")).split(
        "\n",
      )[0];
      const url = "http://" + address + "/guest-room";
      const status = () =>
        globalThis
          .fetch(url, { signal: globalThis.AbortSignal.timeout(waitLimitMs) })
          .then(
            (response) => response.json(),
            () => undefined,
          );
      const ready = await until(
        status,
        (value) => value?.capability === "conversation-user-v1",
      );
      assert.match(ready.epoch, /^[a-f0-9-]{36}$/u);
      const sessionId = correlationKey();
      const ask = (command, turn = 1, visitor = sessionId) =>
        globalThis
          .fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: globalThis.AbortSignal.timeout(hangLimitMs),
            body: JSON.stringify({
              version: 1,
              requestId: correlationKey(),
              sessionId: visitor,
              generation: 1,
              turn,
              action: "run",
              command,
            }),
          })
          .then((response) => response.json());
      const first = await ask("id -u; printf retained > private-file");
      assert.equal(first.kind, "result");
      assert.equal(first.exitCode, 0);
      assert.equal(first.stdout, "10000\n");
      assert.equal(first.freshRoom, true);
      const second = await ask("cat private-file");
      assert.equal(second.stdout, "retained");
      assert.equal(second.freshRoom, false);
      const awk = await ask("awk 'BEGIN { print 7 }'");
      assert.equal(awk.exitCode, 0);
      assert.equal(awk.stdout, "7\n");
      assert.equal(
        await docker(
          "exec",
          container,
          "test",
          "!",
          "-e",
          "/run/fungi-conversation-rooms/state",
        ),
        "",
      );
      const noisy = correlationKey();
      for (let n = 0; n < 60; n++) {
        const result = await ask(
          "python3 -c 'import sys; sys.stdout.write(chr(1) * 262000)'",
          1,
          noisy,
        );
        assert.equal(result.kind, "result", "control-character output " + n);
        assert.equal(result.stdout.length, 262000);
      }
      assert.equal((await ask("cat private-file")).stdout, "retained");
      const pending = ask("sleep 60", 2);
      const procs = () =>
        docker(
          "exec",
          container,
          "cat",
          "/sys/fs/cgroup/fungi-conversations/rooms/0/cgroup.procs",
        );
      await until(procs, (value) => value !== "");
      const pid = await docker(
        "exec",
        container,
        "pgrep",
        "-f",
        "^/usr/local/bin/node /opt/fungi/conversation-supervisor[.]cjs$",
      );
      assert.equal(
        await docker("exec", container, "ps", "-o", "uid=", "-p", pid),
        "0",
      );
      assert.match(pid, /^[1-9][0-9]*$/u);
      assert.ok(Number(pid) > 1);
      await docker("exec", container, "/bin/kill", "-KILL", pid);
      assert.deepEqual(await pending, { kind: "refused", code: "unavailable" });
      assert.deepEqual(
        await until(status, (value) => value?.code === "unavailable"),
        { kind: "refused", code: "unavailable" },
      );
      await until(procs, (value) => value === "");
      assert.equal(
        (await globalThis.fetch("http://" + address + "/health")).ok,
        true,
      );
      assert.equal(
        await docker("inspect", container, "--format", "{{.State.Running}}"),
        "true",
      );
    } catch (error) {
      const logs = await docker("logs", container);
      throw new Error(
        "Real init door proof failed; synthetic fixture logs: " + logs,
        { cause: error },
      );
    } finally {
      await docker("rm", "-f", container);
    }
  },
);

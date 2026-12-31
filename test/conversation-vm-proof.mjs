// Run only through leg1.sh guest-boot in an exclusively leased lab instance.
import { provePublicSources } from "./public-sources-vm-proof.mjs";
import assert from "node:assert/strict";
import process from "node:process";
import { Buffer } from "node:buffer";
import { randomUUID, randomBytes } from "node:crypto";
import { appendFile, writeFile, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { newWebSocketRpcSession } from "@fungi.computer/capnweb";
import { WebSocket } from "ws";
import { answerWithin } from "@fungi.computer/cairn/deadline";
import { vmdInstance } from "../../../tooling/celld-platform/computer-vm/instances.mjs";
import {
  importSeamSigner,
  seamHeader,
  seamBodyDigest,
  signSeamRequest,
  unsignedPayload,
} from "@fungi.computer/seam";

const origin = process.env.COMPUTER_VM_ORIGIN;
const hostId = process.env.COMPUTER_VM_DEFAULT_HOST;
const journal = process.env.FUNGI_BOOT_JOURNAL;
assert.ok(
  origin &&
    hostId &&
    journal &&
    /^lab[1-6]$/.test(process.env.FUNGI_LAB_INSTANCE),
);
const signer = await importSeamSigner(process.env.COMPUTER_VM_SIGNING_KEY);
const report = [];
const record = async (text) => {
  report.push(text);
  await appendFile(journal, "\n" + text + "\n");
};
async function request(path, method = "GET", body, port = false) {
  const url = origin + path;
  const bytes =
    body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const headers = {
    "content-type": "application/json",
    [seamHeader]: await signSeamRequest(
      signer,
      "computer-vm-host:" + hostId,
      method,
      url,
      port ? unsignedPayload : await seamBodyDigest(bytes ?? new Uint8Array()),
    ),
  };
  return globalThis.fetch(url, {
    method,
    headers,
    body: bytes,
    signal: globalThis.AbortSignal.timeout(90000),
  });
}
async function api(path, body) {
  const r = await request(path, body === undefined ? "GET" : "POST", body);
  assert.equal(r.status, 200, "signed VM API " + path);
  return r.json();
}
async function port(vm, path, method = "GET", body) {
  return request("/vms/" + vm + "/ports/8080" + path, method, body, true);
}
async function json(vm, path, method = "GET", body) {
  const r = await port(vm, path, method, body);
  return r.json();
}
async function eventually(check, label, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if (await check()) return;
    } catch (cause) {
      if (Date.now() >= end) throw new Error(label, { cause });
    }
    if (Date.now() >= end) throw new Error(label);
    await delay(100);
  }
}
async function owner(vm, source) {
  const url = origin + "/vms/" + vm + "/ports/8080/ws";
  const headers = {
    [seamHeader]: await signSeamRequest(
      signer,
      "computer-vm-host:" + hostId,
      "GET",
      url,
      unsignedPayload,
    ),
  };
  return answerWithin(
    { service: "The leased VM owner proof", ms: 30000 },
    async (signal) => {
      const socket = new WebSocket(url.replace(/^http/, "ws"), {
        headers,
        handshakeTimeout: 30000,
      });
      const abort = () => socket.terminate();
      signal.addEventListener("abort", abort, { once: true });
      const rpc = newWebSocketRpcSession(socket);
      try {
        const result = await rpc.shell.exec({
          source,
          cwd: "/",
          timeoutMs: 20000,
        });
        let stdout = "",
          stderr = "",
          code;
        for await (const event of result.events) {
          if (event.name === "stdout")
            stdout += Buffer.from(event.value).toString();
          else if (event.name === "stderr")
            stderr += Buffer.from(event.value).toString();
          else if (event.name === "exit") code = event.code;
        }
        assert.equal(
          code,
          0,
          "owner fixture command failed: " + stderr.slice(0, 200),
        );
        return stdout;
      } finally {
        signal.removeEventListener("abort", abort);
        rpc[Symbol.dispose]();
        socket.close();
      }
    },
  );
}
async function rootOwner(vm, source) {
  const quoted = "'" + source.replaceAll("'", "'\"'\"'") + "'";
  const command = "sudo -n /bin/sh -c " + quoted;
  await record(
    "SUDO STEP (inside this leased guest, before execution): " + command,
  );
  return owner(vm, command);
}
async function roomMemory(vm) {
  const program =
    "import json,pathlib; print(json.dumps({str(n): dict([line.split() for line in pathlib.Path('/sys/fs/cgroup/fungi-conversations/rooms/'+str(n)+'/memory.stat').read_text().splitlines()] + [['current',pathlib.Path('/sys/fs/cgroup/fungi-conversations/rooms/'+str(n)+'/memory.current').read_text().strip()]]) for n in range(2)}))";
  return JSON.parse(
    await rootOwner(vm, "python3 -c " + JSON.stringify(program)),
  );
}
async function ownerHasNoRoomMounts(vm) {
  assert.equal(
    (
      await owner(
        vm,
        "findmnt -rn -o TARGET | grep '^/run/fungi-conversation-rooms/' || true",
      )
    ).trim(),
    "",
    "owner must never see a room mount",
  );
}
const started = [];
async function boot(size) {
  const id = randomBytes(32).toString("hex");
  started.push(id);
  await api("/vms/" + id + "/start", {
    env: { GUEST_VM_PROOF_SECRET: randomUUID() },
    enableInternet: false,
    size,
    sleepAfterMs: 3600000,
    maxRuntimeMs: 900000,
  });
  await eventually(
    async () => {
      const r = await port(id, "/health");
      return r.ok;
    },
    size + " owner daemon did not answer",
    90000,
  );
  await eventually(
    async () =>
      (await json(id, "/guest-room")).capability === "conversation-user-v1",
    size + " supervisor did not become ready",
    90000,
  );
  const baseline = await owner(
    id,
    'set -eu; test -n "$GUEST_VM_PROOF_SECRET"; printf owner-private > "$HOME/boot-proof-owner-private"; test -r /run/fungi-ssh/host_ed25519; printf owner-saved >/workspace/boot-proof-owner; test "$(cat /workspace/boot-proof-owner)" = owner-saved; id -u; uname -r; findmnt -rn -T /workspace -o FSTYPE',
  );
  assert.match(baseline, /6\.1\.141/);
  const info = await json(id, "/__computerd/info");
  assert.equal(
    info.backend.kind,
    "shim",
    "pinned kernel has CONFIG_FUSE_FS disabled; ordinary auto mode uses maintained shim",
  );
  assert.doesNotMatch(baseline, /^0$/m);
  await record(
    "PASS " +
      size +
      " real init + ordinary owner shim read/write + supervisor capability (not VM FUSE); kernel 6.1.141. Owner baseline: " +
      baseline.trim().replaceAll("\n", ", "),
  );
  return id;
}
async function ask(vm, session, command, turn = 1) {
  return json(vm, "/guest-room", "POST", {
    version: 1,
    requestId: randomUUID(),
    sessionId: session,
    generation: 1,
    turn,
    action: "run",
    command,
  });
}
const aliveCommand = (n) =>
  "for n in " +
  Array.from({ length: n }, (_, i) => i).join(" ") +
  '; do test -n "$(cat /sys/fs/cgroup/fungi-conversations/rooms/$n/cgroup.procs)" || exit 1; done; echo all-live';
try {
  if (process.env.PUBLIC_SOURCE_PROOF === "1") {
    await provePublicSources({ boot, ask, api, rootOwner, record, eventually });
  } else {
    const vm = await boot("default");
    const privacy =
      "test ! -e /workspace/boot-proof-owner; test ! -e /workspace/boot-proof-owner-private; test ! -e /run/fungi-ssh/host_ed25519; test ! -e /run/fungi-vm/start.sh; if printenv GUEST_VM_PROOF_SECRET >/dev/null; then exit 1; fi; test ! -e /run/fungi-conversation-rooms; awk 'BEGIN { print 7 }'";
    const running = ["A", "B"].map((name) =>
      ask(
        vm,
        name,
        "set -eu; printf " +
          name +
          " > room-file; sleep 6; id -u; cat room-file; printf '\\n'; " +
          privacy,
      ),
    );
    await eventually(async () => {
      try {
        return (await rootOwner(vm, aliveCommand(2))).trim() === "all-live";
      } catch {
        return false;
      }
    }, "two rooms did not run simultaneously");
    await ownerHasNoRoomMounts(vm);
    const results = await Promise.all(running);
    assert.match(results[0].stdout, /^(10000|10001)\nA\n7\n$/u);
    assert.match(results[1].stdout, /^(10000|10001)\nB\n7\n$/u);
    assert.notEqual(
      results[0].stdout.split("\n")[0],
      results[1].stdout.split("\n")[0],
    );
    for (const result of results) {
      assert.equal(result.kind, "result");
      assert.equal(result.exitCode, 0);
    }
    assert.equal((await ask(vm, "A", "cat room-file")).stdout, "A");
    assert.equal((await ask(vm, "B", "cat room-file")).stdout, "B");
    await record(
      "PASS two simultaneous rooms: distinct UIDs and same-path private files; owner saved/home files, config-drive credential file and credential environment inaccessible; awk works.",
    );
    const payload =
      "import time; a=bytearray(96*1024*1024); a[::4096]=b'x'*len(a[::4096]); open('room-payload','wb').write(b'x'*(32*1024*1024)); time.sleep(60)";
    const pending = [
      ask(vm, "A", "python3 -c " + JSON.stringify(payload), 2),
      ask(vm, "B", "python3 -c " + JSON.stringify(payload), 2),
    ];
    await eventually(async () => {
      try {
        return (await rootOwner(vm, aliveCommand(2))).trim() === "all-live";
      } catch {
        return false;
      }
    }, "death fixture rooms did not start");
    await eventually(async () => {
      const memory = await roomMemory(vm);
      return Object.values(memory).every(
        (value) =>
          Number(value.shmem) >= 33554432 &&
          Number(value.anon) >= 96 * 1024 * 1024,
      );
    }, "both rooms did not reach resident private-memory payloads");
    await record(
      "Before SIGKILL room memory (bytes): " +
        JSON.stringify(await roomMemory(vm)),
    );
    await ownerHasNoRoomMounts(vm);
    const namespaces = (
      await rootOwner(
        vm,
        "set -eu; pid=$(pgrep -f '/opt/fungi/conversation-supervisor.cjs$'); case $pid in ''|*[!0-9]*) exit 1;; esac; test \"$pid\" -gt 1; stat -Lc %i /proc/$pid/ns/mnt /proc/1/ns/mnt",
      )
    )
      .trim()
      .split("\n");
    assert.equal(namespaces.length, 2);
    assert.notEqual(
      namespaces[0],
      namespaces[1],
      "supervisor mounts must not belong to the surviving owner namespace",
    );
    const kill =
      "set -eu; pid=$(pgrep -f '/opt/fungi/conversation-supervisor.cjs$'); case $pid in ''|*[!0-9]*) exit 1;; esac; test \"$pid\" -gt 1; sudo -n kill -KILL \"$pid\"; echo supervisor-ended";
    await record(
      "SUDO STEP (inside this leased Default guest, before execution): " + kill,
    );
    assert.match(await owner(vm, kill), /supervisor-ended/);
    for (const result of await Promise.all(pending))
      assert.deepEqual(result, { kind: "refused", code: "unavailable" });
    assert.equal((await json(vm, "/guest-room")).code, "unavailable");
    const cleared =
      'set -eu; for n in 0 1; do test -z "$(cat /sys/fs/cgroup/fungi-conversations/rooms/$n/cgroup.procs)"; done; printf owner-ok; cat /workspace/boot-proof-owner';
    await eventually(async () => {
      try {
        return (await rootOwner(vm, cleared)) === "owner-okowner-saved";
      } catch {
        return false;
      }
    }, "room processes survived supervisor death or owner stopped");
    await record(
      "PASS supervisor SIGKILL: pending/future unavailable, both room cgroups empty, owner shim-backed bytes and owner RPC still answer. Private mount retention is recorded separately, not called teardown.",
    );
    await record(
      "Immediate post-SIGKILL room memory: " +
        JSON.stringify(await roomMemory(vm)),
    );
    await eventually(
      async () =>
        Object.values(await roomMemory(vm)).every(
          (value) =>
            Number(value.shmem) === 0 &&
            Number(value.anon) === 0 &&
            Number(value.file_mapped) === 0 &&
            Number(value.file_dirty) === 0 &&
            Number(value.file_writeback) === 0,
        ),
      "private room memory survived SIGKILL",
      10000,
    );
    await record(
      "After SIGKILL room memory (bytes; private anon/shmem, mapped and dirty/writeback bytes must all be zero; clean shared file cache and kernel bookkeeping are reported, not called room payload): " +
        JSON.stringify(await roomMemory(vm)),
    );
    await ownerHasNoRoomMounts(vm);
    assert.equal(
      await owner(vm, "cat /workspace/boot-proof-owner"),
      "owner-saved",
    );
    const mountState = await owner(
      vm,
      "findmnt -rn -o TARGET | grep '^/run/fungi-conversation-rooms/' || true",
    );
    await record(
      "After supervisor SIGKILL, remaining private room mount count: " +
        mountState.trim().split("\n").filter(Boolean).length,
    );
    await api("/vms/" + vm + "/destroy", {});
    started.splice(started.indexOf(vm), 1);
    const hostGroup =
      "/sys/fs/cgroup/" +
      vmdInstance(process.env.FUNGI_LAB_INSTANCE).cgroupParent;
    const hostCap = Number(
      (await readFile(hostGroup + "/memory.max", "utf8")).trim(),
    );
    assert.ok(hostCap > 0 && hostCap <= 12_000_000_000);
    await record("Observed host VM parent memory.max bytes: " + hostCap);
    const small = await boot("small");
    const memoryProgram =
      "import time; a=bytearray(220*1024*1024); a[::4096]=b'x'*len(a[::4096]); open('/tmp/loaded','wb').write(b'x'*(8*1024*1024)); time.sleep(12); print('loaded')";
    const loads = Array.from({ length: 4 }, (_, i) =>
      ask(small, "load-" + i, "python3 -c " + JSON.stringify(memoryProgram)),
    );
    await eventually(async () => {
      try {
        return (await rootOwner(small, aliveCommand(4))).trim() === "all-live";
      } catch {
        return false;
      }
    }, "four Small rooms did not become live");
    await eventually(async () => {
      try {
        return (
          (
            await rootOwner(
              small,
              'for n in 0 1 2 3; do test "$(cat /sys/fs/cgroup/fungi-conversations/rooms/$n/memory.current)" -ge 235929600 || exit 1; done; echo loaded-4',
            )
          ).trim() === "loaded-4"
        );
      } catch {
        return false;
      }
    }, "four rooms did not reach the stated resident load");
    const memory = await rootOwner(
      small,
      "set -eu; for d in /sys/fs/cgroup/fungi-conversations /sys/fs/cgroup/fungi-conversations/rooms/0 /sys/fs/cgroup/fungi-conversations/rooms/1 /sys/fs/cgroup/fungi-conversations/rooms/2 /sys/fs/cgroup/fungi-conversations/rooms/3; do echo $d; cat $d/memory.current $d/memory.max $d/memory.events; done; grep -E '^Mem(Total|Available):' /proc/meminfo; if test -r /proc/pressure/memory; then cat /proc/pressure/memory; else echo PSI-unavailable-in-pinned-kernel; fi",
    );
    assert.deepEqual(await ask(small, "fifth", "true"), {
      kind: "refused",
      code: "limit",
    });
    for (const result of await Promise.all(loads)) {
      assert.equal(result.kind, "result");
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, "loaded\n");
    }
    await record(
      "Small measured admission: 4 concurrent loaded rooms (220 MiB touched anonymous + 8 MiB tmpfs each); fifth refused limit. No quota was raised. This is the enforced safe-room count, not a physical-OOM count beyond policy.\n" +
        memory,
    );
    assert.equal(
      (await json(small, "/guest-room")).capability,
      "conversation-user-v1",
    );
    await record(
      "Observed host VM parent memory.peak bytes: " +
        (await readFile(hostGroup + "/memory.peak", "utf8")).trim(),
    );
    await api("/vms/" + small + "/destroy", {});
    started.splice(started.indexOf(small), 1);
    assert.equal((await api("/vms")).filter((v) => v.running).length, 0);
    await record(
      "PASS both proof VMs destroyed through signed host API; no running VM in this leased vmd. Harness cleanup still required.",
    );
    assert.equal(
      mountState.trim(),
      "",
      "supervisor SIGKILL left private room tmpfs mounts in the owner's namespace",
    );
    globalThis.console.log(
      JSON.stringify({
        proof: "guest-boot",
        verdict: "pass",
        smallRooms: 4,
        scope:
          "real VM startup, room isolation, private mount and memory reclamation on supervisor SIGKILL",
      }),
    );
  }
} finally {
  for (const id of started) await api("/vms/" + id + "/destroy", {});
  await writeFile(
    process.env.COMPUTER_VM_PROOF_STATE + "/guest-boot-evidence.json",
    JSON.stringify(report, null, 2),
  );
}

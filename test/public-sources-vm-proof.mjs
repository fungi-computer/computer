// Private native qualification: called through the exclusively leased leg1 owner.
import assert from "node:assert/strict";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  buildPublicImage,
  sealPublicImage,
} from "../../../tooling/celld-platform/computer-vm/public-sources.mjs";
export async function provePublicSources({
  boot,
  ask,
  api,
  rootOwner,
  record,
  eventually,
}) {
  assert.match(process.env.FUNGI_LAB_INSTANCE, /^lab[1-6]$/);
  const directory = resolve(process.env.VMD_PUBLIC_SOURCES);
  const image = join(directory, "public.ext4"),
    saved = join(directory, "proof-saved.ext4"),
    corpus = join(directory, "proof-corpus"),
    next = join(directory, "proof-next.ext4");
  const original = JSON.parse(await readFile(image + ".ready.json", "utf8"));
  await cp(image, saved);
  await mkdir(corpus, { recursive: true });
  try {
    // B is a controlled marker over the actual first fill, not a fictional release.
    execFileSync("/usr/sbin/debugfs", ["-R", "rdump / " + corpus, image], {
      stdio: "pipe",
    });
    await rm(join(corpus, "lost+found"), { recursive: true, force: true });
    await writeFile(join(corpus, "LAB-GENERATION.txt"), "lab-B");
    const ready = JSON.parse(
      await readFile(join(corpus, "READY.json"), "utf8"),
    );
    ready.files += 1;
    await writeFile(join(corpus, "READY.json"), JSON.stringify(ready));
    buildPublicImage(corpus, next);
    const vm = await boot("default");
    const stateA = await api("/vms/" + vm);
    assert.match(stateA.runtimeId, /./u);
    const hashA = (
      await rootOwner(vm, "sha256sum /srv/fungi-public/INVENTORY.json")
    ).trim();
    const wholeA = execFileSync("/usr/bin/sha256sum", [saved], {
      encoding: "utf8",
    }).split(" ")[0];
    const search = [
      "set -eu",
      "printf own > public-proof-private",
      "test $(find /srv/fungi-public/repos -mindepth 1 -maxdepth 1 -type d | wc -l) -eq 65",
      "test -s /srv/fungi-public/docs/llms-full.txt",
      "test -s /srv/fungi-public/website/index.md",
      "test ! -e /srv/fungi-public/LAB-GENERATION.txt",
      "if rg -a --hidden --no-ignore -F 'public-proof-no-match-" +
        randomUUID() +
        "' /srv/fungi-public >/dev/null; then exit 1; else test $? -eq 1; fi",
      "if printf tamper > /srv/fungi-public/VERSION.txt; then exit 1; fi",
      "find /srv/fungi-public -type f | wc -l",
      "sleep 12",
      "sha256sum /srv/fungi-public/INVENTORY.json",
    ].join("; ");
    const active = ask(vm, "public-A", search);
    await eventually(async () => {
      try {
        return (
          (
            await rootOwner(
              vm,
              "grep -q . /sys/fs/cgroup/fungi-conversations/rooms/0/cgroup.procs && echo active",
            )
          ).trim() === "active"
        );
      } catch {
        return false;
      }
    }, "public room never opened");
    await rename(next, image);
    sealPublicImage(image, { date: ready.date, files: ready.files });
    assert.equal((await api("/vms/" + vm)).runtimeId, stateA.runtimeId);
    assert.equal(
      (
        await rootOwner(
          vm,
          "grep -q . /sys/fs/cgroup/fungi-conversations/rooms/0/cgroup.procs && echo active",
        )
      ).trim(),
      "active",
    );
    assert.equal(
      (await rootOwner(vm, "sha256sum /dev/vdd")).split(" ")[0],
      wholeA,
      "entire running A disk changed",
    );
    const result = await active;
    assert.equal(result.kind, "result");
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.deepEqual(result.stdout.trim().split(String.fromCharCode(10)), [
      String(ready.files - 1),
      hashA,
    ]);
    const memoryProgram =
      "import json,pathlib;p=pathlib.Path('/sys/fs/cgroup/fungi-conversations/rooms/0');print(json.dumps({'max':int((p/'memory.max').read_text()),'peak':int((p/'memory.peak').read_text()),'events':dict(line.split() for line in (p/'memory.events').read_text().splitlines())}))";
    const memory = JSON.parse(
      await rootOwner(vm, "python3 -c " + JSON.stringify(memoryProgram)),
    );
    assert.equal(memory.max, 268435456);
    assert.ok(memory.peak < memory.max);
    assert.equal(memory.events.oom_kill, "0");
    await record(
      "PASS actual fixed65/docs/website full rg scan and rejected write in256MiB room; whole A retained across host exchange while room stays open; memory=" +
        JSON.stringify(memory),
    );
    const second = await ask(
      vm,
      "public-second-visitor",
      "set -eu; test ! -e public-proof-private; if touch /srv/fungi-public/second-write; then exit 1; fi; sha256sum /srv/fungi-public/INVENTORY.json",
    );
    assert.equal(second.kind, "result");
    assert.equal(second.exitCode, 0, JSON.stringify(second));
    assert.equal(second.stdout.trim(), hashA);
    await record(
      "PASS second visitor in the same Computer sees A, cannot write and cannot see the first visitor's private room file",
    );
    const b = await boot("default");
    const seenB = await ask(
      b,
      "public-B",
      "set -eu; test $(cat /srv/fungi-public/LAB-GENERATION.txt) = lab-B; test $(find /srv/fungi-public/repos -mindepth 1 -maxdepth 1 -type d | wc -l) -eq 65; echo B",
    );
    assert.equal(seenB.kind, "result");
    assert.equal(seenB.exitCode, 0, JSON.stringify(seenB));
    assert.equal(seenB.stdout.trim(), "B");
    await record(
      "PASS newly booted VM sees B; still-running A retains A without restart",
    );
    await cp(image, next);
    await rm(image);
    const emptyCommand =
      "set -eu; test $(find /srv/fungi-public -mindepth 1 | wc -l) -eq 0; if touch /srv/fungi-public/not-public; then exit 1; fi; echo empty";
    for (const kind of ["missing", "broken"]) {
      if (kind === "broken") await writeFile(image, "not an ext4 image");
      const empty = await boot("default");
      const reply = await ask(empty, "public-empty", emptyCommand);
      assert.equal(reply.kind, "result");
      assert.equal(reply.exitCode, 0, JSON.stringify(reply));
      assert.equal(reply.stdout.trim(), "empty");
      await record(
        "PASS " +
          kind +
          " optional disk: real VM boots and room has empty read-only folder",
      );
      await api("/vms/" + empty + "/destroy", {});
    }
    await rename(next, image);
    sealPublicImage(image, { date: ready.date, files: ready.files });
    globalThis.console.log(
      JSON.stringify({
        proof: "public-sources",
        verdict: "pass",
        repositories: 65,
        files: ready.files - 1,
        roomMemory: memory,
        scope:
          "real leased lab VMs; full rg, readonly, live version exchange, missing/broken fallback",
      }),
    );
  } finally {
    await rm(corpus, { recursive: true, force: true });
    await rm(next, { force: true });
    await rename(saved, image);
    sealPublicImage(image, { date: original.date, files: original.files });
  }
}

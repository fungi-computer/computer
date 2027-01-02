// Review probes at the real image / OpenSSH boundary, not an argv snapshot.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import console from "node:console";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { promisify } from "node:util";
import { proofImage } from "./proof-image.mjs";
import { ownProofContainers } from "../../../tooling/proof-containers/proof-janitor.mjs";

const run = promisify(execFile);
const owner = ownProofContainers("computer-ssh-env");
const cases = {
  spaces: "one two",
  quotes: "one \"two\" and 'three'",
  newline: "one\ntwo",
  tab: "one\ttwo",
  dollar: "$HOME $(false) $USER",
  slash: "one\\two",
};
const parserProbe = [
  'import assert from "node:assert/strict";',
  'import {execFileSync} from "node:child_process";',
  'import {sshSessionOptions} from "/opt/fungi/terminal-server.mjs";',
  'execFileSync("ssh-keygen",["-q","-t","ed25519","-N","","-f","/tmp/parser-host"]);',
  "const failures=[];",
  "for (const [name,value] of Object.entries(JSON.parse(process.argv[1]))) {",
  'const output=execFileSync("/usr/sbin/sshd",["-T","-f","/dev/null","-h","/tmp/parser-host",...sshSessionOptions("17",{NODE_VERSION:value})],{encoding:"utf8"});',
  'if(!output.includes("setenv NODE_VERSION="+value+"\\n")) failures.push(name);',
  "}",
  'assert.deepEqual(failures,[],"OpenSSH value decoding");',
].join("\n");

test("SSH uses immutable image ENV and preserves OpenSSH value bytes", async () => {
  const base = await proofImage();
  await run(
    "docker",
    [
      "run",
      "--rm",
      ...owner.runLabels,
      "--entrypoint",
      "node",
      base,
      "--input-type=module",
      "-e",
      parserProbe,
      JSON.stringify(cases),
    ],
    { timeout: 60_000 },
  );

  // Docker's own ENV expansion is the producer: LF/TAB are real image bytes,
  // not host startup values. Re-run the production capture after that ENV.
  // BuildKit resolves FROM by a tag, not a bare config digest. Pin the
  // shared base cache by its full identity; cleanup owns only the derived tag.
  const baseTag =
    "botanical-computer-proof-base:" + base.slice("sha256:".length);
  await run("docker", ["image", "tag", base, baseTag]);
  const tag = owner.ownImage();
  const directory = await mkdtemp(join(tmpdir(), "ssh-image-env-proof-"));
  const value = Object.values(cases).join(" | ");
  try {
    await writeFile(
      join(directory, "Dockerfile"),
      [
        "FROM " + baseTag,
        "ARG PROOF_IMAGE_VALUE",
        "ENV NODE_VERSION=$PROOF_IMAGE_VALUE",
        "RUN . /opt/fungi/public-shell-env.sh && node --input-type=module -e 'import { captureSshImageEnvironment } from \"/opt/fungi/terminal-server.mjs\"; captureSshImageEnvironment()'",
        "",
      ].join("\n"),
    );
    const built = await run(
      "docker",
      [
        "build",
        "--quiet",
        "--tag",
        tag,
        "--build-arg",
        "PROOF_IMAGE_VALUE=" + value,
        directory,
      ],
      { timeout: 120_000 },
    );
    const image = built.stdout.trim();
    assert.match(image, /^sha256:[a-f0-9]{64}$/u);
    const inspected = await run("docker", [
      "image",
      "inspect",
      "--format",
      "{{json .Config.Env}}",
      image,
    ]);
    assert.ok(
      JSON.parse(inspected.stdout).includes("NODE_VERSION=" + value),
      "the Docker ENV producer must preserve the LF/TAB fixture bytes",
    );
    // The existing signed-SSH proof checks both command and interactive
    // sessions against image inspect, with a different host-only override.
    const result = await run(
      process.execPath,
      [fileURLToPath(new URL("ssh-container-proof.mjs", import.meta.url))],
      {
        env: { ...process.env, COMPUTER_IMAGE: image },
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
      },
    );
    assert.ok(result.stdout.includes('"interactiveImageEnvironment":"ok"'));
    assert.ok(result.stdout.includes('"commandImageEnvironment":"ok"'));
    console.log(result.stdout.trim());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

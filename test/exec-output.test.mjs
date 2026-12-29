import assert from "node:assert/strict";
import { test } from "node:test";
import { TextEncoder } from "node:util";

import { boundExecStream, passRedaction } from "../dist/exec-output.js";
import { ProcessLogTail } from "../dist/process-inventory.js";
import { execOutputSchema } from "@fungi.computer/computer-contract";

for (const stream of ["stdout", "stderr"]) {
  test(`${stream} over 64 KiB gets a marker and a typed entry`, () => {
    const text = "€".repeat(40_000);
    const bounded = boundExecStream(text, stream);
    const total = new TextEncoder().encode(text).byteLength;
    assert.match(
      bounded.value,
      new RegExp(
        `\\n\\[fungi: ${stream} truncated: [\\d.]+ KiB of ${(total / 1024).toFixed(1)} KiB shown; redirect to a file or use head/tail\\]$`,
        "u",
      ),
    );
    assert.ok(!bounded.value.includes("\ufffd"));
    assert.equal(bounded.truncation.length, 1);
    assert.equal(bounded.truncation[0].stream, stream);
    assert.equal(bounded.truncation[0].totalBytes, total);
    assert.ok(new TextEncoder().encode(bounded.value).byteLength <= 65538);
    const output = {
      status: "completed",
      exitCode: 0,
      stdout: stream === "stdout" ? bounded.value : "",
      stderr: stream === "stderr" ? bounded.value : "",
      truncated: bounded.truncation,
    };
    assert.deepEqual(execOutputSchema.parse(output), output);
  });
}

test("a stream within the bound is returned whole", () => {
  assert.deepEqual(boundExecStream("ok", "stdout"), {
    value: "ok",
    truncation: [],
  });
});

test("a command's output never keeps the pass it was handed", () => {
  const pass = `wgp.team.${"a".repeat(64)}`;
  const env = {
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${pass}`,
    FUNGI_GIT_REMOTE: "https://hub.example/r.git",
  };
  assert.equal(
    passRedaction(env)(
      `${env.GIT_CONFIG_VALUE_0}\n${pass} ${env.FUNGI_GIT_REMOTE}`,
    ),
    "Authorization: Bearer [redacted]\n[redacted] https://hub.example/r.git",
  );
  assert.equal(passRedaction(undefined)(pass), pass);
});

test("a background process's log never keeps the pass, even split between writes", () => {
  const pass = `wgp.team.${"b".repeat(64)}`;
  const tail = new ProcessLogTail(
    passRedaction({
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${pass}`,
    }),
  );
  tail.push(`one ${pass}\ntwo ${pass.slice(0, 20)}`);
  tail.push(`${pass.slice(20)}\nthree ${pass}`);
  assert.deepEqual(tail.snapshot().lines, [
    "one [redacted]",
    "two [redacted]",
    "three [redacted]",
  ]);
});

test("a long line cut near its limit keeps no part of a pass", () => {
  const pass = `wgp.team.${"c".repeat(56)}`;
  const tail = new ProcessLogTail(
    passRedaction({
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${pass}`,
    }),
  );
  // The pass starts just inside the shown part and arrives in two writes.
  tail.push(`${"x".repeat(1_940)}${pass.slice(0, 62)}`);
  tail.push(`${pass.slice(62)}${"y".repeat(9_000)}`);
  tail.push("z\n");
  const [line] = tail.snapshot().lines;
  assert.equal(line, `${"x".repeat(1_940)}[redacted]${"y".repeat(50)}`);
});

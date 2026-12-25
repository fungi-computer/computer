// A running on-box Computer takes the host's renewed interception CA: it boots
// trusting one, gets the next while it runs, and HTTPS still completes after
// every CA it booted with has expired. Needs a VM host whose CA lives minutes
// (leg1.sh sets --interception-ca-lifetime-override-s).
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { proofWorkers } from "./proof-worker.mjs";
import { proofCall } from "./proof-client.mjs";

const execResult = z.object({
  status: z.string(),
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
});

const workers = await proofWorkers("computer-egress-proof", {
  main: "test/egress-worker.ts",
  wranglerConfig: "wrangler.egress-test.jsonc",
});
let worker;

async function bash(command) {
  const { output } = await proofCall(worker, "bash", {
    command,
    cwd: "/workspace",
    timeoutMs: 60_000,
  });
  const result = execResult.parse(output);
  assert.equal(result.exitCode, 0, `${command}: ${JSON.stringify(result)}`);
  return result.stdout;
}

/** The CAs the running guest holds now. */
async function trusted() {
  const bundle = await bash(
    "cat /etc/cloudflare/certs/cloudflare-containers-ca.crt",
  );
  return bundle
    .match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/gu)
    .map((pem) => new X509Certificate(pem));
}

const bootId = () => bash("cat /proc/sys/kernel/random/boot_id");
const head = () => bash("curl -sSI --max-time 30 https://registry.npmjs.org");
// The store system programs read, without the connect-time bundle's override.
const systemStoreHead = () =>
  bash(
    "env -u SSL_CERT_FILE -u CURL_CA_BUNDLE curl -sSI --max-time 30 --cacert /etc/ssl/certs/ca-certificates.crt https://registry.npmjs.org",
  );

try {
  worker = await workers.start();
  await proofCall(worker, "mkdir", { path: "/workspace", recursive: true });
  const booted = await bootId();
  const atBoot = await trusted();
  assert.match(await head(), /^HTTP\/\S+ 200/u);
  const known = new Set(atBoot.map((ca) => ca.fingerprint256));
  const bootTrustEnds = Math.max(...atBoot.map((ca) => Date.parse(ca.validTo)));

  let now = atBoot;
  const renewBy = Date.now() + 5 * 60_000;
  while (now.every((ca) => known.has(ca.fingerprint256))) {
    assert.ok(Date.now() < renewBy, "the guest never took a renewed CA");
    await delay(5_000);
    now = await trusted();
  }
  const renewedAt = new Date().toISOString();

  // Past the last CA it booted with, only a renewed one can have signed.
  while (Date.now() < bootTrustEnds + 5_000) {
    assert.match(await head(), /^HTTP\/\S+ 200/u);
    await delay(10_000);
  }
  assert.match(await head(), /^HTTP\/\S+ 200/u);
  assert.match(await systemStoreHead(), /^HTTP\/\S+ 200/u);
  assert.equal(await bootId(), booted, "the Computer restarted");

  process.stdout.write(
    `${JSON.stringify({ proof: "computer-ca-rotation", verdict: "pass", runtime: workers.runtime, casAtBoot: atBoot.length, casAfter: (await trusted()).length, bootTrustEnded: new Date(bootTrustEnds).toISOString(), renewedAt })}\n`,
  );
} catch (error) {
  process.stderr.write(
    `${workers.runtime} output:\n${worker?.output.join("").slice(-4_000) ?? ""}\n`,
  );
  throw error;
} finally {
  if (worker) await workers.stop(worker);
  await workers.dispose();
}

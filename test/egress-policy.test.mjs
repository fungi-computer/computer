/* global console */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Buffer } from "node:buffer";
import { gzipSync } from "node:zlib";
import { URL } from "node:url";
import { fromNodeSqlite } from "@fungi.computer/watchdog/node-sqlite";
import {
  anonymousRequest,
  anonymousResponse,
  computerEgressDenied,
  computerEgressRefusalHeader,
  decideComputerEgress,
  originGitRequest,
  sameOriginHttps,
  vaultRefusalStatus,
  vaultRequestData,
} from "../dist/egress-policy.js";
import {
  createComputerVaultReferences,
  vaultExecutionContext,
  vaultExecutionHooks,
  withVaultExecution,
} from "../dist/vault-references.js";
import { toolCatalog } from "../container/tools/manifest.mjs";

/**
 * Where each download host in the tools manifest sends the client next, checked
 * by hand: null serves the file itself. A tool from a new host has to be looked
 * at here, because a redirect target must be on the gate's list too.
 */
const nextHop = new Map([
  ["registry.npmjs.org", null],
  ["static.rust-lang.org", null],
  [
    "go.dev",
    (url) =>
      new URL(url.pathname.replace("/dl/", "/go/"), "https://dl.google.com"),
  ],
]);
const decideDownload = (url, method = "GET") =>
  decideComputerEgress({ method, headers: new globalThis.Headers() }, url);

test("the gate lets every tool that fungi-tools installs through, redirects included", async () => {
  const downloads = Object.entries(toolCatalog).flatMap(([name, tool]) =>
    (tool.archives ?? []).map((archive) => [name, new URL(archive.url)]),
  );
  assert.ok(downloads.length > 0);
  for (const [name, url] of downloads) {
    assert.deepEqual(decideDownload(url), { kind: "public" }, `${name} ${url}`);
    const next = nextHop.get(url.hostname);
    assert.notEqual(
      next,
      undefined,
      `${name}: look up where ${url.hostname} redirects and add it to nextHop`,
    );
    if (next)
      assert.deepEqual(
        decideDownload(next(url)),
        { kind: "public" },
        `${name} ${next(url)}`,
      );
  }
  // pnpm installs from its lockfile: a tarball from elsewhere names its URL there.
  for (const [name, tool] of Object.entries(toolCatalog)) {
    if (tool.recipe !== "pnpm") continue;
    const lock = await readFile(
      new URL(`../container/tools/${name}/pnpm-lock.yaml`, import.meta.url),
      "utf8",
    );
    for (const [url] of lock.matchAll(/https?:\/\/[^\s,'"}]+\.t(?:ar\.)?gz/gu))
      assert.deepEqual(decideDownload(new URL(url)), { kind: "public" }, url);
  }
});

test("Go and Cargo fetch modules and crates; nothing else on those hosts opens", () => {
  for (const url of [
    "https://proxy.golang.org/rsc.io/quote/@v/v1.5.2.zip",
    "https://storage.googleapis.com/proxy-golang-org-prod/39df-github.com:aws:aws-sdk-go-v1.55.0.zip?Expires=1&Signature=a%2Bb",
    "https://sum.golang.org/lookup/rsc.io/quote@v1.5.2",
    "https://index.crates.io/config.json",
    "https://index.crates.io/se/rd/serde",
    "https://static.crates.io/crates/serde/serde-1.0.200.crate",
  ]) {
    assert.deepEqual(decideDownload(new URL(url)), { kind: "public" }, url);
    assert.deepEqual(
      decideDownload(new URL(url), "POST"),
      { kind: "denied", reason: "method" },
      url,
    );
  }
  for (const url of [
    "https://go.dev/play/",
    "https://go.dev/dl/../play/",
    "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb",
    "https://dl.google.com/go/%2e%2e/linux/chrome.deb",
    "https://storage.googleapis.com/another-bucket/file",
    "https://storage.googleapis.com/proxy-golang-org-prod-other/file",
    "https://another-bucket.storage.googleapis.com/proxy-golang-org-prod/file",
    "https://static.rust-lang.org/rustup/rustup-init.sh",
    "https://sub.static.rust-lang.org/dist/file",
    "http://go.dev/dl/go1.27.4.linux-amd64.tar.gz",
  ])
    assert.deepEqual(
      decideDownload(new URL(url)),
      { kind: "denied", reason: "origin" },
      url,
    );
});

// A host's own Git as one host entry: origin plus the grammar its door serves.
const host = {
  origin: "https://oyster.test",
  route: (request, url) =>
    url.pathname.startsWith("/git/") ? { path: url.pathname } : null,
};

test("admits the host's own origin Git only through its grammar", () => {
  assert.deepEqual(
    decideComputerEgress(
      { method: "GET", headers: new globalThis.Headers() },
      new URL(
        "https://oyster.test/git/bonsai/notes.git/info/refs?service=git-upload-pack",
      ),
      host,
    ),
    { kind: "origin-git" },
  );
  for (const url of [
    "https://oyster.test/settings",
    "http://oyster.test/git/bonsai/notes.git/info/refs",
    "https://oyster.test:8443/git/bonsai/notes.git/info/refs",
    "https://user:pass@oyster.test/git/bonsai/notes.git/info/refs",
    "https://evil.test/git/bonsai/notes.git/info/refs",
    "https://oyster.test.evil.test/git/bonsai/notes.git/info/refs",
  ])
    assert.equal(
      decideComputerEgress(
        { method: "GET", headers: new globalThis.Headers() },
        new URL(url),
        host,
      ).kind,
      "denied",
      url,
    );
});

test("no origin entry admits nothing; a malformed origin is a config error", () => {
  const url = new URL("https://oyster.test/git/a/b.git/info/refs");
  assert.equal(sameOriginHttps(url, undefined), false);
  assert.equal(sameOriginHttps(url, "https://oyster.test/base"), false);
  assert.throws(() => sameOriginHttps(url, "not a url"));
});

test("an origin-git request keeps Git transport and the guest credential only", async () => {
  const forwarded = originGitRequest(
    new globalThis.Request("https://oyster.test/git/a/b.git/git-receive-pack", {
      method: "POST",
      headers: {
        authorization: "Bearer guest-pass",
        "content-type": "application/x-git-receive-pack-request",
        "git-protocol": "version=2",
        cookie: "session=owner",
        "x-workspace-egress-token": "leak",
      },
      body: "pack",
    }),
    new URL("https://oyster.test/git/a/b.git/git-receive-pack"),
  );
  assert.equal(forwarded.headers.get("authorization"), "Bearer guest-pass");
  assert.equal(forwarded.headers.get("git-protocol"), "version=2");
  assert.equal(forwarded.headers.get("cookie"), null);
  assert.equal(forwarded.headers.get("x-workspace-egress-token"), null);
  assert.equal(await forwarded.text(), "pack");
});

const reference = `fvr1.${"A".repeat(21)}_${"b".repeat(21)}`;
const other = `fvr1.${"C".repeat(43)}`;
const request = (url, init = {}) => new globalThis.Request(url, init);
const decideFor = (url, init) =>
  decideComputerEgress(request(url, init), new URL(url), host);

test("a presented reference takes the Vault lane wherever it is sent", () => {
  for (const [url, init] of [
    [
      "https://api.stripe.com/v1/charges",
      { headers: { authorization: `Bearer ${reference}` } },
    ],
    [
      "https://unlisted.example/",
      {
        headers: {
          authorization: `Basic ${globalThis.btoa(`user:${reference}`)}`,
        },
      },
    ],
    ["https://api.example.com/items?key=" + reference, {}],
    [
      "https://registry.npmjs.org/react",
      { headers: { "x-api-key": reference } },
    ],
    [
      "https://oyster.test/git/a/b.git/info/refs",
      { headers: { "x-token": reference } },
    ],
    [
      "https://api.example.com/",
      { method: "DELETE", headers: { "x-api-key": reference } },
    ],
  ])
    assert.deepEqual(decideFor(url, init), { kind: "vault", reference }, url);
  // Plain HTTP is never intercepted; two secrets in one request are refused.
  assert.deepEqual(
    decideFor("http://api.example.com/", {
      headers: { authorization: `Bearer ${reference}` },
    }),
    { kind: "denied", reason: "origin" },
  );
  assert.deepEqual(
    decideFor(`https://api.example.com/?a=${other}`, {
      headers: { authorization: `Bearer ${reference}` },
    }),
    { kind: "denied", reason: "references" },
  );
  // A longer token that merely starts like a reference is not one.
  assert.equal(
    decideFor("https://registry.npmjs.org/react", {
      headers: { "x-api-key": `${reference}x` },
    }).kind,
    "public",
  );
});

test("the owner receives the request without the reference, the body bounded", async () => {
  const url = new URL(`https://api.example.com/v1/items?key=${reference}&q=1`);
  const prepared = await vaultRequestData(
    request(url.href, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reference}`,
        "x-basic": "ignored",
        "content-type": "application/json",
      },
      body: "{}",
    }),
    url,
    reference,
    16,
  );
  assert.equal(prepared.kind, "ready");
  assert.equal(prepared.data.url, "https://api.example.com/v1/items?q=1");
  assert.equal(prepared.data.method, "POST");
  assert.deepEqual(prepared.data.headers, [
    ["content-type", "application/json"],
    ["x-basic", "ignored"],
  ]);
  assert.equal(new globalThis.TextDecoder().decode(prepared.data.body), "{}");
  const basic = await vaultRequestData(
    request("https://api.example.com/", {
      headers: {
        authorization: `Basic ${globalThis.btoa(`user:${reference}`)}`,
      },
    }),
    new URL("https://api.example.com/"),
    reference,
    16,
  );
  assert.deepEqual(basic.kind === "ready" && basic.data.headers, []);
  // An intercepted GET may arrive with an open, empty body stream; the owner
  // gets no body, since a GET request cannot be built with one.
  const openGet = await vaultRequestData(
    {
      method: "GET",
      headers: new globalThis.Headers({ "x-api-key": reference }),
      body: new globalThis.ReadableStream({
        start: (controller) => controller.close(),
      }),
    },
    new URL("https://api.example.com/v1"),
    reference,
    16,
  );
  assert.equal(openGet.kind === "ready" && openGet.data.body, null);
  const inPath = new URL(`https://api.example.com/${reference}`);
  assert.deepEqual(
    await vaultRequestData(request(inPath.href), inPath, reference, 16),
    { kind: "refused", reason: "placement" },
  );
  assert.deepEqual(
    await vaultRequestData(
      request("https://api.example.com/", {
        method: "POST",
        headers: { "x-api-key": reference },
        body: "x".repeat(17),
      }),
      new URL("https://api.example.com/"),
      reference,
      16,
    ),
    { kind: "refused", reason: "too_large" },
  );
  assert.equal(vaultRefusalStatus("revoked"), 403);
  assert.equal(vaultRefusalStatus("invalid_response"), 502);
});

test("Vault references and host credentials share exactly the same invocation lifecycle", async () => {
  const opened = [];
  const renewed = [];
  const closed = [];
  const vault = {
    open: (invocation, context) => {
      opened.push(["vault", invocation, context]);
      return Promise.resolve({ env: { REFERENCE: "reference" } });
    },
    renew: (invocation, context) => {
      renewed.push(["vault", invocation, context]);
      return Promise.resolve();
    },
    close: (invocation, context, reason) => {
      closed.push(["vault", invocation, context, reason]);
      return Promise.resolve();
    },
  };
  const host = {
    open: (invocation, context) => {
      opened.push(["host", invocation, context]);
      return Promise.resolve({
        env: { GIT: "credential" },
        stdin: "command-local",
      });
    },
    renew: (invocation, context) => {
      renewed.push(["host", invocation, context]);
      return Promise.resolve();
    },
    close: (invocation, context, reason) => {
      closed.push(["host", invocation, context, reason]);
      return Promise.resolve();
    },
  };
  const hooks = withVaultExecution(vault, host);
  const invocation = { id: "ordinary:1", kind: "exec" };
  const holder = { owner: "team_a", subject: { kind: "agent", id: "ag_1" } };
  const hostContext = { agentCommandGit: { agentId: "ag_1" } };
  const context = vaultExecutionContext(holder, hostContext);
  assert.deepEqual(await hooks.open(invocation, context), {
    env: { REFERENCE: "reference", GIT: "credential" },
    stdin: "command-local",
  });
  assert.deepEqual(opened, [
    ["vault", invocation, vaultExecutionContext(holder)],
    ["host", invocation, hostContext],
  ]);
  await hooks.renew(invocation, context);
  await hooks.close(invocation, context, "native_exit");
  assert.deepEqual(renewed, opened);
  assert.deepEqual(closed, [
    ["host", invocation, hostContext, "native_exit"],
    ["vault", invocation, vaultExecutionContext(holder), "native_exit"],
  ]);
});

test("a reference names its owner, Agent, secret and command, and ends with it", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const references = createComputerVaultReferences(fromNodeSqlite(database));
    const holder = { owner: "team_a", subject: { kind: "agent", id: "ag_1" } };
    const asked = [];
    const hooks = withVaultExecution(
      vaultExecutionHooks(references, {
        grants: (input) => {
          asked.push(input);
          return Promise.resolve([
            { name: "STRIPE_KEY", connectionId: "c2", grantVersion: 3 },
            { name: "STRIPE_KEY", connectionId: "c3", grantVersion: 1 },
            { name: "not portable", connectionId: "c4", grantVersion: 1 },
            { name: "GITHUB_TOKEN", connectionId: "c1", grantVersion: 2 },
          ]);
        },
      }),
      {
        open: () => Promise.resolve({ env: { GIT: "host" } }),
        renew: () => Promise.resolve(),
        close: () => Promise.resolve(),
      },
    );
    const invocation = { id: "exec:1", kind: "exec" };
    const carriage = await hooks.open(
      invocation,
      vaultExecutionContext(holder),
    );
    assert.deepEqual(asked, [holder]);
    assert.deepEqual(Object.keys(carriage.env).sort(), [
      "GITHUB_TOKEN",
      "STRIPE_KEY",
    ]);
    for (const value of Object.values(carriage.env))
      assert.match(value, /^fvr1\.[A-Za-z0-9_-]{43}$/u);
    assert.deepEqual(await references.find(carriage.env.STRIPE_KEY), {
      invocationId: "exec:1",
      owner: "team_a",
      subject: { kind: "agent", id: "ag_1" },
      connectionId: "c2",
      grantVersion: 3,
    });
    // Only digests are stored.
    assert.equal(
      JSON.stringify(
        database.prepare("SELECT * FROM computer_vault_references").all(),
      ).includes(carriage.env.STRIPE_KEY),
      false,
    );
    assert.equal(await references.find(reference), null);
    // The host's own hooks keep every other context.
    assert.deepEqual(
      await hooks.open({ id: "exec:2", kind: "exec" }, { workflowGit: {} }),
      { env: { GIT: "host" } },
    );
    await hooks.close(invocation, vaultExecutionContext(holder), "native_exit");
    assert.equal(await references.find(carriage.env.STRIPE_KEY), null);
    // An owner that cannot answer gives the command no references, and
    // the failure is reported with its cause kept redacted.
    const reported = [];
    const consoleError = console.error;
    console.error = (...line) => {
      reported.push(line);
    };
    let unanswered;
    try {
      unanswered = await vaultExecutionHooks(references, {
        grants: () => Promise.reject(new Error("owner unavailable")),
      }).open({ id: "exec:3", kind: "exec" }, vaultExecutionContext(holder));
    } finally {
      console.error = consoleError;
    }
    assert.deepEqual(unanswered, { env: {} });
    assert.equal(reported.length, 1);
    assert.deepEqual(JSON.parse(reported[0][0]), {
      source: "computer",
      operation: "computer.vault-grants",
      failureKind: "Error",
      errorName: "Error",
    });
    assert.equal(String(reported[0][1]).includes("owner unavailable"), false);
    assert.throws(() =>
      vaultExecutionContext({
        owner: "team_a",
        subject: { kind: "app", id: "x" },
      }),
    );
  } finally {
    database.close();
  }
});

test("creation secrets issue only named destination-bound references for the chosen subject", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const references = createComputerVaultReferences(fromNodeSqlite(db));
    for (const kind of ["computer", "team-key"]) {
      const holder = {
        owner: "team_a",
        subject: { kind, id: "subject_one" },
        secrets: { API_KEY: "conn_one" },
      };
      const grants = [
        { name: "original_name", connectionId: "conn_one", grantVersion: 1 },
        { name: "unselected", connectionId: "conn_two", grantVersion: 1 },
      ];
      const env = await references.issue(`setup-${kind}`, holder, grants);
      assert.deepEqual(Object.keys(env), ["API_KEY"]);
      assert.match(env.API_KEY, /^fvr1\./);
      assert.deepEqual(
        (await references.find(env.API_KEY)).subject,
        holder.subject,
      );
      references.close(`setup-${kind}`);
      assert.equal(await references.find(env.API_KEY), null);
      await assert.rejects(
        references.issue(`missing-${kind}`, holder, []),
        /conn_one.*no longer available/,
      );
    }
  } finally {
    db.close();
  }
});

test("the reference subject migration preserves outstanding Agent references", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const owner = fromNodeSqlite(db);
    owner.sql.exec(
      "CREATE TABLE computer_vault_references (reference_digest TEXT PRIMARY KEY, invocation_id TEXT NOT NULL, owner TEXT NOT NULL, subject_kind TEXT NOT NULL CHECK(subject_kind='agent'), subject_id TEXT NOT NULL, connection_id TEXT NOT NULL, grant_version INTEGER NOT NULL) STRICT",
    );
    owner.sql.exec(
      "INSERT INTO computer_vault_references VALUES('digest','invocation','team','agent','agent_one','conn',1)",
    );
    const references = createComputerVaultReferences(owner);
    assert.equal(
      owner.sql
        .exec("SELECT COUNT(*) AS count FROM computer_vault_references")
        .toArray()[0].count,
      1,
    );
    const env = await references.issue(
      "new",
      { owner: "team", subject: { kind: "computer", id: "computer_one" } },
      [{ name: "KEY", connectionId: "conn", grantVersion: 1 }],
    );
    assert.equal((await references.find(env.KEY)).subject.kind, "computer");
  } finally {
    db.close();
  }
});

const refusals = {
  origin:
    "This address is not allowed. A Computer reaches only package registries, listed download hosts and, where this host offers it, public Git, all over HTTPS. To read a web page, use the web.fetch tool, or cloudBrowser if the page needs JavaScript.",
  method:
    "Commands on a Computer can't send data to this address. To act on a website, use cloudBrowser.",
  references:
    "This request carries more than one stored secret reference. Send one secret in each request.",
  "invalid-url": "The request's URL could not be read. Check the address.",
  "globally-disabled":
    "The operator of this host has turned outside internet access off for every Computer. This Computer's own switch cannot turn it on; try again once the operator turns it back on.",
  "team-disabled":
    "The operator of this host has turned outside internet access off for this Team. This Computer's own switch cannot turn it on; contact the operator.",
  "computer-disabled":
    "Internet access is turned off for this Computer. A person can turn it on in Settings → Computers → Internet access.",
  "policy-unavailable":
    "The host hit an internal error while checking or sending this request. Try again; after a push, check the remote first.",
  "upstream-unavailable":
    "The address is allowed, but the site could not be reached. Try again later.",
  "git-pass-required":
    "Only an Agent's own command that was given this GitHub repository may push to it from a Computer. Ask an Agent with access to push.",
  "build-git-route":
    "An App build can only read (clone or fetch) a repository at this address.",
  "no-live-build":
    "No running App build on this Computer may read this repository. Start the build again.",
  "lane-not-offered:vault":
    "This host does not send stored secrets from a Computer.",
  "lane-not-offered:team-git":
    "This host does not offer Git for outside repositories from a Computer. For a public GitHub repository, download its archive instead.",
  "vault-reference":
    "This stored secret reference was not given to a command that is still running. Run the command again to get a fresh one.",
  "vault-placement":
    "A stored secret reference cannot be in the URL path. Put it in a header or a query parameter.",
  "vault-too_large":
    "The request or its reply is larger than a stored secret request allows.",
  "vault-denied":
    "This stored secret may not be used for this request. Check which sites it is for and who it is given to.",
  "vault-revoked":
    "Access to this stored secret was removed. A person has to give it again.",
  "vault-grantor_lost_authority":
    "The person who gave this stored secret may no longer give it. Someone else has to.",
  "vault-reconnect_required":
    "This connection has to be signed in again by a person.",
  "vault-pending": "This connection's sign-in is not finished yet.",
  "vault-rate_limited":
    "The service's rate limit refused this request. Retry later.",
  "vault-invalid_response":
    "The service sent a reply that cannot be passed on, such as a redirect. Check the address.",
  "vault-unavailable":
    "The stored secret's service is unavailable. Try again later.",
  "vault-outcome_unknown":
    "The request was sent, but whether it ran is unknown. Check the service before trying again.",
  "vault-unsupported": "The stored secret's request was refused (unsupported).",
};

for (const [decision, text] of Object.entries(refusals))
  test(`a ${decision} refusal names its cause and code`, async (context) => {
    const log = context.mock.method(console, "info", () => undefined);
    const response = computerEgressDenied({
      computerId: "computer",
      teamId: null,
      host: "example.com",
      method: "GET",
      status: 403,
      decision,
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get(computerEgressRefusalHeader), decision);
    assert.equal(await response.text(), `Computer egress denied: ${text}\n`);
    assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).decision, decision);
  });

// Portable policy laws; the real HTTP/framing witness lives with the Hub's
// pinned-celld gateway proof, rather than a second proxy scaffold here.
test("anonymous Git transport keeps encoded bytes and metadata for clone and move", async (t) => {
  const body = gzipSync(Buffer.from("synthetic Git wants\n".repeat(200)));
  for (const mode of ["clone", "move"]) {
    await t.test(mode, async () => {
      const url = new URL("https://github.com/owner/repo.git/git-upload-pack");
      const request = new globalThis.Request(url, {
        method: "POST",
        body,
        headers: {
          "content-type": "application/x-git-upload-pack-request",
          "content-encoding": "gzip",
          "content-length": String(body.length),
          authorization: "Basic fixture",
          cookie: "fixture=private",
          expect: "100-continue",
        },
      });
      const sent = anonymousRequest(request, url, { body: mode });
      assert.equal(sent.headers.get("content-encoding"), "gzip");
      assert.equal(sent.headers.get("content-length"), null);
      assert.equal(
        sent.headers.get("content-type"),
        "application/x-git-upload-pack-request",
      );
      for (const name of ["authorization", "cookie", "expect"])
        assert.equal(sent.headers.has(name), false, name);
      assert.deepEqual(Buffer.from(await sent.arrayBuffer()), body);
      if (mode === "clone")
        assert.deepEqual(Buffer.from(await request.arrayBuffer()), body);
      else assert.equal(request.bodyUsed, true);
    });
  }
});

for (const method of ["GET", "HEAD", "POST"]) {
  test(
    "anonymous " + method + " without a body leaves framing to the HTTP client",
    async () => {
      const url = new URL("https://github.com/owner/repo.git/git-upload-pack");
      const request = new globalThis.Request(url, {
        method,
        headers: { "content-length": method === "POST" ? "0" : "7" },
      });
      const sent = anonymousRequest(request, url);
      assert.equal(sent.body, null);
      assert.equal(sent.headers.get("content-length"), null);
      assert.equal(sent.headers.get("transfer-encoding"), null);
      assert.equal(await sent.text(), "");
    },
  );
}

test("anonymous replies keep compressed representation bytes and metadata without cookies", async () => {
  const body = gzipSync(Buffer.from("synthetic pack bytes\n".repeat(200)));
  const response = anonymousResponse(
    new globalThis.Response(body, {
      headers: {
        "content-type": "application/x-git-upload-pack-result",
        "content-encoding": "gzip",
        "content-length": String(body.length),
        "set-cookie": "fixture=private",
      },
    }),
  );
  assert.equal(response.headers.get("content-encoding"), "gzip");
  assert.equal(response.headers.get("content-length"), String(body.length));
  assert.equal(response.headers.has("set-cookie"), false);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
});

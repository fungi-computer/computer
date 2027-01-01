/**
 * The one host policy for a Computer's network egress: which origin, method
 * and route each outbound request names. Every host's egress gateway decides
 * here and refuses with the same response; a host serves only the lanes it
 * offers (Hub: team, public and its own App Git; standalone Oyster: its own
 * origin's Git; both: the Vault lane) and refuses every other decision.
 */
import { z } from "zod";
import { vaultReferencesIn } from "./vault-references.js";

export type PublicGitRoute = Readonly<{
  readonly host: "github.com" | "gitlab.com" | "codeberg.org";
  readonly repository: string;
  /** `push` is GitHub receive-pack only, and never tried anonymously. */
  readonly access: "read" | "push";
}>;

export type ComputerEgressDecision =
  /** The request presents one Vault reference; only its owner places a value. */
  | Readonly<{ kind: "vault"; reference: string }>
  | Readonly<{ kind: "team-git"; route: PublicGitRoute }>
  | Readonly<{ kind: "public" }>
  | Readonly<{ kind: "internal-git" }>
  | Readonly<{ kind: "origin-git" }>
  | Readonly<{
      kind: "denied";
      reason: "origin" | "method" | "references";
    }>;

const publicGitHosts = new Set(["github.com", "gitlab.com", "codeberg.org"]);
const packageHosts = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "deb.debian.org",
  "archive.ubuntu.com",
]);
const releaseHosts = new Set([
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
/**
 * Hosts that serve more than downloads: only the folder an installer needs.
 * Each redirect target is its own entry, since a Computer sends every next hop
 * through this policy again.
 */
const downloadFolders: ReadonlyMap<string, string> = new Map([
  // The Go toolchain; `go.dev/dl/` answers with a redirect to `dl.google.com`.
  ["go.dev", "/dl/"],
  ["dl.google.com", "/go/"],
  // Go's module proxy redirects larger modules to its own storage bucket.
  ["storage.googleapis.com", "/proxy-golang-org-prod/"],
  // The Rust toolchain.
  ["static.rust-lang.org", "/dist/"],
]);
const anonymousRequestHeaders = [
  "accept",
  "accept-encoding",
  "content-encoding",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "range",
  "user-agent",
  "git-protocol",
] as const;
const publicResponseHeaders = [
  "accept-ranges",
  "cache-control",
  "content-encoding",
  "content-length",
  "content-range",
  "content-type",
  "etag",
  "last-modified",
  "location",
] as const;

/** An HTTPS URL with the default port and no userinfo or fragment. */
export function egressHttpsUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  );
}

/**
 * One smart-HTTP exchange with a repository. A read may leave `.git` off: the
 * address a person copies from the browser has none. A push may not.
 */
const publicGitPath =
  /^\/([A-Za-z0-9_.-]{1,128})\/([A-Za-z0-9_.-]{1,128}?)(\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

/**
 * The one URL a `team-git` exchange is sent to: always the `.git` form, which
 * GitLab would otherwise redirect to and Team custody requires.
 */
export function gitExchangeUrl(url: URL): URL {
  const canonical = new URL(url);
  canonical.pathname = url.pathname.replace(publicGitPath, "/$1/$2.git/$4");
  return canonical;
}

function publicGitRoute(url: URL, method: string): PublicGitRoute | null {
  if (!publicGitHosts.has(url.hostname)) return null;
  const match = publicGitPath.exec(url.pathname);
  const owner = match?.[1];
  const repository = match?.[2];
  const endpoint = match?.[4];
  if (owner === undefined || repository === undefined || endpoint === undefined)
    return null;
  const exchange = (service: "git-upload-pack" | "git-receive-pack") =>
    (method === "GET" &&
      endpoint === "info/refs" &&
      url.search === `?service=${service}`) ||
    (method === "POST" && endpoint === service && url.search === "");
  const host = url.hostname;
  if (host !== "github.com" && host !== "gitlab.com" && host !== "codeberg.org")
    return null;
  const access = exchange("git-upload-pack")
    ? ("read" as const)
    : // Only a Team's GitHub connection can push; other hosts stay read-only.
      host === "github.com" &&
        match?.[3] !== undefined &&
        exchange("git-receive-pack")
      ? ("push" as const)
      : null;
  if (access === null) return null;
  return { host, repository: `${owner}/${repository}`, access };
}

function isGetOrHead(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

/** Whether `url` is plain HTTPS on the host's configured root origin. An
 * absent origin admits nothing; a malformed one is a configuration error. */
export function sameOriginHttps(url: URL, origin: string | undefined): boolean {
  if (origin === undefined || !egressHttpsUrl(url)) return false;
  const configured = new URL(z.url().parse(origin));
  return (
    configured.pathname === "/" &&
    configured.search === "" &&
    configured.hash === "" &&
    configured.username === "" &&
    configured.password === "" &&
    url.origin === configured.origin
  );
}

/**
 * The host's own Git, as one more host entry: its configured origin and the
 * smart-HTTP grammar its Git door serves. Classification grants no transport
 * authority; the host's door still authenticates every exchange.
 */
export type OriginGitHost = Readonly<{
  origin: string | undefined;
  route(request: Pick<Request, "method">, url: URL): object | null;
}>;

/** The references one header carries, including inside a Basic credential. */
function headerReferences(name: string, value: string): readonly string[] {
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/iu.exec(value)?.[1];
  const decoded =
    name.toLowerCase() === "authorization" && basic !== undefined
      ? basicCredential(basic)
      : "";
  return [...vaultReferencesIn(value), ...vaultReferencesIn(decoded)];
}

/** A Basic credential's text; one that is not base64 decodes to nothing, and the raw value is still searched. */
function basicCredential(encoded: string): string {
  try {
    return atob(encoded);
  } catch {
    return "";
  }
}

/** Every distinct Vault reference in a header value or the URL. */
function presentedVaultReferences(
  request: Pick<Request, "headers">,
  url: URL,
): readonly string[] {
  return [
    ...new Set([
      ...vaultReferencesIn(url.pathname),
      ...vaultReferencesIn(url.search),
      ...[...request.headers].flatMap(([name, value]) =>
        headerReferences(name, value),
      ),
    ]),
  ];
}

/** One owner for origin, method and route decisions at Computer egress. */
export function decideComputerEgress(
  request: Pick<Request, "method" | "headers">,
  url: URL,
  host?: OriginGitHost,
): ComputerEgressDecision {
  if (!egressHttpsUrl(url)) return { kind: "denied", reason: "origin" };

  // A reference goes to the Vault lane wherever it is sent: an unbound
  // destination is the owner's refusal to record, never another lane's request.
  const references = presentedVaultReferences(request, url);
  const [reference] = references;
  if (references.length > 1) return { kind: "denied", reason: "references" };
  if (reference !== undefined) return { kind: "vault", reference };

  if (
    url.hostname === "git.team.internal" ||
    url.hostname === "build.team.internal"
  )
    return { kind: "internal-git" };

  if (
    host !== undefined &&
    sameOriginHttps(url, host.origin) &&
    host.route(request, url) !== null
  )
    return { kind: "origin-git" };

  const gitRoute = publicGitRoute(url, request.method);
  if (gitRoute !== null) return { kind: "team-git", route: gitRoute };

  if (!isGetOrHead(request.method)) return { kind: "denied", reason: "method" };

  if (packageHosts.has(url.hostname) || releaseHosts.has(url.hostname))
    return { kind: "public" };

  const folder = downloadFolders.get(url.hostname);
  if (folder !== undefined && url.pathname.startsWith(folder))
    return { kind: "public" };

  if (
    url.hostname === "github.com" &&
    /^\/[A-Za-z0-9_.-]{1,128}\/[A-Za-z0-9_.-]{1,128}\/releases\/download\/[^/]+\/[^/]+(?:\/.*)?$/.test(
      url.pathname,
    )
  )
    return { kind: "public" };

  if (
    url.hostname === "codeload.github.com" &&
    /^\/[A-Za-z0-9_.-]{1,128}\/[A-Za-z0-9_.-]{1,128}\/(?:legacy\.(?:zip|tar\.gz)|archive)\//.test(
      url.pathname,
    )
  )
    return { kind: "public" };

  return { kind: "denied", reason: "origin" };
}

/** Remove all caller credentials and forward only transport headers needed by
 * anonymous registries and Git smart HTTP. The HTTP client owns request framing. `body: "move"` hands the caller's
 * stream over once (a push, which never has an anonymous attempt). */
export function anonymousRequest(
  request: Request,
  url: URL,
  options: Readonly<{ body: "clone" | "move" }> = { body: "clone" },
): Request {
  const headers = new Headers();
  for (const name of anonymousRequestHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: "manual",
    signal: request.signal,
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    // A GitHub public read can return 401/404 before Team custody is tried;
    // retain a second stream for that existing authorized fallback.
    const body = options.body === "move" ? request.body : request.clone().body;
    Object.assign(init, { body, duplex: "half" });
  }
  return new Request(url, init);
}

export function anonymousResponse(response: Response): Response {
  const headers = new Headers();
  for (const name of publicResponseHeaders) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function disabledTeamIds(raw: string | undefined): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((teamId) => teamId.trim())
      .filter((teamId) => teamId.length > 0),
  );
}

export class ComputerEgressConfigError extends Error {
  override readonly name = "ComputerEgressConfigError";
  constructor(readonly issues: readonly string[]) {
    super(`Invalid Computer egress configuration: ${issues.join("; ")}`);
  }
}

const publicEgressSwitchSchema = z.enum(["enabled", "disabled"]).optional();

/** Public egress is on by default; only the explicit global kill switch
 * (`COMPUTER_PUBLIC_EGRESS=disabled`) turns it off. Any other configured
 * value fails closed with a typed config error rather than silently denying
 * or enabling egress. */
export function publicEgressEnabled(raw: string | undefined): boolean {
  const parsed = publicEgressSwitchSchema.safeParse(raw);
  if (!parsed.success)
    throw new ComputerEgressConfigError(
      parsed.error.issues.map(({ message }) => message),
    );
  return parsed.data !== "disabled";
}

export type PublicLaneDecision =
  | Readonly<{ kind: "allowed" }>
  | Readonly<{
      kind: "denied";
      reason: "globally-disabled" | "team-disabled" | "computer-disabled";
    }>;

/** The public lane's one on/off decision, in the order its switches are
 * owned: the global kill switch, then the per-Team off list, then this
 * Computer's own switch. Either of the first two overrides this Computer's
 * own "on". */
export function decidePublicLane(
  input: Readonly<{
    publicEgressEnabled: boolean;
    teamDisabled: boolean;
    computerInternetAccessEnabled: boolean;
  }>,
): PublicLaneDecision {
  if (!input.publicEgressEnabled)
    return { kind: "denied", reason: "globally-disabled" };
  if (input.teamDisabled) return { kind: "denied", reason: "team-disabled" };
  if (!input.computerInternetAccessEnabled)
    return { kind: "denied", reason: "computer-disabled" };
  return { kind: "allowed" };
}

/** One structured line per egress decision, whichever host serves it. */
export type ComputerEgressEvent = Readonly<{
  event: "computer.egress";
  computerId: string;
  teamId: string | null;
  lane:
    "vault" | "team-git" | "public" | "internal-git" | "origin-git" | "denied";
  host: string;
  method: string;
  status: number;
  decision: string;
  contentLength: string | null;
}>;

export function recordComputerEgress(event: ComputerEgressEvent): void {
  console.info(JSON.stringify(event));
}

/** Why a host refused one outbound request: the closed code that the log, the
 * response header and the response text all come from. `vault-` carries the
 * secret owner's own refusal code. */
export type ComputerEgressRefusal =
  | Extract<ComputerEgressDecision, { kind: "denied" }>["reason"]
  | Extract<PublicLaneDecision, { kind: "denied" }>["reason"]
  | "invalid-url"
  | "policy-unavailable"
  | "upstream-unavailable"
  | "git-pass-required"
  | "build-git-route"
  | "no-live-build"
  | `lane-not-offered:${ComputerEgressDecision["kind"]}`
  | `vault-${string}`;

/** The response header that carries the refusal code. */
export const computerEgressRefusalHeader = "x-fungi-egress-reason";

type NamedRefusal = Exclude<
  ComputerEgressRefusal,
  `lane-not-offered:${string}` | `vault-${string}`
>;

const refusalTexts = {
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
} as const satisfies Record<NamedRefusal, string>;

const vaultRefusalTexts: ReadonlyMap<string, string> = new Map([
  [
    "reference",
    "This stored secret reference was not given to a command that is still running. Run the command again to get a fresh one.",
  ],
  [
    "placement",
    "A stored secret reference cannot be in the URL path. Put it in a header or a query parameter.",
  ],
  [
    "too_large",
    "The request or its reply is larger than a stored secret request allows.",
  ],
  [
    "denied",
    "This stored secret may not be used for this request. Check which sites it is for and who it is given to.",
  ],
  [
    "revoked",
    "Access to this stored secret was removed. A person has to give it again.",
  ],
  [
    "grantor_lost_authority",
    "The person who gave this stored secret may no longer give it. Someone else has to.",
  ],
  [
    "reconnect_required",
    "This connection has to be signed in again by a person.",
  ],
  ["pending", "This connection's sign-in is not finished yet."],
  [
    "rate_limited",
    "The service's rate limit refused this request. Retry later.",
  ],
  [
    "invalid_response",
    "The service sent a reply that cannot be passed on, such as a redirect. Check the address.",
  ],
  [
    "unavailable",
    "The stored secret's service is unavailable. Try again later.",
  ],
  [
    "outcome_unknown",
    "The request was sent, but whether it ran is unknown. Check the service before trying again.",
  ],
]);

function isNamedRefusal(refusal: string): refusal is NamedRefusal {
  return Object.hasOwn(refusalTexts, refusal);
}

function refusalText(refusal: ComputerEgressRefusal): string {
  if (refusal.startsWith("vault-")) {
    const code = refusal.slice("vault-".length);
    return (
      vaultRefusalTexts.get(code) ??
      `The stored secret's request was refused (${code}).`
    );
  }
  if (refusal === "lane-not-offered:vault")
    return "This host does not send stored secrets from a Computer.";
  if (refusal.startsWith("lane-not-offered:"))
    return "This host does not offer Git for outside repositories from a Computer. For a public GitHub repository, download its archive instead.";
  if (isNamedRefusal(refusal)) return refusalTexts[refusal];
  throw new TypeError("Unknown Computer egress refusal");
}

/** The refusal every host returns: its cause in plain words, and the code. */
export function computerEgressDenied(
  input: Omit<
    ComputerEgressEvent,
    "event" | "lane" | "contentLength" | "decision"
  > &
    Readonly<{ decision: ComputerEgressRefusal }>,
): Response {
  recordComputerEgress({
    event: "computer.egress",
    ...input,
    lane: "denied",
    contentLength: null,
  });
  return new Response(
    `Computer egress denied: ${refusalText(input.decision)}\n`,
    {
      status: input.status,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        [computerEgressRefusalHeader]: input.decision,
      },
    },
  );
}

/** Smart-HTTP transport headers plus the guest's own credential. */
const originGitRequestHeaders = [
  ...anonymousRequestHeaders,
  "authorization",
] as const;

/**
 * An admitted origin-git exchange as a fresh request to the host's own Git
 * door. Only the guest's own credential (an owner key or workflow Git pass
 * Shed sets as `http.<remote>.extraHeader`) travels; the gateway adds none.
 */
export function originGitRequest(request: Request, url: URL): Request {
  const headers = new Headers();
  for (const name of originGitRequestHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: "manual",
    signal: request.signal,
  };
  if (request.method !== "GET" && request.method !== "HEAD")
    Object.assign(init, { body: request.body, duplex: "half" });
  return new Request(url, init);
}

/** A Vault lane request as its owner receives it: plain data, sent by the owner. */
export type VaultRequestData = Readonly<{
  url: string;
  method: string;
  headers: readonly (readonly [string, string])[];
  body: ArrayBuffer | null;
}>;

/** The gateway status for an owner's refusal code; the code stays in the log. */
export function vaultRefusalStatus(code: string): number {
  switch (code) {
    case "too_large":
      return 413;
    case "rate_limited":
      return 429;
    case "invalid_response":
      return 502;
    case "unavailable":
      return 503;
    default:
      return 403;
  }
}

/**
 * The guest's request without its reference. Every header that carries the
 * reference (Basic decoded) and every query parameter that does is removed;
 * the owner places the value at the secret's own placement. A reference in
 * the path can be neither removed nor placed, so it is refused, as is a body
 * above the owner's `bodyLimit`, read no further than that.
 */
export async function vaultRequestData(
  request: Request,
  url: URL,
  reference: string,
  bodyLimit: number,
): Promise<
  | Readonly<{ kind: "ready"; data: VaultRequestData }>
  | Readonly<{ kind: "refused"; reason: "placement" | "too_large" }>
> {
  if (url.pathname.includes(reference))
    return { kind: "refused", reason: "placement" };
  const target = new URL(url);
  // Collected first: deleting while iterating URLSearchParams skips entries.
  const carriers = Array.from(target.searchParams).filter(
    ([name, value]) => name.includes(reference) || value.includes(reference),
  );
  for (const [name] of carriers) target.searchParams.delete(name);
  const headers = [...request.headers].filter(
    ([name, value]) => !headerReferences(name, value).includes(reference),
  );
  // A GET or HEAD carries no body to send, though the guest's stream may be open.
  if (
    request.body === null ||
    request.method === "GET" ||
    request.method === "HEAD"
  )
    return {
      kind: "ready",
      data: { url: target.href, method: request.method, headers, body: null },
    };
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    const chunk = z.instanceof(Uint8Array).parse(next.value);
    size += chunk.byteLength;
    if (size > bodyLimit) {
      await reader.cancel();
      return { kind: "refused", reason: "too_large" };
    }
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    kind: "ready",
    data: {
      url: target.href,
      method: request.method,
      headers,
      body: body.buffer,
    },
  };
}

# Computer (`@fungi.computer/computer`)

A Fungi Computer is a workspace for AI agents: files that stay put, and a Linux
container to run commands in.

```mermaid
flowchart LR
  Agent[Agent or App] -->|files, commands, ports| DO[ComputerDO]
  DO --> Files[(Files in SQLite)]
  DO -->|runs commands| Backend[Container or in-Worker shell]
  Host[Oyster or the Hub] --> DO
```

## Quick start

Export the Computer from your Worker. It is the same line Oyster's standalone
host uses.

```ts
export { ComputerDO } from "@fungi.computer/computer";
```

The [Oyster README](https://github.com/fungi-computer/oyster) deploys the whole
thing, including the container.

## Common tasks

### Read and write files

Files belong to the workspace, not to a shell process. See
[Files and operation results](#files-and-operation-results).

### Run commands and expose ports

See [Processes, ports and lifetime](#processes-ports-and-lifetime).

### Pick where commands run

See [Choose an execution backend](#choose-an-execution-backend).

### Build the container image

See [Image and build inputs](#image-and-build-inputs).

## Reference

### Overview

A Fungi Computer is a durable workspace for Agents: files in SQLite inside a
Durable Object, with a Linux container or an in-Worker shell behind it to run
commands, processes and ports. Oyster's standalone host runs one; the Fungi Hub
composes it with Team authorization, capacity and billing.

## Install

Install it beside Oyster, whose example `wrangler.jsonc` builds the Computer's
container from this package's `Dockerfile`:

```sh
npm install @fungi.computer/oyster @fungi.computer/computer
```

The [Oyster README](https://github.com/fungi-computer/oyster) deploys both. The
runtime itself does not own Team roles or billing.

## Files and operation results

[ComputerDO](src/index.ts) composes the maintained Cloudflare Workspace and
SQLite provider. Files belong to that workspace, not to a running shell process.
A file read can work with no available execution backend.

[Operation contracts](https://github.com/fungi-computer/computer-contract), in
their own package, declare discovery, bounded file reads/writes, directories,
command execution, processes and port exposure. The
[Files adapter](src/files.ts) implements the same read and compare/replace
contract for Agent tools. Failed containment, conflicting contents and reserved
ports remain explicit errors.

An execution request carries a replay key. The
[operation record](src/operation-record.ts) admits the immutable input and
retains its result. Repeating that key reads the same operation rather than
silently starting it again with different content. Accepted, running, settled
and uncertain outcomes are distinct. An uncertain result is not a successful
command or proof that no side effect happened.

The Workspace is authoritative. A Files save pushes to a hosted runtime that is
already running, and a Files read pulls from it first. While a terminal is
attached, the Computer pushes and then pulls every 3 s, so the open terminal and
Files stay close to each other without either side waiting on the other. A
stopped runtime is never woken to sync; it catches up through its own push/pull
bracket on its next command or terminal attach. A failed sync stays pending in
the library's own cursors and is resent on the next sync, so it never fails the
Files operation that triggered it. There is no merge: each path takes the last
version applied. Edits to the same path on both sides between two syncs resolve
to the Workspace's version, because the loop pushes before it pulls. A
compare-and-replace save pulls first, so a newer terminal edit surfaces as an
honest conflict instead of a silent overwrite, while a blind write still
overwrites the container's copy.

An owner's Restart saves the confirmed runtime through the same push/pull
synchronization before stopping it. A failed save cancels Restart and names the
cause; it never falls back to discarding unsaved files. Runtime identity fences
both reconnection during the save and the eventual stop. A teardown save
requests an open-file checkpoint and requires its flush confirmation. Ordinary
synchronization does not request that proof, so an already-running older guest
can continue ordinary work. An older guest cannot qualify a teardown save: Stop
or Restart refuses until it can confirm the flush, without a destructive
fallback. Upgrade the daemon before relying on its new checkpoint operation. The
container owner also gates cold-launch retries on a verified save. With no save
port, or when saving fails, it keeps the attached generation instead of
destroying it. A confirmed exit is different: the guest can no longer save, so
the next use starts a fresh runtime from files already synchronized to the
Workspace, including after object reconstruction or a failed launch. Its named
exit and possible loss of unsynchronized writes are retained in Computer state
and shown in Computers Settings, deduped for that runtime while the page is
open. Owner Restart also works after an exit. A start command that fails while
the guest remains running still preserves that guest until the owner confirms
Restart. Once healthy, a guest requires a verified save before teardown. A
container Restart holds new guest writes from the checkpoint through teardown.
An on-box VM's kernel has no FUSE and cannot hold writes, so its Restart saves
twice, the second taking what was written during the first, and then stops
exactly that runtime.

The current on-box VM uses a read-only root image and scratch inside its jail;
the VMM exit cleanup removes that scratch disk. Its next start already boots
from files already synchronized to the Workspace and now reports the same named
recovery warning. The Worker never requests disk discard to restart an already
exited VM. This does not promise that guest writes absent from the last
Workspace save survive a crash.

A Workspace save may take as long as it keeps moving. After 30 seconds in which
nothing moves, by the save or by the sync it waits behind, Restart returns
`save_failed` with “Restart cancelled: saving files made no progress for 30s”,
releases reconnect admission, and prevents a late save from proceeding to
destruction. A container guest's checkpoint holds a write barrier across the
snapshot and teardown, rechecked immediately before dispatching destruction.
Failure, timeout or lost transport refuses Restart and releases the checkpoint.
Canonical host edits remain in durable Workspace storage. Disk-shim guests
refuse this checkpoint because external disk writers bypass the VFS barrier.

While a fresh hosted runtime is being filled from the Workspace (a restore),
file reads answer from the Workspace without waiting for the transfer, and the
Computer does not sleep. Writes still wait for their sync. A pull never replaces
a file written in the Workspace since the last push; the next push carries that
write to the runtime. A member's own machine has no restore and no time limit.

A restore that moves nothing for 120 seconds is abandoned. A pull waits at least
5 minutes while a runtime walks its folder for what changed, which it cannot
report; a save still ends after its own 30 seconds without movement. While the
runtime applies a full push it cannot report, so that wait is 5 minutes, 1
second for each 512 KiB and 20 ms for each entry. No push or pull may take more
than 10 minutes plus 1 second for each 512 KiB of it (about 78 minutes for 2
GiB), except that this never ends an apply wait early. A push also carries the
folders above each file, so a folder the runtime removed or renamed is made
again. An abandoned sync marks a restoring runtime unresponsive, which offers
Restart; the next push sends only what the runtime lacks. A planned stop's save
keeps one 30-second bound. The log lines `computer_restore_started`,
`_progress`, `_finished`, `_failed` and `_stalled` carry ids, sizes and
durations.

The refusal carries `lastSavedAt`. After it, and only for that same runtime, the
owner may call Restart with `withoutSaving`, giving up the changes since then.

## Create with an environment, files and setup

Hub's Computer create request accepts `env`, `files` and `setupScript` alongside
`name`, `size` and its request ID. The environment is immutable for that
creation: replaying the request ID with different content refuses instead of
changing it.

```json
{
  "env": {
    "MODE": { "secret": false, "value": "development" },
    "API_TOKEN": { "secret": true, "connectionId": "existing_vault_secret" }
  },
  "files": [{ "path": "/workspace/config.txt", "content": "development" }],
  "setupScript": "cat /workspace/config.txt"
}
```

Environment names use portable shell identifiers. There are at most 100 entries
and 64 KiB of serialized environment data. Initial files contain UTF-8 text by
default, or base64 bytes with `"encoding": "base64"`. They use unique paths
under `/workspace/` without `.` or `..` segments, and are limited to 100 files,
128 KiB decoded each and 1 MiB decoded together. Setup accepts at most 16,384
characters and runs on the hosted backend with a ten-minute timeout, after files
arrive.

Secret entries must name existing destination-bound HTTP secrets in the Team's
Vault. They cannot carry a value. A missing secret or denied use refuses before
allocation and names the secret and cause. A member must have Vault management
authority; a Team key needs both `secret.use` scope and an existing live grant.
A Team key also needs `computer.command` on all Computers for setup or plain
startup environment, and `files.write` on all Computers for initial files; the
new Computer does not yet have an ID that a selected-resource grant can name.
The runtime issues invocation-scoped references to ordinary hosted commands and
setup. The Vault places the credential on admitted outbound requests; neither
setup nor the guest receives its clear value. Agent and App invocations retain
their own credential authority. Plain values also reach terminals; Vault
references are scoped to recorded commands and processes, not terminal sessions.

Setup's durable dispatch fence survives Computer reconstruction and ordinary
operation receipt expiry. A successful replay neither rewrites initial files nor
runs setup again. Failure returns its exit status; an interrupted dispatch
returns an uncertain outcome and never repeats possible side effects. Creation
may have allocated the Computer before file delivery or setup fails; reuse the
original request ID to recover delivery or read the retained setup outcome.

## Choose an execution backend

[Backend routing](src/computer-backends.ts) owns these choices:

| Operation                             | Routing                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `exec` without a backend ID           | Built-in Worker shell.                                                                                             |
| `bash`, or execution naming a backend | The named backend, or online local folders before on-box VMs before platform containers. Attach order breaks ties. |
| Terminal, processes and ports         | Hosted backends only. A local folder cannot serve these operations.                                                |

An explicit unavailable backend never silently falls back. With no usable
backend, execution returns `no_backend` or `backend_unavailable`; workspace
Files remain separate. The backend list is bounded and IDs are unique.

[Local backends](src/local-backend.ts) connect through the member's device-key
admission and dial-out socket. Files sync with the attached folder. Commands run
with that member's OS access. [On-box VM support](src/on-box-vm.ts) adapts a
registered host to the Workspace backend interface. Platform containers use the
maintained Cloudflare container backend. Neither backend label nor a green
container fixture certifies an installed VM host or production routing.

Local dial verification binds Seam's replay-admission port to the existing
Computer Durable Object's SQLite database. That database is the receiver
namespace across reconstruction, shared by its attached devices; nonce identity
inside it is nonce-only. One native transaction prunes only strictly expired
records, refuses duplicates or the private 4,096-record ceiling, and commits the
nonce before admission succeeds. Seam owns the inclusive retention deadline;
duplicates never renew it and capacity never evicts live history. Storage
failure refuses admission without a process-local fallback. Attachment,
device-key, signature, audience and revocation authority remain unchanged.

`createLocalBackendReplayStore(owner)` is exported for another native Local-dial
receiver that uses its own existing SQLite owner, including a Team machine-link
receiver. The caller owns pins, audience, membership and revocation; this store
owns only atomic, bounded nonce retention. It neither creates a Computer nor
shares nonce history across separate databases.

`test:unit` includes the `machine-link-reopen-replay` proof: two physical Node
processes call the actual local-dial verifier against the same SQLite file. This
proves reconstructed-process replay refusal, not a complete HTTP/WebSocket
route, deployed host or container-health acceptance.

## Processes, ports and lifetime

Start requires a host-owned opaque `requestId` and `requestScope`, plus a
command, optional working directory and optional declared port. Within this
Computer, the same scope/key and immutable input return the retained process;
changed input conflicts. Replay protection lasts while its process record is
retained (at most 64 records, with 16 running **per host scope**). Another scope
cannot consume these slots or evict its replay protection. Once this scope's own
history evicts an exited record, its key can start a new process; callers must
not retry a retired command as new work. Inventory presentation lists the newest
64 records across the Computer; retained records can outlive that read window. A
retained replay never starts another command or boots a backend. A running
receipt replays as `uncertain`; liveness reads verify execution. Failed dispatch
retains an exited receipt.

App hosts derive scope from Installation, method and member/actor, separately
from the unchanged opaque invocation key. The helper uses an unambiguous JSON
tuple and labels the caller `member:<id>`, `agent:<id>` or `team-key:<id>`. One
method invocation permits one declared start: identical input is a retry,
different input conflicts. The trusted App HTTP route takes only the sealed host
method label and derives Installation and member from its admitted principal;
arbitrary requestScope is invalid. Native model capability input has only
command/cwd/port; public call mints its own native-tool scope/key. Scope strings
are replay identities, not grants.

Admission records the process and any newly created port exposure in one SQLite
transaction. Process rows carry `port` (`null` when none was declared). An
observed exit or refused dispatch removes only that process's exposure; manual
exposures remain, including an explicit manual re-expose. Request/frame
cancellation after host dispatch does not cancel Computer-owned work.

[Process inventory](src/process-inventory.ts) retains owner-issued identities
and reports running, exited or uncertain state. Worker reconstruction and
backend termination are different events. A reachable backend can preserve a
process across Worker reconstruction; a sleeping or stopped backend does not
keep that process alive.

Ordinary command execution is bounded to ten minutes. Long-running work uses
process operations: `start_process` detaches a command with no run-time limit
(it lives within the Computer's awake window), `process_logs` reads its retained
output tail, `wait_process` waits up to a bound for its exit, and `kill_process`
stops it. Port exposure is explicit and bounded. Ports 8080 and 7681 belong to
Computer control/terminal daemons and cannot be application previews. The Hub
owns preview admission and URLs; this runtime does not expose arbitrary Computer
control endpoints to the browser.

[Container policy](src/container-policy.ts) configures idle sleep and respects
`HOSTED_COMPUTERS`. Invalid pause settings fail closed. Network access follows
the host's admitted egress composition; a native container binding and the
on-box host adapter are separate configuration paths.

## Fleet contracts

Node tooling and browser consumers can import the grant/fact schemas and types
from `@fungi.computer/computer/fleet/wire`, and backing descriptions from
`@fungi.computer/computer/backing`. These entries do not load Worker runtime
declarations. The `./fleet` lifecycle and main Computer entry require the host
runtime's Cloudflare Workers types.

The packed stranger check exercises these Node-safe entries and the egress
helpers after a cold install of the runtime closure. The fork's companion check
parses the published shell-module groups used by the Computer image with Acorn
and checks their declarations. Neither check starts a Computer, executes a
Worker shell, or qualifies the Worker/Workspace/Git SDK in a Node type
environment.

`@fungi.computer/computer/fleet` owns the host-neutral grant check, backing
records and fact contracts. A host authenticates its caller and supplies a
`ComputerGrant`: one Computer, explicit actions, an expiry, optional host-owned
egress data, plus opaque actor/invocation provenance. `checkComputerGrant`
returns `admitted` or `Refused`; grants impose no paid-usage budget. A caller's
per-command timeout remains a command parameter enforced by the operation
executor. Hub credit enforcement remains on its existing funded/unfunded
admission path, which restates or stops a Computer when a Team's credit changes.

`createFleetBacking` accepts the maintained SQLite owner. Creation records a
plain backing decision once. Explicit fleet-default and Computer overrides
remain possible; local attachment keeps replay identity, actor ownership and
detach cancellation. Mutations return complete backend projections rather than
calling a host or delivering messages. The composing host can include the call
and durable outbox staging in its SQLite transaction. Its deployment chooses the
offered backing kinds; the fleet never rereads deployment configuration.

`ComputerFact` describes process exit, file writes, egress, lifecycle and
runtime interval observations with provenance. CPU time is nullable when
unmeasured. The host reads these records and owns settlement and delivery.
Host-specific egress data is decoded by its host; the fleet contract carries
JSON data without importing the host's policy.

The fleet also owns inventory/replay receipts, running-slot storage, runtime
intervals, and native lifecycle activity/recycling. Inventory admission stays at
the host: an existing create receipt is checked before funding a new create.
Slot capacity is explicit infrastructure input; grants carry no usage cap.
`FleetLifecycle.run` checks a host-issued start grant before native execution.
The host consumes returned reservation/diagnostic facts and
`ComputerRuntimeUsage.pendingFacts` interval facts; it owns credit changes,
usage delivery, logging, and Team Git. Acknowledgment retains the existing
runtime checkpoint identity and occurs only after delivery. Transport activity,
and idle sleep retain the existing runtime behavior. The Hub records creation
backing facts for its declared known Computers at initialization; the fleet
never derives missing records on reads.

The Hub projects each current resource decision into a grant for the requested
Files or execution permission. It carries the stored decision's expiry and
actor/attachment identity. Native acceptance still rechecks the current Hub
decision before fleet admission; a grant is never cached across that check. The
Hub projects interval facts into its existing usage Post payload without
changing billing or credit-stop behavior.

The repository architecture test rejects upward imports from this runtime into
Apps, Billing, Broker or Team/plan modules, including type and dynamic imports.

## Image and build inputs

The [Dockerfile](Dockerfile) builds the Linux environment with pinned Node,
pnpm, Git, FUSE support and the bundled computerd. Its
[container manifest](container/package.json) owns the PTY and runtime
dependencies. [computer-init](container/computer-init.mjs) supervises computerd
and the terminal server. Initialization mounts before dropping privileges; the
image removes setuid/setgid helpers. Terminal shell assets live under
[container/terminal-assets](container/terminal-assets).

SSH command and interactive logins receive an explicit public image environment:
`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `GIT_SSL_CAINFO`, `PATH`,
`NODE_VERSION`, `YARN_VERSION`, `NPM_CONFIG_PREFIX` and `PNPM_HOME`. The image's
`public-shell-env.sh` owns the shared startup defaults. Dockerfile sources that
file after its final ENV and captures only the allowed values into root-owned,
read-only `/opt/fungi/ssh-image-env.json`. SSH reads that file, never the merged
boot environment: a host-supplied override under an allowed name does not
replace the image value. OpenSSH's single `SetEnv` option carries those defaults
and the existing per-session cleanup marker. OpenSSH quoting preserves
whitespace, quotes and backslashes literally; there is no shell expansion. Shell
startup files retain their usual precedence; `~/.ssh/environment` remains
disabled by `PermitUserEnvironment no`.

This repair requires a new Computer image, not just a Hub update. The public
boot defaults remain unchanged; build and startup source the same file, and
image-config metadata does not change. After that image is installed, new starts
use it. A running Computer keeps its existing image until its next start after
an ordinary saved sleep or Stop. No forced restart or saved-data change.

The [Forage dependency fixture](test/forage-dependencies/README.md) describes an
offline dependency layer and its exact source manifest. It is a reproducible
build fixture, not another runtime package or evidence that generated outputs
were saved in a hosted Computer. Do not copy its temporary output into source.

## Proof and reference

[package.json](package.json) declares every entrypoint, including `.`,
`./files`, `./backing` and `./host-config`. Operation schemas come from
`@fungi.computer/computer-contract`. [Runtime proof](test/runtime-proof.mjs)
checks native workspace operations and reconstruction.
[Process proof](test/process-proof.mjs) checks retained process identity against
the real container. [Terminal proof](test/terminal-container-proof.mjs),
[SSH proof](test/ssh-container-proof.mjs) (the guest `sshd -i` behind `/ssh`),
[resource proof](test/container-resource-proof.mjs) and
[backend tests](test/computer-backends.test.mjs) cover their separate
boundaries. The declared nightly egress proof is separate from the ordinary
package test. No local proof alone qualifies a production or celld/on-box
deployment.

### Post-command Workspace transport

The Computer's remote-backend adapter observes the backend's closed-connection
signal and classifies failed RPC calls and streams as transport failures
understood by `@cloudflare/computer`. It does not inspect exception text. The
library retains its existing one-reconnect bound and finishes the post-command
pull against the same runtime. The adapter adds no retry loop, never replays an
uncertain command, and leaves failed synchronization pending. Public consumers
use the unpatched dependency. `node --test test/workspace-sync.test.mjs`
exercises that installed Workspace runtime and SQLite filesystem, including
persisted file bytes, persistent failure, domain failure, runtime replacement
and uncertain dispatch.

### Port previews

`@fungi.computer/computer/preview` owns bounded, signed preview tickets and
service-relative routing. The host supplies its selector decoder, hostname
policy and live admission callback. Admission runs at the exposed-port listing
and forwarding acceptance points; a ticket is never a grant. Hub retains its
local App projection and signed-ticket hostname configuration.

## Contribute

Use a configured repository checkout with the pinned Node and pnpm tools. Run
from the repository root:

```sh
pnpm turbo:run run build --filter=@fungi.computer/computer
pnpm --filter @fungi.computer/computer typecheck
pnpm --filter @fungi.computer/computer lint
pnpm turbo:run run test --filter=@fungi.computer/computer
```

The build emits the runtime and copies its daemon/build assets. The test graph
assembles and builds the local container image before starting native Worker
checks. Docker owns its layer cache; the image build has a separate bounded
proof lifetime, so cold compilation does not consume the Worker response
deadline. Before invoking a native test file directly, run
`pnpm turbo:run run build:container --filter=@fungi.computer/computer`.

The test suite uses disposable Workers and proof containers, so container proofs
require a working local Docker/Workers environment. These commands do not deploy
a Hub, publish an App or replace a production Computer image.

MIT. See [`LICENSE`](LICENSE).

## Examples

The [Quick start](#quick-start) above is the maintained example.

A successful saved sleep or Stop produces no crash warning on wake. Failed
best-effort enforcement saves still warn. The owner may confirm Restart for a
generation that never became healthy; it has not received Workspace files.
Ordinary use tells the owner to Restart instead of recycling that generation. A
once-healthy guest continues to require a verified save before deliberate
teardown, including when its daemon stops answering. A disconnected monitor
alone cannot authorize destroying a platform-reported running guest.

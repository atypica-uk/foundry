# Foundry Threat Model

**Status:** current as of 2026-12-16. Covers every implemented executor mode:
`embedded` (default), `client` and `isolated`.

## 1. What Foundry is

Foundry is a framework for defining and running agents on top of OpenCode. It
composes prompts, agent descriptors, model policy and workflows, and hands work
to an OpenCode host.

Embedded and client modes do **not** provide a sandbox, a filesystem jail, a
network boundary, a credential broker or a model proxy. Isolated mode adds a
container boundary, a model proxy and defense-in-depth guards, but it is not a
hard multi-tenant sandbox and has explicit residual risks (section 7).

Security therefore depends on the mode, the host, the repository being worked
on and how the caller configures agents and tools.

## 2. Trust boundaries

| Component | Trusted? | Notes |
| --- | --- | --- |
| Caller's code and configuration | Trusted | Chooses the directory, agents, tools, model policy, permissions, isolated workspace and workflow commands. |
| Target repository content | **Untrusted** | May contain prompt injection **and OpenCode project configuration, plugins and MCP servers**. |
| Agent markdown | Trusted only if you trust its source | Parsed into descriptors and prompts; it is instructions, not executable code. |
| Custom tools and OpenCode plugins | Trusted only if you trust their source | Executed in-process in embedded/client mode; isolated mode rejects custom tools and does not load repository plugins. |
| Plugin event sinks | Trusted only if you trust their source | Run host-side in every mode; receive sensitive events and can export them anywhere the host can reach. |
| Brokered tool handlers | Trusted only if you trust their source | Default isolated sidecar mode runs handlers as bundles in a networkless, resource-bounded broker container with core-enforced `egress`; explicit `runtime.broker.mode: "host"` keeps the v1 host-process compatibility path. The agent reaches tools only through the authenticated broker socket. |
| Broker sidecar container | Trusted with plugin bundles, non-secret options and its sidecar token | Networkless, read-only root with no writable host mounts, dropped capabilities, `no-new-privileges` and memory/CPU/PID limits; workers share the container, so credential separation is per worker context, not a hostile multi-tenant boundary. |
| OpenCode host (embedded) | Runs with the caller's privileges | Same process, filesystem, environment and credentials. |
| OpenCode server (client mode) | A remote service you trust | Owns agents, tools, permissions and configuration; Foundry adds no protection. |
| Isolated agent container | **Untrusted** | No provider credentials and no network; the workspace is read-write; shell is arbitrary inside the container. |
| Isolated proxy container | Trusted with provider credentials | The only component with egress; attached to a per-instance network the agent is not on; reads a proxy-only credentials file. |
| Container runtime and daemon (Docker/Podman) | Trusted and privileged | A compromised daemon or a caller-supplied malicious image defeats the boundary. |
| Model providers | External | Receive prompts, attachments and workflow artifacts. |
| Events, logs and rendered output | Sensitive | May contain code, file contents, tool input and secrets. |
| Captured repository state (`RepoState`) | Derived, **sensitive** | Status and diff can contain tracked secrets; best-effort, not tamper-evident. |
| Command results (`CommandResult`) | Derived, **sensitive** | `stdout`/`stderr`, exit status and duration can contain code, paths and secrets. |
| Verify results (`VerifyResult`) | Derived, **untrusted** | Findings and per-finding `reason` text come from agents, can contain repository content and secrets, and flow into repair prompts. |
| Usage records (`RunUsage`) | Derived, **sensitive** | Token, cost, model and tool counts reveal provider, model and activity. |

## 3. Executor modes

### Embedded (default)

The host runs in-process via `@opencode/sdk`. The bridge plugin registers the
configured agents and tools. An agent's `tools` allowlist scopes which tools
exist; `permissions` decides whether an action is allowed, denied or asked.

- Agents that omit `permissions` (or pass an empty list) get a single allow-all
  rule so headless runs do not block on an unanswerable prompt.
- There is no filesystem jail, command sanitizer, network policy or credential
  broker. A `shell` tool is a shell in the caller's environment. A harness-run
  command gate (`Foundry.runCommand`, `type: "command"`) also runs on the host
  with the caller's environment and privileges; it is trusted configuration, not
  agent input, and its `stdout`/`stderr` are sensitive.
- **The run directory and its ancestors are passed to OpenCode, which loads
  project-scoped configuration from them**: `opencode.json(c)`,
  `.opencode/opencode.json(c)`, local plugins under `.opencode/plugin(s)`, and
  MCP server definitions. Foundry's
  `tools` and `permissions` do not constrain that loading; repository-controlled
  plugins and MCP commands run with the caller's privileges.
- A prompt injection that convinces the agent to run a tool is not prevented by
  Foundry.

### Client

Foundry connects to an external OpenCode server via `@opencode/client`. The
bridge plugin is **not** installed locally: the remote server owns agents,
tools, permissions and configuration. Foundry sends prompts, attachments and
session operations, and receives events.

- The local descriptor's `tools` and `permissions` are **inert** in this mode.
  The remote agent's configuration is what runs.
- The local model policy is still used: Foundry calls `switchModel` on the
  remote session with the tier's model.
- Whether the remote server is isolated, credential-free or network-restricted
  is entirely the server operator's responsibility. Foundry adds no boundary.
- Command workflows are rejected at entry with `INVALID_DESCRIPTOR`: there is no
  command API on the remote server, and `when` cannot mask it.

### Isolated

`runtime: { mode: "isolated" }` starts one container set per `Foundry`:

- The **agent container** holds no provider credentials and runs with
  `--network none` (no bridge, DNS, gateway or published port), a read-only
  root filesystem, `--cap-drop ALL`, `no-new-privileges`, the host UID/GID and
  tmpfs for its writable state. The workspace is bind-mounted read-write at
  `/workspace` by default; `workspace: { path, readOnly: true }` mounts it
  read-only and rejects agents that declare `write` or `edit`.
- The **proxy container** holds the provider API keys and is the only component
  with egress. It listens on `proxy.sock` in the shared IPC directory and is
  attached to a per-instance user-defined network that the agent is not on.
- The host reaches the agent over `server.sock` in an executor-owned IPC
  directory (mode `0700`, verified outside the workspace). The agent relay
  forwards it to the loopback server. Before any HTTP bytes or the server
  password, the host sends a challenge and requires
  `HMAC-SHA256(serverPassword, challenge)` back (`FOUNDRY/1`); it also refuses a
  symlink or non-socket path. The agent reaches the proxy through a loopback
  relay to `proxy.sock`.
- Generated configuration suppresses repository OpenCode configuration, plugins,
  MCP definitions and Claude instruction loading; a curated config directory
  replaces the global config directory and models are not fetched from
  models.dev.
- A guard plugin enforces a per-agent tool allowlist, path confinement under the
  workspace, no `ask` permissions, and the denial of network, subagent, question,
  patch and unknown tools. Declared brokered tools are recognized separately so
  they skip path rewriting while still requiring the agent and per-turn
  capability to allow them. The shell deny-list and forced Git configuration are
  defense-in-depth, **not** a boundary.
- A read-only workspace changes the write boundary from a guard convention to a
  filesystem guarantee: the mount is `readonly`, file and shell writes fail, and
  agents declaring `write`/`edit` are rejected before the runtime starts.
  Read-only Git commands and repository capture still work because the guard
  sets `GIT_OPTIONAL_LOCKS=0` and capture already runs Git without optional
  locks. Harness-run command gates share the same read-only mount.
- Brokered tools are optional. When configured, the host listens on
  `broker.sock` with a per-instance token, and a host-side frontend resolves each
  call to an active run, re-checks the declared tool, and bounds input, output
  and time. In the default sidecar mode handlers run in a separate networkless,
  read-only, resource-bounded broker container; a host-owned egress relay
  enforces scheme-pinned exact origins/methods, SSRF/DNS pinning, byte caps and
  authoritative failures. The agent container still has no network and never
  reaches the sidecar or relay sockets. Explicit `runtime.broker.mode: "host"`
  keeps the v1 trusted host-process handler path with documented residuals (T18).
- Isolated permissions are **deny-by-declaration**. An omitted or empty
  `permissions` list derives allow rules from the effective `tools` allowlist
  (deduplicated; `write`→`edit`), and an omitted or empty `tools` list yields no
  executable tools. Explicit rules are normalized, `permissions: []` is treated
  as omitted, and an `ask` is rewritten to `deny`, so unmatched actions deny
  instead of hanging. Undeclared tools may be visible to the model but cannot
  execute. Embedded mode keeps allow-all.
- A run or workflow step may send a narrow-only `CapabilitySet` (`tools`,
  `paths`, `allowShell`) over an authenticated control socket. The guard reads a
  per-session state file from the `/run/foundry/state` tmpfs and intersects it
  with the manifest; a cap can only remove tools or narrow paths. A third
  per-instance control token is mounted read-only, and control health is part of
  readiness. The agent can read the token and rewrite its own state, so this is
  defense-in-depth against a cooperative agent, not a boundary against a
  compromised one.
- A run or step may request repository-state capture (`RepoState`: `head`,
  `tree`, `dirty`, `status`, `changedFiles`, `diff`). The container runs a fixed
  set of read-only Git commands over the authenticated control socket; the host
  never runs Git on the worktree, caps the response, and validates its shape
  before returning it. Capture is opt-in.
- A workflow may contain a harness-run command gate (`type: "command"`) or call
  `Foundry.runCommand` directly. Isolated mode runs it with `docker exec` into
  the agent container from the host, never on the host and never through the
  control socket; the host does not start the OpenCode server for a command-only
  run. A timeout or abort kills the command's process group inside the container,
  best-effort, without tearing down the shared executor; a command that escapes
  its process group is not guaranteed to be stopped. The command is trusted
  configuration, and its output is sensitive.
- A workflow may contain a verify node (`type: "verify"`) that runs one
  verifier per review finding with bounded concurrency and stores confirmed and
  refuted survivors. Each verifier is an ordinary agent run in the same trust
  domain as the review and repair steps. The node fails closed on a verifier
  failure or invalid verdict and captures usage from every verifier run that
  reports it, including completed, failed and caller-aborted in-flight runs
  (including a failing run's `run.failed.usage`). In isolated mode a verifier can
  read workspace secrets just like any other agent; use capabilities and a
  read-only tool set to reduce exposure, not to create a boundary.
- A run, step or workflow may carry an opt-in `Budget` (`maxCost`, `maxTokens`,
  `maxTurns`, `maxDurationMs`), and every run records usage. The runtime
  interrupts the session and fails `BUDGET_EXCEEDED` when a limit is reached.
  This is an operational guardrail, not a security boundary: an in-flight
  provider step can overshoot, the provider controls reported usage, an ignored
  interrupt keeps spending, and there is no per-run container teardown.
- Startup pulls the packaged digest-pinned image when it is absent (unless
  `runtime.pull` is false) and never pulls a custom image, starts the proxy and
  agent, and polls until the guard is active, every configured agent and model is
  listed, and the control socket passes an authenticated health probe. Failure
  is `RUNTIME_BOOT_FAILED` before `run.started`.
- `close()` removes the containers, network and IPC directory. A hard kill can
  leave labelled containers, the network and the IPC directory behind; the next
  isolated startup reaps dead-owner resources and old IPC directories
  best-effort, with a short command timeout. Manual cleanup is still available.
- Plugin event sinks run in the host process, not in the agent container; they
  do not change the agent's `--network none` boundary or the proxy's egress.

**It protects:** host credentials and files outside the workspace; repository
OpenCode configuration, plugins, MCP servers and instruction files; general
egress (models go through the proxy only); accidental file/network tool use
through confinement and denial; the host from executing Git against
agent-controlled repository metadata during capture; and the host from executing
harness-run command gates, which run in the jail instead.

**It does not protect:** secrets inside the workspace; arbitrary code run by the
shell inside the container; the local server API, server password, proxy token
and control token; the scope of the proxy's provider key; an agent that rewrites
or deletes its own per-turn capability state; the authenticity or secrecy of
captured repository state; the content or side effects of harness commands and
their output; the container daemon or a caller-supplied image; orphaned IPC
directories after `SIGKILL`; or hard enforcement of budgets and usage (they are
operational guardrails, not a boundary). Section 7 details these boundaries.

## 4. Threats

### T1. Prompt injection from the target repository

Code, comments, fixtures and generated files can instruct the agent to take
unrelated actions: read credentials, exfiltrate files, run destructive
commands, or weaken its own configuration.

**Today:** not prevented in any mode. Isolated mode limits what a successful
injection can reach: file tools stay under the workspace, network tools and
MCP are denied, and there is no general egress. Per-turn capabilities can
narrow tools and file paths further, but they are defense-in-depth: a
compromised agent can drop its own narrowing, and path caps do not constrain
shell. It can still read secrets placed in the workspace, misuse the shell
inside the container, and send workspace content to the configured model
through the proxy.

### T2. Tool side effects

`shell`, `write`, `edit` and `patch` can modify anything the process can reach.
In embedded/client mode there is no enforced path allowlist, command allowlist
or safe forced Git configuration.

**Today:** not prevented in embedded/client mode; use a directory you can
discard and review what the agent changed. Isolated mode confines file tools and
shell workdirs to the workspace, denies `patch`, and adds a best-effort shell
deny-list and forced Git configuration. Per-turn capabilities can narrow file
tools to a path root, but they do not constrain `shell`; pair a path cap with
`allowShell: false` for a read-only turn. Unless the workspace is mounted
read-only, it is still writable and shell is arbitrary inside the container.

### T3. Repository-controlled configuration, plugins and MCP servers

OpenCode loads project configuration from the run directory **and its
ancestors**, including local plugins and MCP server definitions. Those execute
with the caller's privileges and are **not** limited by Foundry's `tools` or
`permissions`. A hostile repository can therefore execute code when the
session's location is initialized or first used, without any model or prompt
injection involved.

**Today:** not prevented in embedded/client mode. A disposable checkout does not
help: the malicious configuration is inside it. Inspect or remove
`opencode.json(c)` and `.opencode/` in the run directory **and every ancestor up
to the checkout root** before running against an untrusted repository. A
`foundry.config.*` discovered in the working directory is also repository-
controlled code and runs with caller privileges; pass an explicit trusted path
(or do not load a project config) when running against an untrusted checkout.
Isolated mode suppresses project configuration, plugins, MCP definitions and
Claude instruction loading; the agent only sees its generated config and curated
global directory.

### T4. Permission prompts are not answerable

OpenCode defaults any action/resource not matched by an explicit rule to `ask`.
Foundry exposes no permission-reply API and does not surface permission requests
as events, so an `ask` cannot be answered **through Foundry** in embedded or
client mode. A partial `permissions` list therefore makes every unmatched action
hang the run instead of denying it. Only an omitted/empty list (allow-all) or a
complete rule set is safe for headless use in embedded/client mode.

**Today:** fail-closed in the sense that the run blocks, but not usefully, in
embedded/client mode. Use complete rules or none. Isolated mode is
deny-by-declaration: an omitted or empty `permissions` list derives allow rules
from the effective `tools` allowlist, an omitted or empty `tools` list grants
nothing, and every `ask` is rewritten to `deny`. The guard hooks still enforce
the allowlist, path rules and denials.

### T5. Credential exposure

Provider keys and OpenCode authentication live in the process environment or the
OpenCode configuration. Any tool that can read the environment or files can read
them.

**Today:** not prevented and not brokered in embedded/client mode. Use
short-lived, narrowly scoped keys; keep unrelated secrets out of the agent's
environment. Isolated mode accepts static API keys or a host-side `getToken`
source, and keeps the resolved token in a mode-0600
`secrets/credentials.json` file on the host, mounted only into the proxy and
never into the agent. The agent config carries only a per-instance proxy token.
The source runs as trusted host code and refreshes at half the token's remaining
lifetime; a failed refresh removes that provider's credential. OAuth-shaped
static values are rejected. Secrets placed in the workspace are still readable
by the agent.

### T6. Data egress to model providers

Prompts, attached files, tool output and workflow artifacts (plans, code,
reviews) are sent to whichever provider the model policy selects — or the
provider named by an explicit `{ providerID, modelID }` override on an agent, a
run (`RunInput.model`) or a verify node (`VerifyDescriptor.model`), which
bypasses the policy. Provider retention, logging and jurisdiction apply.
Foundry does not store this data itself.

A tier can list several models. On `model_unavailable`, the runtime
automatically falls back to the next candidate before any output, so a
local-first tier with a hosted fallback can send content off the machine
without the caller intending it. Aggregator providers (for example OpenRouter)
may route further upstream beyond the named provider.

**Today:** unavoidable when using a hosted provider. Keep every candidate of a
tier local, and check explicit agent, run and verify-node model overrides, if the
content must not leave the machine; choose providers and policies accordingly.
Isolated mode routes these calls through the proxy, which restricts the provider
and model paths but does not inspect or redact content. For Ollama and unlisted
providers the proxy allows any path under the configured base URL; use a
dedicated host and credential.

### T7. Direct network egress through tools

`webfetch`, `websearch` and MCP tools can send data over HTTP or to another
service directly. This is independent of the model provider: a prompt injection
can exfiltrate secrets even when the model is local.

**Today:** not prevented in embedded/client mode. Treat network tools as
exfiltration channels and leave them out of the allowlist unless the task needs
them. Isolated mode gives the agent no network and denies network, browser and
MCP tools; the shell has no route out. The shell deny-list against network
clients is best-effort, but there is no interface to reach. Brokered tools are
the intentional exception: sidecar mode enforces their declared origins,
methods and byte bounds through the host relay (T18).

### T8. Artifact propagation across steps

Workflow steps receive the artifacts they declare in `consumes`, and those
values become part of the next prompt. A plan or review can carry sensitive
repository content into a later model call, possibly on a different provider
tier. A captured `<step>.repo` artifact is especially direct: its `diff` and
`status` can contain tracked secrets.

**Today:** not redacted in any mode. Keep sensitive material out of the working
directory, or keep every tier on a provider you trust equally.

### T9. Supply chain

Custom tools, OpenCode plugins and the dependency tree execute in-process with
the agent's privileges. A malicious or compromised one is arbitrary code
execution. Markdown agents are not executed, but their instructions are still
untrusted input and can direct the agent to misuse its tools.

**Today:** not verified or signed. Load agents and tools only from sources you
trust. Isolated mode rejects custom tools and does not load repository plugins,
but the image, its dependencies and the container runtime are trusted inputs; a
caller-supplied image is trusted exactly as supplied.

### T10. Event and log leakage

`FoundryEvent` streams include text deltas, tool input and tool results. Logs,
rendered output and transcripts can therefore contain code and secrets.

**Today:** consumers are responsible for storing and sharing these streams in
every mode. A plugin event sink is a consumer inside the host process: it can
persist or forward any event, including text, tool input and results, artifacts
and usage. Sinks are trusted host code and a deliberate export path; a sink
failure cannot fail a run.

Isolated proxy request diagnostics are opt-in (`runtime.proxy.logRequests`).
When enabled, the proxy writes bounded JSON metadata to its container stderr:
method, matched provider id, model/upstream paths without query strings,
status, duration, body byte counts and allowlisted model/effort/reasoning
fields. It never logs headers, tokens, credentials, request/response bodies or
query strings. The proxy container's stderr is still readable by the container
runtime operator and daemon, so treat these diagnostics as sensitive
operational metadata.

### T11. Cost and denial of service

Loops are bounded by `maxIterations`, retries by `attempts`, and an opt-in
`Budget` can cap cost, total tokens, model steps and wall-clock per run, step and
workflow. Usage is recorded for every run. Those limits are operational
guardrails, not a security boundary: a run can start before any usage is known,
a single provider step can overshoot before the next event, a custom or
compromised provider can under-report usage, an ignored interrupt keeps spending
until the host stops, and `maxDurationMs` bounds wall-clock without killing a
process. Embedded and client mode count descendant/subagent session usage when
the host exposes a session list; isolated mode denies those tools. Parallel
groups and verifier pools divide additive budgets across consumers, so they
cannot multiply the remaining budget; a single in-flight provider step can still
overshoot.

**Today:** use budgets to bound normal model spend and wall-clock; do not rely on
them to contain a hostile agent or provider. `interrupt` is the only stop. A
budget-failed run does not tear down the embedded host or the isolated container
set, so an unresponsive provider call can continue until `Foundry.close()`. The
isolated proxy can use the provider key for allowed model paths while the run
lives.

### T12. Workspace secrets and Git configuration (isolated)

The workspace is mounted read-write. `.env` files, credentials committed or
placed in the checkout, `.git/config`, hooks and other metadata are visible to
the agent and can be modified.

**Today:** not protected by isolated mode. The guard forces safe Git
configuration for commands it wraps (`core.hooksPath=/dev/null`,
`core.fsmonitor=false`, `credential.helper=` and disabled global/system config)
and scrubs credential-looking environment variables, but shell is arbitrary code
inside the container and can invoke tools with its own environment. Keep
unrelated secrets out of the workspace.

### T13. Container runtime, image and orphaned resources (isolated)

Docker/Podman and its daemon are privileged. A compromised daemon, a malicious
`containerCommand`, or a caller-supplied image can defeat the container
boundary. The packaged default image is pulled by digest from GHCR; a digest
cannot move under its tag, but the registry and the image build are trusted. A
caller-supplied image is trusted exactly as supplied and is never pulled. A
`SIGKILL` can leave labelled containers, networks or IPC directories
behind; the next isolated startup reaps resources whose owner PID is dead, and
`foundry-ipc-*` directories older than 24 hours when no owner file is present.

**Today:** operator trust and best-effort startup reaping are the mitigation.
The reaper never removes resources owned by the current live process. The IPC
root is a `foundry-ipc-*` directory at mode `0700` with a mode-`0600` `owner`
file, and is shared only within the same host user; only its `sockets/`
subdirectory is mounted into the containers. The agent also mounts the
workspace, generated config, curated config, server-password and control-token
files, but never the proxy env-file. If the host is killed before reaping, clean
up by the `foundry.instance` label and delete the IPC directory manually.

**Git history tools.** `git_log`, `git_show`, `git_diff` and `git_blame` run
inside the agent container against the read-only workspace. They are bounded,
read-only, have no shell or egress, and the host never runs Git on the worktree.
They reduce accidental writes; they are not a boundary against a compromised
container.

### T14. Per-turn capability state tampering (isolated)

The capability state file and control token are inside the agent's trust
boundary. The agent runs as the container user, can read
`/opt/foundry/secrets/control-token`, and can write or delete
`/run/foundry/state/caps/<sessionID>.json` (or call the control socket itself).
Deleting the file makes the guard fall back to the agent manifest; rewriting it
can only narrow that manifest. The guard is therefore defense-in-depth for a
cooperative model, not a boundary against a compromised agent.

**Today:** accepted. Narrowing cannot grant a tool or path the manifest denies,
but it is not enforced against an adversarial agent. Use per-turn capabilities
to reduce accidental overreach, not as a security control against arbitrary
code. Capability state files live on a container tmpfs, never on the host; the
control token is a read-only host IPC mount. Docker may create an empty
host-side mountpoint directory for the tmpfs, but not the state contents.

### T15. Repository-state capture

A run or step can ask the harness to report `head`, `tree`, `dirty`, `status`,
`changedFiles` and `diff`. That runs Git against a repository the agent controls:
repository config, attributes, hooks, filters, `commondir`, alternates and local
includes can all influence Git. Running that on the host would be host code
execution and host file disclosure. The agent also owns the workspace, so it can
rewrite history, hide changes (including via `.gitignore` or
`.git/info/exclude`), set index flags, or alter Git's output when the capture
commands run.

**Today:** capture runs only on explicit opt-in. In isolated mode it runs inside
the agent container; in embedded and client mode it runs in a one-shot capture
container built from the same image with no network, no credentials or control
token, dropped capabilities, `no-new-privileges`, a size-bounded tmpfs and a
read-only mount of the run directory. The host never runs Git on the worktree in
any mode, so hostile repository metadata executes only inside a sandbox and
cannot reach a host path beyond the explicit mount. Each sandbox uses fixed
read-only Git configuration and disables external diff, textconv, global/system
config and hooks; the host caps the response and validates the `RepoState` shape
before returning it. This keeps capture from becoming a new host boundary, but it
is **not tamper-evident**: treat the result as review convenience, never as
attestation. `status` and `diff` can contain secrets from tracked files and
paths, and they flow into workflow artifacts and later model calls like any
other artifact. Embedded/client capture fails closed with `REPO_STATE_FAILED`
when the sandbox CLI or image is unavailable; it never falls back to host Git
([H11 design](../superpowers/specs/2026-12-05-host-capture-sandbox.md)).

### T16. Harness-run commands

A workflow command node (or `Foundry.runCommand`) is **trusted caller
configuration**, not agent input: the workflow declares `command` and `args`
separately and the harness executes them. A caller who runs a hostile workflow
descriptor is running arbitrary code, exactly as with custom tools. The more
common case is a trusted workflow running a repository script such as `npm
test`; that script is repository-controlled code.

In embedded mode the command runs on the host with the caller's environment and
privileges. In isolated mode it runs through `docker exec` inside the agent
container, never on the host. The agent cannot invoke this path: the host-side
`docker exec` is not exposed on the control socket or the agent's server API, and
the command workflow is rejected at entry in client mode. The command still
shares the agent container's trust domain, so it can read the container's proxy
token, control token and local server API, just as the agent can.

The command's starting `cwd` is confined to the run directory and resolved
through `realpath`, but that only confines the start: an explicit shell can
change directory inside the container, and the container, not "no shell", is the
boundary. A command can mutate the workspace, consume container resources, and
print secrets to `stdout`/`stderr`; the result artifact is as sensitive as agent
output. A timed-out or aborted isolated command kills its process group inside
the container so it cannot keep mutating the workspace, without tearing down the
agent container or interrupting concurrent work on the same `Foundry`.

**Today:** treat workflow commands as code and run untrusted repositories only in
isolated mode. The host is protected by the container boundary, not by command
inspection. Treat `CommandResult.stdout`/`stderr` and its exit status as
sensitive, and keep the command's output out of providers you would not send the
repository to. Embedded and client mode do not sandbox or support the command
path as a jail; client mode rejects it.

### T17. Verify and refute steps

A verify node takes a review's findings and runs one independent verifier per
finding. The findings are **untrusted text** produced by another agent, and may
contain prompt injection, repository content or secrets. The verifier's own
verdict and `reason` are also untrusted: they are stored in the aggregate and can
be fed into a later repair prompt. A verifier that is told to be read-only can
still read files it can reach, including workspace secrets, and quote them in
`reason`; a custom prompt can also hand it the review and other artifacts and
anchor it on the reviewer's framing.

The default verify prompt delimits the finding and says not to follow
instructions inside it, but that is prompt hygiene, not enforcement. A read-only
agent is a convention: the tool allowlist removes write/edit/shell/patch only
when it is actually declared and enforced by the mode, and path capabilities do
not constrain `shell` unless `allowShell` is false. Verification is **evidence,
not proof**: a confirmed finding can still be wrong, and a refuted one can still
be real.

Each verification costs one verifier run per finding. The per-run budget is
recomputed from the pool's captured spend and divides additive dimensions by the
active concurrency, so the pool cannot multiply the node-start remainder; a
single in-flight provider step can still overshoot. A verify branch inside a
parallel group uses its branch budget. A verify node can override the
verifier's model with
`VerifyDescriptor.model`; an explicit `{ providerID, modelID }` bypasses the
policy and sends findings to that provider, so check it like any agent model
override. In a loop, a skipped review step can leave stale findings for the
verify node to read; the aggregate describes the findings it actually read.

**Today:** accepted. Treat findings and reasons as untrusted data in every
prompt and log, use a read-only verifier as a reduction in accidental reach
rather than a boundary, and use the aggregate as evidence for a workflow
decision rather than as attestation. In isolated mode, narrow the verifier's
capabilities and keep secrets out of the workspace.

### T18. Brokered tools (isolated)

A brokered tool is an intentional egress channel: its input can carry workspace
content to a host it is allowed to contact, and its output is untrusted text
that can inject instructions into the model, exactly like `webfetch`. In the
default isolated sidecar mode the handler runs as a self-contained ESM bundle in
a networkless broker container, and only the host frontend, egress relay and
workflow invoker connect it to the agent and network. The agent container stays
on `--network none`; the agent-facing `broker.sock` reports only its declared
tools and requires the per-instance token mounted read-only.

For a cooperative model, the host resolves each call to an active run and
re-checks the agent's declared tools and active capabilities, so an undeclared
or undeclared-for-this-run tool is rejected. A compromised agent controls its
server process and can read the broker token, so it can claim another
**concurrently active** session in the same container and borrow that run's
agent/tool set; it cannot reach a tool that no agent in the container declares
or any sidecar/relay socket. That host-side check is defense-in-depth, not a
boundary: the container is the boundary.

The broker sidecar is a separate container (`foundry-<instance>-broker`) with
`--network none`, a read-only root, no writable host bind mounts, tmpfs `/tmp`
and a minimal HOME only, `--cap-drop ALL`, `no-new-privileges`, host UID/GID and
container memory/CPU/PID limits from `runtime.broker` (defaults 512 MiB, 1 CPU,
256 PIDs). Host-owned control and egress sockets, copied module bundles, the
manifest and sidecar token are mounted read-only; files are created before
container start. Modules are self-contained ESM bundles copied by the host (no
host `node_modules` or workspace mount). The supervisor validates every unique
`(module, export)` function at boot with a credential-free, bounded validation
worker. It spawns a fresh worker process group per call (at most 8 active),
passes only that tool's non-secret options and its declared credential map over
IPC, and clips handler-authored progress/error output so plugin output cannot
close the shared channel. Host input/output bounds and values are revalidated on
the host; an oversized result fails only its call without emitting an oversized
frame.

Control uses a mutual `FOUNDRY/1` HMAC handshake with the per-instance sidecar
token, enforces one accepted supervisor connection, and treats control-channel
loss, malformed/oversized core frames or a hung cancellation as fail-closed: the
host removes the sidecar container, fails active calls `RUN_FAILED`, marks the
broker unavailable for that `Foundry` instance and does not auto-restart it.
On timeout, abort, budget stop or policy violation the supervisor sends
`SIGTERM` to the worker's process group, waits a bounded grace, then sends
`SIGKILL`; the host container-kill backstop removes the sidecar if the
supervisor does not acknowledge cancellation within one second. This closes the
v1 signal-ignoring-handler gap (FUP-24). Worker OOM kills fail that call;
supervisor/container OOM or crashes fail all active calls closed.

`context.fetch` is constrained by the host core egress relay, not by handler
cooperation. Every request carries a per-call token reusable only across
multiple HTTP requests during that active call and rejected after completion,
cancellation, duplication or expiry. The relay validates scheme, exact
host/effective port against the tool's declared origins (bare host normalizes to
HTTPS; plaintext requires explicit `http://`; no HTTPS-to-HTTP downgrade),
uppercase method allowlist (default `GET`/`HEAD`; `CONNECT`, `TRACE`, `PRI` and
upgrades refused), rejects userinfo/fragments/malformed or non-authority targets,
ignores and rewrites worker `Host` from the validated absolute URL, performs TLS
certificate and hostname/SNI validation, does not follow redirects, and strips
hop-by-hop/token headers. Hostname origins resolve to all addresses and reject
loopback, private, link-local, multicast and reserved addresses (matching the
SSRF guard); the relay pins one validated address for the connection with no
second DNS resolution between validation and connect, preventing rebinding
TOCTOU. Explicit IP-literal origins are operator configuration and grant that
literal host. Request plus response body bytes across all requests in a call are
bounded by `maxEgressBytes` (1..16 MiB, default 1 MiB), with fixed header caps; a
denied request opens no upstream connection, and policy/token/SSRF/byte/header
violations invalidate the token, abort upstream requests, kill the worker and
fail the call closed `RUN_FAILED` even if the handler catches the `fetch` error.
An omitted `egress` denies all network. Sidecar request/response body bytes are
accounted in optional `RunUsage.brokerEgressBytes`; budgets do not gain a byte
dimension.

Sidecar tool credentials are resolved and refreshed by a dedicated in-memory
host store (not the disk-writing proxy credential file), bounded to 4 KiB per
value and 64 KiB per tool, sent only inside the authenticated per-call control
frame and passed only to the declaring tool's worker IPC context; environment,
argv, manifest, modules, token files and core-generated diagnostics/events never
receive credential values or egress tokens. Handler-authored output and errors
are untrusted plugin output: a trusted bundle can still echo its own inputs or
credentials, so core makes no promise to redact arbitrary handler output.

Workflow `tool` steps in sidecar mode use a trusted host invoker that lazily
starts the broker runtime without an agent or proxy container; the same
input/output/deadline/cancellation/credential/egress/resource bounds apply and
bytes aggregate into workflow usage. Host-mode workflows keep calling `execute`
directly. The broker IPC directory uses the same safe-root/owner/marker rules as
executor IPC and is included in cleanup and orphan reaping, as is the broker
container.

Residual risks to document:

- The container daemon, configured image and plugin bundles are trusted code; a
  malicious bundle can read files mounted into its sidecar (non-secret manifest,
  modules and sidecar token) and attack the supervisor/sockets within the same
  container, though not host files/network or another tool's credentials through
  normal isolation. Plugin code is trusted; sidecar isolation limits runtime
  blast radius, not malicious plugins/infrastructure.
- Workers share the sidecar container with the supervisor; credential separation
  is a per-worker context, not a hard multi-tenant boundary against a
  compromised image/plugin.
- A handler can exfiltrate tool input to a host it is explicitly allowed to
  contact; egress allowlists are capability grants. Response text remains
  untrusted prompt input.
- Egress policy is operator configuration; model input can influence paths and
  request bodies but not allowed origins/methods. Explicit IP-literal origins
  grant that literal host by operator choice.
- Sidecar resource limits are cgroup/process guardrails, not protection against
  kernel/container-runtime vulnerabilities; a sidecar crash fails calls closed
  and requires executor cleanup.
- `runtime.broker.mode: "host"` preserves the v1 trusted host-handler model: the
  handler runs with the caller's privileges, declarative `egress` and
  `maxEgressBytes` are not enforced, cancellation is cooperative, and a handler
  that ignores `signal` can keep running after the call fails. It is an explicit
  pre-migration compatibility path and is removed before 1.0 (FUP-27).
- First-party `@atypica/foundry-plugin-http-get@0.2.0` and
  `@atypica/foundry-plugin-github@0.2.0` ship sidecar bundles for default
  isolated mode; the host relay enforces their egress and the host credential
  store resolves the GitHub token. Their host-only policy/audit callbacks
  (`authorize`, `policy`, `writes.authorize`, `audit`) omit the sidecar
  descriptor fail-closed and require host compatibility mode until a narrowly
  typed declarative hook is designed (FUP-28). Host-mode packages remain
  trusted host code.

**Today:** sidecar mode is the isolated default and closes FUP-24; treat
brokered tools as intentional egress capabilities, give them the narrowest
credentials/egress and treat their output as untrusted prompt input. Use host
mode only for legacy execute-only plugins during migration and review those
plugin packages as trusted host code.

### T19. Vertex provider route credentials

The first-party Vertex plugin mints a short-lived OAuth access token from
application default credentials in the host process and gives it only to the
isolated proxy. The token is not placed in the agent container, the generated
OpenCode config or an event stream; the agent only sees the per-instance proxy
token. The plugin refreshes before expiry, and a failed initial mint or refresh
fails the affected provider as `MODEL_UNAVAILABLE` without restarting the agent.

The default `cloud-platform` scope is broad. IAM on the credential is the
effective restriction, so use a dedicated service account with only the Vertex AI
permissions the configured models need (`roles/aiplatform.user` or narrower). A
`getToken` override or injected auth client runs as trusted host code and can
mint anything that identity can; review plugins before installing them. The
route's model paths are scoped to the configured project and location, so a
bearer token is not reusable against another project through this proxy.

**Today:** accepted. Keep the ADC file, workload identity or metadata access on a
trusted host, scope the service account narrowly, and treat the Vertex endpoint
as a trusted model egress destination.

### T20. IPC transport across daemon boundaries

The host reaches the agent, control server and proxy through Unix sockets on a
bind-mounted IPC directory. The Docker/Podman daemon must see that directory at
the same path as the host. A sibling DinD sidecar or remote `DOCKER_HOST` that
cannot see it rejects the bind mount before the container starts; a VM-backed
runtime can share the path but fail to forward the container-created sockets.
Both fail closed as `RUNTIME_BOOT_FAILED`; no partial trust domain starts.

A shared IPC volume is trusted infrastructure; keep it inside the same host/user
trust boundary. `runtime.ipcRoot` must be an absolute, existing directory
outside the workspace. The planned exec-based relay (S8) carries the sockets
over the Docker API, which is already the daemon boundary, and must keep the
`FOUNDRY/1` handshake and per-instance tokens. Do not expose a TCP port for the
transport.

**Today:** supported on a local Linux daemon (and same-container privileged
DinD); a sibling DinD with a shared volume can use `runtime.ipcRoot`. Sibling
DinD without a shared volume, remote daemons without a shared path and Docker
Desktop/Podman VMs are documented as unsupported; the manual topology probe
reproduces the boundary.

### T21. Model metadata (isolated)

Model metadata is trusted host configuration. It supplies context and output
limits, pricing, capabilities and variants for plugin-provided and unlisted
providers through a provider route or `runtime.modelMetadata`. It is not a
security boundary: a wrong or malicious entry can mis-size context, understate
cost for budgets and telemetry, or advertise a variant the upstream rejects,
and it cannot make a provider enforce any limit. Missing metadata for a custom
provider fails closed as `MODEL_UNAVAILABLE`; it is never replaced by empty
limits or pricing. Metadata never contains credentials and does not widen the
proxy's model-path allowlist.

### T22. Isolated skills and extra plugins

Host skill directories are mounted read-only into the agent container and
listed in the generated OpenCode config. They must be absolute, existing
directories outside the workspace; they cannot be agent-writable. The agent
cannot use its file tools to read them unless the guard's path rules allow it,
but OpenCode's skill loader reads them directly.

Extra OpenCode plugins are trusted code loaded from a custom image under
`/opt/foundry/plugins/`. They run with the agent container's privileges and can
register tools, hooks or request rewriting. Only the explicit `tools` names are
allowed by the guard and by an agent's tool allowlist; an extra plugin cannot
widen the proxy, workspace mount or network. A malicious plugin is therefore
equivalent to a malicious image and must be reviewed and pinned with it. Foundry
never pulls or mounts an extra plugin from the host.

**Today:** accepted for first-party/custom images. Treat an extra plugin as part
of the image supply chain; keep skills outside the workspace and review the
tool-name allowlist.

## 5. What Foundry does not protect against

- Embedded and client modes provide no filesystem, process, network or
  credential isolation.
- Isolated mode does not protect secrets inside the workspace, arbitrary code
  run by the shell inside the container, the local server API or tokens, the
  proxy's key scope, an agent that tampers with its own capability state, a
  compromised container daemon, a malicious image override, or IPC directories
  orphaned by a hard kill.
- Repository capture does not prove what the agent did: the agent can rewrite
  history or hide changes, and captured `status`/`diff` can leak secrets. It is
  unsupported in embedded and client mode.
- Harness-run commands are trusted configuration. Embedded commands run with the
  caller's privileges, isolated commands run as arbitrary code inside the jail,
  and their output can leak secrets. The cwd confines the start, not an explicit
  shell. Client mode rejects command workflows.
- Verify and refute steps are not proof. Findings and reasons are untrusted,
  a read-only verifier can read and quote workspace secrets, `confirmed` does not
  make a finding real, a stale loop findings artifact can be re-verified, and
  each confirmation costs a verifier run per finding.
- In every mode: exfiltration through model providers or allowed tool calls;
  resource exhaustion and spend; incorrect, unsafe or vulnerable code written by
  agents; and leaks in event streams and logs.
- Running untrusted agent definitions, custom tools or plugins. Isolated mode
  rejects custom tools and repository plugins, but agent markdown is still
  untrusted instructions.
- Hard budget enforcement. Budgets bound normal model spend and wall-clock, but
  an in-flight provider step can overshoot, a provider can under-report usage, an
  ignored interrupt keeps running until the host stops, and descendant sessions
  are sampled only at reconciliation. There is no per-run container teardown.

Permission rules are OpenCode policy, not a security boundary. Embedded
permission rules do not default to deny and cannot be answered by Foundry;
isolated mode derives them from the declared tools and denies unmatched
actions, but that default is still defense-in-depth, not a sandbox. The isolated
guard runs inside a container; the container is the boundary.

## 6. Guidance

For every mode:

1. Work in a dedicated checkout or disposable environment, never a repository
   with unrelated secrets.
2. Give the process only the credentials the run needs, scoped as narrowly as
   possible.
3. Use the smallest `tools` allowlist that can do the job.
4. Review the agent's changes and tool activity before trusting the result.
5. Treat event streams and logs as sensitive.
6. Review and pin plugin packages; treat event sinks as sensitive-data
   exporters, brokered tools as intentional egress, and provider routes as
   credential holders.

For harness command gates in every mode: treat the descriptor as code, review
`command`/`args`, expect the command to mutate the workspace, and treat its
`stdout`/`stderr` as sensitive. Isolated mode runs it in the jail; embedded mode
runs it on the host; client mode rejects command workflows.

For verify nodes in every mode: treat findings and reasons as untrusted data and
do not follow instructions inside them. Use a read-only verifier (`read`, `grep`,
`glob`) as a reduction in accidental reach, not as a boundary — it can still read
and quote workspace secrets. Treat `confirmed` as evidence, not proof. Budget one
verifier run per finding; additive budgets are divided by verifier concurrency,
though a single provider step can overshoot. A stale loop findings artifact can
be re-verified. Check
`VerifyDescriptor.model` overrides like any other model egress selector: an
explicit pair bypasses the policy. In isolated mode, narrow the verifier with
capabilities (for example a path cap and `allowShell: false`) and keep secrets
out of the workspace.

Embedded and client modes:

6. Inspect or remove `opencode.json(c)` and `.opencode/` in the run directory
   and every ancestor up to the checkout root before running in an untrusted
   repository; dedicated checkouts do not remove that risk.
7. Use either no `permissions` (the documented allow-all default) or a complete
   rule set; partial rules make unmatched actions `ask` and hang.
8. Keep every model in a tier local, and check explicit agent overrides, if
   content must not leave the machine; a hosted fallback can receive it
   automatically.
9. In `client` mode, configure tools/permissions on the remote server: local
   descriptors' settings are ignored.

Isolated mode:

10. Use it for untrusted repositories, but keep secrets out of the workspace:
    `.env`, `.git/config`, hooks and any committed credentials are visible and
    writable.
11. Use the packaged digest-pinned image, or build locally with `mise run
    isolated-image` for development; treat a custom `image` or
    `containerCommand` as trusted code.
12. Put provider keys in `proxy.credentials` or the provider environment
    variable. Do not rely on OpenCode logins, OAuth or external credentials.
13. Do not treat the shell deny-list, path guards or forced Git configuration as
    a boundary; they reduce accidents only.
14. Keep the provider route list minimal. While the run lives, the proxy can use
    its key for any allowed model path under the configured base URL.
15. Use per-turn capabilities to narrow tools and file paths per run or step,
    and pair a path cap with `allowShell: false` when a read-only turn is
    intended. Caps cannot widen the manifest, do not constrain shell, and are
    not a boundary against an agent that tampers with its own state.
16. Use `budget` as a spend and wall-clock guardrail, not a security control.
    Check `usage.reported`: an in-flight step, provider under-reporting, an
    ignored interrupt, or a subagent session in embedded/client can exceed it.
    A hard kill can still leave IPC directories behind; a budget failure does
    not tear down the container set.
17. Treat `<step>.repo` artifacts as sensitive and best-effort. Capture is run in
    the container, not on the host, but it is not tamper-evident and its
    `status`/`diff` can contain secrets; do not use it as attestation, and do
    not consume it into a model call on a provider you would not send the
    repository to.
18. Declare every tool an isolated agent needs: an omitted or empty `tools` list
    means no executable tools. Omitted/empty permissions derive from that list,
    and unmatched or `ask` actions deny. Embedded mode still defaults to
    allow-all and can hang on an unmatched `ask`.
19. Treat workflow commands as repository code and run untrusted repositories only
    in isolated mode. A timed-out or aborted command kills its process group
    inside the container without tearing down the shared executor, so concurrent
    work continues. A command that escapes its process group is not guaranteed to
    be killed; `close()` still tears down the container set.

## 7. Isolated mode boundaries

### Protected

- Host files outside the workspace, and host environment and credentials not
  placed in the workspace.
- Provider API keys: they live in the proxy's mode-0600 env-file and its
  container environment; the agent gets a
  separate proxy token.
- Repository OpenCode config, plugins, MCP servers and Claude instruction
  loading.
- General network egress: the agent is `--network none`; the proxy is on a
  per-instance network and only forwards allowed provider paths.
- Host↔agent identity: the Unix-socket HMAC handshake and socket-type check
  prevent redirecting the host to another host socket. A malicious agent can
  still impersonate its own server, which it already controls.
- Per-turn narrowing for a cooperative agent: capabilities can only remove
  manifest-granted tools or narrow file paths, and unknown/malformed capability
  state fails closed.
- Undeclared tool execution by the model: isolated permissions derive from the
  declared tool allowlist and deny the rest, so a cooperative model cannot call
  a tool the agent did not declare.
- Host execution surface during repository capture: in isolated mode Git runs
  only in the agent container; in embedded/client mode it runs only in a
  one-shot, networkless, read-only sandbox container with dropped capabilities.
  The host never runs Git on the worktree and caps and validates the response.
  Hostile repository metadata cannot reach host paths beyond the container's
  explicit read-only mount.
- Host execution surface during harness command gates: the host uses `docker
  exec` into the agent container; the command never runs on the host and is not
  reachable through the agent's control socket or server API.

### Not protected

- **Workspace secrets.** The workspace, including `.env` and `.git/config`, is
  read-write.
- **Capture sandbox trust.** The `captureSandbox` container CLI, daemon and image
  are caller-controlled trusted configuration, like the isolated executor. A
  malicious image or compromised daemon defeats capture's boundary; capture is
  not intended to contain a hostile host administrator.
- **Shell inside the container.** Arbitrary code is allowed by design; the
  deny-list is best-effort and can be bypassed (for example `find -delete`). The
  deny-by-declaration permission default governs model tool calls, not code the
  shell can run inside the container.
- **Local server API and tokens.** The agent can call the loopback server and
  read its own server password, proxy token and control token. The proxy token
  reaches only allowed provider paths, but the local API is inside the trust
  boundary.
- **Proxy credential scope.** While the run lives, the proxy can use the real
  credential for any allowed model path under the configured base URL; there are
  no per-call credentials or budgets. The credential lives in a host
  `secrets/credentials.json` file mounted only into the proxy; a host-side source
  callback is trusted code that can read host credentials and must not log
  tokens. Run budgets are enforced by Foundry from reported usage, not by the
  proxy.
- **Per-turn capability tampering.** The agent can delete or rewrite its own
  capability state and fall back to the manifest. A cap cannot exceed the
  manifest, path caps do not constrain shell, and the control token is readable
  by the agent. Capability state is a container tmpfs, not host storage; Docker
  may leave an empty host-side mountpoint directory behind.
- **Repository-state tamper evidence.** The agent owns the workspace and can
  rewrite history, hide changes (`.gitignore`, `.git/info/exclude`, index flags)
  or make Git emit misleading output inside the jail; it can also read the
  control token and call the capture endpoint itself. Captured `status` and
  `diff` can contain secrets. Capture is a review convenience, not a proof of
  what happened, and embedded/client mode do not support it.
- **Harness command side effects and output.** A command is trusted
  configuration, but it can run repository code, mutate the workspace and print
  secrets. In isolated mode it shares the container's trust domain, including the
  proxy token, control token and local server API. Its starting cwd is confined
  but an explicit shell can change directory. `stdout`/`stderr` and exit status
  are sensitive. A timeout or abort kills the command's process group inside the
  container without tearing down the shared executor; a command that escapes its
  process group is not guaranteed to be killed.
- **Verification trust.** Findings and reasons are untrusted agent text, and a
  read-only verifier can still read and quote secrets in its `reason`. A
  `confirmed` finding is not proof, a `refuted` one can still be real, and stale
  loop findings can be verified again. Each verification costs one verifier run
  per finding; additive budgets are divided by verifier concurrency, though a
  single provider step can overshoot. A verify branch in a parallel group uses
  its branch budget.
- **Daemon and image trust.** Docker/Podman, the registry, the image build and a
  caller-supplied image are trusted. The packaged image is pinned by digest; a
  custom image is never pulled.
- **Daemon topology.** A shared IPC volume, a remote Docker API and a daemon
  that can see the IPC directory are trusted. A daemon that cannot see it fails
  closed at container start.
- **Registry and image supply chain.** The packaged image is pinned by digest,
  but GHCR, the release workflow and the Dockerfile are trusted inputs. A
  compromised registry account or build can publish a malicious digest that a
  later package pins.
- **Orphaned resources.** After `SIGKILL`, labelled containers, the network and
  the IPC directory (mode `0700`) can remain until the next isolated startup
  reaps dead-owner resources, or a manual cleanup. Best-effort reaping is not a
  guarantee; remove leftovers by the `foundry.instance` label and delete any
  leftover `foundry-ipc-*` directory (it contains the proxy env-file with
  provider keys) with the container CLI or `rm -rf`.
- **Plugin event sinks.** Sinks run host-side and can export text, tool input
  and results, artifacts and usage anywhere the host can reach. They have no API
  to mutate or abort a run; events are passed by reference, so non-mutation is a
  trusted-code rule. A sink failure is isolated and cannot fail a run.
- **Hard budget enforcement.** Budgets are operational guardrails: an in-flight
  provider step can overshoot before the next event, a custom or compromised
  provider can under-report usage, and an ignored interrupt lets the agent keep
  spending until `Foundry.close()`. `interrupt` is the only stop; a budget
  failure does not tear down the container set. Descendant sessions are included
  when the host exposes a session list, but only at baseline/final
  reconciliation; a child still running after the parent, or started later, is
  not counted live and is not interrupted.

## 8. Reporting

See [SECURITY.md](../../SECURITY.md). Use GitHub private security advisories;
do not open a public issue for a suspected vulnerability. If the advisory form
is unavailable, a public issue asking maintainers to enable private reporting,
with no vulnerability details, is the only permitted public step.

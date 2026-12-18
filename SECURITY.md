# Security Policy

Foundry runs AI agents that can read and modify files and call tools on the host
it uses — your machine in embedded mode, the remote server's in client mode, and
a container in isolated mode. Embedded and client modes are a framework, **not a
sandbox**. Isolated mode adds a container boundary, a credential-free agent and a
model proxy, but it still has documented boundaries. Before running it against a
repository you do not control, read the
[threat model](docs/security/threat-model.md).

## Supported versions

Foundry is pre-1.0. Only the latest `main` is supported; security fixes land
there. There are no backports or long-term support branches.

## Reporting a vulnerability

Use GitHub's **private security advisory** flow:

<https://github.com/atypica-uk/foundry/security/advisories/new>

Do not open a public issue for a suspected vulnerability. Private reporting must
be enabled by a repository maintainer; it is on the release checklist. If the
advisory form is unavailable, open a public issue that asks a maintainer to
enable private reporting **without disclosing any vulnerability details**, then
continue privately.

Please include:

- the affected commit or version;
- the runtime mode (`embedded`, `client` or `isolated`), model policy and
  agent/tool setup needed to reproduce;
- what an attacker controls (for example, the target repository contents or a
  custom container image);
- the impact and, if possible, a minimal reproduction.

Reports are handled on a best-effort basis. There is no bug bounty, and no
response-time guarantee. Credit is given in the advisory unless you ask
otherwise.

## In scope

- Foundry's own code: descriptors, the bridge plugin, runtime and orchestration,
  loaders and default configurations, including project config loading
  (`loadFoundryConfig`).
- The plugin contract (`definePlugin` and `plugins` validation) and host-side
  event sink delivery, including mode support, error isolation and close
  semantics.
- The isolated executor: configuration validation, container lifecycle and the
  orphan reaper, the guard plugin, the per-turn capability control channel and
  state, repository-state capture (the container module and CLI, the control
  endpoint, the host-side capture sandbox and host response validation), the
  model proxy, the host↔agent handshake, the transport relays, generated
  configuration, and the image build.
- Harness-run command execution (`Foundry.runCommand` and workflow command
  gates), including the embedded host process-group kill, the isolated
  `docker exec` path and its best-effort in-container process-group cleanup,
  output bounds, cwd confinement and timeout/abort handling.
- Verify and refute workflow nodes (`type: "verify"`): findings parsing, verdict
  and aggregate validation, verifier-pool cancellation and usage accounting, and
  per-run budget composition.
- Budget validation and usage accounting (limits and the usage record) as
  documented operational guardrails.
- The documented defaults themselves, including implicit allow-all permissions
  in embedded mode, the isolated deny-by-declaration permission default, and
  the loading of project-scoped OpenCode configuration, plugins or MCP servers
  from the run directory and its ancestors.
- Behaviours that are unsafe in a way the documentation does not disclose.
- Documentation that materially misleads users about a security boundary.

## Out of scope

- Vulnerabilities in OpenCode, model providers, models or third-party plugins;
  report those upstream. Flaws in how Foundry loads or constrains them remain
  in scope.
- A plugin's own credentials, network egress and export destinations. Plugins
  are trusted host code; flaws in how Foundry validates, delivers or closes them
  remain in scope.
- Vulnerabilities in Docker/Podman, the container daemon or the host kernel.
  Flaws in how Foundry configures containers remain in scope.
- A malicious or compromised `image` or `containerCommand` chosen by the caller:
  both are trusted inputs.
- Malicious or incorrect content produced by a model (prompt injection payloads
  themselves are not a vulnerability in Foundry).
- Deliberate choices beyond the documented defaults: giving the agent unrelated
  secrets, broadening tool or permission access unnecessarily, or running
  against an untrusted directory without accepting the risks in the threat
  model.
- Treating a captured repository state (`RepoState`) as tamper-evident proof of
  what an agent did, or sending its `diff`/`status` to a provider you would not
  send the repository to. Capture is documented as best-effort and sensitive.
- The content, safety or side effects of a command a caller puts in a workflow
  or passes to `Foundry.runCommand`. Commands are trusted configuration, like
  custom tools; embedded commands run with the caller's privileges and isolated
  commands run inside the jail. Their `stdout`/`stderr` are sensitive.
- Relying on `Budget` as a security boundary. Budgets are operational guardrails:
  an in-flight provider step can overshoot, a provider can under-report usage, an
  ignored interrupt keeps running until the host stops, and descendant sessions
  are sampled only at reconciliation.
- Treating a verify result as proof or attestation, treating finding or `reason`
  text as instructions, or treating a read-only verifier as a security boundary.
  A verifier can read and quote workspace secrets, and a confirmed finding can
  still be wrong.
- The correctness or safety of agent output, including code the agents write.

## Current posture

**Embedded.** The runtime executes in the caller's process with the caller's
filesystem, environment and credentials. Agents that omit `permissions` default
to allow-all so headless runs do not block on prompts. Explicit permission
actions are normalized (`write`→`edit`), but partial permission lists are unsafe
in headless runs: unmatched actions become `ask`, which Foundry cannot answer.
OpenCode also loads project-scoped configuration, plugins and MCP servers from
the run directory **and its ancestors**; Foundry's tool and permission settings
do not constrain those, and they execute with the caller's privileges.
Harness-run command gates and `Foundry.runCommand` also execute on the host with
the caller's environment and privileges, outside the agent's tool allowlist and
permission rules. They are trusted workflow configuration, not agent input, but
their output is sensitive.

**Client.** Foundry connects to a remote OpenCode server. Local `tools` and
`permissions` are inert; the remote server's configuration runs, and its
isolation and credentials are the operator's responsibility.

**Plugins.** `plugins` are imported host code, trusted only if you trust their
source. `definePlugin` validates ids, sections, API version, provider routes,
brokered-tool shapes and event sinks; `resolvePlugins` rejects duplicate or
shadowed names and unsupported mode/section pairs before a host or container
starts. Event sinks run synchronously in the host process in every mode, receive
text deltas, tool input and results, artifacts and usage, and may export them
anywhere the host can reach. A throwing sink is isolated to `onError`, cannot
fail a run, and is closed with a bounded timeout. Provider routes and brokered
tools are active in isolated mode and rejected in embedded/client. In the
default isolated sidecar mode a brokered tool handler runs as a self-contained
ESM bundle in a networkless, read-only, resource-bounded broker container; a
host-owned relay enforces its declared exact-origin/method `egress` policy,
SSRF/DNS pinning, TLS validation and `maxEgressBytes`, and credentials are
resolved/refreshed in a dedicated in-memory host store and passed only to the
calling tool's worker. The agent reaches it only through the authenticated
broker socket and still has no network. Explicit `runtime.broker.mode: "host"`
keeps the v1 trusted host-process handler path, where declarative `egress` and
`maxEgressBytes` are not enforced, cancellation is cooperative and the handler
can reach anything the host can; it is removed before 1.0 (FUP-27). First-party
`@atypica/foundry-plugin-http-get@0.2.0` and
`@atypica/foundry-plugin-github@0.2.0` ship sidecar bundles; their host-only
policy/audit callbacks omit the sidecar descriptor fail-closed and require host
mode until declarative hooks are designed (FUP-28). Review and pin plugin
packages; sidecar bundles, the image
and the container runtime are trusted code, and workers share the sidecar
container as a per-call context boundary rather than a hostile multi-tenant
boundary.

In embedded and client modes, opt-in budgets and the usage record include
descendant/subagent sessions when the host exposes a session list. Descendants
are sampled at baseline and final reconciliation; a child that keeps running
after the parent finishes, or starts later, is not counted live, and `interrupt`
does not cascade to children.

**Isolated.** `runtime: { mode: "isolated" }` runs the agent in a container with
no network (`--network none`), a read-only root filesystem, dropped capabilities
and no provider credentials. Provider credentials live in a mode-0600
`secrets/credentials.json` file in the executor-owned host IPC directory,
mounted only into a proxy sidecar; a host-side credential source may refresh it.
The agent reaches the proxy through a loopback relay and `proxy.sock` and sees
only the per-instance proxy token. The host reaches the agent over `server.sock`
only after an HMAC-SHA256 challenge-response handshake (and a socket-type
check), and the IPC directory is mode `0700` outside the workspace. Repository
OpenCode configuration, plugins, MCP servers and Claude instructions are
suppressed. A
guard plugin enforces a per-agent tool allowlist, path confinement under the
workspace, no `ask` permissions, and denial of network, subagent, question,
patch and unknown tools; the shell deny-list and forced Git configuration are
best-effort, not a boundary. Permissions are deny-by-declaration: an omitted or
empty `permissions` list derives allow rules from the effective `tools`
allowlist, an omitted or empty `tools` list grants no executable tools,
explicit actions are normalized (`write`→`edit`), `permissions: []` is treated
as omitted, and unmatched or `ask` actions deny instead of hanging. A run or
workflow step may also send a narrow-only `CapabilitySet` over an authenticated
control socket; the guard reads a
per-session state file from a container tmpfs. A capability can only remove
tools or narrow file paths, never widen the agent manifest, and a malformed set
fails closed. A run or step can additionally opt in to repository-state capture;
Git runs inside the isolated agent container, or in a one-shot networkless,
read-only capture container in embedded/client mode. The host caps and validates
the response, so the host never runs Git on the agent's worktree. Capture is
best-effort, not tamper-evident, its `status`/`diff` can contain secrets, and
embedded/client capture fails closed when the sandbox is unavailable. Harness-run
command gates execute
inside the agent container through `docker exec` from the host, never on the
host and never through the control socket; the agent cannot invoke that path,
and client mode rejects command workflows. A command inherits the container's
trust domain and may be repository code; a timeout or abort kills its process
group inside the container best-effort without tearing down the shared executor.
A command that escapes its process group is not guaranteed to be stopped; a
successful command also leaves no process-group state behind. When brokered
tools are configured, the host runs an authenticated agent-facing broker on
`broker.sock` with a per-instance token mounted read-only; the host resolves
every call to an active run, re-checks the agent's declared tools and
capabilities, and bounds input, output and time. In the default sidecar mode
handlers run in a separate networkless, read-only broker container with cgroup
memory/CPU/PID limits, no writable host bind mounts, mutual control
authentication, one accepted supervisor connection, a process-group worker per
call with hard cancellation and a host container-kill backstop, and a
host-owned egress relay that enforces exact origins/methods, SSRF/DNS pinning,
TLS validation, byte/header caps and authoritative policy failures. The agent
container stays on `--network none` and never sees the sidecar/relay sockets,
manifest, modules or credentials. Sidecar options are non-secret JSON and
credential values live only in host/per-call memory, never in sidecar files,
argv, environment, agent container or core diagnostics/events; handler-authored
output is untrusted plugin output and can still echo values. Brokered tools are
optional; a tool-only workflow starts the broker runtime lazily without an agent
or proxy container. Explicit `runtime.broker.mode: "host"` keeps the legacy
host-handler model with its documented residuals.
Startup pulls the packaged digest-pinned image when it is absent (unless
`runtime.pull` is false), never pulls a custom image, and fails closed with
`RUNTIME_BOOT_FAILED` unless the guard, broker plugin (when active), sidecar
role/control/module validation (when sidecar mode is used), agents, models and
control health are ready.

The IPC directory must be visible to the daemon at the same path as the host. A
sibling DinD sidecar can share a volume via `runtime.ipcRoot` (an absolute,
existing directory outside the workspace); a remote daemon or VM without a
shared filesystem fails closed at container start. The
[topology spike spec](docs/superpowers/specs/2026-12-12-isolated-transport-topologies.md)
records the supported topologies and the planned exec-based relay (S8).

Even in isolated mode, the workspace is writable by default (including any
`.env` or `.git/config` secrets); `workspace: { path, readOnly: true }` mounts
it read-only and rejects agents declaring `write`/`edit`. Shell is arbitrary
code inside the container, the local
server API and its tokens (including the control token) are reachable by the
agent, the proxy key can be used for any allowed model path while the run lives,
and the container daemon, the registry and a caller-supplied image are trusted.
Opt-in `runtime.proxy.logRequests` emits bounded JSON request metadata to the
proxy container's stderr; headers, tokens, credentials, query strings and
request/response bodies are excluded and tokens/credentials are scrubbed from
logged strings, but container logs remain sensitive to the daemon operator.
The packaged default image is pinned by digest; a custom image is trusted exactly
as supplied and is never pulled. A credential
source callback is trusted host code: it can read host credentials and must not
log tokens; a failed refresh removes that provider's credential. A hard kill can
orphan containers, the network and IPC directories; the next isolated startup
reaps dead-owner resources and old IPC directories best-effort, but a hard kill
can still leave them until then. Per-turn capabilities are defense-in-depth, not
a boundary:
the agent can read its control token and rewrite or delete its own capability
state, falling back to the manifest, and path caps do not constrain `shell`.
Harness commands run as arbitrary code inside the same jail; their cwd confines
the start, not what an explicit shell does, and their output can contain
secrets.

Opt-in `Budget`s cap cost, total tokens, model steps and wall-clock per run, step
and workflow, and every run records usage. They are operational guardrails, not a
security boundary: a single provider step already in flight can overshoot, a
custom or compromised provider can under-report usage, and `interrupt` is the
only stop. A budget failure does not tear down the container set, so an ignored
interrupt keeps spending until `Foundry.close()`. There is no per-run container
teardown.

**Verify and refute.** A `type: "verify"` workflow node runs one verifier per
review finding and stores `confirmed`/`refuted` survivors. Findings are untrusted
text from another agent, and the verdict and `reason` are untrusted too. A
read-only verifier is a convention, not a boundary: it can read files it can
reach (including workspace secrets) and quote them in `reason`, and confirmation
is evidence, not proof. Each verification costs one verifier run per finding; the
per-run budget is recomputed from the pool's spend, but concurrent in-flight runs
can overshoot. A verify node can override the verifier's model with
`VerifyDescriptor.model`, and a run can override its agent's with
`RunInput.model`; an explicit `{ providerID, modelID }` pair bypasses the policy,
so check it as a data-egress selector. In isolated mode, narrow the verifier's
capabilities and keep secrets out of the workspace; a skipped review step in a
loop can leave stale findings to verify.

If you need stronger isolation than that, use a disposable host or VM you
control, keep secrets out of the mounted workspace, build the image from this
repository, and give the process only the credentials and files it needs.

See the [threat model](docs/security/threat-model.md) for the full list of
threats, non-protections and guidance.

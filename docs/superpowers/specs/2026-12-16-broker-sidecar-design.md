# Broker Sidecar for Brokered Tools — Design

**Date:** 2026-12-16
**Status:** Proposed
**Roadmap item:** F19
**Source:** [issue #128](https://github.com/atypica-uk/foundry/issues/128)
**Extends:** [plugin contract design](2026-12-07-plugin-contract-design.md) §7.4 and §10.3

---

## 1. Intent

Brokered tools let isolated agents reach a narrowly scoped capability without
giving the agent container credentials or network. The v1 contract shipped in
0.2.16 and 0.2.12 satisfies the original #128 transport and API criteria:

- an authenticated per-instance broker socket and token;
- per-run tool allowlists and per-turn capability narrowing;
- bounded input, output and deadlines;
- cooperative cancellation via `BrokeredToolContext.signal`;
- atomic host-executed workflow tool steps; and
- `RunUsage.tools` call accounting.

Its remaining gap is roadmap **F19**: `BrokeredTool.execute` runs as arbitrary
JavaScript in the host process with the caller's filesystem, environment,
credentials and network. `egress` is a declaration, not a boundary. The handler
can ignore `signal` after a call is failed, exhaust host resources, or contact
any host reachable by the process. This design moves handler execution into a
resource-bounded, networkless **broker sidecar** and enforces `egress` through a
core-owned relay. The host, workflow and agent contracts stay explicit and fail
closed.

The original #128 acceptance criteria are fulfilled by the v1 mechanism. Before
implementing this spec, either re-scope #128 to F19 or close it and open a
focused F19 issue, recording the split so the shipped work stays traceable.

## 2. Goals

- Run every brokered-tool handler in `runtime.mode: "isolated"` inside a
  broker sidecar container by default, with no host filesystem, workspace,
  provider credentials or direct network.
- Enforce every declared `egress` policy on the handler's HTTP(S) traffic,
  regardless of which HTTP library or raw Unix-socket frames the handler uses.
- Bound handler execution with container memory, CPU and PID limits, per-call
  wall-clock deadlines, process-group termination plus container-level host
  backstop, and bounded request/response bytes.
- Deliver credentials only to the sidecar worker executing the call that
  declared them; never to the agent container, sidecar files, argv or logs.
- Preserve existing agent-facing brokered-tool behavior: manifest, tool names,
  schemas, progress, `tool.*` events, workflow tool steps, bounds, usage and
  cancellation semantics.
- Keep F19 fully gated in tests: unit tests plus a Linux gated integration test
  that verifies success, undeclared-tool denial, egress denial, resource flags,
  network isolation, hard cancellation, workflow-only use and cleanup.

## 3. Non-Goals

- Protecting against a malicious plugin package, container daemon or custom
  image. Plugin packages are installed trusted code; the sidecar boundary
  limits the handler's runtime access even when trusted code is buggy or a
  prompt steers it into an unintended request.
- A general-purpose plugin sandbox for provider credential sources, event sinks
  or host config imports.
- Streaming or WebSocket brokered tools. HTTP request/response bodies are
  bounded; upgrades are refused in v1.
- Arbitrary host callbacks from sidecar handlers. Sidecar options are JSON, not
  functions; host-mode plugins retain the v1 callback API.
- A new budget dimension. `maxEgressBytes` is a per-call hard bound; aggregate
  bytes are reported, but token/cost budgets remain unchanged.
- Per-tool sidecar containers. One sidecar per isolated broker runtime is
  enough for network, filesystem and resource isolation; the worker process per
  call isolates execution, with credential scope per tool.

## 4. Approaches Considered

1. **Networkless sidecar plus core egress relay and worker-per-call (chosen).**
   The sidecar container has `--network none`; every outbound request is a
   request to a host-side core relay over a read-only-mounted Unix socket,
   authorised by a per-call token and the tool's `egress`. A supervisor process
   in the sidecar spawns a fresh child process per call in its own process
   group and terminates the group on timeout, cancel, policy violation or
   channel loss. A host container-level fallback kills the sidecar container if
   the supervisor cannot confirm cancellation. Resource limits come from
   container cgroups and process isolation. This enforces method/origin-level
   policy, gives hard cancellation and keeps the sidecar unable to reach the
   network directly.
2. **Sidecar on a custom network with network-layer host filtering.** Docker and
   Podman do not provide portable per-host/method HTTP filtering; per-tool
   networks and an egress proxy would require one container or proxy token per
   tool and still cannot enforce methods without parsing HTTP. More lifecycle
   and still needs a handler packaging mechanism.
3. **Host worker/process with resource limits and proxy environment variables.**
   A host child process can be memory-limited and killed, but its network is
   the host network; `HTTP_PROXY` is advisory and arbitrary code can bypass it.
   This does not provide an egress or filesystem boundary.

Approach 1 uses the existing Unix-socket, HMAC handshake, token and bounded
frame patterns in Foundry, keeps one sidecar per broker runtime, and makes the
host frontend/relay the only network-capable core components involved in
brokered calls.

## 5. Contract Changes

The plugin contract stays `apiVersion: 1` because the descriptor shape change is
additive: existing `execute`-only descriptors still validate. Selecting
sidecar mode changes isolated-mode execution semantics, so it is a documented
breaking default change (see §9) rather than an additive-only release.

```ts
export interface SidecarBrokeredTool {
  /**
   * Absolute host path to a self-contained ESM bundle for this tool.
   * The runtime copies only this file; no node_modules or host modules are
   * mounted. External/relative imports not present in the sidecar fail.
   */
  module: string;
  /** Named export (or "default") implementing BrokeredToolSidecarHandler. */
  export: string;
  /** JSON-serializable options, at most 64 KiB. Must not contain secrets. */
  options?: Json;
  /** Named credentials resolved host-side and delivered only to this tool. */
  credentials?: Record<string, string | CredentialSource>;
}

export interface BrokeredTool {
  name: string;
  description: string;
  input: JSONSchema;
  namespace?: string;
  workflow?: boolean;
  /**
   * Exact origins (`https://host[:port]`, `http://host[:port]`) or bare
   * hostnames (default HTTPS). Omitted means no network is allowed.
   */
  egress?: { hosts: string[]; methods?: string[] };
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  /** Default 1 MiB, allowed 1..16 MiB; applies to sidecar calls. */
  maxEgressBytes?: number;
  /** Legacy v1 host handler; honoured only with runtime.broker.mode "host". */
  execute?(input: unknown, context: BrokeredToolContext): Promise<ToolResult>;
  /** Sidecar handler; required with runtime.broker.mode "sidecar". */
  sidecar?: SidecarBrokeredTool;
}

export interface BrokeredToolSidecarContext extends BrokeredToolContext {
  /** The tool's serializable options. */
  options: Json | undefined;
  /** Credentials declared for this tool and this call only. */
  credentials: Readonly<Record<string, string>>;
  /** HTTP(S) fetch constrained by the tool's egress and this call's bounds. */
  fetch: typeof fetch;
}

export type BrokeredToolSidecarHandler = (
  input: unknown,
  context: BrokeredToolSidecarContext,
) => Promise<ToolResult>;
```

Validation rules:

- At least one of `execute` or `sidecar` is required. In sidecar mode a tool
  without `sidecar` is `INVALID_DESCRIPTOR` before any container starts. In host
  mode a tool without `execute` is rejected similarly.
- `module` is an existing regular file, not a directory or special file, at most
  4 MiB. The host reads its bytes once, hashes them with SHA-256, and writes
  those bytes to the broker runtime IPC directory. Symlinked or
  workspace-contained module paths are allowed only when the final copied bytes
  are inspected; the runtime never executes the host path directly. `export` is
  a JavaScript identifier or `"default"`.
- `options` is JSON-serializable, depth/size bounded (64 KiB) and cannot contain
  functions. Plugin factories must put secret values in `credentials`, not
  `options`; the manifest is visible to the sidecar container and is not a
  secret store.
- `sidecar.credentials` keys match `^[A-Z][A-Z0-9_]*$` (at most 16 per tool).
  Values are non-empty static strings or the existing `CredentialSource`
  object, at most 4 KiB UTF-8 per resolved value and 64 KiB total per tool.
  Empty, oversized or failing initial values are rejected (invalid static
  values at descriptor validation; resolved/refreshed values at boot/call).
  These bounds keep credentials within the control-frame budget and are
  enforced on every resolution and refresh.
- `egress.hosts` in sidecar mode are exact origins. A bare `host` is shorthand
  for `https://host` (port 443); `host:port` is shorthand for `https://host:port`;
  explicit `http://host[:port]` is required to permit plaintext. Userinfo, paths,
  queries, fragments, wildcards and whitespace are rejected. An explicit port
  matches only that port; omitted ports are the scheme default. `methods`
  defaults to `["GET", "HEAD"]`; entries are uppercase HTTP tokens other than
  `CONNECT`, `TRACE` and `PRI`. An absent `egress` is valid and means **no
  network**: the first `context.fetch` attempt is a policy violation that fails
  the call closed.
- `maxEgressBytes` defaults to 1 MiB; values below 1 MiB or above 16 MiB are
  rejected. Legacy host-mode tools do not enforce it (documented host-mode
  residual).
- Host `execute` and `sidecar` may both be present for a migration window.
  Sidecar mode always chooses `sidecar`; host mode always chooses `execute` and
  never calls sidecar code.

Runtime configuration:

```ts
runtime: {
  mode: "isolated",
  broker?: {
    /** Default "sidecar"; "host" is the explicit v1 compatibility mode. */
    mode?: "sidecar" | "host",
    /** Default 512; allowed 128..4096. */
    memoryMb?: number,
    /** Default 1; allowed 0.25..4. */
    cpus?: number,
    /** Default 256; allowed 96..1024. */
    pidsLimit?: number,
  },
}
```

- `runtime.broker` exists only on isolated runtime options. Setting it in
  embedded or client mode is rejected by configuration/descriptor validation
  (`CONFIG_INVALID`/`INVALID_DESCRIPTOR`), not silently ignored.
  `loadFoundryConfig` mirrors the same validation.
- `mode: "host"` preserves v1 arbitrary host handlers behind an explicit opt-in
  with the v1 threat-model warning. It is scheduled for removal before 1.0
  (`docs/isolated-executor-followups.md`, FUP-27).
- No generic host callback bridge is added to sidecar descriptors; if
  serializable options are insufficient for a policy hook, that is a separate
  focused design (FUP-28).

## 6. Architecture

```
 host process
 ├─ host broker runtime (one per Foundry isolated config; lazily started)
 │    ├─ agent-facing broker frontend (executor sockets/broker.sock)
 │    │    └─ session/tool/capability checks, bounds, deadline, limiter
 │    ├─ workflow tool invoker (trusted host path, no agent session needed)
 │    ├─ sidecar controller (persistent connection to sidecar)
 │    │    └─ credential store (in memory), call tokens, worker fallback kill
 │    └─ egress relay (broker/egress.sock)
 │         └─ validates each HTTP(S) request against call egress policy
 ├─ workspace checkout (unchanged, read-only mount for agent)
 └─ sidecar container: foundry-<id>-broker
      ├─ supervisor (trusted image code; no plugin logic)
      │    ├─ connects to host control socket, validates manifest/modules
      │    └─ spawns/kills one worker process group per call
      └─ worker process: plugin bundle, context.fetch → egress relay

 agent container: --network none, mounts executor sockets/ (not broker/)
 └─ broker client plugin → executor sockets/broker.sock (host frontend)
```

The agent never talks to the sidecar or egress relay directly and cannot see
their sockets, manifest, modules or tokens. The sidecar never sees the agent
container or workspace.

### 6.1 Broker runtime and workflow tool steps

The broker runtime is independent of the agent/proxy container lifecycle; a
workflow with only `tool` steps has no agent run today and must still work in
isolated sidecar mode.

- One host broker runtime belongs to a `Foundry` instance configured for
  isolated mode with at least one brokered tool. It owns the sidecar container,
  sidecar/egress sockets, manifest/modules directory, per-instance sidecar token
  and in-memory credential store.
- The runtime is lazily started exactly once (single-flight). It creates a
  broker-only IPC directory outside the workspace using the same safe-root,
  owner-marker, mode-0700 and socket-length rules as executor IPC directories,
  with a distinct `foundry-broker-<instance>-*` prefix. Reaping and
  `removeIsolatedResources` include this directory and the broker container.
- When an isolated executor starts, its `"broker"` boot step ensures the broker
  runtime and adds the agent-facing `broker.sock`/`brokerToken` into the
  executor sockets directory; the agent container uses the existing manifest,
  token and client protocol. Failure to start the runtime fails executor boot
  `RUNTIME_BOOT_FAILED` before the agent starts.
- Workflow tool steps in isolated sidecar mode call a hidden host invoker on
  `Foundry` instead of `tool.execute`. The invocation is a trusted host call
  (not an agent turn) and performs the same configured-tool check and
  `workflow !== false` validation, then lazily ensures the broker runtime and
  invokes the sidecar with synthetic `runID`/workflow context as today. It
  enforces input/output bounds, deadlines, cancellation, credentials, egress
  and resource limits. Broker startup failure surfaces as `tool.failed`
  `RUN_FAILED` with a bounded cause (not an agent-session failure); no
  capability/session registration is required for this trusted path. Workflow
  tool steps in host mode keep calling `execute` directly.
- Lazy broker startup is single-flight and terminal on failure for that
  `Foundry` instance: if workflow-triggered startup fails, the bounded cause is
  cached, the sidecar is cleaned up and all later brokered tool calls (agent or
  workflow) fail `RUN_FAILED` until `Foundry.close()`; there is no retry loop.
  An agent run whose executor boot step encounters that failure fails
  `RUNTIME_BOOT_FAILED`.
- `Foundry.close()` always closes the broker runtime when it was started, even
  if no executor/agent container ever started.

### 6.2 Sidecar container

- Name `foundry-<instance>-broker`, same instance/owner labels as the agent and
  proxy containers; included in `removeIsolatedResources`, `close()` and orphan
  reaping.
- Uses the resolved isolated image with `FOUNDRY_ROLE=broker` and the image's
  sidecar entrypoint added in the same image build. Custom images must provide
  the role or startup fails `RUNTIME_BOOT_FAILED`; no separate image is
  introduced.
- Flags: `--network none`, `--read-only`, `--user <uid>:<gid>`, `--cap-drop
  ALL`, `--security-opt no-new-privileges`, `--memory`, `--memory-swap` equal
  to memory, `--cpus`, `--pids-limit`, tmpfs `/tmp` (64 MiB, noexec/nosuid),
  minimal tmpfs HOME, no host environment.
- Files are created on the host **before** container start, then mounted
  read-only: `broker/` socket directory at `/run/foundry-broker`, module bundle
  directory at `/opt/foundry/broker/modules`, manifest at
  `/opt/foundry/broker/manifest.json` and `broker-sidecar-token` at
  `/opt/foundry/broker-sidecar-token`. The sidecar has **no writable host bind
  mount**; `/tmp` tmpfs is its only writable filesystem. It mounts no
  workspace, no agent/proxy/control sockets, no provider or GitHub credentials
  and no host directories.
- It contains no Node/npm plugin dependencies from the host; worker processes
  use only the image's Node runtime and the self-contained bundle file.
- Container cgroup limits are the hard resource boundary. The supervisor caps
  active workers at 8 across the instance and queues excess calls up to their
  deadline. Defaults (512 MiB, 1 CPU, 256 PIDs) leave headroom for the
  supervisor plus 8 Node workers; spawn failures (`EAGAIN`, OOM, missing
  executable) fail the affected call `RUN_FAILED`. Each worker's Node heap cap
  is derived from the shared sidecar budget as
  `min(64, max(16, floor(memoryMb * 0.75 / 8)))` MiB (48 MiB at defaults) so a
  single worker cannot claim the whole cgroup accidentally. The cgroup remains
  the hard limit: an OOM kill terminating a worker fails that call; an OOM kill
  of the supervisor or container is treated as sidecar loss (all active calls
  fail `RUN_FAILED`, broker unavailable until `Foundry.close()`, no restart).
  The supervisor does not restart dead workers.

### 6.3 IPC and mutual authentication

The host owns both sockets, created and listening before the sidecar starts:

- `broker/control.sock` — sidecar supervisor connects to the host. After
  connect, both sides perform a mutual challenge-response using the
  `FOUNDRY/1` HMAC construction and the per-instance sidecar token: the host
  challenges first and verifies the sidecar's proof, then the sidecar challenges
  and verifies the host's proof. The host checks socket type/path before
  accepting. Exactly one active control connection is accepted per broker
  runtime; any additional connection is rejected even with a valid token.
- `broker/egress.sock` — host listens; sidecar workers connect per HTTP(S)
  request and present the per-call egress token (not the sidecar token).
- The socket directory is mounted read-only into the sidecar; workers cannot
  unlink, replace or create files in it. Sidecar code can read the mounted
  manifest/modules/token file because it shares the container filesystem; this
  is an explicitly documented same-container trust residual. A worker cannot
  open a second control channel while the supervisor holds the single accepted
  connection. On control-channel loss (supervisor crash, protocol error, host
  cancel timeout), the host immediately kills/removes the sidecar container,
  fails active calls `RUN_FAILED`, marks the broker unavailable and does not
  accept reconnect or auto-restart.
- Frames are newline-delimited JSON with direction-specific bounds. Control
  call frames allow six times `MAX_BROKER_INPUT_BYTES` plus 192 KiB (worst-case
  JSON escaping of the hard input bound plus the 64 KiB credential budget,
  metadata and overhead); result frames allow six times
  `MAX_BROKER_OUTPUT_BYTES` plus 64 KiB (up to 24 MiB + 64 KiB at the hard
  maximum); progress/error frames are capped at 64 KiB on the wire. The same
  direction-specific bounds apply **to the agent-facing `broker.sock` protocol
  and its agent-side client**, replacing the old single 1 MiB + 64 KiB decoder
  limit so valid near-4 MiB tool results can cross both channels. Malformed or
  oversized **core protocol** frames fail closed.
- Handler-authored progress and error strings are untrusted plugin output and
  must not tear down the shared control connection or unrelated calls. The
  supervisor/host frontend clip `progress(status)` to 4 KiB UTF-8 (drop or mark
  truncated; progress is best-effort) and clip a handler-thrown error message to
  8 KiB UTF-8 before building an error frame. Result content is checked against
  the call's `maxOutputBytes` before framing; an oversized result fails **that
  call** `RUN_FAILED` without emitting an oversized frame. Only malformed or
  oversized frames from a core/protocol bug close the broker channel.
- Broker-only IPC socket path lengths are included in safe-root selection, so a
  too-long path chooses another root or fails `INVALID_DESCRIPTOR`.

### 6.4 Boot and lifecycle

When brokered tools are configured in sidecar mode:

1. Resolve sidecar tool descriptors, module bytes/hashes, JSON options and
   credentials on the host before starting containers. Initial credential
   resolution uses the dedicated in-memory sidecar store (§8), not the proxy
   credential file path.
2. Create the broker-only IPC directory and write the manifest, copied module
   bundles, sidecar token and hash metadata before starting any container.
3. Start the sidecar container, wait for its supervisor to connect to
   `control.sock` and complete mutual authentication.
4. Ask the supervisor to validate every unique `(module, export)` pair by
   importing the bundle in a short-lived networkless validation worker with a
   bounded timeout; reject import/syntax errors, missing exports or exports
   that are not functions with `RUNTIME_BOOT_FAILED`. Return values are
   validated on actual calls (`RUN_FAILED` if invalid). Validation has no
   credentials and runs under the sidecar's resource/network limits.
5. Start the egress relay listener and register policy middleware for each
   tool; these paths exist before workers can connect.
6. For an agent run, start the agent as today and include the broker frontend
   socket/token in the executor sockets directory. A workflow-only tool call
   skips proxy/agent start and uses the broker runtime directly. When no
   brokered tools are configured, no sidecar runtime, container, token or relay
   is created.

On `Foundry.close()`: close the agent frontend, sidecar control connection,
egress relay, in-memory credential refresh timers, kill/remove the sidecar
container, remove broker-only IPC directories and remove executor IPC/network as
today. A terminal broker failure still cleans up on `Foundry.close()` and does
not start a replacement sidecar.
Reaper support includes the broker container and broker-only IPC directory
owner markers.

### 6.5 Worker process per call and hard cancellation

- The supervisor receives `{ id, tool, input, credentials, egressToken,
  deadlineMs }` from the host after host-side input/allowlist validation; the
  manifest supplies bundle path/export/options. Credentials and tokens are
  never written to disk or environment.
- It spawns a fresh Node child process in its own process group with a cleared
  environment and an IPC channel, bounded by the container limits and a Node
  heap cap derived from `memoryMb` (container cgroup remains the hard limit).
  Only the current tool's options/credentials and call egress token are sent
  over IPC; the worker context freezes the credentials map.
- Worker startup imports the bundle, resolves the export and invokes it with
  `BrokeredToolSidecarContext`. Progress frames flow worker → supervisor → host
  frontend; result/error frames are validated by the host, preserving v1 shape,
  content/output bounds and non-truncation semantics.
- The host frontend starts the call deadline when it receives the call. On
  deadline, cancel, abort, budget stop or channel loss it sends `cancel` to the
  supervisor. The supervisor sends SIGTERM to the worker's process group, waits
  a bounded grace period (500 ms by default) and sends SIGKILL; the egress relay
  aborts any upstream request for that call.
- **Host backstop:** the host awaits supervisor cancellation/termination
  acknowledgement with a bounded grace (1 s). If the supervisor does not
  confirm, or the control channel is lost/hung, the host kills/removes the
  sidecar container through the container runner, fails all active calls
  `RUN_FAILED`, marks the broker unavailable and does not restart it. The
  supervisor also exits if its control channel closes; container removal kills
  all descendant processes. This covers hung supervisors, workers that escape
  their process group and handler code that ignores `signal` (closes FUP-24).
- A sidecar crash or lost control socket fails every active call as
  `RUN_FAILED`, marks the broker unavailable and prevents further brokered
  calls until `Foundry.close()` (including workflow-only runs with no executor
  container); no automatic restart in F19.

## 7. Egress Enforcement

The egress relay is core code in the host process listening on
`broker/egress.sock`. It is the only path from the sidecar to the network.

- **Token lifecycle:** the host frontend generates a unique random egress token
  per call and registers it with the relay before forwarding the call, bound to
  `callID`, `runID`, tool name, effective `egress`, `maxEgressBytes` and the
  call deadline. The same token may be used for **multiple HTTP requests during
  that active call** (pagination, multi-step handlers); it remains valid until
  the call completes, fails, is cancelled or times out. Duplicate token
  registrations are rejected; requests after the call ends are refused even if
  the worker process is still alive briefly. Tokens are never persisted or
  sent to the agent.
- **Wire format:** `context.fetch` in a worker opens a Unix-socket connection
  per request and sends an HTTP/1.1 request in absolute-form (`METHOD
  https://origin/path HTTP/1.1`) with the egress token in a reserved header.
  The relay ignores any worker-supplied `Host` for policy and rewrites the
  upstream `Host` from the validated absolute URL. For HTTPS it establishes
  TLS to the validated target with certificate validation; for `http:` it
  connects only when the tool explicitly declared an `http://` origin. Body
  streaming is supported with bounded buffering/backpressure; hop-by-hop
  headers, the token header and connection-level headers are stripped.
- **Request validation:** before connecting, each request is validated:
  - scheme is `http:` or `https:`;
  - userinfo, fragments and non-authority forms are rejected;
  - target origin (scheme, lowercase host, effective port) exactly equals an
    origin in the call's effective `egress.hosts` (bare host entries normalize
    to `https://host:443`; plaintext requires an explicit `http://` entry, so
    there is no scheme-downgrade path);
  - method is uppercase and in the effective methods list; `CONNECT`, `TRACE`,
    `PRI`, upgrades and proxying are refused;
  - for hostname origins, all resolved addresses are checked to reject
    loopback, private, link-local, multicast and reserved addresses (matching
    the first-party SSRF guard); an explicitly configured IP-literal origin is
    allowed as operator configuration. The relay then **pins one validated
    address** for the connection (TLS SNI/Host keep the origin hostname), with
    no second DNS resolution between validation and connect, preventing
    rebinding TOCTOU. A new request re-resolves and re-validates.
- **Bounds:** request body bytes plus response body bytes across all requests in
  a call are counted against `maxEgressBytes`; request/response headers have
  fixed caps. Crossing the cap aborts the upstream request. The relay does not
  follow redirects: 3xx is returned to the handler and any follow-up request is
  validated afresh (and must match the declared origins/methods).
- **Authoritative failures:** policy denial, invalid/expired token, SSRF
  refusal, malformed target or `maxEgressBytes`/header bound violation notifies
  the host frontend through its in-memory call registry, invalidates the token,
  aborts upstream requests and kills the worker. The call fails closed
  `RUN_FAILED` even if the handler catches a `fetch` rejection or would return
  a result. No upstream connection is attempted for a denied request.
- The call deadline, cancel, `Foundry.close()` and sidecar control-channel loss
  abort in-flight upstream requests and release sockets. Bytes are accumulated
  per call/run for usage/telemetry (§9); no transfer is silently truncated.

## 8. Credentials and Secrets

- Sidecar tool credentials use a dedicated host in-memory
  `SidecarCredentialStore`; they do **not** use the proxy's disk-writing
  `resolveCredentialValues`/`startCredentialRefresh` path or
  `secrets/credentials.json`. It resolves static strings and `getToken`
  sources with the existing half-life/serialized refresh policy, keeps values
  only in memory, clears timers on close and maps initial resolution failure to
  `RUNTIME_BOOT_FAILED` naming the tool/credential key but never values. A
  later refresh failure removes that credential and fails future calls
  `RUN_FAILED` without restarting the sidecar.
- Credentials are sent from the host frontend to the sidecar supervisor inside
  the per-call control frame over the mutually authenticated socket, held only
  in supervisor memory for that call and passed only to the worker executing
  that call through its IPC channel. The sidecar and worker environment, argv,
  filesystem, manifest and logs never receive credential values.
- Each worker receives only `credentials` declared on its tool; another tool's
  keys are not present in its context. `options` are non-secret JSON (manifest
  is readable in the sidecar); validation/documentation distinguish options
  from `credentials`.
- Core-generated diagnostics, events, progress frames, errors, `RunUsage` and
  logs never include credential values or tokens. Handler-authored progress,
  error messages and result content are untrusted plugin output; a trusted
  plugin bundle can still echo its own inputs/credentials, so plugin code must
  not log secrets. This is a trust boundary, not a promise to redact arbitrary
  handler output.

## 9. Accounting, Errors and Compatibility

### Error mapping

| Condition | Outcome |
|---|---|
| Invalid descriptor, missing/invalid bundle/export, invalid options/credentials, invalid `runtime.broker` | `INVALID_DESCRIPTOR`/`CONFIG_INVALID` before boot |
| Sidecar image/role, manifest, token, socket, mutual auth or bundle validation failure | `RUNTIME_BOOT_FAILED` before agent starts; workflow tool step surfaces bounded `RUN_FAILED` |
| Undeclared tool, inactive run, malformed frame, input/output bound | `RUN_FAILED`; same semantics/messages as v1 broker |
| Egress host/method/scheme/port violation, malformed target, SSRF refusal | Call fails closed `RUN_FAILED` authoritatively; no upstream connection; worker killed |
| `maxEgressBytes` exceeded | Call fails closed `RUN_FAILED`; upstream aborted; worker killed |
| Call timeout, cancel, abort, budget stop, channel loss | Abort signal + process-group SIGTERM/SIGKILL + host container fallback; existing abort/`RUN_FAILED` behavior |
| Supervisor hung/escaped worker/sidecar crash | Host kills/removes sidecar container after bounded grace; active calls `RUN_FAILED`; broker unavailable; close cleans resources |
| Handler throw/invalid result | `RUN_FAILED`; worker killed; no partial result |

### Usage and observability

- `tool.started`, `tool.completed` and `tool.failed` events keep their current
  shapes; `RunUsage.tools` remains call counts.
- Add an optional additive `RunUsage.brokerEgressBytes?: number` field,
  aggregated per run and workflow usage like other usage fields (including
  workflow-only tool steps) and serialized by `usageToJson`. Budgets do not gain
  a byte dimension in F19; `maxEgressBytes` is already a hard per-call bound.
- Existing `progress` frames remain best-effort and bounded by the frame limit;
  core adds no credentials/tokens. Executor boot events include the `"broker"`
  step as today. Sidecar stderr is not copied into events; core surfaces
  structured errors only.

### Migration and compatibility

- Isolated mode defaults to `runtime.broker.mode: "sidecar"` after F19. A
  plugin with only `execute` fails clearly with `INVALID_DESCRIPTOR` in sidecar
  mode, naming the tool and explaining `runtime.broker.mode: "host"` or a
  `sidecar` descriptor. Existing `apiVersion: 1` execute-only plugins remain
  valid descriptors and work when the caller opts into host mode; the default
  behavior change is documented as breaking for pre-1.0 releases, with
  coordinated first-party plugin sidecar releases and an upgrade note.
- `runtime.broker.mode: "host"` retains v1 host execution and its documented
  residual risks for a compatibility window; it is rejected outside isolated
  mode. It is removed before 1.0 after first-party plugins ship sidecar bundles
  (FUP-27).
- First-party plugins adapt by shipping a bundled sidecar module and replacing
  host-only callback options with serializable options or sidecar-local logic;
  `http_get` and `github_api` are companion migrations in `foundry-plugins`.
  Host-side policy/audit callbacks are not available to sidecar handlers; this
  avoids hiding an arbitrary host-egress path inside a callback bridge. If
  serializable options cannot express a required hook, design a narrowly typed
  declarative hook separately (FUP-28).
- `apiVersion` remains `1`: the descriptor shape is additive, while the
  default-mode change and release notes are explicit. `runtime.broker` is
  rejected in embedded/client modes, mirrored by `loadFoundryConfig`.
- `isolated/Dockerfile` and `mise run build-isolated` include the broker role
  entrypoint and worker helper; custom images must include them.

## 10. Threat Model Update (T18)

Protected by this design:

- The agent remains `--network none`, sees only the agent-facing broker
  frontend socket and never sees the sidecar control/egress sockets, sidecar
  token, module bundles, options or real credentials.
- Handler code runs in a separate container with no host filesystem/workspace,
  no network, no writable host bind mounts, dropped capabilities,
  `no-new-privileges`, read-only root plus bounded `/tmp` tmpfs and bounded
  memory/CPU/PIDs.
- All handler HTTP(S) traffic is validated against its declared exact origins
  and methods, with per-call tokens, scheme pinning (no HTTP downgrade), SSRF
  checks with pinned DNS resolution, bounded bodies and no redirect following.
- Mutual host↔sidecar authentication plus a host-owned read-only socket mount
  and single accepted supervisor connection prevent workers from replacing
  sockets or hijacking control; protocol loss kills the sidecar container.
- Call deadlines, cancellation and channel loss terminate worker process groups
  and have a host container-kill backstop, closing the signal-ignoring-handler
  gap (FUP-24).
- Credentials stay in a host in-memory store and per-call memory; sidecar
  manifests/modules contain no secrets, and only the declaring tool's worker
  receives its own credential map.

Residual risks to document:

- The container daemon, configured image and plugin bundles are trusted code; a
  malicious bundle can read files mounted into its sidecar (non-secret manifest,
  modules and sidecar token) and attack the sidecar supervisor/sockets within
  the same container, but cannot reach host files/network or another tool's
  credentials through normal isolation. Plugin code is trusted; sidecar
  isolation limits runtime blast radius, not malicious plugins/infrastructure.
- Workers share the sidecar container with the supervisor; credential
  separation is per-worker context, not a hard multi-tenant boundary against a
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

FUP-24 closes when the sidecar implementation lands; no new follow-up should be
created for signal-ignoring handlers. The old `docs/guide/plugins.md` and
`docs/guide/runtime.md` statements that `egress` is declaration-only must be
updated in the same implementation PR.

## 11. Test Plan

- **Contract/config unit tests:** sidecar descriptor validation (module file,
  export, JSON options size/depth, credentials syntax, max egress bounds exact
  reject), egress origin/method validation and defaults, absent-egress
  deny-all, `execute`/`sidecar` selection per mode, `runtime.broker`
  defaults/bounds and rejection in embedded/client, `loadFoundryConfig` mirror,
  host-mode compatibility, no sidecar/token when no tools configured.
- **Sidecar protocol/supervisor tests (fake runner/in-process fakes):** mutual
  handshake, single accepted control connection/rejected second connection,
  malformed/oversized core frames including near-4 MiB results over both the
  sidecar and agent-facing broker channels, per-call worker spawn,
  progress/result/error forwarding with oversized handler progress/error
  clipping (connection and concurrent calls remain healthy), input/output
  bounds, timeout/cancel kills a handler that ignores `signal` and its spawned
  descendant process group, host kill-container fallback when supervisor hangs,
  worker cap/queue timeout and spawn failure (`EAGAIN`/worker OOM), container
  OOM/supervisor-loss fail-closed behavior, broker runtime failure caching and
  cleanup. Workflow-only sidecar startup and failure caching are covered.
- **Egress relay tests:** exact origin (scheme/host/port) and method allow,
  deny HTTP downgrade for bare host, deny host/method/port, credentials in URL,
  redirect non-following, upgrade/CONNECT refusal, SSRF refusal, DNS rebinding
  TOCTOU pinned-address verification, token reuse across multiple requests in
  one call and rejection after completion/invalid token, duplicate registration,
  authoritative failure even when handler catches fetch errors, request/response
  byte cap across multiple requests, no upstream connection on denial, abort
  in-flight upstream on cancel/timeout/close. TLS tests use a local test CA/TLS
  fixture to verify certificate and hostname/SNI validation success, reject a
  mismatched/untrusted certificate before any request body is sent, and assert
  worker-supplied `Host` headers are ignored and rewritten from the validated
  absolute URL (including HTTPS virtual-host selection).
- **Executor/runtime tests:** broker-only lazy IPC dir/container start for both
  agent and workflow-only tool steps; workflow tool steps work without running
  agent/proxy and reject `workflow: false`; sidecar control/egress socket files
  created before container start and mounted read-only; broker container run
  args include `--network none`, read-only root, memory/CPU/PIDs limits, no
  writable host mount, no host env/workspace/provider secrets, only expected
  read-only mounts; boot order/`RUNTIME_BOOT_FAILED` on missing image
  role/module/export/import failure (return values fail on call); cleanup,
  `removeIsolatedResources` and reaper include broker container/IPC dir; no
  sidecar when inactive; host mode keeps existing behavior.
- **Credential tests:** static and refreshing sources via the in-memory sidecar
  store (never touching proxy credentials file), initial/refresh failure
  behavior, per-tool credential map isolation in worker context, values absent
  from manifest/argv/env/errors/events/sidecar files/core logs; handler-authored
  output trust boundary documented; secret in options guidance.
- **Workflow tests:** sidecar tool steps call the broker runtime with synthetic
  context, bounds/timeouts/cancellation, failures, and `brokerEgressBytes`
  serialization/aggregation with agent runs; host mode keeps old behavior.
- **Gated isolated integration:** Linux with Docker/Podman and built image:
  sidecar handler succeeds against a test HTTP endpoint with allowed home/method
  (explicit IP-literal `http://` origin); undeclared tool denied; disallowed
  host/method/port and HTTP downgrade/redirect target refused with no hit;
  handler attempting direct native network fails; agent container stays
  `--network none`; sidecar is `--network none` with resource/read-only mount
  assertions; handler ignoring signal and spawning a child is killed at timeout;
  hung supervisor host fallback kills container; sidecar crash fails calls
  closed; workflow-only tool step starts sidecar lazily; container/IPC/network
  cleanup removes all resources.
- **Docs:** update `docs/guide/plugins.md`, `docs/guide/runtime.md`,
  `docs/security/threat-model.md` (T18), `docs/isolated-executor-followups.md`
  (close FUP-24, retain FUP-27/FUP-28 until done), `docs/roadmap.md` (F19 Done
  on implementation), `SECURITY.md`, README API docs and changelog release
  notes.

## 12. Deferred Items and Open Decisions

- **Issue split:** keep #128 open as the F19 sidecar umbrella or close it for
  the shipped v1 criteria and open an F19 implementation issue. Recommended:
  close #128 once maintainers confirm its original checklist, and open/rename
  an F19 issue referencing this spec.
- **Host-mode removal** (`FUP-27` in `docs/isolated-executor-followups.md`):
  remove the explicit `runtime.broker.mode: "host"` compatibility mode after
  first-party plugins publish sidecar bundles and the migration window closes
  before 1.0.
- **Declarative policy hooks** (`FUP-28` in
  `docs/isolated-executor-followups.md`): if serializable options cannot
  express a required policy/audit hook, design a narrowly typed declarative
  hook in a follow-up spec; do not add a generic host-callback bridge to
  sidecar handlers.
- **Default-mode release:** F19 defaults isolated mode to sidecar; because this
  changes behavior for execute-only plugins this is a breaking pre-1.0 release
  with coordinated first-party plugin sidecar releases and an upgrade note
  (`runtime.broker.mode: "host"` is the explicit compatibility escape hatch).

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
core-owned relay. The host and agent contracts remain explicit and fail closed.

The original #128 acceptance criteria are fulfilled by the v1 mechanism. Before
implementing this spec, either re-scope #128 to F19 or close it and open a
focused F19 issue, recording the split so the shipped work stays traceable.

## 2. Goals

- Run every brokered-tool handler in `runtime.mode: "isolated"` inside a
  broker sidecar container by default, with no host filesystem, workspace,
  provider credentials or direct network.
- Enforce every declared `egress` `{ hosts, methods }` policy on the handler's
  HTTP(S) traffic, regardless of which HTTP library the handler uses.
- Bound handler execution with container memory, CPU and PID limits, per-call
  wall-clock deadlines, hard worker termination and bounded request/response
  bytes.
- Deliver credentials only to the sidecar worker executing the call that
  declared them; never to the agent container, sidecar files, argv or logs.
- Preserve existing agent-facing brokered-tool behavior: manifest, tool names,
  schemas, progress, `tool.*` events, workflow tool steps, bounds, usage and
  cancellation semantics.
- Keep F19 fully gated in tests: unit tests plus a Linux gated integration test
  that verifies success, undeclared-tool denial, egress denial, resource
  flags, network isolation, hard cancellation and cleanup.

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
- Per-tool sidecar containers. One sidecar per executor instance is enough for
  network, filesystem and resource isolation; the worker process per call
  isolates execution, with credential scope per tool.

## 4. Approaches Considered

1. **Networkless sidecar plus core egress relay and worker-per-call (chosen).**
   The sidecar container has `--network none`; every outbound request is a
   request to a host-side core relay over a Unix socket, authorised by a
   per-call token and the tool's `egress`. A supervisor process in the sidecar
   spawns a fresh child process per call and kills it on timeout, cancel,
   policy violation or channel loss. Resource limits come from container
   cgroups and process isolation. This enforces method-level policy, gives hard
   cancellation and keeps the sidecar unable to reach the network directly.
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
frame patterns in Foundry, keeps one sidecar per executor, and makes the host
relay the only network-capable core component involved in brokered calls.

## 5. Contract Changes

The plugin contract stays `apiVersion: 1`; additions are optional descriptor
fields and mode selection. Existing host handlers remain valid input but in
isolated mode they run only when the caller explicitly selects host mode.

```ts
export interface SidecarBrokeredTool {
  /**
   * Absolute host path to a self-contained ESM bundle for this tool.
   * Bundles may import only Node built-ins; external/relative imports fail.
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
  egress?: { hosts: string[]; methods?: string[] };
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  /** Default 1 MiB, hard maximum 16 MiB; applies to sidecar calls. */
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
  4 MiB. The host reads its bytes once, hashes them with SHA-256, and copies
  them to the executor IPC directory. Symlinked or workspace-contained module
  paths are allowed only when the final copied bytes are inspected; the runtime
  never executes the host path directly. `export` is a JavaScript identifier
  or `"default"`.
- `options` is JSON-serializable, depth/size bounded (64 KiB) and cannot contain
  functions. Plugin factories must put secret values in `credentials`, not
  `options`; the manifest is visible to the sidecar container and is not a
  secret store.
- `sidecar.credentials` keys match `^[A-Z][A-Z0-9_]*$` (at most 16 per tool).
  Values are non-empty static strings or the existing `CredentialSource`
  object. Empty static values are rejected.
- `egress.hosts` in sidecar mode are exact lowercase host or `host:port`
  authorities: no scheme, path, userinfo, wildcard or whitespace. A host without
  a port matches default ports 80/443 for the scheme; an explicit port matches
  only that port. `methods` defaults to `["GET", "HEAD"]`; entries are uppercase
  HTTP tokens other than `CONNECT`, `TRACE` and `PRI`.
- `maxEgressBytes` defaults to 1 MiB and is clamped to a hard maximum of 16 MiB;
  values outside 1..16 MiB are rejected. Legacy host-mode tools do not enforce
  it (documented host-mode residual).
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
    /** Default 256; allowed 64..2048. */
    memoryMb?: number,
    /** Default 1; allowed 0.25..4. */
    cpus?: number,
    /** Default 64; allowed 8..512. */
    pidsLimit?: number,
  },
}
```

`runtime.broker` is ignored in embedded/client modes. In isolated mode its
defaults are bounded by the validator; invalid values fail `CONFIG_INVALID`.
`mode: "host"` preserves v1 arbitrary host handlers behind an explicit opt-in
with the v1 threat-model warning, and is scheduled for removal before 1.0 once
first-party plugins ship sidecar bundles.

## 6. Architecture

```
 host process
 ├─ host broker frontend (broker.sock, agent-facing)
 │    ├─ session/tool/capability checks, bounds, deadline, per-run limiter
 │    ├─ credential resolution/refresh, per-call egress token issuance
 │    └─ sidecar client (sidecar.sock, HMAC)
 ├─ broker egress relay (broker/egress.sock)
 │    ├─ per-call token → tool egress policy + byte budget
 │    └─ outbound HTTP(S) to declared hosts/methods only
 ├─ workspace checkout (unchanged, read-only mount for agent)
 └─ sidecar container: foundry-<id>-broker
      ├─ supervisor (trusted image code; no plugin logic)
      │    ├─ reads manifest + module bundles read-only
      │    ├─ one worker child process per call
      │    └─ kills worker on cancel/timeout/channel loss
      └─ worker process: plugin bundle, context.fetch → egress relay

 agent container: --network none, mounts sockets/ (not broker/)
 └─ broker client plugin → /run/foundry/broker.sock (host frontend)
```

The agent never talks to the sidecar or egress relay directly and cannot see
their sockets, manifest, modules and tokens. `broker/` is a separate directory
in the existing executor IPC dir, mounted only into the sidecar (mode 0700).

### 6.1 Sidecar container

- Name `foundry-<instance>-broker`, same instance/owner labels as the agent and
  proxy containers; included in `removeIsolatedResources`, `close()` and orphan
  reaping.
- Uses the resolved isolated image by default with `FOUNDRY_ROLE=broker` and
  the image's sidecar entrypoint added in the same image build. Custom images
  must provide the role or startup fails `RUNTIME_BOOT_FAILED`; no separate
  image is introduced.
- Flags: `--network none`, `--read-only`, `--user <uid>:<gid>`, `--cap-drop
  ALL`, `--security-opt no-new-privileges`, `--memory`, `--memory-swap` equal
  to memory, `--cpus`, `--pids-limit`, tmpfs `/tmp` (64 MiB, noexec/nosuid),
  minimal tmpfs HOME, no host environment.
- Mounts: writable `broker/` socket directory at `/run/foundry-broker`;
  read-only module bundle directory at `/opt/foundry/broker/modules`;
  read-only manifest at `/opt/foundry/broker/manifest.json`; read-only
  `broker-sidecar-token` at `/opt/foundry/broker-sidecar-token`. It mounts no
  workspace, no agent/proxy/control sockets, no provider or GitHub credentials,
  and no host directories.
- Contains no Node/npm plugin dependencies from the host; worker processes use
  only the image's Node runtime and the self-contained bundle file.

### 6.2 IPC and authentication

The frontend keeps the existing agent-facing `broker.sock` protocol and token.
A second authentication pair isolates host↔sidecar transport:

- `broker-sidecar-token` is generated per instance and known only to the host
  and sidecar container (not mounted into the agent).
- The sidecar listens on `/run/foundry-broker/sidecar.sock`; the host connects
  with a `FOUNDRY/1` HMAC challenge-response handshake using the sidecar token
  plus socket-type/path checks, mirroring existing Unix-socket peers.
- Frames are newline-delimited JSON, bounded to 1 MiB + 64 KiB, with the same
  malformed-frame fail-closed handling as the current broker. The host is
  authoritative for active runs, tool allowlists, capabilities and bounds.
- `broker/` socket path lengths are included in the IPC directory selection
  bound, so a too-long path chooses another root or fails `CONFIG_INVALID`.

### 6.3 Boot and lifecycle

When brokered tools are configured in sidecar mode:

1. Resolve all sidecar tool descriptors, bundles, options and credentials on
   the host before starting containers.
2. Start `proxy` as today; the sidecar has no dependency on the proxy network.
3. At the `"broker"` boot step start the sidecar container, write the manifest
   and token files, wait for `sidecar.sock`, and complete the handshake.
4. Ask the sidecar supervisor to validate every unique `(module, export)` pair
   by importing the bundle in a short-lived networkless validation worker with
   a bounded timeout; reject missing exports, syntax errors or invalid return
   types with `RUNTIME_BOOT_FAILED` before the agent container starts.
5. The host starts the egress relay listener and registers each tool's egress
   policy/token middleware before the agent starts.
6. Start the agent as today; agent readiness is unchanged.

When no brokered tools are configured, no sidecar container, sidecar token,
manifest, modules or egress relay are created. With `runtime.broker.mode:
"host"` the existing host broker frontend starts directly, preserving v1.

On `close()`: close host frontend and egress relay, terminate and remove the
sidecar container, remove all IPC files, and remove the per-instance network as
today. Reaper support includes the broker container.

### 6.4 Worker process per call

The sidecar supervisor handles one call at a time per worker:

- It receives `{ id, tool, input, credentials, egressToken, options? }` from
  the host frontend after host-side input size and allowlist validation. The
  manifest supplies the bundle path, export and options; credentials/token are
  never written to disk or environment.
- It spawns a fresh Node child process with a cleared environment and IPC
  channel, bounded by the container limits, a Node heap cap (`--max-old-space-size`
  derived from the container memory limit) and a hard worker cap (32 across the
  instance; excess calls wait until their deadline then fail).
- Worker startup imports the bundle, resolves the named export and invokes it
  with the input and `BrokeredToolSidecarContext`. The supervisor passes only
  the current tool's options/credentials and the current call's egress token.
- Progress messages go worker → supervisor → host frontend as existing
  `progress` frames. Result/error frames are validated by the host; output
  size and shape rules remain exactly as v1.
- The host frontend starts the call deadline when it receives the agent call.
  On deadline, cancel, abort, budget stop or channel loss it sends `cancel` to
  the sidecar; the supervisor sends an abort signal to the worker and **kills
  the worker process** if it does not exit, then frees the slot. The egress
  relay aborts any upstream request for that call.
- A sidecar crash or lost control socket fails every active call as
  `RUN_FAILED`, marks the broker unavailable and prevents further brokered
  calls until executor close; no automatic restart in F19.

## 7. Egress Enforcement

The egress relay is core code in the host process, listening on
`broker/egress.sock`. It is the only way a sidecar worker can perform network
I/O.

- The host frontend creates a random per-call egress token and registers it
  with the relay before forwarding the call, bound to `callID`, `runID`, tool
  name, declared `egress`, `maxEgressBytes` and the call deadline. It removes
  the token when the call ends, is cancelled, times out or the connection
  closes. Tokens are never persisted or sent to the agent.
- `context.fetch` in the worker uses an HTTP/1.1 client over the Unix socket,
  carrying the token in a reserved header. The relay rejects missing/invalid,
  expired, cancelled or duplicate tokens. A handler that bypasses
  `context.fetch` and speaks directly to the socket still needs the token and
  is subject to the exact same request validation; native TCP/DNS is
  unavailable (`--network none`).
- Each request is validated before any socket/connection to the target:
  - scheme is `http:` or `https:`;
  - userinfo, fragments and unknown authority forms are rejected;
  - authority matches an exact `host`/`host:port` entry in the call's effective
    `egress.hosts`, and the method is in the effective methods list;
  - default ports only unless the configured authority names a port; `CONNECT`,
    upgrades and proxying are refused;
  - for hostname targets, resolved addresses must not be loopback, private,
    link-local, multicast or reserved (matching the existing first-party
    SSRF guard); an explicit IP-literal authority is allowed as configured;
  - headers are bounded and hop-by-hop headers, the token header and
    connection-level headers are stripped; request bodies are bounded.
- The relay never follows redirects. A 3xx response is returned to the handler;
  a follow-up request is a new validated request against the policy.
- Request body bytes plus response body bytes are counted against
  `maxEgressBytes`. Crossing the cap aborts the upstream request, fails the
  call closed as `RUN_FAILED`, invalidates the token and kills the worker.
- The call deadline, cancel frame and executor close abort in-flight upstream
  requests and release sockets. Bytes are accumulated per call/run for
  telemetry/usage (§9); no transfer is silently truncated.
- Multiple calls/tools in one sidecar each get independent tokens; a worker can
  only exercise its current call's policy. The relay rejects requests after the
  call has completed, even if the worker stays alive briefly.

## 8. Credentials and Secrets

- Host resolves sidecar tool credentials using existing `CredentialSource`
  resolution: static keys or `getToken` callbacks; refreshing sources use the
  existing half-life/serialized refresh policy. Initial resolution failure is
  `RUNTIME_BOOT_FAILED` naming the tool/credential key but never values; a
  later refresh failure removes that credential and fails future calls
  `RUN_FAILED` without restarting the sidecar.
- Credentials are sent from host to sidecar per call over the authenticated
  socket, kept only in the supervisor's memory for the call, and passed to the
  worker that executes that call through its IPC channel. The sidecar and
  worker environment, argv, filesystem and logs never receive them.
- The worker receives only `credentials` declared on its tool; another tool's
  keys are not present in the worker context. Sidecar `options` are non-secret
  JSON visible in the read-only manifest; docs and validation distinguish
  `options` from `credentials`.
- Values and tokens are never included in errors, progress messages, events,
  `RunUsage` or logs. The plugin bundle itself is trusted to not log its own
  credentials, as with v1 host handlers and provider `getToken` sources.

## 9. Accounting, Errors and Compatibility

### Error mapping

| Condition | Outcome |
|---|---|
| Invalid descriptor, missing bundle/export, invalid options/credentials | `INVALID_DESCRIPTOR` before boot |
| Sidecar image/role, manifest, token, socket or bundle validation failure | `RUNTIME_BOOT_FAILED` before agent starts |
| Undeclared tool, inactive run, malformed frame, input/output bound | `RUN_FAILED`; same semantics/messages as v1 broker |
| Egress host/method/port violation, malformed target, SSRF refusal | Call fails closed `RUN_FAILED`; no upstream connection; worker killed |
| `maxEgressBytes` exceeded | Call fails closed `RUN_FAILED`; upstream aborted; worker killed |
| Call timeout, cancel, abort, budget stop, channel loss | Abort signal + hard worker kill; `RUN_FAILED`/existing abort behavior |
| Sidecar crash/control loss | Active calls `RUN_FAILED`; broker unavailable; close cleans resources |
| Handler throw/timeout/invalid result | `RUN_FAILED`; worker killed; no partial result |

### Usage and observability

- `tool.started`, `tool.completed` and `tool.failed` events keep their current
  shapes; `RunUsage.tools` remains call counts.
- Add an optional additive `RunUsage.brokerEgressBytes?: number` field,
  aggregated per run and workflow usage like other usage fields. It is reported
  in `usageToJson`; budgets do not gain a byte dimension in F19, because
  `maxEgressBytes` is already a hard per-call bound.
- Existing `progress` frames remain best-effort and bounded by the frame limit;
  no raw credential/token is included by core.
- Executor boot events include the `"broker"` step as today. Sidecar stderr is
  not copied into events; core surfaces structured errors only.

### Migration and compatibility

- New default in isolated mode is `runtime.broker.mode: "sidecar"`. A plugin
  with only `execute` fails clearly with `INVALID_DESCRIPTOR`, naming the tool
  and explaining `runtime.broker.mode: "host"` or a `sidecar` descriptor.
- `runtime.broker.mode: "host"` retains v1 host execution and its documented
  residual risks for a compatibility window; it is rejected outside isolated
  mode. It is removed before 1.0 after first-party plugins ship sidecar
  bundles.
- First-party plugins adapt by shipping a bundled sidecar module and replacing
  host-only callback options with serializable options or sidecar-local logic;
  `http_get` and `github_api` are companion migrations in `foundry-plugins`.
  Host-side policy/audit callbacks are not available to sidecar handlers; this
  avoids hiding an arbitrary host-egress path inside a callback bridge.
- `apiVersion` remains `1` because the contract change is additive and mode
  selection preserves validation for old descriptors; release notes flag the
  default-mode transition.
- `isolated/Dockerfile` and `mise run build-isolated` include the broker role
  entrypoint and worker helper; custom images must include them.

## 10. Threat Model Update (T18)

Protected by this design:

- The agent remains `--network none`, sees only the broker frontend socket, and
  never sees the sidecar socket, sidecar token, module bundles, options or real
  credentials.
- Handler code runs in a separate container with no host filesystem/workspace,
  no network, dropped capabilities, `no-new-privileges`, read-only root and
  bounded memory/CPU/PIDs.
- All handler HTTP(S) traffic is validated against its declared `egress` hosts
  and methods, with per-call tokens, SSRF checks for hostnames, bounded bodies
  and no redirect following.
- Call deadlines, cancellation and channel loss kill worker processes, closing
  the v1 handler-ignores-signal gap (FUP-24).
- Credentials are delivered per call in memory only to the declaring tool's
  worker; sidecar manifests/options contain no secrets.

Residual risks to document:

- The container daemon, configured image and plugin bundles are trusted code;
  a malicious image/bundle can still harm its own call or sidecar container,
  but cannot reach the host network, host files or another tool's credentials
  through normal process isolation. Workers share the sidecar container with
  the supervisor; credential separation is per worker/context, not a hard
  multi-tenant boundary against a compromised image/plugin.
- A handler can exfiltrate data it receives in tool input to a host it is
  explicitly allowed to contact; egress allowlists are capability grants.
  Response text remains untrusted prompt input.
- Egress policy is declarative exact-authority configuration; model input can
  influence paths but not the allowed host/method set. For hostname entries,
  public-address validation is performed per request; an explicit IP literal
  grants that literal host by operator choice.
- Sidecar resource limits are cgroup and process guardrails, not a protection
  against kernel/container-runtime vulnerabilities or a malicious plugin that
  crashes its own sidecar; crash fails calls closed and requires executor
  cleanup.

FUP-24 closes when the sidecar implementation lands; no new follow-up should be
created for signal-ignoring handlers. The old `docs/guide/plugins.md` and
`docs/guide/runtime.md` statements that `egress` is declaration-only must be
updated in the same PR.

## 11. Test Plan

- **Contract/config unit tests:** sidecar descriptor validation (module file,
  export, JSON options size/depth, credentials syntax, max egress bounds),
  egress authority/method validation and defaults, `execute`/`sidecar`
  selection per mode, `runtime.broker` defaults/bounds, host-mode compatibility,
  no sidecar/token when no tools are configured.
- **Sidecar protocol/supervisor tests (fake runner and in-process fakes):**
  handshake, malformed frames, per-call worker spawn, progress/result/error
  forwarding, input/output bounds, timeout/cancel kills a handler that ignores
  `signal`, worker cap, crash/channel-loss fail-closed and cleanup.
- **Egress relay tests:** exact host/port/method allow, deny host/method/port,
  credentials-in-URL/redirect/upgrade/SSRF refusal, token expiry/cancel and
  no reuse after completion, request/response byte cap, no upstream connection
  on denial, abort in-flight upstream on cancel/timeout/close.
- **Executor tests:** broker container run args include `--network none`,
  read-only root, memory/CPU/PIDs limits, no host env/workspace/provider
  secrets, only the expected read-only mounts; boot step ordering and
  `RUNTIME_BOOT_FAILED` on missing image role/module/export; cleanup and orphan
  reaper include broker container; no sidecar when inactive.
- **Credential tests:** static and refreshing sources, initial/refresh failure
  behavior, per-tool credential map isolation in worker context, values absent
  from manifest/argv/env/errors/events and sidecar files; secret options
  rejected/documented.
- **Workflow tests:** tool steps in sidecar mode call the sidecar backend with
  synthetic context, bounds/timeouts/cancellation and `brokerEgressBytes`
  aggregation; host mode keeps old behavior.
- **Gated isolated integration:** Linux with Docker/Podman and built image:
  sidecar handler succeeds against a test HTTP endpoint with allowed host and
  method; undeclared tool is denied; disallowed host/method/port and redirect
  target are refused with no hit; handler attempting network directly fails;
  agent container stays `--network none`; sidecar is `--network none` with
  resource/mount assertions; handler ignoring signal is killed at timeout;
  sidecar crash fails calls closed; container/IPC/network cleanup removes all
  resources.
- **Docs:** update `docs/guide/plugins.md`, `docs/guide/runtime.md`,
  `docs/security/threat-model.md` (T18), `docs/isolated-executor-followups.md`
  (close FUP-24), `docs/roadmap.md` (move F19 to Done on implementation),
  `SECURITY.md`, README API docs and changelog release notes.

## 12. Open Decisions

- **Issue split:** keep #128 open as the F19 sidecar umbrella or close it for
  the shipped v1 criteria and open an F19 implementation issue. Recommended:
  close #128 once maintainers confirm its original checklist, and open/rename
  an F19 issue referencing this spec.
- **Default-mode release:** flipping `runtime.broker.mode` to sidecar default
  requires coordinated first-party plugin releases. If those are not ready at
  the implementation PR, ship the sidecar as opt-in for one release and flip
  the default in the next minor release; the opt-in release must still reject
  unsupported host handlers when `mode: "sidecar"` is explicitly selected.
- **Host callbacks:** this draft intentionally excludes host callback bridges
  from sidecar handlers. If a first-party plugin cannot express its policy as
  serializable options, add a narrowly typed declarative policy hook in a
  follow-up spec rather than a generic host function bridge.

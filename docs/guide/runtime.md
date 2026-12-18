# Runtime

The runtime is the thin layer that connects your descriptors to
[OpenCode](https://opencode.ai/docs/). `createFoundry` builds a `Foundry` handle
from a `FoundryConfig` and boots an OpenCode host lazily on the first run.

> **Security:** embedded and client modes run with the host's filesystem,
> environment and credentials, and embedded agents default to allow-all
> permissions when none are set. Neither mode is a sandbox. Isolated mode adds a
> credential-free container, a model proxy and tool guards, and agents may use
> only the tools they declare. It still has documented boundaries. Read the
> [threat model](../security/threat-model.md) before running against a
> repository you do not control.

## Connection modes

`FoundryConfig.runtime` selects how the foundation talks to OpenCode:

```ts
type RuntimeOptions =
  | { mode: "embedded"; captureSandbox?: HostCaptureOptions }          // default
  | {
      mode: "client";
      baseURL: string;
      headers?: Record<string, string>;
      captureSandbox?: HostCaptureOptions;
    }
  | {
      mode: "isolated";
      image?: string;             // default: packaged GHCR digest, or foundry/isolated:dev in a source checkout
      pull?: boolean;             // pull the packaged default image when absent; default true
      ipcRoot?: string;           // root for the IPC directory on a shared volume (sibling DinD)
      containerCommand?: string;
      workspace?: string | { path: string; readOnly?: boolean };
      labels?: Record<string, string>;
      proxy?: {
        providerBaseURLs?: Record<string, string>;
        credentials?: Record<string, string>;
        logRequests?: boolean;      // default false; redacted stderr diagnostics
      };
      broker?: {
        mode?: "sidecar" | "host"; // default "sidecar"; "host" is v1 compatibility
        memoryMb?: number;         // default 512, 128..4096
        cpus?: number;             // default 1, 0.25..4
        pidsLimit?: number;        // default 256, 96..1024
      };
      pricing?: {
        onUnknownCost?: "warn" | "fail"; // default "warn"
      };
    };

interface HostCaptureOptions {
  containerCommand?: string;  // default "docker"
  image?: string;             // default "foundry/isolated:dev"
  timeoutMs?: number;         // default 15000
}
```

**Embedded (default).** The host runs in-process via `@opencode/sdk`. This is
the supported mode: the bridge plugin is installed, your agents/tools/model
policy are registered, and runs execute against the local host. Omit `runtime`
or pass `{ mode: "embedded" }`:

```ts
const foundry = await createFoundry({ modelPolicy, agents: [agent] });
```

Embedded hosts are created with OpenCode's file watcher disabled, including
the `fs.watch` surface. Project configuration, instructions and skills are
still read when the host boots, but local OpenCode plugin sources and files
are not reloaded live; changes require a new `createFoundry` rather than a
live reload. With no watcher handles installed, `close()` cannot leave them
keeping the Node process alive after an embedded run.

**Client.** Connect to an external OpenCode server via `@opencode/client` (an
optional peer dependency). Pass `{ mode: "client", baseURL, headers? }`; the
foundation adapts the client's session/event surface onto the runtime. In client
mode the bridge plugin is **not** installed locally — the remote server owns its
own agents and tools, so the agent id you run must exist there, and the local
descriptor's `tools` and `permissions` are ignored. The local model policy is
still used for `switchModel`. Embedded remains
the default. Install `@opencode/client` to use this mode; if it is missing or the
server cannot be reached, boot fails with a `FoundryError` code
`RUNTIME_BOOT_FAILED`.

**Isolated.** Run the agent and its OpenCode host in a credential-free container
with no network of its own. A sidecar proxy holds the provider API keys, and
repository OpenCode configuration, plugins, MCP servers and instruction files are
not loaded. Harness-run command gates execute inside the agent container, never
on the host. This is the mode to use for an untrusted repository; the
[isolated executor](#isolated-executor) section covers configuration, image
build, credentials, transport and the honest boundaries.

## Isolated executor

`runtime: { mode: "isolated" }` is a container-backed executor. It requires a
container runtime: Docker 20.10+ by default (for `host-gateway` support), or
another CLI named by `containerCommand`. One container set is created per
`Foundry` and starts lazily on the first run; concurrent runs share it.

### Daemon topologies

The host reaches the agent, control server and proxy through Unix sockets that
the containers create on a bind-mounted IPC directory. The daemon must see that
directory at the same path as the host, and the host must see the sockets.

| Topology | Status |
|---|---|
| Local Linux Docker/Podman daemon on the same filesystem | Supported |
| Same-container privileged DinD | Expected supported (shared filesystem) |
| Sibling DinD with a shared IPC volume at the same path | Supported with `runtime.ipcRoot` (see below) |
| Sibling DinD or remote `DOCKER_HOST` without a shared path | Not supported; container start fails |
| Docker Desktop / Podman VM | Not supported; readiness fails (FUP-22) |

The [topology probe](../../scripts/isolated-topology-spike.sh) and the manual
`Topology spike` workflow reproduce the boundary; the
[spike spec](../superpowers/specs/2026-12-12-isolated-transport-topologies.md)
records the evidence and the S8 exec-relay design. Host-side repository capture
in embedded/client mode uses a one-shot container over stdout and does work on
Docker Desktop.

### Shared-volume IPC root

A sibling DinD sidecar can use isolated mode when the host process and the
daemon share a volume at the same path. Set `runtime.ipcRoot` to a directory on
that volume:

```ts
runtime: { mode: "isolated", ipcRoot: "/shared/foundry-ipc" }
```

The directory must be absolute, exist, be writable by the host user, be outside
the workspace, and keep the socket paths short. The same path must be mounted
into the daemon's containers; for example, a pod can mount an `emptyDir` into
both the job container and the dind sidecar. The host creates a
`foundry-ipc-*` subdirectory there, so the host and the containers see the
server, control, proxy and broker sockets. This covers sibling DinD with a
shared volume; remote daemons and VM-backed runtimes that do not share the
filesystem still need the S8 exec relay.

```ts
const foundry = await createFoundry({
  modelPolicy,
  agents: [agent],
  runtime: {
    mode: "isolated",
    workspace: "/srv/checkout",
    // Omit the image to use the packaged digest-pinned image; for a local build:
    // image: "foundry/isolated:dev",
    proxy: {
      credentials: { anthropic: process.env.ANTHROPIC_API_KEY! },
      // Ollama and unlisted providers need a reachable route and metadata:
      // providerBaseURLs: { ollama: "http://host.docker.internal:11434" },
      // host.docker.internal works for a local Docker Desktop daemon; a remote
      // Docker host needs an address reachable from that host.
    },
    // modelMetadata: {
    //   ollama: [{ id: "llama3.2", contextWindow: 131_072, maxOutputTokens: 8_192 }],
    // },
  },
});
```

- **Workspace.** `workspace` defaults to `process.cwd()` and is resolved once at
  creation. It must be an absolute, existing directory; it must not be a
  symlink, the filesystem root, `$HOME`, or an ancestor of `$HOME`. Each run's
  `RunInput.directory` must resolve inside that workspace and is mapped to
  `/workspace/<relative>`; anything else fails with `INVALID_DESCRIPTOR`. Pass
  `input.directory` explicitly when the process working directory is outside the
  workspace, because the default is `process.cwd()`.
- **Read-only workspace.** Use
  `workspace: { path: "/srv/checkout", readOnly: true }` to mount the workspace
  read-only. This changes the boundary from a guard convention to a filesystem
  guarantee: file tools and shell writes fail, while agents with `write` or
  `edit` in their `tools` list are rejected at `createFoundry` with
  `INVALID_DESCRIPTOR`. Read-only Git commands (`log`, `diff`, `show`) still
  work; the guard injects `GIT_OPTIONAL_LOCKS=0`, and repository capture keeps
  working. Harness-run command gates run against the read-only mount, so a
  command that writes to the workspace fails. Use this for review/audit runs
  where the checkout must not change.
- **Lifetime.** Containers, the network and the IPC directory are removed by
  `foundry.close()`, and on `SIGINT`/`SIGTERM`. An isolated `Foundry` also reaps
  leftovers at startup: labelled containers (including the broker sidecar) and
  networks whose `foundry.owner` PID is dead, and `foundry-ipc-*` or
  `foundry-broker-*` directories whose recorded owner is dead or, when no owner
  file exists, older than 24 hours. Reaping is best-effort. A hard
  kill (`SIGKILL`, crash or host reboot) can still leave labelled resources or an
  IPC directory behind until the next startup or manual cleanup; the IPC
  directory contains `proxy.env`, so do not leave it indefinitely.
- **Instance ID, labels and standalone cleanup.** `foundry.instanceID` is
  available after the isolated executor or broker sidecar runtime starts (and
  is `undefined` in embedded or client mode). Add caller labels with
  `runtime.labels`; keys must not start
  with `foundry.`. For a supervisor that cannot await `foundry.close()` — for
  example a watchdog in another process after the host is wedged — capture the
  instance ID and call the standalone, idempotent helper:

  ```ts
  import { removeIsolatedResources } from "@atypica/foundry";

  await removeIsolatedResources({ instanceID, containerCommand: "docker" });
  ```

  It removes `foundry-<instanceID>-agent`, `foundry-<instanceID>-proxy`,
  `foundry-<instanceID>-broker`, the matching network and the
  `foundry-ipc-<instanceID>-*` and `foundry-broker-<instanceID>-*` directories.
  It is best-effort and does not check whether the owner process is still alive.
- **Image.** The published package defaults to
  `ghcr.io/atypica-uk/foundry-isolated@sha256:...`; the digest is pinned in
  `src/isolated-image.json` and matches the package version. If the image is
  absent locally, the executor pulls it by digest. Set `runtime.pull: false` for
  air-gapped or pre-pulled hosts. A custom `image` is trusted exactly as
  supplied and is never pulled; pull it yourself. A missing custom image or a
  disabled pull fails with `RUNTIME_BOOT_FAILED`.
  A source checkout has no pinned digest, so the default is
  `foundry/isolated:dev`. Build it with `mise run isolated-image`, which builds
  from `isolated/` and always rebuilds. The gated isolated integration test
  labels its build with a content hash (`foundry.source`) and rebuilds when the
  hash no longer matches `isolated/` or the host `src/runtime/isolated/` code.
  The GHCR package must be public for anonymous pulls; the release workflow
  attempts to set it, but an organisation owner may need to confirm it once in
  the package settings.
- The image is a non-root Node 26.4+ Debian slim with `git`, `ca-certificates`,
  `ripgrep` and `pnpm`. It does not include `mise`; use the project's npm/pnpm
  scripts against dependencies already present in the workspace, or a custom
  image for a repository that needs mise or a network install.

### Git history tools

Isolated agents may declare four read-only Git tools in `tools`: `git_log`,
`git_show`, `git_diff` and `git_blame`. They run `git` inside the agent
container against the mounted workspace; the host never runs Git on the
worktree. Output and time are bounded, there is no shell, and the tools never
write the index, worktree or history. Use them instead of granting `shell` for
history inspection. They are denied unless an agent declares them.

### Credentials and provider routes

Provider credentials are **static API keys or a host-side `CredentialSource`**,
resolved in this order:

1. `proxy.credentials[providerID]` (a string or a `{ getToken }` source);
2. a plugin `providerRoutes[].credential`;
3. the provider's host environment variable, for known providers.

A plugin route may override a built-in provider or add a provider outside the
registry. Route precedence is built-in registry < plugin route < explicit
`proxy.providerBaseURLs`/`credentials`; auth and model paths come from the
plugin route or registry, and the explicit runtime override changes only the
base URL and credential. Provider routes are isolated-only; embedded and client
mode reject them.

| Provider ID | Environment variable | Upstream |
| --- | --- | --- |
| `openai` | `OPENAI_API_KEY` | `https://api.openai.com/v1` |
| `anthropic` | `ANTHROPIC_API_KEY` | `https://api.anthropic.com/v1` |
| `openrouter` | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` |
| `google` | `GOOGLE_GENERATIVE_AI_API_KEY` | `https://generativelanguage.googleapis.com/v1beta` |
| `mistral` | `MISTRAL_API_KEY` | `https://api.mistral.ai/v1` |

```ts
runtime: {
  mode: "isolated",
  proxy: {
    credentials: {
      vertex: {
        async getToken() {
          return { token: await mintAccessToken(), expiresAt: expiry };
        },
      },
    },
  },
},
```

A `getToken` source runs in the host process. The executor resolves it before
starting the proxy and refreshes at half the remaining lifetime; a failed
initial resolution fails with `MODEL_UNAVAILABLE`, and a failed refresh removes
that provider's credential so its requests fail `MODEL_UNAVAILABLE` without
stopping the executor. A source without `expiresAt` is treated as static for the
run. Static strings keep their current behaviour.

`ollama` requires an explicit `proxy.providerBaseURLs.ollama` route or a plugin
route and usually has no key. It also needs `modelMetadata` for each used model
because there is no bundled catalog for a local model. Any other provider ID
needs a route and a credential. Overrides for known providers change only the
upstream URL; their registry auth and model paths still apply. Base URLs must be `http`/`https`,
with no embedded credentials, query or fragment.

> **Custom route scope.** Ollama and unlisted providers use a `*` model-path
> allowlist under the configured base URL, so the proxy token can call any path
> and method there, including model-management endpoints. Ollama has no
> credential; give it a dedicated host/port and scope `OLLAMA_HOST`. For
> unlisted providers, scope the credential to that host. Known providers keep
> their registry path lists.

### Proxy request diagnostics

Set `runtime.proxy.logRequests: true` to emit one bounded, redacted JSON line
per proxy request to the proxy container's stderr (`event: "proxy.request"`).
Lines include the method, matched provider id, model path, upstream path
(query omitted), status, duration and request/response body bytes. For JSON
request bodies up to 64 KiB they also include the top-level `model` string and
allowlisted effort/reasoning metadata: `effort` from `output_config.effort`,
`reasoning_effort` or `reasoning.effort`, plus string fields
`effort`/`type`/`summary`/`generate_summary`/`display`, numeric fields
`max_tokens`/`maxTokens`/`budget_tokens`/`budgetTokens`, and boolean fields
`enabled`/`exclude` found on top-level `reasoning` or `thinking` objects. Run
tokens and provider credentials are scrubbed from logged strings. Headers,
query strings, request bodies, response bodies and all other request fields
are never logged. Field lengths and captured bodies are bounded, and logging is
off by default.

The proxy container is removed by `foundry.close()`. To inspect requests during
an isolated run, follow the proxy container's logs while it is alive
(`instanceID` is `foundry.instanceID` once the executor starts):

```sh
docker logs -f "foundry-${instanceID}-proxy"
```

```ts
runtime: {
  mode: "isolated",
  workspace,
  proxy: {
    logRequests: true,
    credentials: { vertex: { getToken: mintAccessToken } },
  },
}
```

Isolated mode does **not** read OpenCode's credential database, OAuth logins or
external credentials. An OAuth-shaped static value is rejected with
`INVALID_DESCRIPTOR`; use a `getToken` source for short-lived tokens. A missing
route or credential fails `createFoundry` with `MODEL_UNAVAILABLE`. Real tokens
live in a mode-0600 credentials file in the executor-owned IPC directory,
mounted only into the proxy; the agent's generated configuration contains the
per-instance proxy token instead, so the agent can reach the proxy but never sees
a provider credential.

A route can declare an OpenCode adapter `package` and bounded provider
`settings` (for example an OpenAI-compatible adapter with `includeUsage`).
Foundry writes its proxy `baseURL` and `apiKey` after those settings and rejects
attempts to override either, so the generated config can never redirect the
proxy or replace its token.

### Model metadata

A plugin route or an unlisted provider declares model metadata so the
generated OpenCode config has accurate limits, pricing, capabilities and
variants instead of empty values:

```ts
providerRoutes: [
  {
    providerID: "acme",
    baseURL: "https://api.acme.test/v1",
    modelPaths: ["/v1/chat"],
    auth: { type: "bearer" },
    credential: process.env.ACME_API_KEY,
    models: [
      {
        id: "acme-large",
        name: "Acme Large",
        aliases: ["acme-large-latest"],
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        pricing: {
          input: 3,
          output: 15,
          cache: { read: 0.3, write: 3.75 },
        },
        capabilities: {
          tools: true,
          input: ["text", "image"],
          output: ["text"],
          reasoning: { supported: true, effort: ["low", "high"] },
        },
        variants: [{ id: "fast", headers: { "x-mode": "fast" } }],
      },
    ],
  },
],
```

The same shape works for an explicit custom route through
`runtime.modelMetadata[providerID]`, and a runtime entry replaces a plugin entry
for the same model id. Metadata is required for every model used on a
plugin-provided or unlisted provider without a `canonical` catalog source; a
missing entry fails `createFoundry` with `MODEL_UNAVAILABLE` naming the provider
and model. A plugin route may set `canonical` to an OpenCode catalog provider id
(such as `google-vertex`) to inherit the bundled catalog instead of listing every
model. Built-in registry providers keep their bundled catalog and only need
metadata when you want to override it.

- `contextWindow`, `maxOutputTokens` and optional `maxInputTokens` feed the
  runtime's context and output limits.
- `pricing` is USD per million tokens; `tiers` adds context-size rates. Budgets
  and usage use the declared pricing when the provider does not report cost.
- `capabilities` declares tool support, input/output modalities, temperature
  and reasoning effort or budgets.
- `variants` adds selectable variants; set `variant` on an agent's `model` or a
  per-run model override to choose one.
- `aliases` are extra model ids exposed for the same upstream model. They are
  emitted with an explicit `modelID` mapping, so agents may reference either
  name.
- Unknown keys, incompatible limits, duplicate ids or aliases, duplicate
  variants and non-ascending pricing tiers fail with `INVALID_DESCRIPTOR`.

Metadata is trusted configuration, not a security boundary. See the
[threat model](../security/threat-model.md#t21-model-metadata-isolated).

### Unknown-cost policy

A run that uses tokens but reports a zero cost is normally labelled `costSource:
"unreported"`, and `maxCost` treats that cost as unknown rather than free. In
isolated mode, a model whose declared base, cache and tier rates are all zero is
known to be free and is labelled `"estimated"` instead; a partial-zero
declaration is not free. By default an unreported-cost run continues. Set
`runtime.pricing.onUnknownCost` to `"fail"` to refuse instead:

```ts
runtime: {
  mode: "isolated",
  pricing: { onUnknownCost: "fail" },
  // ...
}
```

With `"fail"`, `run` rejects and `stream` yields a `run.failed` event when the
agent's selected model or any per-run `model` override has no declared price.
The setup check runs before the first provider call and names the selected model
if its route declares no explicit `pricing`; fallback candidates are not checked
during setup. A route that only inherits a `canonical` catalog source counts as
undeclared, because its price lives in a catalog the host cannot see. Unknown
keys and values outside `"warn"` and `"fail"` fail with
`INVALID_DESCRIPTOR`.

### Brokered tools

A plugin can add a **brokered tool**: a capability the agent calls through an
authenticated socket without exposing credentials or network access to the agent
container. In isolated mode the default broker sidecar executes the handler as a
self-contained ESM bundle in a networkless, resource-bounded container; legacy
execute-only handlers run in the host process only with the explicit
`runtime.broker.mode: "host"` compatibility opt-in.

- The broker runtime is created lazily and independently of the agent/proxy
  container lifecycle. It exists only when at least one brokered tool is
  configured; tool-only workflows start the sidecar without starting an agent or
  proxy container. It creates a per-instance `broker.sock` and `broker-token` for
  the agent, and a separate broker IPC directory with the host-owned control and
  egress sockets, copied module bundles, manifest and sidecar token.
- The sidecar container (`foundry-<instance>-broker`) uses `--network none`, a
  read-only root filesystem with no writable host bind mounts, `--cap-drop ALL`,
  `no-new-privileges`, tmpfs `/tmp` and home, and `--memory`/`--memory-swap`,
  `--cpus` and `--pids-limit` from `runtime.broker`. Modules, manifest, token and
  sockets are mounted read-only. The supervisor validates each unique bundle
  export at boot, spawns one fresh worker process group per call (up to 8
  active), caps each worker's Node heap share of the container memory, and kills
  worker groups with `SIGTERM` then `SIGKILL` on timeout/cancel/policy violation.
  A host container-kill backstop removes the sidecar if cancellation is not
  acknowledged within one second; control-channel loss fails active calls
  `RUN_FAILED`, marks the broker unavailable for that `Foundry` instance, and
  does not auto-restart it.
- The host owns the sidecar control and egress Unix sockets. Control uses a
  mutual `FOUNDRY/1` HMAC handshake with the per-instance sidecar token and
  accepts one supervisor connection; additional connections are rejected.
  Workers connect per HTTP request to `egress.sock` with a per-call egress token
  that is valid for multiple requests during that call and rejected after
  completion, cancellation, duplication or expiry.
- `context.fetch` is enforced by the core egress relay: exact scheme/host/port
  origins, allowed methods (default `GET`/`HEAD`), no HTTP downgrade, no
  redirect following, TLS certificate/SNI validation, ignored/rewritten worker
  `Host`, SSRF checks with a pinned validated DNS address per request, bounded
  headers and bodies, and `maxEgressBytes` across all request plus response
  bodies in the call. An omitted `egress` denies all network. Policy, token,
  SSRF and byte/header violations fail the call authoritatively even if the
  handler catches the error.
- A brokered tool is callable only when the agent declares it in `tools` and the
  active capability set permits it. The host resolves the call against its
  active-run map by session id and checks the declared set again. Input, output
  and time are bounded; a handler throw, rejection, timeout or invalid result
  becomes a failed tool call. Calls are counted in `RunUsage.tools` and sidecar
  request/response body bytes in optional `RunUsage.brokerEgressBytes`
  (aggregated into workflow usage; budgets have no byte dimension).
- The agent-side broker plugin reads a read-only tool manifest and registers the
  tools with OpenCode. It contains no handler and no credential. Sidecar options
  are JSON, credentials are resolved/refreshed by a dedicated in-memory host
  store and delivered only to the declaring tool's call worker, and no values are
  written to the manifest, module files, argv or environment.
- `runtime.broker.mode: "host"` is the explicit v1 compatibility path for
  execute-only tools. It retains trusted host-side handlers with no enforced
  `egress`, `maxEgressBytes` or hard cancellation and is removed before 1.0
  (FUP-27). Sidecar handlers have no generic host callback bridge; declarative
  policy hooks are a separate focused design (FUP-28). Changing the default to
  sidecar is a breaking pre-1.0 change for execute-only plugins; first-party
  `@atypica/foundry-plugin-http-get@0.2.0` and
  `@atypica/foundry-plugin-github@0.2.0` ship sidecar bundles, while callbacks
  in those plugins still require explicit host mode until declarative hooks are
  designed (FUP-28). `runtime.broker`
  is rejected in embedded and client modes, and custom images must include the
  broker role (`FOUNDRY_ROLE=broker`).

See the [plugins guide](plugins.md#brokered-tools) for the declaration shape and
the [threat model](../security/threat-model.md#t18-brokered-tools-isolated) for
the boundary and residual same-container trust assumptions.

### Skills and trusted plugins

A runtime can mount host skill directories read-only and expose them to
OpenCode:

```ts
runtime: {
  mode: "isolated",
  skills: ["/srv/assay/skills"],
  extraPlugins: [
    {
      path: "/opt/foundry/plugins/security", // must exist in a custom image
      tools: ["security_scan"],
    },
  ],
}
```

- Each `skills` path must be an absolute, existing, readable directory outside
  the workspace. It is mounted read-only at `/opt/foundry/skills/<n>` and added
  to the generated OpenCode `skills` list. Missing, relative, symlinked or
  workspace-contained paths fail `createFoundry` with `INVALID_DESCRIPTOR`.
- `extraPlugins` loads trusted OpenCode plugins from a custom image. Paths must
  be under `/opt/foundry/plugins/`; the built-in `guard`, `git-tools` and
  `broker` paths are reserved. The plugin is never pulled or copied.
- Every tool an extra plugin registers must be listed in its `tools` array and
  in the agent's `tools` list. The guard allows only those names; an undeclared
  tool is denied.
- An extra plugin is trusted code with the agent container's privileges. It is
  not a credential boundary and cannot loosen the guard, proxy or workspace
  mount. See the
  [threat model](../security/threat-model.md#t22-isolated-skills-and-extra-plugins).

### What isolated mode rejects

Configuration and run inputs that cannot be made safe are rejected rather than
silently weakened:

- **Custom tools.** A non-empty `tools` config fails `createFoundry` with
  `INVALID_DESCRIPTOR`; the bridge plugin and in-process tools are not used.
- **`patch`-reliant policies.** `patch` is always denied. An agent that requests
  `patch` without `write` or `edit` is rejected with `INVALID_DESCRIPTOR`; a
  wildcard tool allowlist is rejected too.
- **Host attachments.** `RunInput.files` fails the run with
  `INVALID_DESCRIPTOR` before `run.started`.
- **Caller-supplied sessions.** `RunInput.sessionID` is rejected for the same
  reason: a session from another container or host is not valid here.
- **Capabilities outside isolated mode.** Embedded and client mode reject
  `capabilities` with `INVALID_DESCRIPTOR` rather than silently ignoring it.
- **Directories outside the workspace**, including symlinked escapes and
  absolute paths elsewhere, fail with `INVALID_DESCRIPTOR`.
- **Caller-owned transport.** `network` and `token` runtime options are rejected;
  the executor always creates its own per-instance network, server password and
  proxy token.
- Requested tools outside the safe set are denied at execution (the generated
  OpenCode config does not grant a per-agent tool list; the guard enforces the
  manifest allowlist in `tool.execute.before`), rather
  than loaded; unknown tools are denied at execution.

### Transport and containers

The agent container is the boundary; the transports do not add egress:

- The agent runs with `--network none`: no bridge, no DNS, no gateway and no
  published ports.
- The host reaches the agent over the Unix socket `server.sock` in an
  executor-owned IPC directory. Inside the agent container, a relay forwards
  `server.sock` to the loopback server at `127.0.0.1:4096`.
- The agent reaches models through a loopback relay at `127.0.0.1:4097`, which
  forwards to the proxy's `proxy.sock`. The proxy container is the only component
  with egress, attached to a per-instance user-defined network that the agent is
  not on.
- Before sending any HTTP bytes or the server password, the host sends
  `FOUNDRY/1 <challenge>` and requires
  `FOUNDRY/1 HMAC-SHA256(serverPassword, challenge)` back. It also `lstat`s the
  path immediately before connecting and refuses a symlink or non-socket. After
  the handshake it uses HTTP Basic `opencode:<serverPassword>`.
- The IPC directory is mode `0700`, verified outside the workspace, and holds
  the generated config, curated config directory, guard manifest, server
  password, control token and proxy environment file. Only the `sockets/`
  subdirectory (server, proxy and control sockets) is bind-mounted into both
  containers, so the proxy env-file is never visible to the agent. A candidate
  is skipped when its socket paths would exceed 100 bytes; startup tries the
  next root and fails closed if none fits.
- The agent, proxy and (when brokered tools are configured) broker sidecar
  containers use a read-only root filesystem, `--cap-drop ALL`,
  `no-new-privileges` and the host UID/GID; the agent also gets tmpfs for `/tmp`,
  its home and XDG directories, and `/run/foundry/state` for per-session
  capability state. No host environment is passed to the agent. The broker
  sidecar gets only `/tmp` and a minimal home tmpfs, no host environment and no
  writable host bind mount; its sockets, modules, manifest and token are mounted
  read-only.

### Guards

The guard plugin is defense-in-depth inside the container, not a second sandbox:

- **Per-agent tool allowlist.** The read-only manifest grants only the tools the
  agent requested from `read`, `write`, `edit`, `glob`, `grep`, `shell`,
  `git_log`, `git_show`, `git_diff` and `git_blame`.
  There is no default tool set: an omitted or empty `tools` list grants nothing.
  Unknown and denied tools are never granted; a wildcard allowlist is rejected
  at creation.
- **Path confinement.** File tool paths are resolved through `realpath` and must
  stay under the session directory, which must stay under `/workspace`; `..`,
  absolute escapes and symlink escapes are denied. A shell workdir must stay
  under `/workspace`.
- **No `ask`.** Generated permissions never ask: an `ask` becomes `deny`, so an
  unmatched action cannot hang the run. Omitted or empty permissions derive
  allow rules from the effective tool allowlist; with no tools they deny
  everything. See [Permissions and the tool default](#permissions-and-the-tool-default).
- **Denied tools.** `patch`, `cd`, subagents/tasks, questions/forms, `webfetch`,
  `websearch`, browsers, MCP, machine/PTY and unknown tools are denied. Network
  tools are denied rather than proxied, and the container has no network.
- **Shell deny-list.** Obvious destructive and exfiltration commands are
  rejected, including network clients, container/namespace tools, recursive
  deletes of the workspace or session root, and `git push`/`remote`/`send-email`
  and similar. Single-quoted literal `$` targets are allowed; unquoted and
  double-quoted expansions are denied. Backtick-shaped text may still be scanned
  conservatively. Environment variables that look like credentials are scrubbed.
  Git runs with forced configuration: global and system config disabled,
  `safe.directory=*`, `core.hooksPath=/dev/null`, `core.fsmonitor=false` and an
  empty `credential.helper`.
- **This is best-effort.** The shell deny-list is not a boundary: shell is
  arbitrary code inside the container. It does not cover every destructive
  command (for example `find -delete`), and code can invoke tools with its own
  environment. `ripgrep` is installed so `grep` works without network access.

### Permissions and the tool default

Isolated mode is **deny-by-declaration**: an agent may use exactly the tools it
declared, and everything else is denied.

- **Omitted or empty `permissions`** derive one `allow` rule per effective tool
  on top of an explicit deny-all base, deduplicated by action. `write` is
  normalized to `edit` because OpenCode has no `write` permission action.
  Phase-1 denials (`patch`, `task`, `webfetch`, …) are never derived.
- **Omitted or empty `tools`** means no executable tools. There is no default
  tool set in this mode. Explicit permissions are preserved, but the empty
  allowlist still denies execution.
- **`permissions: []`** is treated as omitted.
- **Explicit rules** are honoured on top of the deny-all base and normalized
  (`write`→`edit`); an `ask` is rewritten to `deny`.
- **Unmatched actions** are denied by an explicit deny-all base rule. The guard
  also rewrites any remaining `ask` to `deny`, so a partial explicit list cannot
  hang.
- **Visibility is not execution.** Undeclared tools may still appear in the
  model's tool list; the guard denies their execution.

This changed the default. Previously an agent that omitted `tools` got the full
safe set (`read`, `write`, `edit`, `glob`, `grep`, `shell`, `git_log`,
`git_show`, `git_diff`, `git_blame`), and an omitted or
empty `permissions` list meant allow-all. Breaking configurations:

- An agent that omits `tools` now has **no** executable tools in isolated mode;
  declare them. This includes an agent that declares permissions but not tools.
- An agent that relied on `permissions: []` as allow-all now gets rules derived
  from its tools.
- An explicit `write` permission rule now takes effect (mapped to `edit`)
  instead of being silently ignored.
- The reference agents already declare `tools` and keep the same effective
  capabilities; no changes were needed.

Embedded mode keeps allow-all and its unanswerable-`ask` behaviour; client mode
uses the remote server's policy. See [Agents: Permissions](agents.md#permissions).

### Per-turn capabilities

An isolated run or workflow step can narrow the agent for that turn with a
`CapabilitySet`. It is optional and applies only in isolated mode:

```ts
interface CapabilitySet {
  tools?: readonly string[];      // subset of the agent manifest
  paths?: readonly string[];      // absolute host roots under the run directory
  allowShell?: boolean;           // false removes the shell tool
}
```

- **Narrow-only.** Effective tools are the agent manifest allowlist intersected
  with the run set and, in a workflow, with the workflow baseline and step set.
  `tools: []` denies every tool. A cap cannot add a tool the manifest or an
  enclosing workflow baseline removed. `allowShell: false` removes `shell`;
  `true` never adds it.
- **Unknown names fail loudly.** An unknown key or tool name is
  `INVALID_DESCRIPTOR`. A known tool the manifest does not allow simply stays
  denied; it never falls back to the manifest allowlist.
- **Path space.** `paths` are absolute **host** roots. Each must resolve inside
  the run directory (the directory of the run or workflow) through `realpath`,
  so `..`, sibling prefixes and symlink escapes are rejected before the prompt.
  They are mapped to container paths for the guard, which re-realpath-checks
  them. Omitted `paths` means today's run-directory jail; `paths: []` denies all
  file tools. A path cap cannot widen beyond the run directory.
- **Shell is not path-constrained.** Path caps apply to file tools (`read`,
  `write`, `edit`, `glob`, `grep`), not to `shell`. With a path cap and shell
  still allowed, the agent can write outside the cap through a shell command.
  For a read-only or single-root turn, also pass `allowShell: false` (or omit
  `shell` from `tools`). Shell commands OpenCode starts internally
  (formatter/LSP) have no session identity and are governed only by the existing
  session-independent shell rules.
- **No network capability field.** `webfetch`, `websearch`, browser and MCP tools
  are denied by the phase-1 manifest, so a capability cannot change them. There
  is no `network` field until a mode allows those tools.
- **Composition.** `RunInput.capabilities` applies to one run. In a workflow,
  `WorkflowInput.capabilities` is the baseline for every step, and
  `StepDescriptor.capabilities` (a set or a function of the step context) is
  intersected with it after `when` and before `step.started`. A step can narrow
  the workflow baseline but never replace it with something wider.

```ts
await foundry.run("engineer", {
  prompt: "Review this change without modifying it.",
  capabilities: { tools: ["read", "grep", "glob"], allowShell: false },
});

const workflow = defineWorkflow({
  id: "plan-then-build",
  steps: [
    {
      id: "plan",
      agent: "architect",
      produces: { name: "plan" },
      capabilities: { tools: ["read", "grep", "glob"], allowShell: false },
      prompt: () => "Produce a plan.",
    },
    {
      id: "build",
      agent: "engineer",
      produces: { name: "change" },
      prompt: ({ artifacts }) => `Implement: ${artifacts.plan}`,
    },
  ],
});

await runWorkflow(foundry, workflow, {
  prompt: "Plan and implement the change.",
  directory: "/srv/checkout",
  capabilities: { tools: ["read", "write", "edit"], allowShell: false },
});
```

When there are effective capabilities, the host sends the set to the agent
container over an authenticated control socket before the prompt; a run with no
capabilities leaves the fresh session at the manifest baseline. A third
per-instance **control token** is mounted read-only beside the server password,
and the control socket is part of readiness. The container guard reads a
per-session state file from a tmpfs and enforces it for that session.

**Failure behavior.** An invalid set (unknown key or tool, relative or escaping
path, bad step resolver) is `INVALID_DESCRIPTOR` before the prompt. A control
set or authentication failure is `RUN_FAILED` (`environment`) before
`run.started` on the first attempt and after it on a retry. Aborting during set
makes the run aborted. Clearing is best-effort and never changes a terminal
event; a failed clear does not surface as a run failure. Caps are applied to
every attempt, and isolated runs reject caller-supplied sessions; each attempt
gets a fresh session and its per-attempt capability state is cleared.
Embedded and client mode reject any capability set with
`INVALID_DESCRIPTOR` naming isolated mode; they do not silently ignore it.

### Repository state capture

A run or workflow step can opt in to returning the repository state alongside its
output:

```ts
const result = await foundry.run("engineer", {
  prompt: "Implement the fix.",
  directory: "/srv/checkout",
  capture: "all",                        // or ["head", "tree", "status", "diff"]
});

console.log(result.repo?.dirty, result.repo?.changedFiles, result.repo?.diff);
```

- **Harness-run, never on the host.** In isolated mode capture happens after a
  successful attempt inside the same agent container, over the authenticated
  control socket. In embedded and client mode it runs in a one-shot,
  networkless, read-only capture container built from the isolated image. The
  host never runs Git on the agent's worktree in any mode.
- **Sandbox configuration.** Embedded and client modes accept
  `runtime.captureSandbox` (`containerCommand`, `image`, `timeoutMs`); the
  defaults are `docker`, `foundry/isolated:dev` and 15 seconds. Capture still
  uses a local image: build it with `mise run isolated-image` or set
  `captureSandbox.image` to a pre-pulled image. Capture never pulls an image
  (`--pull=never`): if the container CLI or local image is unavailable, capture
  fails closed with `REPO_STATE_FAILED`.
- **Sandbox boundary.** The capture container has no network, no credentials or
  control token, dropped capabilities, `no-new-privileges`, a size-bounded
  `/tmp`, and a read-only mount of the run directory, so Git cannot write the
  index or worktree. See the
  [H11 design](../superpowers/specs/2026-12-05-host-capture-sandbox.md).
  In client mode the captured directory is the **host** path passed to the run;
  it is not read from the remote server's filesystem.
- **Fields.** `RunResult.repo` is a [`RepoState`](../api/interfaces/RepoState.md):
  `dirty`, `status` and `changedFiles` always; `head`, `tree` and `diff` only
  when requested. `"status"` is a readability alias. An unborn repository omits
  `head`/`tree` and diffs against the empty tree; a large diff sets
  `truncated: true`.
- **Retries and abort.** Only the successful attempt is captured. An abort
  before the run completes skips capture and reports `status: "aborted"`; an
  abort during capture maps to the abort path rather than `REPO_STATE_FAILED`. A
  timeout, transport error, invalid response or Git failure fails the run with
  `REPO_STATE_FAILED` and no `repo`.
- **Repository root.** The repository root must be the run directory (not a
  subdirectory or a parent checkout); otherwise capture fails closed.

Capture is **best-effort, not tamper-evident**: the agent owns the workspace and
can rewrite history or hide changes, and `status`/`diff` may contain secrets.
Use it for review and downstream steps, not as attestation. See the
[threat model](../security/threat-model.md) and
[workflow repo artifacts](workflows.md#repo-state-artifacts).

### Harness-run commands

`Foundry.runCommand` runs one command in the runtime's trust domain and returns
its structured result. Workflow command nodes use this seam; a direct caller can
use it too:

```ts
import type { CommandResult } from "@atypica/foundry";

const result: CommandResult = await foundry.runCommand({
  command: "npm",
  args: ["test"],
  directory: "/srv/checkout",
  cwd: "packages/app",   // relative to directory; default "."
  timeoutMs: 120_000,    // default 300_000; integer 1..1_800_000
});
console.log(result.exitCode, result.stdout);
```

```ts
interface CommandInput {
  command: string;
  args?: readonly string[];
  directory: string;     // host run directory
  cwd?: string;          // relative to directory; default "."
  timeoutMs?: number;
  signal?: AbortSignal;
}
```

- **Embedded.** `spawn` runs the command on the host in
  `realpath(directory)/cwd` with the caller's environment. There is no implicit
  shell: `command` and `args` stay separate. The child runs in its own process
  group; a timeout or caller abort kills that group with `SIGKILL`.
- **Isolated.** The host resolves and confines the run directory, maps it into
  `/workspace`, and runs `docker exec -w <container cwd> <agent container>
  <command> <args>`. The host never executes the command and the control socket
  is never used, so the agent cannot reach a command endpoint through it. The
  command inherits the container's environment, not the host's.
- **Client.** `runCommand` is rejected with `INVALID_DESCRIPTOR`; there is no
  command API on a remote server.
- **Command-only boot.** A command starts only the executor: the container set
  (proxy and agent) comes up, but the OpenCode server, control client and model
  readiness are not started. A later agent step reuses the same container set. A
  command after `Foundry.close()`, or against a closed or failed executor,
  reports `RUNTIME_BOOT_FAILED`. A timed-out or aborted command is killed inside
  the container; the executor stays up for later runs. The timed-out call itself
  returns a `timedOut` result, not `RUNTIME_BOOT_FAILED`.
- **Bounds.** `cwd` must be relative, must not contain `..`, and must resolve
  inside the run directory through `realpath`; a symlink escape or missing
  directory is `INVALID_DESCRIPTOR`. `stdout`/`stderr` are captured up to 1 MiB
  each, then drained and flagged via `truncated`; truncation is not a failure.
  The default timeout is 5 minutes and the maximum is 30 minutes.
- **Timeout and abort.** A timeout returns a result with `timedOut: true`,
  `exitCode: null` and `signal: null`; an abort rejects with `AbortError`. In
  embedded mode the process group is killed. In isolated mode the command's
  process group inside the agent container is killed through a per-command PID
  file; the agent container is not torn down, so concurrent runs continue. A
  timed-out command fails the workflow and a caller abort ends it as aborted,
  even with `failOnError: false`.
- **Failure codes.** A launch failure (for example `ENOENT` embedded, or a
  Docker CLI/daemon failure and reserved exit codes 125–127 isolated) is
  `COMMAND_FAILED` and fatal. A completed non-zero exit or signal-killed process
  is also `COMMAND_FAILED`, but only gates the workflow when `failOnError` is
  true. The artifact is still stored when it is tolerated.
- **No usage.** Commands contribute no token, cost or turn usage, but their
  wall-clock time counts toward the workflow's duration.

The command is **trusted workflow configuration**, not agent input. In embedded
mode it runs with the caller's privileges; in isolated mode the container is the
boundary, not the absence of a shell or the starting cwd. See the
[threat model](../security/threat-model.md) and
[workflow command gates](workflows.md#harness-run-command-gates).

### Readiness

Before the agent container starts, Foundry waits for the proxy socket to exist
as a Unix socket. After both containers start, it polls the authenticated agent
until:

- the guard plugin is `active`;
- every configured agent is listed;
- every configured model is listed (models are not fetched from models.dev); and
- the control socket answers an authenticated health probe with the control
  token.

The default deadline is 10 seconds. A failure tears the container set down and
surfaces as `run.failed` with `RUNTIME_BOOT_FAILED` before `run.started`; no
session or prompt starts. An unable-to-create IPC directory is an
`INVALID_DESCRIPTOR` failure at the first run rather than a boot failure. A
failed boot tears the set down, and the next run may retry startup. Configuration
errors are thrown directly by `createFoundry` (`INVALID_DESCRIPTOR` or
`MODEL_UNAVAILABLE`), before any container work.

### Honest boundaries

Isolated mode protects host credentials and files outside the workspace,
repository OpenCode configuration and instructions, and general egress. It does
**not** provide a hard multi-tenant sandbox. In particular:

- **The workspace is writable.** Everything in it, including `.env`, `.git/config`
  and any secrets committed or placed there, is visible to and modifiable by the
  agent. Keep unrelated secrets out of the workspace.
- **Shell is arbitrary inside the container.** The deny-list reduces accidents;
  it is not a security boundary. The agent can run code, change files in the
  workspace, and consume container resources.
- **The local server API and tokens are reachable.** The agent process can call
  the loopback server and read the server password, proxy token and control token
  from its own mounts. The proxy token only reaches configured provider paths;
  provider keys remain in the proxy.
- **Proxy key scope.** While the run lives, the proxy can use the real provider
  key for any allowed model path under the configured base URL, including on
  custom/unknown routes where the path allowlist is `*` (any path under that
  base URL). There are no per-call credentials or budgets.
- **Budgets are operational guardrails, not a security boundary.** `RunInput.budget`,
  `StepDescriptor.budget` and `WorkflowInput.budget` bound normal model spend and
  wall-clock, and every run records usage, but enforcement is soft: a provider
  step already in flight can overshoot, a custom or compromised provider can
  under-report usage, and `interrupt` is the only stop. A failed or budget-stopped
  run does not tear down the container set; an ignored interrupt keeps spending
  until `foundry.close()`. There is no per-run container teardown.
- **Per-turn capabilities are defense-in-depth, not a boundary.** The agent can
  read its control token and rewrite or delete its own capability state, so a
  compromised agent can drop its own narrowing and fall back to the agent
  manifest. It cannot exceed the manifest. Path caps do not constrain `shell`;
  pair them with `allowShell: false` or omit `shell` for a read-only turn.
  Per-session capability state lives on a container tmpfs and is not shared with
  the host; the control token is a read-only file in the host IPC directory
  mounted into the container. Docker may leave an empty host-side mountpoint
  directory for the tmpfs, but not the state.
- **Repository capture is best-effort, not tamper-evident.** It runs a fixed,
  read-only Git capture inside the container, so hostile repository metadata
  executes only where the agent already executes and cannot reach host paths
  beyond the container's mounts. But the agent owns the workspace, can rewrite
  history or hide changes (including through `.gitignore` and
  `.git/info/exclude`), and can read the control token and call the capture
  endpoint itself. Treat captured `status` and `diff` as sensitive data and as
  convenience, not attestation. Capture is unsupported in embedded and client
  mode by design.
- **Harness command gates are trusted configuration.** `Foundry.runCommand`
  does not take agent input, but a workflow author can run any command the mode
  can; in embedded mode that is the caller's host, and in isolated mode it is
  arbitrary code inside the jail. Command `stdout`/`stderr` can contain secrets.
  A timeout or abort kills the command's process group in isolated mode without
  tearing down the agent container, so concurrent work on the same `Foundry`
  continues. The cwd confines the starting point, not what an explicit shell
  does.
- **The container runtime is trusted.** Docker/Podman and its daemon are
  privileged, and a caller-supplied image is trusted. A hard kill can leave
  labelled containers, the network and the IPC directory behind; the next
  isolated startup reaps dead-owner resources and old IPC directories
  best-effort, with a short command timeout. Manual cleanup is still available.

Smaller known gaps are tracked in
[isolated-executor-followups.md](../isolated-executor-followups.md).

## Requirements and providers

- **Node ≥ 26.4.** `@opencode/sdk` resolves `@opentui/core`, which declares
  `engines.node >= 26.4`; Foundry's own code runs on Node 24, but the declared
  dependency tree requires 26.4.
- Provider connectivity is owned by OpenCode; the foundation never talks to
  providers directly. Providers such as OpenAI, Anthropic, OpenRouter, and
  Ollama are configured through OpenCode, and you select one per tier by its
  provider ID in the `ModelPolicy` (for example `anthropic`, `openrouter`,
  `ollama`).
- Provider authentication is handled by OpenCode in embedded and client modes.
  In practice you supply the provider's key in the environment — for example
  `OPENROUTER_API_KEY` — or via your existing OpenCode login. Isolated mode does
  not use the OpenCode login: keys come from `proxy.credentials` or the provider
  environment variable, and only the proxy sees them.

```ts
const modelPolicy = defineModelPolicy({
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "some/model" },
  },
  defaultTier: "balanced",
});
```

Each tier is either one `{ providerID, modelID }` pair or an ordered array of
them; the array must not be empty. An agent that targets a tier inherits its
order — see [Model tiers and fallback](#model-tiers-and-fallback).

## The event stream

Every run is observable through `FoundryEvent`, yielded by `foundry.stream`:

```ts
type FoundryEvent =
  | { type: "run.started"; runID: string; agentID: string; sessionID: string }
  | {
      type: "run.retrying";
      runID: string;
      attempt: number;
      model: ConcreteModel;
      delayMs: number;
      error: FoundryError;
    }
  | {
      type: "run.fallback";
      runID: string;
      from: ConcreteModel;
      to: ConcreteModel;
      error: FoundryError;
    }
  | {
      type: "run.usage.unpriced";
      runID: string;
      models: Array<{ providerID: string; modelID: string }>;
    }
  | { type: "text.delta"; text: string }
  | { type: "tool.started"; tool: string; input: Json }
  | { type: "tool.completed"; tool: string; result: { content: string; isError?: boolean } }
  | { type: "tool.failed"; tool: string; error: FoundryError }
  | { type: "run.completed"; result: RunResult }
  | { type: "run.failed"; error: FoundryError; usage?: RunUsage };
```

```ts
for await (const event of foundry.stream("assistant", { prompt: "Say hello." })) {
  if (event.type === "text.delta") process.stdout.write(event.text);
}
```

`foundry.run` is the convenience wrapper: it drains the same stream and resolves
the terminal `RunResult`, throwing the `FoundryError` from `run.failed` on
failure. `RunResult` carries `runID`, `sessionID`, the assembled `output`, a
`status` of `"completed" | "aborted" | "failed"`, optional `usage`, and an
optional `error`.

Workflows wrap these events: each agent event arrives inside a `step.event`
whose `event` field is a `FoundryEvent`. See [Workflows](workflows.md).

`run.started` is emitted once per run, after the first successful preparation;
its `sessionID` is the first session. A retry or fallback can replace that
session, so `run.completed` reports the session of the attempt the run ends on
(`result.sessionID`), normally the final one. If an abort lands during backoff,
that session is the just-failed attempt's, which has already been removed. An
abort before the first attempt still emits `run.started`, naming the prepared
session, which has also been removed. A
`run.retrying` event is emitted just before a retry attempt — after the
backoff sleep. It names the attempt about to start, the model it will use, the
delay already waited, and the error that triggered it; it carries no session ID,
because the session may have changed. A `run.fallback` event is emitted just
before moving to the next candidate model; it names the failed `from` model, the
`to` model and the error. Both events can precede `run.started` for a
prepare-phase failure.

A `run.usage.unpriced` event is emitted when an attempt ends with tokens but its
own usage `costSource` is `"unreported"` — the model reported tokens and no
cost, so its cost is unknown, not zero. It names the models that attempt used
and is yielded before the attempt's outcome is acted on: before `run.completed`
or `run.failed`, and before `run.retrying` or `run.fallback` when a retry or
fallback follows. An attempt that is retried after a token-using step emits its
own event, and a later attempt emits one only
if it too ends unreported. No event is emitted for `"estimated"` or absent cost
sources, or when the attempt used no tokens. Isolated models with declared
all-zero base, cache and tier rates are `"estimated"` and do not emit this event.

### Executor events

An isolated runtime boots lazily on the first run or command. Subscribe to its
boot timeline with `foundry.subscribeExecutor`:

```ts
const unsubscribe = foundry.subscribeExecutor((event) => {
  if (event.type === "executor.step.completed") {
    console.log(event.step, event.durationMs);
  }
});

// later
unsubscribe();
```

`ExecutorEvent` covers the boot steps `image`, `reap`, `network`, `proxy`,
`broker` (only when brokered tools are configured; sidecar mode also validates
the image role, control connection and module exports), `agent` and `readiness`:
`executor.step.started` and
`executor.step.completed` carry the step and duration, and
`executor.step.failed` carries the `FoundryError` for the failed step. A
`reap` failure is reported but does not fail the boot. Events also reach plugin
sinks with scope `"executor"`.

After readiness succeeds, one `executor.version` event reports the image and the
OpenCode release the agent runs:

```ts
{ type: "executor.version", executorID, image, imageDigest, opencodeVersion }
```

`imageDigest` is the image's first repository digest, inspected after any required
pull (for example `ghcr.io/atypica-uk/foundry-isolated@sha256:…`); when the image
has none, such as the locally built development image, it is `unpinned: <image>`.
`opencodeVersion` is the version the agent reports from its control `/health`, or
`"unknown"` when it reports none. The event is not emitted when readiness fails, and neither
`imageDigest` nor `opencodeVersion` is ever empty.

Subscriptions are live-only: events emitted before `subscribeExecutor` are not
replayed, a listener error is swallowed and cannot fail the boot, and
`Foundry.close()` clears the listeners. `control` and `models` are reserved for
finer readiness instrumentation; readiness currently covers them.

## How a run ends

OpenCode's execution events are authoritative for whether a run succeeded,
failed, or was interrupted; `sessions.wait()` is only a hint that the host has
finished. The runtime subscribes to events **before** prompting, so a terminal
event cannot slip through the gap between admission and streaming.

After `prompt` resolves, the runtime starts `sessions.wait()` with a rejection
handler (a late rejection is not unhandled) while keeping one pending event
read. When `wait` resolves or rejects, a 250 ms legacy deadline starts. When
that deadline expires, a 5 s silence window replaces it if any
`session.execution.*` event has been seen (the host reports executions). An
active legacy stream that delivered an event within the last 250 ms completes
at the deadline instead; a quiet legacy stream also gets the 5 s window. Once
the window is in force, any further event for the run's session restarts it.

The terminal events are the first `session.execution.succeeded` (completed),
`session.execution.failed` (failed, using its `data.error` structured error),
and `session.execution.interrupted` (aborted). `session.execution.started` is
not terminal. If the stream ends — the iterator is done or the 5 s silence
elapses — after at least one execution event but without a terminal one, the
run **fails closed** with `RUN_FAILED` ("runtime ended without a terminal
execution event") rather than reporting an empty success. A stream that never
emitted an execution event is treated as a legacy host and completes. An
aborted signal or an interrupted event reports `status: "aborted"`.

On exit the runtime aborts the run's event subscription, so a pending read is
abandoned rather than awaited.

## Model tiers and fallback

A tier holds one model or an ordered list of fallbacks:

```ts
type TierModels = ConcreteModel | ConcreteModel[];
```

`defineModelPolicy` accepts either form and rejects an empty array as
`INVALID_DESCRIPTOR`. `resolveModels(ref, policy, modelSets)` returns the ordered
`ConcreteModel[]` for an agent's ref (or the default tier); `resolveModel`
keeps its signature and returns the first candidate.

Named model sets add task-specific fallback chains without borrowing the three
tiers:

```ts
const modelSets = defineModelSets({
  find: [
    { providerID: "anthropic", modelID: "claude-opus", variant: "default" },
    { providerID: "kimchi", modelID: "kimi-k3" },
  ],
  verify: [{ providerID: "anthropic", modelID: "claude-sonnet" }],
});
```

A `ModelRef` is `{ tier }`, `{ set }` or an explicit `{ providerID, modelID,
variant? }`. A tier or set keeps its ordered fallback list; an explicit ref
bypasses the policy. Sets are validated at config load: names, non-empty
entries, duplicate models and variants are rejected, and every model must have
a route, credential and metadata where the provider requires it. In isolated
mode every policy and model-set model is in the generated manifest and the
startup model check, so a per-run `RunInput.model: { set }` can switch to any
configured set without a container restart.

```ts
const modelPolicy = defineModelPolicy({
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: [
      { providerID: "anthropic", modelID: "claude-sonnet-4" },
      { providerID: "openrouter", modelID: "some/model" },
    ],
    powerful: { providerID: "openrouter", modelID: "some/model" },
  },
  defaultTier: "balanced",
});

resolveModels({ tier: "balanced" }, modelPolicy); // both balanced models, in order
resolveModel({ tier: "balanced" }, modelPolicy);  // { providerID: "anthropic", modelID: "claude-sonnet-4" }
```

A run can override its agent's model with `RunInput.model`, using the same
`ModelRef` rules and policy resolution, including `{ set }`. A verify node
exposes the same override as `VerifyDescriptor.model` for every verifier run in
the node, and a workflow step can select a tier or set with
`StepDescriptor.model`. The override is shape-validated at run time; an explicit
model's availability is checked when the session switches model. An explicit
model or policy entry may also set `variant`; the variant must be declared in
the provider's model metadata for a custom provider. In isolated mode the model
must already be configured through the policy, a model set or an agent
descriptor, because the container manifest is built at startup.

A run can validate structured output with `RunInput.output`:

```ts
import { z } from "zod";

const result = await foundry.run("extract", {
  prompt: "Return the answer as JSON.",
  output: {
    schema: z.object({ answer: z.string() }),
    repair: 1, // default; 0 disables repair, maximum 5
  },
});

result.value; // typed by the schema (unknown here)
```

The runtime extracts plain or fenced JSON, validates it, and stores the parsed
value on `RunResult.value`. On failure it emits `run.repair`, sends a repair
prompt that quotes the validation error in the same session, and retries up to
`repair` turns. Still-invalid output fails `ARTIFACT_VALIDATION_FAILED`
(non-retryable). Repairs are counted in `RunUsage.repairs` and consume the run's
budget like any other turn. Workflow step artifacts use the same validator and
repair budget via `ArtifactSpec.schema`/`repair`.

A run can append stage-specific system instructions with
`RunInput.system: { append }`. The text is installed as a per-session
instruction entry where the host exposes that API and removed afterward; older
hosts get a delimited `<system_append>` prompt prefix instead. It does not change
tools, permissions or the agent's baseline system prompt. Workflow steps and
verify nodes accept the same field; see
[Per-run and per-step system instructions](agents.md#per-run-and-per-step-system-instructions).

## Retries and fallback

A run resolves its candidate list once. Each candidate gets up to
`retry.attempts` attempts (default `3`, including the first). An attempt has a
prepare phase (create a session if the caller did not supply one, then switch
agent and model) and a run phase (prompt and stream until a terminal event).

- **Prepare failure.** Without a caller session, a `model_unavailable` error
  moves to the next candidate; anything else fails the run.
- **Run failure before any `text.delta` or tool event.** A `model_unavailable`
  error moves to the next candidate and resets the attempt count. A `retryable`
  error with attempts remaining waits for the backoff and retries the same
  model. Anything else fails the run.
- **Failure after progress.** Once text or tool activity has been emitted, the
  failure is final: there is no retry or fallback, which avoids duplicating
  output.
- **Session cleanup.** Sessions the runtime created for failed prepare or run
  attempts are removed best-effort; caller-supplied sessions are never removed.
- **Exhaustion.** Running out of candidates or attempts fails the run.

Passing `RunInput.sessionID` opts out of resilience: the run makes exactly one
attempt on that session, with no retry, fallback, or session removal. The caller
owns that session's lifecycle.

Retries back off exponentially as
`min(baseDelayMs * 2^(failedAttempt - 1), maxDelayMs)`. The defaults are
`attempts: 3`, `baseDelayMs: 250`, and `maxDelayMs: 5_000`; override them with
the partial `retry` config on `createFoundry`:

```ts
const foundry = await createFoundry({
  modelPolicy,
  agents: [agent],
  retry: { attempts: 5, baseDelayMs: 100, maxDelayMs: 2_000 },
});
```

Values are validated when the foundry is created: `attempts` must be a positive
integer and the delays must be non-negative, otherwise `INVALID_DESCRIPTOR`
is thrown. Aborting during the backoff sleep ends the run as an aborted
`run.completed` and emits no `run.retrying` event. A prepare-phase fallback can
emit `run.fallback` before `run.started`, because `run.started` waits for the
first successful preparation.

When a run finally fails, its `FoundryError` carries
`details: { attempts, models }`. `attempts` is the number of attempts made on
the last model, and `models` lists every model actually tried, in order, as
`{ providerID, modelID }` objects. These details replace any details the
underlying error carried.

## Budgets and usage

A budget caps model spend and wall-clock for a run. Enforcement is opt-in;
usage is recorded for every run, budget or not:

```ts
interface Budget {
  maxCost?: number;        // USD, finite and >= 0; 0 forbids spending
  maxTokens?: number;      // total tokens, positive integer
  maxTurns?: number;       // model steps, positive integer
  maxDurationMs?: number;  // wall-clock, positive integer
  wrapUp?: {               // optional soft threshold, between 0 and 1
    at: number;
    prompt?: string;
  };
}

interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  cost: number;
  costSource?: CostSource;
  turns?: number;
  durationMs?: number;
  model?: ConcreteModel;
  attempts?: number;
  tools?: Record<string, { started: number; completed: number; failed: number }>;
  reported?: boolean;
  wrapUp?: boolean;
}

const result = await foundry.run("engineer", {
  prompt: "Implement the fix.",
  budget: {
    maxTokens: 50_000,
    maxDurationMs: 120_000,
    wrapUp: { at: 0.85 },
  },
});
console.log(result.usage?.totalTokens, result.usage?.reported);
```

- **Shape and units.** At least one dimension is required; unknown keys,
  non-finite values and out-of-range limits are `INVALID_DESCRIPTOR` before
  `run.started`. `maxCost` is in USD, using provider-reported or
  catalog/declared-price estimated cost, and may be `0`. `maxTokens` uses OpenCode's
  total formula: input + output + reasoning + cache read + cache
  write. `maxTurns` counts model steps (one provider request each).
  `maxDurationMs` is wall-clock from the start of `stream()`, including host
  preparation and retry backoff.
- **Recording.** `RunResult.usage` is always populated on a completed or aborted
  run, and `run.failed.usage` on a failed one. The record includes token fields,
  cost, turns, run wall-clock `durationMs`, the last model that produced a step,
  run-scoped `attempts` across retries and fallback, per-tool counts, and
  `reported`. Retries and model fallback share one run budget; an attempt does
  not reset it.
- **Hard stop.** When usage reaches a limit, the runtime stores the tripping
  snapshot, interrupts the session and fails the run with `BUDGET_EXCEEDED`
  (`kind: "environment"`, `retryable: false`). It does not retry or fall back.
  Partial output and workspace changes are kept. The error `details` carry the
  exceeded `dimension`, the `limit`, the `usage` that tripped it and the last
  64 KiB of output. A later success or interrupted event cannot turn the stop
  into a completed or aborted run.
- **Wrap-up.** `wrapUp.at` is a fraction of every defined hard limit. When any
  dimension crosses that fraction, the runtime emits `run.wrapUp` with the
  dimension, interrupts the current turn, and sends a final-answer prompt in the
  same session. The default prompt is `DEFAULT_WRAP_UP_PROMPT`; set
  `wrapUp.prompt` to override it. The hard limits still apply to the wrap-up
  turn: if it exceeds one, the run fails `BUDGET_EXCEEDED` as usual.
  `RunResult.usage.wrapUp` records that the prompt was sent. The final output is
  the wrap-up turn's response; text deltas from the interrupted turn were
  already streamed. The wrap-up is sent at most once per run; retries and
  fallback share the same budget state.
- **Duration.** A duration deadline races host boot, model validation, run
  preparation, session usage and repository capture. If one does not settle by
  the deadline, the run fails `BUDGET_EXCEEDED`. Session removal is bounded
  best-effort cleanup: an expired removal no longer holds the run, but it does
  not replace the run's original outcome. Cleanup of a just-created session may
  continue in the background.
- **Caller abort wins.** If `input.signal` is aborted, the run reports
  `status: "aborted"`, not `BUDGET_EXCEEDED`. Budget stops are failures.
- **Unreported usage.** `reported: true` means a usage source delivered values,
  even if they are zero. A token-using attempt with zero reported cost and no
  declared all-zero pricing is `costSource: "unreported"`: `maxCost` does not
  trip on that unknown cost (except `maxCost: 0`, which still refuses), and
  `run.usage.unpriced` names the models. With `reported: false`, positive token
  limits cannot constrain the provider; turn and duration budgets still work.
  See [Unknown-cost policy](#unknown-cost-policy).
- **Accounting boundary.** Usage includes the primary session and, when the host
  exposes a session list, all descendant/subagent sessions recursively. Embedded
  and client mode therefore count `task`/`subagent` spend against the run and
  workflow budgets. Isolated mode denies those tools, so the production
  container has no descendants.
- **It is a guardrail, not a security boundary.** A provider step already in
  flight can overshoot before the next event, a custom or compromised provider
  can under-report usage, and `interrupt` is the only stop. A budget failure
  does not tear down the executable host or the isolated container set: an
  ignored interrupt keeps spending until `Foundry.close()`. Use budgets to bound
  normal operation, not to contain a hostile agent. See the
  [threat model](../security/threat-model.md).

## The first-run model check

After the host exists and before the first run in a directory, the runtime calls
the host's model list once and compares it with every configured model: all
entries of every tier (not just the default) and every explicit
`{ providerID, modelID }` override on a catalog agent. A missing model fails the
run before `run.started` with `MODEL_UNAVAILABLE` (kind `environment`) and
`details.missing` naming the unknown models; no session is created. Successful
checks are cached per directory; failures are not, so a fixed configuration is
checked again on the next run.

The check is skipped, without caching, when:

- `validateModels: false` is set on `createFoundry`;
- the host does not expose `models.list`;
- the caller supplied `RunInput.sessionID`;
- `models.list` throws or is aborted;
- the list is empty — a cold embedded host returns no models until its
  asynchronous models.dev refresh completes, so empty means "unknown", not
  "everything is missing".

A non-empty list is authoritative even while cold: a partial list from a host
whose models.dev refresh is still running can falsely report configured models
as missing before that refresh finishes, failing the run before `run.started`.
Only an entirely empty list is treated as unknown. `validateModels: false` is
the escape hatch.

The list call receives the run's signal, so aborting the run aborts the check.
The check has no internal timeout: without a signal, a hung list call blocks the
first run until it returns. Interactive callers should pass a `signal`, for
example one driven by their own timeout.

## Errors

All failures across the foundation normalize to a single `FoundryError` with a
`code`, a `message`, optional `details`, a `kind`, and a `retryable` flag.

`FoundryErrorCode` and `FoundryErrorKind` are a stable, bounded label set for
metrics and logs. Adding a code or kind is a minor-version change; renaming,
removing or changing the meaning of one is breaking. Consumers should tolerate
unknown labels from newer versions rather than treating the set as closed.

| Code | Meaning |
| --- | --- |
| `INVALID_DESCRIPTOR` | A descriptor (`defineAgent`, `defineTool`, `defineModelPolicy`, `defineWorkflow`, …), the retry config, a `CapabilitySet` or a `captureSandbox` config failed validation, or isolated mode rejected an unsupported config or run input (custom tools, a `patch`-only policy, host attachments, a caller session, capabilities or an invalid repository capture, a directory or capability root outside the workspace/run directory, or OAuth-shaped credentials). |
| `UNKNOWN_AGENT` | A run or step referenced an agent id that isn't registered. |
| `RUNTIME_BOOT_FAILED` | The OpenCode host failed to start (for example, the embedded SDK failed to initialise, client mode could not reach its server, or the isolated image, containers or readiness checks failed). |
| `RUN_FAILED` | A run failed during execution, including a capability control set/authentication failure (`kind: "environment"`). |
| `MODEL_UNAVAILABLE` | A configured or resolved model is unavailable: an unknown model at the first-run check, a missing isolated provider key or route, or a failure classified as `model_unavailable`. |
| `ARTIFACT_VALIDATION_FAILED` | A step's output was not valid structured JSON or did not satisfy its artifact schema; the message names the failing field when schema validation fails. |
| `REPO_STATE_FAILED` | A requested repository-state capture failed: not a repository, a repository root other than the run directory, a status/untracked-list cap, a timeout, a transport or control error, or an invalid response. No partial `repo` is returned. |
| `BUDGET_EXCEEDED` | A run, step or workflow budget was exhausted. A run fails with kind `environment` and is not retried; a workflow fails before starting a step whose remaining budget is exhausted. Run and step budget errors carry the dimension, limit, usage and up to 64 KiB of output; a workflow preflight error has the same dimension, limit and usage but no output. |

Isolated configuration errors are thrown by `createFoundry` before any container
starts. Container start, readiness and connection failures surface as
`run.failed` with `RUNTIME_BOOT_FAILED` before `run.started`; unsupported run
inputs fail the same way with `INVALID_DESCRIPTOR`.

`kind` is the disposition the resilience layer uses:

- `environment` — fail fast. The run is not retried or failed over. This is the
  default and covers authentication, other client errors, aborts, and unknown
  causes.
- `retryable` — a transient failure. Before any output, the run backs off and
  retries the same model.
- `model_unavailable` — the model cannot serve the run. Before any output, the
  run moves to the next candidate.

`retryable` is `true` exactly for kind `retryable` unless set explicitly, and
setting `retryable: true` without a kind implies kind `retryable`. A classified
failure — including a preparation failure — uses code `MODEL_UNAVAILABLE` when
its kind is `model_unavailable` and `RUN_FAILED` otherwise. Boot and
unknown-agent failures keep `RUNTIME_BOOT_FAILED` and `UNKNOWN_AGENT`,
respectively. `WorkflowError` and the orchestration step wrapper preserve `kind`
and `retryable`.

`classifyRunError(value)` accepts `Error`s, structured event errors, and unknown
values, reading `message`, `type`, `status`, `response.body`, `detail`,
`reason`, and the cause chain. Classification priority is:

1. `AbortError` → `environment`.
2. HTTP status 408, 425, 429, or any 5xx → `retryable`. The numeric `status`
   field wins; only when it is absent is the first 4xx/5xx code in `detail`,
   `response.body`, or `message` used.
3. HTTP status 401 or 403 → `environment` (authentication is never retried or
   failed over).
4. A `message`, `type`, `detail`, or response body where the word `model`
   appears within 64 characters of "not found", "unknown", "unavailable",
   "does not exist", or "no such"; or where "unknown", "no such", or "missing"
   appears before `model`; or where "no route" appears before `model` →
   `model_unavailable`. This covers the host's 400 `"Upstream request failed:
   Model is unavailable."` and 404 model errors.
5. Any other 4xx status → `environment`.
6. Reason `Transport` or `MalformedResponse` → `retryable`.
7. A transient phrase — timeout, timed out, rate limit, retry later, fetch
   failed, socket hang up,
   `ECONNRESET`/`ECONNREFUSED`/`ETIMEDOUT`/`ENOTFOUND`/`ENETUNREACH`/`EAI_AGAIN`,
   `UND_ERR_*` → `retryable`.
8. Otherwise → `environment`.

Explicit statuses are checked before phrase matching, and model phrases before
the generic 4xx rule, so a 401 that also mentions a timeout is not retried while
a 400 model-unavailable still falls back. An existing `FoundryError` passes
through `classifyRunError` unchanged.

Use `isFoundryError(value)` to narrow an unknown caught value. Workflow failures
are surfaced as `WorkflowError`, a `FoundryError` subclass that adds the failing
`stepID` when known.

```ts
import { FoundryError, isFoundryError } from "@atypica/foundry";

try {
  await foundry.run("assistant", { prompt: "…" });
} catch (error) {
  if (isFoundryError(error)) console.error(error.code, error.message);
  else throw error;
}
```

## Cancellation

Both `RunInput` and `WorkflowInput` accept a `signal: AbortSignal`, threaded to
the host and to every agent run. Aborting cancels in-flight work; a run that was
cancelled resolves with `status: "aborted"` rather than throwing, and a run
that fails surfaces `run.failed` / throws the normalized `FoundryError`. The
same signal bounds the first-run model check and interrupts a retry backoff.

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(), 5_000);

const result = await foundry.run("assistant", {
  prompt: "…",
  signal: controller.signal,
});
```

## See also

- [Plugins](plugins.md) — host-side event sinks, provider routes and brokered tools
- [API reference: `createFoundry`](../api/functions/createFoundry.md)
- [API reference: `FoundryConfig`](../api/interfaces/FoundryConfig.md)
- [API reference: `definePlugin`](../api/functions/definePlugin.md)
- [API reference: `FoundryPlugin`](../api/interfaces/FoundryPlugin.md)
- [API reference: `EventSink`](../api/interfaces/EventSink.md)
- [API reference: `IsolatedRuntimeOptions`](../api/interfaces/IsolatedRuntimeOptions.md)
- [API reference: `FoundryEvent`](../api/type-aliases/FoundryEvent.md)
- [API reference: `FoundryError`](../api/classes/FoundryError.md)
- [API reference: `FoundryErrorKind`](../api/type-aliases/FoundryErrorKind.md)
- [API reference: `resolveModels`](../api/functions/resolveModels.md)
- [API reference: `classifyRunError`](../api/functions/classifyRunError.md)

# Plugins

Plugins are host-side extensions declared in `foundry.config.ts`. They are
imported like any other module and run in the Foundry process with the caller's
privileges. The contract is defined in the
[plugin contract design](../superpowers/specs/2026-12-07-plugin-contract-design.md).

The contract has three kinds:

| Kind | Status | Runtime |
|---|---|---|
| Event sinks | Available | Embedded, client and isolated |
| Provider routes | Available | Isolated only |
| Brokered tools | Available | Isolated only |

Provider routes are active in isolated mode and accept a static key or a
host-side `getToken` credential source. Brokered tools give an isolated agent a
narrow capability without network access or credentials in the agent container;
the default sidecar mode executes handlers in a separate networkless broker
container, with an explicit host-mode compatibility path. Both kinds are
rejected in embedded/client mode rather than silently ignored.

## Declaring a plugin

```ts
import { defineConfig, definePlugin } from "@atypica/foundry";

const metrics = definePlugin({
  id: "atypica.metrics",
  apiVersion: 1,
  sinks: [
    {
      id: "runs",
      scopes: ["run"],
      onEvent(event) {
        if (event.scope !== "run") return;
        if (event.event.type === "run.completed") {
          console.log(event.runID, event.event.result.status);
        }
      },
    },
  ],
});

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  plugins: [metrics],
});
```

A plugin id matches `^[a-z0-9][a-z0-9._-]*$` and is unique across the config.
`apiVersion` is the literal `1`. A plugin must declare at least one non-empty
section; unknown keys are rejected. A plugin package should declare
`@atypica/foundry` as a **peer dependency** so the host has one Foundry
instance.

## Mode matrix

`scopes` defaults to every scope; `types` is an optional exact filter on the
outer event type.

| Extension kind | Embedded | Client | Isolated |
|---|---|---|---|
| `sinks` | yes | yes | yes |
| `providerRoutes` | rejected | rejected | yes |
| `brokeredTools` | rejected | rejected | yes |

An unsupported kind fails at `createFoundry`/config load with
`INVALID_DESCRIPTOR` and `details: { plugin, section, mode }`, before any host
or container starts. A package that spans modes should export separate factories
or an option that omits the unsupported sections.

## Provider routes and model metadata

A `ProviderRoute` points the isolated proxy at an upstream and carries its auth
and credential. It may also declare `models` so the generated OpenCode config
has real limits, pricing, capabilities and variants for a custom or
plugin-provided provider:

```ts
providerRoutes: [
  {
    providerID: "acme",
    baseURL: "https://api.acme.test/v1",
    modelPaths: ["/v1/chat"],
    auth: { type: "bearer" },
    credential: { async getToken() { return { token: await mint() }; } },
    package: "@ai-sdk/openai-compatible",
    settings: { includeUsage: true },
    models: [
      {
        id: "acme-large",
        aliases: ["acme-large-latest"],
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        pricing: { input: 3, output: 15 },
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        variants: [{ id: "fast", headers: { "x-mode": "fast" } }],
      },
    ],
  },
],
```

`package` selects the OpenCode provider adapter (for example an
OpenAI-compatible adapter), and `settings` adds bounded provider-level options
such as `includeUsage`. Foundry applies its proxy `baseURL` and `apiKey` after
route settings and rejects those reserved keys, so a route cannot replace the
proxy origin or token. `canonical` and `package` may be combined when a catalog
provider supplies metadata but a different adapter is needed.

Every model used on a plugin-provided route needs an entry unless the route sets
`canonical` to an OpenCode catalog provider id (such as `google-vertex`) to
inherit the bundled catalog; a missing entry fails `createFoundry` with
`MODEL_UNAVAILABLE` instead of silently using empty limits or pricing.
`runtime.modelMetadata[providerID]` declares the same shape for an explicit
unlisted provider and overrides plugin metadata by model id. Built-in providers
keep the bundled OpenCode catalog unless you override an entry.
First-party provider plugins should ship their metadata with the route. See
[the runtime guide](runtime.md#model-metadata) for the field semantics and the
[threat model](../security/threat-model.md#t21-model-metadata-isolated) for the
trust boundary.

## Event sinks

A sink is a synchronous, observer-only subscriber:

```ts
type SinkScope = "run" | "workflow" | "executor";

type SinkEvent =
  | {
      scope: "run";
      runID: string;
      workflowID?: string;
      stepID?: string;
      parallelID?: string;
      event: FoundryEvent;
    }
  | { scope: "workflow"; event: WorkflowEvent }
  | { scope: "executor"; event: ExecutorEvent };

interface EventSink {
  id: string;
  scopes?: readonly SinkScope[];
  types?: readonly string[];
  onEvent(event: SinkEvent): void;
  onError?(error: unknown, event: SinkEvent): void;
  close?(): void | Promise<void>;
}
```

- **Delivery is in-band.** Sinks receive events where the runtime emits them;
  there is no background pump. A caller that abandons a `stream()` aborts the
  run and truncates sink delivery. `run()` drains the stream, so it delivers the
  complete run sequence.
- **Run events carry `runID`** on every event, plus `workflowID`, `stepID` and
  `parallelID` when the run is a workflow step, verifier run or parallel branch.
  This makes deltas and tool events attributable under concurrent runs.
- **Workflow and executor scopes** are separate; a workflow step's run appears
  once as a run event and, nested, inside its `step.event` workflow event. That
  is intentional and not deduplicated. The executor scope receives the isolated
  boot-step events described in the [runtime guide](runtime.md#executor-events).
- **A sink cannot fail a run.** A throw is passed to `onError`; a throw there is
  swallowed, and later sinks still receive the event. Sinks have no API to
  change a run's status, output or usage. Events are passed by reference, so
  treating them as read-only is a trusted-code rule.
- **`close()` is bounded.** `Foundry.close()` tears down the host/executor
  first, then closes sinks in config order with a 5 s per-sink timeout. Errors
  are isolated, no event is delivered after close, and repeated closes are
  idempotent.

Sinks receive text deltas, tool input and results, workspace artifacts, usage
and errors. They run in the host process in every mode and can export that data
anywhere the host can reach. Treat a plugin as trusted code and a sink as a
deliberate export path.

## Brokered tools

A brokered tool is declared by a plugin and gives an isolated agent a narrow
capability without giving the agent container credentials or network. In the
default isolated sidecar mode the handler runs as a self-contained ESM bundle in
a networkless broker sidecar container. The agent sees a normal tool with a JSON
schema and reaches it through the authenticated `broker.sock`; the host frontend
checks the active run, declared tools and capabilities, enforces input/output/byte
bounds, and proxies every handler `fetch` through a core egress relay.

```ts
const httpGet = definePlugin({
  id: "atypica.http-get",
  apiVersion: 1,
  brokeredTools: [
    {
      name: "http_get",
      description: "Fetch an allowlisted documentation URL.",
      input: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      egress: { hosts: ["docs.example.com"], methods: ["GET"] },
      timeoutMs: 10_000,
      maxEgressBytes: 1_048_576,
      sidecar: {
        module: "/opt/foundry-plugins/http-get/bundle.mjs",
        export: "run",
        options: { maxBytes: 128 * 1024 },
        credentials: { API_KEY: process.env.DOCS_API_KEY ?? "replace-with-docs-token" },
      },
    },
  ],
});

// Sidecar handler bundle (bundle.mjs) shape:
export async function run(input, context) {
  context.progress("fetching");
  const response = await context.fetch(
    new URL(String(input.url), "https://docs.example.com"),
  );
  return { content: await response.text(), isError: !response.ok };
}
```

- At least one of `sidecar` or legacy `execute` is required. Isolated mode
  defaults to `runtime.broker.mode: "sidecar"` and rejects an execute-only tool
  with `INVALID_DESCRIPTOR` naming the tool; select `mode: "host"` only for the
  v1 compatibility path described below.
- Brokered tool names must be unique within and across plugins, must not
  duplicate or shadow built-in/custom tools, and must be declared by the active
  agent's `tools` list (within its capability set) before that agent can call
  them.
- `sidecar.module` is an absolute regular file, at most 4 MiB, copied into the
  broker's read-only module directory as a self-contained ESM bundle. Relative
  or external imports that are not present in the image fail validation. The
  host SHA-256-hashes the bytes and validates every unique `(module, export)`
  pair before boot; return values are checked on each call.
- `sidecar.options` is bounded, JSON-serializable, non-secret configuration (64
  KiB maximum, 32 levels deep), delivered to the handler as
  `context.options`. Put secrets in `sidecar.credentials`, not options: the
  manifest is readable inside the sidecar.
- `sidecar.credentials` accepts static strings or existing `{ getToken }`
  sources (at most 16 keys matching `^[A-Z][A-Z0-9_]*$`, 4 KiB per value and 64
  KiB total per tool). A dedicated host in-memory store resolves and refreshes
  them without writing the proxy credentials file; only the declaring tool's
  worker receives its own frozen credential map for that call. Initial failures
  fail boot with `RUNTIME_BOOT_FAILED`; later refresh failures remove that
  credential and fail future calls `RUN_FAILED`.
- `egress` in sidecar mode is enforced. Hosts are exact origins (`https://host[:port]`
  or `http://host[:port]`); a bare hostname defaults to HTTPS port 443, plaintext
  requires explicit `http://`, userinfo, paths, queries, fragments, wildcards and
  whitespace are rejected, and ports/schemes must match exactly so there is no
  HTTPS-to-HTTP downgrade. `methods` defaults to `GET` and `HEAD` and rejects
  `CONNECT`, `TRACE` and `PRI`. An omitted `egress` means no network: the first
  `context.fetch` is a policy violation that fails the call closed.
- `context.fetch` speaks HTTP(S) through the host relay; it does not follow
  redirects automatically, validates TLS certificates and hostnames/SNI, ignores
  worker-supplied `Host` headers, pins one SSRF-checked resolved address per
  request (explicit IP-literal origins are operator configuration), and counts
  request plus response bytes across all requests in the call against
  `maxEgressBytes` (default 1 MiB, allowed 1..16 MiB). Policy denials, invalid or
  expired tokens, SSRF refusals and byte/header bounds fail the call
  authoritatively even if the handler catches the `fetch` error.
- `timeoutMs` defaults to 30 s (maximum 300 s); `maxInputBytes` defaults to 64
  KiB (maximum 1 MiB) and `maxOutputBytes` to 256 KiB (maximum 4 MiB).
  Exceeding a bound fails closed without truncation. On timeout, caller abort,
  budget stop, policy violation or channel loss the supervisor terminates the
  worker process group with `SIGTERM` then `SIGKILL`; a host container-kill
  backstop removes the sidecar if the supervisor does not acknowledge
  cancellation within one second.
- `context.signal` aborts on caller abort, budget stop, deadline or channel loss,
  and `context.progress(status)` is best-effort (handler progress is clipped to 4
  KiB and thrown error text to 8 KiB so plugin output cannot break the shared
  channel). A handler cannot rely on cooperative cancellation: the process group
  is killed regardless.
- The broker sidecar uses `--network none`, a read-only root filesystem with no
  writable host bind mounts, `--cap-drop ALL`, `no-new-privileges`, read-only
  mounts for sockets, modules, manifest and token, and container memory/CPU/PID
  limits configured by `runtime.broker` (`memoryMb` default 512, `cpus` default
  1, `pidsLimit` default 256). The sidecar and its sockets exist only when at
  least one brokered tool is configured.
- `workflow` defaults to `true`. A tool that needs an agent/session context can
  set `workflow: false`; workflows reject it before starting. A workflow `tool`
  node in sidecar mode calls a trusted host invoker that lazily starts the broker
  runtime without starting an agent or proxy container, enforces the same bounds,
  deadlines, cancellation, credentials and egress, and counts sidecar bytes in
  `RunUsage.brokerEgressBytes` (aggregated into workflow usage too). See
  [Workflow tool steps](workflows.md#workflow-tool-steps).
- Calls count in `RunUsage.tools` like any other tool. `RunUsage.brokerEgressBytes`
  is optional additive accounting; budgets do not gain a byte dimension.
- `runtime.broker.mode: "host"` is the explicit v1 compatibility escape hatch for
  execute-only plugins: it runs `execute(input, context)` in the host process with
  the caller's privileges and does not enforce declarative `egress`, `maxEgressBytes`
  or hard cancellation. It is rejected outside isolated mode, and is scheduled
  for removal before 1.0 (FUP-27). Existing `apiVersion: 1` descriptors remain
  valid, but changing the isolated default to sidecar is a documented breaking
  pre-1.0 behavior change. First-party companion bundles are published in
  `@atypica/foundry-plugin-http-get@0.2.0` and
  `@atypica/foundry-plugin-github@0.2.0`; configurations that rely on their
  host-only policy/audit callbacks still select host mode until declarative
  hooks are designed (FUP-28). Sidecar
  handlers receive no generic host callback bridge; required policy/audit hooks
  need a narrowly typed declarative design (FUP-28).

The agent-facing broker starts only when at least one brokered tool is
configured. Its `broker.sock` and `broker-token` are per-instance; the token is
mounted read-only and never appears in the generated OpenCode config. The
agent-side client registers the declared tools from a read-only manifest and
forwards every call. The host-owned sidecar control and egress sockets are
mounted read-only into the broker container, mutually authenticated with a
separate per-instance sidecar token, and accept a single supervisor connection;
losing that channel fails active calls closed and removes the sidecar container.
See the [threat model](../security/threat-model.md#t18-brokered-tools-isolated)
for the residual same-container trust boundary.

## First-party `http_get`

[`@atypica/foundry-plugin-http-get`](https://github.com/atypica-uk/foundry-plugins/tree/main/packages/http-get)
adds an allowlisted `http_get` brokered tool for isolated agents:

```sh
npm install @atypica/foundry-plugin-http-get
```

```ts
import { httpGet } from "@atypica/foundry-plugin-http-get";

plugins: [
  httpGet({
    hosts: ["docs.example.com"],
    timeoutMs: 10_000,
    maxBytes: 128 * 1024,
  }),
];
```

Version 0.2.0 ships a self-contained sidecar bundle and runs in the default
isolated sidecar mode, requiring `@atypica/foundry` ^0.2.17. It supports GET and
HEAD only, requires exact hostnames (no wildcards or non-standard ports), refuses
credentials in URLs, re-checks redirects against the allowlist, and returns
bounded textual responses; binary content is refused. Sidecar mode is HTTPS-only
because declared egress origins are HTTPS, and the host-owned egress relay
enforces exact origins/methods, SSRF/DNS pinning, TLS/SNI validation and
`maxEgressBytes` (at least 1 MiB, raised with `maxBytes`). Host compatibility
mode still accepts HTTP(S) and retains the handler's preflight DNS lookup and
rebinding residual.

`authorize(request, context)` and `audit(entry)` are host-process callbacks and
host-mode only. Configuring either omits the sidecar descriptor fail-closed so
the plugin cannot silently drop its policy or audit logic; select
`runtime.broker.mode: "host"` for callback-based configurations until a narrowly
typed declarative hook is designed (FUP-28). In host mode,
`authorize(request, context)` can narrow hosts per agent or stage after the
exact host allowlist check and before DNS resolution or fetch on every redirect
hop, receiving `BrokeredToolContext` (`agentID`, `sessionID`, `runID`, `callID`,
`signal`) and failing closed unless it returns `true`. `audit(entry)` receives
the same call attribution plus method, final URL and host, status, duration,
response bytes, redirect count, policy decision and a short error label, never
response bodies. Sidecar handlers do not receive arbitrary host callbacks;
serialize policy into `options` or wait for a narrowly typed declarative hook
design (FUP-28).

## First-party GitHub API tools

[`@atypica/foundry-plugin-github`](https://github.com/atypica-uk/foundry-plugins/tree/main/packages/github)
adds a `github_api` brokered tool for isolated agents:

```sh
npm install @atypica/foundry-plugin-github
```

```ts
import { github } from "@atypica/foundry-plugin-github";

plugins: [
  github({
    token: process.env.GITHUB_TOKEN,
    writes: {
      allow: ["create_issue_comment", "create_pull_request_review"],
    },
  }),
];
```

Version 0.2.0 ships a self-contained sidecar bundle and runs in the default
isolated sidecar mode, requiring `@atypica/foundry` ^0.2.17. The token is
declared as a host-resolved `sidecar.credentials.GITHUB_TOKEN` value and lives
in host memory and the per-call broker supervisor/worker memory; the agent
container remains on
`--network none`, and sidecar handlers receive only the declaring tool's
credential map for that call. `token` accepts a static string or a refreshing
`{ getToken }` source, and defaults to `GITHUB_TOKEN`; sidecar mode resolves and
refreshes it in Foundry's in-memory sidecar credential store. The fixed
`api.github.com` origin, enabled write methods, TLS/SNI validation and
`maxEgressBytes` (at least 1 MiB, raised with `maxBytes`) are enforced by the
host egress relay. Reads are enabled by default for a fixed path allowlist on
`api.github.com`: repositories, pull requests, issues, comments, reviews, files,
commits, checks, contents, trees, labels, branches, actions runs, the
authenticated user and search. `per_page` is capped at 100 and each response is
bounded.

Writes are disabled unless named in `writes.allow`:
`create_issue`, `update_issue`, `create_issue_comment`,
`create_pull_request_review`, `add_labels`, `set_labels` and `remove_label`.

`policy(request, context)`, `writes.authorize(request, context)` and
`audit(entry)` are host-process callbacks and host-mode only. Configuring any of
them omits the sidecar descriptor fail-closed so the plugin cannot silently lose
policy, authorization or audit logic; select `runtime.broker.mode: "host"` for
callback-based configurations until a narrowly typed declarative hook is
designed (FUP-28). In host mode, `policy(request, context)` evaluates every read
and write before `writes.authorize` or any upstream call, receiving canonical
request details and the Foundry `BrokeredToolContext`; only an exact `true`
allows and any other return or throw denies fail-closed.
`writes.authorize(request, context)` can deny an enabled write before it reaches
GitHub. `audit(entry)` receives run/session/agent/call attribution, method,
path, status, duration, operation, authorization and policy decisions, and byte
counts, but never the token or request/response bodies. Absolute URLs,
non-GitHub hosts, redirects, oversized responses, timeouts and rate limits fail
closed as tool errors.

Agents must declare `github_api` in `tools`. The tool returns a JSON envelope
with `status`, `data`, an optional `next` path and rate-limit headers. Treat
repository content as untrusted prompt input and scope the GitHub token or App
installation as narrowly as the workflow allows
([threat model](../security/threat-model.md#t18-brokered-tools-isolated)).

## First-party OpenTelemetry exporter

[`@atypica/foundry-plugin-opentelemetry`](https://github.com/atypica-uk/foundry-plugins/tree/main/packages/opentelemetry)
exports OTLP traces and metrics through the event-sink contract:

```sh
npm install @atypica/foundry-plugin-opentelemetry
```

```ts
import { otel } from "@atypica/foundry-plugin-opentelemetry";

plugins: [
  otel({
    endpoint: "http://collector:4318",
    serviceName: "my-foundry",
  }),
];
```

Without options it uses `OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`,
`OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_SDK_DISABLED`; the OTLP/HTTP default is
`http://localhost:4318`.

It emits `foundry.run`, `foundry.workflow`, `foundry.step`, `foundry.verify`,
`foundry.command` and `foundry.executor.step` spans, with span events for
retries, fallbacks, budget wrap-ups, output repairs, tool calls, artifacts and
`forEach`/loop/parallel progress. Metrics cover tokens, cost, turns, tool calls
and tool errors, Foundry errors, and run/step/workflow/executor durations.
Metric labels are bounded to provider/model, tool, token type, error code and
scope; prompts, outputs, tool payloads, artifact values and run/session IDs are
not metric labels. Spans carry the run, workflow, step, session, verify and
executor IDs, and span events carry artifact names but not their values.

Instrumentation never fails a run: sink errors are swallowed and OTLP export
failures stay inside the OpenTelemetry SDK. The plugin owns its OTLP providers
and shuts them down at `Foundry.close()`; pass `{ tracer, meter }` as the second
argument to reuse existing providers. It works in embedded, client and isolated
mode. Sinks receive sensitive runtime data, so treat the collector as trusted
infrastructure ([threat model](../security/threat-model.md#t10-event-and-log-leakage)).

## First-party Vertex AI provider

[`@atypica/foundry-plugin-vertex`](https://github.com/atypica-uk/foundry-plugins/tree/main/packages/vertex)
registers the `vertex` provider route in isolated mode and mints a refreshing
OAuth token from application default credentials on the host:

```sh
npm install @atypica/foundry-plugin-vertex
```

```ts
import { vertex } from "@atypica/foundry-plugin-vertex";

plugins: [
  vertex({
    project: "my-project",
    location: "europe-west4",
  }),
];
```

`project` defaults to `GOOGLE_CLOUD_PROJECT` or `GCLOUD_PROJECT`; `location` to
`GOOGLE_CLOUD_LOCATION`, `GOOGLE_VERTEX_LOCATION` or `global`. ADC comes from
`GOOGLE_APPLICATION_CREDENTIALS`, `gcloud auth application-default login`,
workload identity or the metadata server. `keyFilename` selects a service-account
key, `scopes` defaults to cloud-platform, and `getToken` overrides the source.

The route uses the regional or global endpoint, bearer auth, and model paths
scoped to the configured project and location. It sets `canonical:
"google-vertex"` so the generated config inherits OpenCode's bundled Vertex model
metadata; pass `models` to override individual entries or `canonical: false`
with explicit metadata. The legacy `googleVertex` spelling is normalized to
`google-vertex`. The token is minted on the host, refreshed before
expiry, and never enters the agent container, generated config or event stream;
a failed or expired token is `MODEL_UNAVAILABLE`. Use a
dedicated service account with `roles/aiplatform.user` or narrower, because the
cloud-platform scope is broad and IAM is the effective restriction. Provider
routes are isolated-only
([threat model](../security/threat-model.md#t19-vertex-provider-route-credentials)).

## Capabilities and brokered tools

`validateCapabilities` accepts an additive `knownTools` list so configured
brokered tool names can appear in a run or step capability set:

```ts
validateCapabilities({ tools: ["lookup"] }, { knownTools: ["lookup"] });
```

Without `knownTools`, the same name is `INVALID_DESCRIPTOR`. `createFoundry`
passes the configured brokered names automatically, so a capability may name a
brokered tool while an unconfigured name is still rejected at run, step and
verify level. The built-in `KNOWN_TOOLS` set is unchanged.

## See also

- [Plugin contract design](../superpowers/specs/2026-12-07-plugin-contract-design.md)
- [API reference: `definePlugin`](../api/functions/definePlugin.md)
- [API reference: `FoundryPlugin`](../api/interfaces/FoundryPlugin.md)
- [API reference: `EventSink`](../api/interfaces/EventSink.md)
- [Runtime](runtime.md) — modes, events and security boundaries
- [Threat model](../security/threat-model.md)

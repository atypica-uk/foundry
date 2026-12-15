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
narrow, host-executed capability without network access or credentials in the
agent container. Both kinds are rejected in embedded/client mode rather than
silently ignored.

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

A brokered tool is declared by a plugin and executes on the host, outside the
isolated agent container. The agent sees a normal tool with a JSON schema; a
call crosses an authenticated Unix socket. The handler closes over its own
credentials and egress policy, so the agent container keeps `--network none`
and never receives either.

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
      async execute(input, context) {
        context.progress("fetching");
        const url = new URL(String((input as { url: string }).url));
        if (!allowed(url)) return { content: "blocked", isError: true };
        return { content: await fetchText(url, context.signal) };
      },
    },
  ],
});
```

- The tool must be declared in the agent's `tools` list. In isolated mode an
  omitted or empty list still means no executable tools. A per-turn
  `CapabilitySet.tools` can narrow the list but cannot add to it.
- Names are unique across built-in, custom and brokered tools. Shadowing is
  rejected rather than resolved by order.
- The handler runs in the host process with the caller's privileges. It is
  trusted code; a throw, rejection or timeout becomes a failed tool call and
  never crashes `Foundry`.
- `timeoutMs` defaults to 30 s (maximum 300 s), `maxInputBytes` to 64 KiB
  (maximum 1 MiB) and `maxOutputBytes` to 256 KiB (maximum 4 MiB). Exceeding a
  bound fails closed without truncation.
- `signal` aborts on caller abort, budget stop, deadline or channel loss. A
  handler that ignores the signal may keep running after the call has failed.
- `progress(status)` is best-effort; frames can be dropped after the call ends.
- `workflow` defaults to `true`. A tool that needs an agent/session context can
  set `workflow: false`; workflows reject it before starting.
- A workflow can call a configured brokered tool directly with a `tool` node,
  without an agent turn. The node stores the tool's content as an artifact and
  is never model-visible. See
  [Host-executed tool steps](workflows.md#host-executed-tool-steps).
- Calls count in `RunUsage.tools` like any other tool. A workflow tool step
  contributes no token, cost or turn usage, but its wall-clock time counts
  toward the workflow duration.
- `egress` is a declaration for auditing and first-party helpers. V1 cannot
  enforce it against arbitrary host code: installing a brokered tool grants the
  plugin's own egress policy, not necessarily the declared one. See the
  [threat model](../security/threat-model.md#t18-brokered-tools-isolated).

The broker starts only when at least one brokered tool is configured. Its
socket and token are per-instance; the token is mounted read-only and never
appears in the generated OpenCode config. The agent-side client registers the
declared tools from a read-only manifest and forwards every call.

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

It supports GET and HEAD only, requires exact hostnames (no wildcards or
non-standard ports), refuses credentials in URLs, resolves and rejects
private/loopback/link-local/reserved addresses before every request, re-checks
redirects against the allowlist, and returns bounded textual responses. Binary
content is refused. The plugin declares its egress hosts/methods for auditing;
the handler still runs as trusted host code.

`authorize(request, context)` can narrow hosts per agent or stage. It runs after
the exact host allowlist check and before DNS resolution or fetch on every
redirect hop, receives the Foundry `BrokeredToolContext` (`agentID`,
`sessionID`, `runID`, `callID`, `signal`), and fails closed unless it returns
`true`. `audit(entry)` receives the same call attribution plus method, final URL
and host, status, duration, response bytes, redirect count, policy decision and
a short error label, never response bodies.

## First-party GitHub API tools

[`@atypica/foundry-plugin-github`](https://github.com/atypica-uk/foundry-plugins/tree/main/packages/github)
adds a host-side `github_api` brokered tool for isolated agents:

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

The token stays in the host process; the agent container remains on
`--network none`. `token` accepts a static string or a refreshing `{ getToken }`
source, and defaults to `GITHUB_TOKEN`. Reads are enabled by default for a fixed
path allowlist on `api.github.com`: repositories, pull requests, issues,
comments, reviews, files, commits, checks, contents, trees, labels, branches,
actions runs, the authenticated user and search. `per_page` is capped at 100
and each response is bounded.

Writes are disabled unless named in `writes.allow`:
`create_issue`, `update_issue`, `create_issue_comment`,
`create_pull_request_review`, `add_labels`, `set_labels` and `remove_label`.
`policy(request, context)` evaluates every read and write before
`writes.authorize` or any upstream call, receiving canonical request details
and the Foundry `BrokeredToolContext`; only an exact `true` allows and any other
return or throw denies fail-closed. `writes.authorize(request, context)` can
deny an enabled write before it reaches GitHub. `audit(entry)` receives
run/session/agent/call attribution, method, path, status, duration, operation,
authorization and policy decisions, and byte counts, but never the token or
request/response bodies. Absolute URLs, non-GitHub hosts, redirects, oversized
responses, timeouts and rate limits fail closed as tool errors.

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

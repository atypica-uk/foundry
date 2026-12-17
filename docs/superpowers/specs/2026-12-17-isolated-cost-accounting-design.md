# Isolated cost accounting: honest cost for catalog-priced routes

**Status:** design, awaiting approval.
**Scope:** isolated runtime provider routes, generated OpenCode config, plugin
model metadata, `RunUsage` and budgets. Closes
[#235](https://github.com/atypica-uk/foundry/issues/235), reported from
[Assay #112](https://github.com/atypica-uk/assay/issues/112).

## Problem

An isolated Assay review on Vertex (`providerID: "vertex"`,
`canonical: "google-vertex"`, no explicit pricing, models from the
`anthropic/balanced` preset) reported 154,418 tokens and `$0.0000` across 19
turns. Tokens arrive; the price does not. `maxCost` therefore never trips.

### Root cause

The bundled models.dev copy in `@opencode/core` 2.5.x lists the Anthropic models
on `google-vertex` only with an `@default` suffix:

```
google-vertex: claude-opus-5-5@default, claude-sonnet-5-5@default,
               claude-haiku-5-5@default, ...   (18 Claude entries, all suffixed)
```

There is no bare `claude-sonnet-5-5`. The preset resolves to bare ids
(`vertex/claude-sonnet-5-5`), which Vertex accepts, so the calls succeed — but
OpenCode never matches them to a catalog entry. `model.cost` stays `[]`,
`calculateCost2` returns zero, and `session.usage.updated.cost` reports a
truthful-looking `0` that Foundry cannot distinguish from "free model".

Two secondary facts, both verified against `@opencode/core` 2.5.x:

- The 2.5.x bundle has **no `google-vertex-anthropic` provider**; the models.dev
  plugin filters it out. Harnesses that use
  `google-vertex-anthropic/<model>@default` run on a catalog where it exists.
- OpenCode's `canonical` inheritance is an overlay that re-copies a catalog
  model only when the provider or model is new. Relying on it for price is
  load-order-sensitive, so it is not a sound place to put the fix.

## Goals

1. A route with a known price reports a non-zero cost that matches
   tokens × declared rates, including cache read/write.
2. A token-using model with no price is visibly *unreported*, never a silent
   `$0.0000`, and `maxCost` does not trip on unknown cost.
3. A misconfigured route can fail loudly before spending, at the caller's
   choice, without making that the breaking default.
4. The version of OpenCode and the image digest are visible at startup, so the
   next "is this the catalog we think it is?" question takes one log line.

## Non-goals

- Resolving `google-vertex-anthropic` or changing which catalog names exist.
- A Foundry-shipped pricing table; pricing stays with the plugin that owns the
  route.
- Pinning the catalog (`OPENCODE_DISABLE_MODELS_FETCH`). The container already
  sets `models: { fetch: false }`; whether the embedded path differs is
  deferred (see Follow-ups).
- Provider-side price reporting. When the upstream reports a price, it wins.

## Decisions (builder-check round)

**`costSource` is provenance, not arithmetic.** `"estimated"` means a price came
from the catalog or declared config and OpenCode computed the number; Foundry
does not recompute cost itself. `"reported"` was planned as "the upstream
supplied `usage.cost`", but OpenCode's `session.usage.updated` and step events
carry no provenance field, so Foundry cannot observe it cheaply. This release
emits `"estimated"` and `"unreported"` only and records `"reported"` as a
follow-up (`docs/roadmap.md` C2).

**Runtime detection trusts a non-zero cumulative.** If a token-using attempt
reports a non-zero cost, it is priced regardless of whether the generated
config carried `cost[]` — so a `canonical` route that the catalog happens to
price reads `estimated`, never `unreported`. Only tokens with a zero cost are
`unreported`. Declared pricing controls the pre-flight `fail` check, not the
runtime label, which avoids inverting the bug we are fixing.

**`"fail"` checks the models the run can use.** At setup the selection is the
agent's model plus per-run overrides; any of those without a declared price
fails. Fallback tiers are checked lazily: before a fallback call to an unpriced
model, the run fails instead of spending. Failure is `INVALID_DESCRIPTOR`
before that call.

**The plugin change is a separate PR in `foundry-plugins`**, with its own
pinned-rate tests. Foundry's PR is `costSource`, the pricing policy, the boot
log and `/health`. Assay bumps the plugin.

**The warning event is in the stream.** `run.usage.unpriced` is a `FoundryEvent`
and propagates to `WorkflowEvent` through the orchestration adapter, so CI can
see it mid-run; the terminal `RunUsage.costSource` also carries `"unreported"`.

**Per attempt, not per run.** The event is emitted when an attempt ends with
tokens and `costSource: "unreported"`, naming the models that attempt used. A
run that retries, falls back, repairs or wraps up emits one event per such
attempt, because per-attempt cost is what the tracker actually measures and a
run-scoped name would need run-scoped provenance the tracker does not keep. A
run-level dedupe of factually-correct per-attempt events is a follow-up
(`docs/roadmap.md` F32).

## Approaches considered

**A. Plugin-emitted pricing + honest unknown (chosen).** The Vertex plugin
declares `models[].pricing` for the models it serves, keyed by the bare ids
Vertex accepts. Foundry keeps passing declared pricing into the generated
config as `cost[]` (already implemented) and adds a `costSource` so an absent
price is never mistaken for free. Source of truth stays with the plugin that
declares the route; no dependency on OpenCode's overlay order.

**B. Foundry-shipped catalog materialisation.** Foundry carries a small
`google-vertex` price table and materialises `cost[]` for any route with
`canonical: "google-vertex"`. Fixes every plugin route without a plugin
release, but Foundry becomes a second copy of models.dev to maintain, and it
still leaves non-Vertex catalogs with the same behaviour.

**C. Document the `@default` ids and fix the presets.** Cheapest; leaves every
off-preset or custom model on a silent `$0`. Rejected as the primary fix
because it does not satisfy goal 2.

**Refinement of A.** Mapping a bare id to `<id>@default` from Foundry does not
work: that catalog lives inside OpenCode and is matched by id under `canonical`.
So A does not add a Foundry lookup; it removes the need for one by making the
price explicit in the generated config.

## Design

### Vertex plugin (`foundry-plugins`)

The `vertex` route emits `models[].pricing` for each served Claude model: input,
output, and cache read/write rates per million tokens, taken from the same
`@default` catalog entries (`google-vertex`) and pinned in plugin tests. The
route keeps `canonical: "google-vertex"` for limits and capabilities, so the
bare id and the `@default` entry remain equivalent. New plugin version; Assay
bumps it.

### `costSource` on usage

`RunUsage` gains an optional field:

```ts
costSource?: "reported" | "estimated" | "unreported";
```

- `"reported"` — the upstream supplied `usage.cost` for the attempt. Reserved;
  not emitted in this release (roadmap C2).
- `"estimated"` — a price came from the catalog or declared config and
  OpenCode computed the number.
- `"unreported"` — tokens were used and the cost was zero; `cost` is `0` and
  meaningless.

It is optional and additive, so existing consumers compile unchanged; Assay
reads it to render "unknown" instead of `$0.0000`. `usageToJson` carries it so
`BUDGET_EXCEEDED` details are honest. `addRunUsage` and the orchestration
`aggregateUsage` fold it worst-wins (`unreported` > `estimated` > `reported`),
and a run whose usage predates the field keeps behaving as today.

Detection reads the cumulative cost from `session.step.started`/step events:
a token-using step with a non-zero cumulative price is `estimated` or
`reported` (never `unreported`), so it never depends on the catalog lookup.
Declared pricing from the generated config is used only by the pre-flight
`"fail"` check.

### Warn, with opt-in fail

Accepted design: warn by default, fail on request. The setting lives on
`runtime.pricing.onUnknownCost`, **not** on `Budget`, so it never enters budget
composition (`composeBudgets`, `divideBudget`, `aggregateUsage`) or the
`strictObject` budget schema.

```ts
runtime: {
  pricing?: {
    onUnknownCost?: "warn" | "fail"; // default "warn"
  };
}
```

- `"warn"` (default) — if a step used tokens with a zero cost, emit
  `run.usage.unpriced` naming `{ providerID, modelID }`, set
  `costSource: "unreported"`, and let the run continue.
- `"fail"` — the agent's model and its per-run overrides are checked at setup;
  any without a declared price fails with `INVALID_DESCRIPTOR` before the first
  provider call. Fallback tiers are checked before the call that would use them.

`maxCost` evaluates only when the folded `costSource` is `reported` or
`estimated`. When the fold is `unreported`, `maxCost` does not trip — except
`maxCost: 0`, which still refuses the run, because "forbid spending" must not
let an unknown cost through. When `costSource` is absent (embedded/client
usage), the predicate is unchanged.

### Startup version logging

`opencodeVersion` is written into the image at build time (`/opt/foundry/version.json`)
and returned additively from the container's control `/health` as
`{ ok, opencodeVersion }`. Readiness semantics are unchanged; an image without
the field is treated as unknown, not failed.

The host emits one `executor.version` event after readiness with the image
digest and version, on the existing `ExecutorEvent` boot stream. The digest is
`RepoDigests[0]` captured from the `image inspect` that `ensureImage` already
runs; the dev image has no `RepoDigests`, in which case the event reports
`unpinned: <tag>` rather than omitting the field, because a silent missing digest
is the blind spot this goal exists to close.

## Security

Pricing is trusted host/plugin configuration, not a security boundary. A wrong
or malicious rate under- or overstates cost, exactly as a wrong `pricing` entry
does today; it cannot widen the proxy model allowlist or introduce a
credential. Missing pricing fails *open for the run and closed for cost*
(tokens still count, cost reads unknown) rather than defaulting to free. The
`/health` version field exposes only package versions already inferable from
the image tag. See threat model T21.

## Testing

- Generated config carries `cost[]` for plugin-emitted pricing, including cache
  rates and tiers.
- `costSource` is `"reported"`, `"estimated"` and `"unreported"` in the three
  corresponding event shapes, `usageToJson` preserves it, and both
  `addRunUsage` and orchestration `aggregateUsage` fold it worst-wins.
- `run.usage.unpriced` fires once per unpriced model and reaches `WorkflowEvent`.
- `onUnknownCost: "warn"` runs; `"fail"` refuses setup for an unpriced selected
  model and before a fallback call to one; `maxCost` does not trip on
  `"unreported"` but `maxCost: 0` still refuses; absent `costSource` is
  unchanged.
- `/health` answers with and without `opencodeVersion` (older images), and the
  `boot` line is emitted once with `unpinned: <tag>` when there is no digest.
- Plugin (separate `foundry-plugins` PR): pinned rates for each served Claude
  model and a test that the route declares pricing for every model it lists.

## Follow-ups

- Catalog pinning and `google-vertex-anthropic`: decide whether Foundry tracks
  a catalog that has that provider, or documents its absence. `docs/roadmap.md` C1.
- `costSource: "reported"`: needs a per-step upstream-price signal the OpenCode
  event schema does not expose. `docs/roadmap.md` C2.
- Lazy `"fail"` check on the fallback path (the selected-model check lands first).
  `docs/roadmap.md` C3.
- Assay: render `costSource: "unreported"` as unknown and surface the warning;
  optionally set `onUnknownCost: "fail"` in CI.

## What is left to the builder

The event shape (`run.usage.unpriced` payload fields beyond
`{ providerID, modelID }`), how the unpriced set is de-duplicated across retries,
and whether `runtime.pricing` nests under `runtime` or sits at the isolated
options root are implementation calls. The builder may adjust them if a better
fit appears, and must note the choice in the plan.

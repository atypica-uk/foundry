# Model metadata for custom providers

**Status:** implemented in `@atypica/foundry@0.2.9` (#186).
**Scope:** isolated mode, provider routes, generated OpenCode config, model
selection and usage.

## Problem

The generated isolated config listed each model id with an empty object. A
plugin-provided route or an explicit unlisted provider therefore had no context
window, output limit, pricing, modalities or variants. OpenCode could not size
context, price usage or expose effort variants, and budgets and telemetry saw
empty values.

## Design

### Surface

`ProviderRoute` gains three optional fields:

- `canonical`: an OpenCode catalog provider id (for example `googleVertex`).
  The generated provider inherits the bundled catalog and metadata is optional.
- `models`: a list of `ModelMetadata` entries.
- `ModelMetadata` carries `id`, optional `name`, `family`, `type`, `released`
  and `aliases`, required `contextWindow` and `maxOutputTokens`, optional
  `maxInputTokens`, `pricing`, `capabilities` and `variants`.

`IsolatedRuntimeOptions.modelMetadata` accepts the same lists keyed by
`providerID` for explicit unlisted providers. A runtime entry replaces a plugin
entry for the same model id. Metadata is validated by a shared Zod schema in
`src/plugins/modelMetadata.ts`; `definePlugin` validates route metadata and
`resolveIsolatedConfig` validates runtime metadata. Unknown keys, incompatible
limits, duplicate ids or aliases, duplicate variants and non-ascending pricing
tiers are `INVALID_DESCRIPTOR`.

`ConcreteModel` and explicit `ModelRef` values gain an optional `variant`, so an
agent or a per-run override can select a declared variant. The variant reaches
`switchModel` and the generated agent model.

### Resolution

`resolveIsolatedConfig` merges plugin and runtime metadata and stores it on
`ResolvedProviderRoute.models`. For every used model on a plugin-provided or
unlisted provider without `canonical`, a lookup by canonical id or alias must
succeed; otherwise `createFoundry` fails `MODEL_UNAVAILABLE` naming the provider
and model. Built-in registry providers keep their bundled catalog and accept
metadata only as an override. Metadata for unreferenced models is validated but
inert.

### Generated config

`generateOpenCodeConfig` maps metadata to the OpenCode model config:

- `limit: { context, input?, output }`;
- `cost` as the base rate plus one context-tier entry per tier;
- `capabilities` with tools, input/output modalities, temperature and reasoning;
- `variants` with headers, body and settings;
- `name`, `family`, `type` and `releaseDate`.

Aliases become extra model keys with `modelID` pointing at the canonical id, so
either name selects the same upstream model. A route `canonical` is emitted at
the provider level so OpenCode inherits the bundled catalog.

Budgets and telemetry need no separate pricing path: OpenCode computes session
cost from the declared model cost, and Foundry already aggregates the reported
session usage. A provider that reports cost still takes precedence.

## Security

Metadata is trusted host configuration, not a security boundary. A wrong or
malicious entry can mis-size context, understate cost or advertise an
unsupported variant, but it cannot widen the proxy model-path allowlist or
introduce a credential. Missing metadata fails closed rather than defaulting to
empty limits or pricing. See threat-model T21.

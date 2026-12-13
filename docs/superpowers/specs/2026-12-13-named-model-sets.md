# Named model sets and per-step model selection

**Status:** implemented in `@atypica/foundry@0.2.11` (F31 and F27).
**Scope:** model references, config validation, workflow descriptors and the
isolated manifest.

## Problem

`ModelPolicy` has only the fixed `fast`, `balanced` and `powerful` tiers. A
pipeline needs reusable, task-specific chains (`find`, `verify`, `classify`,
`author`, ...), and a workflow step needs to select one without changing the
agent's model. Repurposing the three tiers loses the ability to have more than
three collections and makes the policy misleading.

## Design

### Named sets

`FoundryConfig.modelSets` is an optional `Record<string, ConcreteModel[]>`:

```ts
modelSets: {
  find: [
    { providerID: "anthropic", modelID: "claude-opus", variant: "default" },
    { providerID: "kimchi", modelID: "kimi-k3" },
  ],
  verify: [{ providerID: "anthropic", modelID: "claude-sonnet" }],
}
```

Each set is non-empty and ordered. Duplicate provider/model/variant entries are
rejected. Set names match `^[a-z0-9][a-z0-9._-]*$`. `defineModelSets` validates
the shape; `loadFoundryConfig` wraps failures with the config path.

`ModelRef` gains `{ set: string }` alongside `{ tier }` and explicit
`{ providerID, modelID, variant? }`. `resolveModels(ref, policy, modelSets)`
expands a set to its ordered candidates and throws `INVALID_DESCRIPTOR` for an
unknown set; `resolveModel` returns the first. Explicit refs and sets are copied
so callers cannot mutate the config.

### Resolution and isolated mode

- Agents, per-run overrides and verify nodes accept `{ set }`.
- `StepDescriptor.model` accepts `{ tier }` or `{ set }` and overrides the
  agent's model for that step. An explicit step model is rejected; use a
  one-item set. This keeps every possible step model visible to the isolated
  manifest, which is built before workflows run.
- All policy tiers and all model sets are collected into the isolated manifest
  and startup model check. Every model in a set must therefore have a provider
  route, credential and metadata where required.
- `resolveIsolatedConfig` and `buildManifest` take the sets; the generated
  config lists every set model, so a run override can switch to a set without a
  container restart.
- Existing tiers remain defaults. Sets are additive.

### Precedence

A per-run `RunInput.model` is the strongest explicit choice. A step model (or
verify model) overrides the agent model for its node. If neither is present, the
agent model applies; if the agent has none, the policy's default tier does.

## Events and usage

The model that actually served each turn is already carried on usage and the
per-run fallback/retry events. Set and step resolution do not add a new event
shape; failed attempts and fallback usage are attributed to the model that ran.

## Non-goals

- Dynamically changing a step's model from workflow state. Step refs are static
  so the isolated manifest and startup check stay complete.
- Replacing the policy tiers. Sets complement them.
- Persisting a per-set health state across runs.

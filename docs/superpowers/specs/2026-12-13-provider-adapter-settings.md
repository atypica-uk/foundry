# Provider adapter package and provider settings

**Status:** implemented in `@atypica/foundry@0.2.13` (F29).
**Scope:** provider routes, generated isolated OpenCode config, plugin
validation.

## Problem

A custom OpenAI-compatible provider may need an OpenCode adapter package and
provider-level options. For streamed usage, `includeUsage` is load-bearing:
without it, token and cost telemetry can read zero. `ProviderRoute` exposed only
`baseURL`, `auth`, `modelPaths`, `canonical` and `models`, and the generated
config wrote only `settings.baseURL` and `settings.apiKey`.

## Design

`ProviderRoute` adds:

- `package?: string` — an npm package name for the OpenCode adapter, such as
  `@ai-sdk/openai-compatible`;
- `settings?: Record<string, Json>` — provider-level settings.

The generated config emits `package` at the provider level and merges `settings`
into the provider settings. Foundry writes `baseURL` (the local proxy) and
`apiKey` (the per-instance proxy token) **after** route settings. Route settings
may not use `baseURL` or `apiKey` (case-insensitive), so they cannot replace the
proxy origin or token.

Validation:

- `package` must be an npm package name (optionally scoped).
- `settings` must be a JSON object with at most 32 keys and 16 KiB serialized.
- reserved `baseURL`/`apiKey` keys are rejected by both `definePlugin` and
  `resolveIsolatedConfig`.
- Built-in and runtime override routes keep their existing behaviour; the new
  fields are plugin-route metadata.

This is trusted host configuration. The adapter runs inside the agent
container; it is not a security boundary and does not receive a provider key.

## Non-goals

- Per-model adapter packages.
- Arbitrary provider-level fields outside `settings`.
- A first-party plugin for every OpenAI-compatible vendor; a provider-specific
  plugin can ship this route shape.

## Usage

```ts
providerRoutes: [
  {
    providerID: "kimchi",
    baseURL: "https://llm.cast.ai/openai/v1",
    modelPaths: ["/chat/completions"],
    auth: { type: "bearer" },
    credential: process.env.KIMCHI_SERVICE_KEY!,
    package: "@ai-sdk/openai-compatible",
    settings: { includeUsage: true },
    models: [/* model metadata */],
  },
]
```

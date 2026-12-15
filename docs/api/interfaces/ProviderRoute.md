[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ProviderRoute

# Interface: ProviderRoute

One provider route contributed by a plugin.

## Properties

### auth

> **auth**: [`ProviderAuth`](../type-aliases/ProviderAuth.md)

How the proxy authenticates the upstream request.

***

### baseURL

> **baseURL**: `string`

The upstream base URL; http(s) only, without credentials, query or fragment.

***

### canonical?

> `optional` **canonical?**: `string`

An OpenCode catalog provider id to inherit models and metadata from, such
as `google-vertex`. When set, `models` is optional and the catalog supplies
defaults; explicit entries still override individual models.

***

### credential?

> `optional` **credential?**: [`CredentialSource`](../type-aliases/CredentialSource.md)

Required when auth is not `none`; a static key or a refreshing source.

***

### modelPaths

> **modelPaths**: `string`[]

The proxy model paths this route allows.

***

### models?

> `optional` **models?**: [`ModelMetadata`](ModelMetadata.md)[]

Model metadata for the provider. Required for every model used on a
plugin-provided route without a `canonical` catalog source; missing
metadata fails as `MODEL_UNAVAILABLE` instead of silently using empty
limits or pricing.

***

### package?

> `optional` **package?**: `string`

An OpenCode provider adapter package, such as
`@ai-sdk/openai-compatible`. Omitted means the built-in/canonical
adapter.

***

### providerID

> **providerID**: `string`

The providerID used by the model policy and agent descriptors.

***

### settings?

> `optional` **settings?**: `Record`\<`string`, [`Json`](../type-aliases/Json.md)\>

Provider-level settings emitted after Foundry's `baseURL` and `apiKey`.
Trusted host configuration; the reserved `baseURL` and `apiKey` keys are
rejected so a route cannot replace the proxy origin or token.

[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / FoundryConfig

# Interface: FoundryConfig

The top-level configuration for `createFoundry`.

## Properties

### agents?

> `optional` **agents?**: [`AgentsConfig`](../type-aliases/AgentsConfig.md)

***

### modelPolicy

> **modelPolicy**: `object`

#### defaultTier

> **defaultTier**: `"fast"` \| `"balanced"` \| `"powerful"` = `modelTierSchema`

#### tiers

> **tiers**: `object`

##### tiers.balanced

> **balanced**: \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \} \| `object`[] = `tierModelsSchema`

##### tiers.fast

> **fast**: \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \} \| `object`[] = `tierModelsSchema`

##### tiers.powerful

> **powerful**: \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \} \| `object`[] = `tierModelsSchema`

***

### modelSets?

> `optional` **modelSets?**: `Record`\<`string`, `object`[]\>

Named, task-specific ordered fallback lists referenced with `{ set: "name" }`.

***

### plugins?

> `optional` **plugins?**: [`FoundryPlugin`](FoundryPlugin.md)[]

Host-side plugin extensions; provider routes and brokered tools are isolated-only.

***

### retry?

> `optional` **retry?**: `Partial`\<[`RetryConfig`](RetryConfig.md)\>

Retry policy for transient run failures; resolved against the defaults at creation.

***

### runtime?

> `optional` **runtime?**: [`RuntimeOptions`](../type-aliases/RuntimeOptions.md)

***

### tools?

> `optional` **tools?**: [`ToolDescriptor`](ToolDescriptor.md)[]

***

### validateModels?

> `optional` **validateModels?**: `boolean`

Check every configured model against the host before the first run in a directory. Defaults to `true`.

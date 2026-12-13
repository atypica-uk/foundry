[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / Foundry

# Interface: Foundry

The runtime handle: run/stream agents over the configured catalog and model policy.

## Properties

### agents

> `readonly` **agents**: `ReadonlyMap`\<`string`, \{ `description`: `string`; `id`: `string`; `maxTokens?`: `number`; `metadata?`: `Record`\<`string`, `unknown`\>; `mode?`: `"primary"` \| `"subagent"`; `model?`: \{ `tier`: `"fast"` \| `"balanced"` \| `"powerful"`; \} \| \{ `set`: `string`; \} \| \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \}; `name?`: `string`; `permissions?`: `object`[]; `system`: `string`; `temperature?`: `number`; `tools?`: `string`[]; \}\>

***

### instanceID

> `readonly` **instanceID**: `string` \| `undefined`

The isolated executor instance ID after the first isolated start; undefined
in embedded/client mode and before the isolated runtime starts.

***

### mode

> `readonly` **mode**: `"embedded"` \| `"client"` \| `"isolated"`

The configured runtime mode.

## Methods

### close()

> **close**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

***

### run()

> **run**(`agent`, `input`): `Promise`\<[`RunResult`](RunResult.md)\>

#### Parameters

##### agent

`string` \| \{ `description`: `string`; `id`: `string`; `maxTokens?`: `number`; `metadata?`: `Record`\<`string`, `unknown`\>; `mode?`: `"primary"` \| `"subagent"`; `model?`: \{ `tier`: `"fast"` \| `"balanced"` \| `"powerful"`; \} \| \{ `set`: `string`; \} \| \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \}; `name?`: `string`; `permissions?`: `object`[]; `system`: `string`; `temperature?`: `number`; `tools?`: `string`[]; \}

##### input

[`RunInput`](RunInput.md)

#### Returns

`Promise`\<[`RunResult`](RunResult.md)\>

***

### runCommand()

> **runCommand**(`input`): `Promise`\<[`CommandResult`](CommandResult.md)\>

Runs a command in the runtime's trust domain.

#### Parameters

##### input

[`CommandInput`](CommandInput.md)

#### Returns

`Promise`\<[`CommandResult`](CommandResult.md)\>

***

### stream()

> **stream**(`agent`, `input`): `AsyncIterable`\<[`FoundryEvent`](../type-aliases/FoundryEvent.md)\>

#### Parameters

##### agent

`string` \| \{ `description`: `string`; `id`: `string`; `maxTokens?`: `number`; `metadata?`: `Record`\<`string`, `unknown`\>; `mode?`: `"primary"` \| `"subagent"`; `model?`: \{ `tier`: `"fast"` \| `"balanced"` \| `"powerful"`; \} \| \{ `set`: `string`; \} \| \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \}; `name?`: `string`; `permissions?`: `object`[]; `system`: `string`; `temperature?`: `number`; `tools?`: `string`[]; \}

##### input

[`RunInput`](RunInput.md)

#### Returns

`AsyncIterable`\<[`FoundryEvent`](../type-aliases/FoundryEvent.md)\>

***

### subscribeExecutor()

> **subscribeExecutor**(`listener`): () => `void`

Subscribes to isolated executor boot-step events. Returns an unsubscribe
function. Listeners are live-only: events emitted before the subscription
are not replayed, listener errors are swallowed, and no event is delivered
after `close()`.

#### Parameters

##### listener

(`event`) => `void`

#### Returns

() => `void`

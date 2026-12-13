[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / defineAgent

# Function: defineAgent()

> **defineAgent**(`input`): `object`

Validates and returns an `AgentDescriptor`; throws `FoundryError("INVALID_DESCRIPTOR")` on invalid input.

## Parameters

### input

`unknown`

## Returns

`object`

### description

> **description**: `string`

### id

> **id**: `string`

### maxTokens?

> `optional` **maxTokens?**: `number`

### metadata?

> `optional` **metadata?**: `Record`\<`string`, `unknown`\>

### mode?

> `optional` **mode?**: `"primary"` \| `"subagent"`

### model?

> `optional` **model?**: \{ `tier`: `"fast"` \| `"balanced"` \| `"powerful"`; \} \| \{ `set`: `string`; \} \| \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \}

### name?

> `optional` **name?**: `string`

### permissions?

> `optional` **permissions?**: `object`[]

### system

> **system**: `string`

### temperature?

> `optional` **temperature?**: `number`

### tools?

> `optional` **tools?**: `string`[]

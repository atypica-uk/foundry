[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / RunUsage

# Interface: RunUsage

Token/cost usage for a run.

## Properties

### attempts?

> `optional` **attempts?**: `number`

***

### brokerEgressBytes?

> `optional` **brokerEgressBytes?**: `number`

Request plus response body bytes sent through the broker sidecar egress relay.

***

### cacheReadTokens?

> `optional` **cacheReadTokens?**: `number`

***

### cacheWriteTokens?

> `optional` **cacheWriteTokens?**: `number`

***

### cost

> **cost**: `number`

***

### costSource?

> `optional` **costSource?**: [`CostSource`](../type-aliases/CostSource.md)

`"estimated"` catalog/config-derived, `"unreported"` tokens with no price.

***

### durationMs?

> `optional` **durationMs?**: `number`

***

### inputTokens

> **inputTokens**: `number`

***

### model?

> `optional` **model?**: `object`

#### modelID

> **modelID**: `string`

#### providerID

> **providerID**: `string`

#### variant?

> `optional` **variant?**: `string`

***

### outputTokens

> **outputTokens**: `number`

***

### reasoningTokens?

> `optional` **reasoningTokens?**: `number`

***

### repairs?

> `optional` **repairs?**: `number`

The number of structured-output repair turns sent.

***

### reported?

> `optional` **reported?**: `boolean`

***

### tools?

> `optional` **tools?**: `Record`\<`string`, \{ `completed`: `number`; `failed`: `number`; `started`: `number`; \}\>

***

### totalTokens?

> `optional` **totalTokens?**: `number`

***

### turns?

> `optional` **turns?**: `number`

***

### wrapUp?

> `optional` **wrapUp?**: `boolean`

True when the run sent a budget wrap-up prompt.

[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ModelPricing

# Interface: ModelPricing

Token pricing in US dollars per million tokens.

## Properties

### cache?

> `optional` **cache?**: `object`

Optional cache read/write prices per million tokens.

#### read?

> `optional` **read?**: `number`

#### write?

> `optional` **write?**: `number`

***

### input

> **input**: `number`

Input-token price per million tokens.

***

### output

> **output**: `number`

Output-token price per million tokens.

***

### tiers?

> `optional` **tiers?**: `object`[]

Optional context-size tiers. Each tier applies at or above its
`contextWindow` and overrides the base rates.

#### cache?

> `optional` **cache?**: `object`

##### cache.read?

> `optional` **read?**: `number`

##### cache.write?

> `optional` **write?**: `number`

#### contextWindow

> **contextWindow**: `number`

#### input

> **input**: `number`

#### output

> **output**: `number`

[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ForEachDescriptor

# Interface: ForEachDescriptor

A `forEach` node: runs its body once per item in a runtime array artifact.

## Properties

### budget?

> `optional` **budget?**: [`Budget`](Budget.md)

Limits for each item, composed narrow-only with the remaining workflow budget.

***

### concurrency?

> `optional` **concurrency?**: `number`

How many items may run at once; an integer from 1 to 16, default 1.

***

### id

> **id**: `string`

***

### items

> **items**: `string` \| ((`ctx`) => `unknown`)

An artifact name or resolver returning the array to iterate.

***

### produces

> **produces**: [`ArtifactSpec`](ArtifactSpec.md)

The collected results, in input order.

***

### steps

> **steps**: [`ForEachStep`](../type-aliases/ForEachStep.md)[]

Body nodes; atomic steps, loops, nested `forEach` and parallel groups.

***

### type

> **type**: `"forEach"`

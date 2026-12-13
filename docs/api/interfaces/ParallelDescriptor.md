[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ParallelDescriptor

# Interface: ParallelDescriptor

A parallel node: runs its branches concurrently and waits for all to settle.

## Properties

### id

> **id**: `string`

***

### steps

> **steps**: [`ParallelStep`](../type-aliases/ParallelStep.md)[]

Branches are agent steps or verify nodes. A verify branch reads only
findings available before the group and runs its verifier pool inside the
branch. Additive budget dimensions (cost, tokens, turns) are divided across
branches; duration is shared wall-clock. Branches stay atomic: a parallel
group may sit inside a loop or `forEach` body, but its own branches cannot
be containers. Use a `forEach` to fan out per item.

***

### type

> **type**: `"parallel"`

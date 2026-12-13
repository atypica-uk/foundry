[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / WorkflowDescriptor

# Interface: WorkflowDescriptor

A declarative workflow definition.

## Properties

### description?

> `optional` **description?**: `string`

***

### id

> **id**: `string`

***

### output?

> `optional` **output?**: `string` \| `string`[]

***

### policy?

> `optional` **policy?**: [`WorkflowPolicy`](WorkflowPolicy.md)

Default retry and continue-on-error policies for atomic nodes.

***

### steps

> **steps**: [`WorkflowNode`](../type-aliases/WorkflowNode.md)[]

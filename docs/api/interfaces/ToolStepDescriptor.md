[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ToolStepDescriptor

# Interface: ToolStepDescriptor

A host-executed brokered-tool node: calls a configured tool and stores its content.

## Properties

### continueOnError?

> `optional` **continueOnError?**: `boolean`

***

### failOnError?

> `optional` **failOnError?**: `boolean`

When false, an error result is stored and the workflow continues. Defaults true.

***

### id

> **id**: `string`

***

### input?

> `optional` **input?**: `unknown`

The tool input; defaults to an empty object.

***

### produces

> **produces**: [`ArtifactSpec`](ArtifactSpec.md)

***

### retry?

> `optional` **retry?**: `Partial`\<[`RetryConfig`](RetryConfig.md)\>

***

### tool

> **tool**: `string`

The configured brokered tool name.

***

### type

> **type**: `"tool"`

***

### when?

> `optional` **when?**: (`ctx`) => `boolean`

#### Parameters

##### ctx

[`WorkflowContext`](WorkflowContext.md)

#### Returns

`boolean`

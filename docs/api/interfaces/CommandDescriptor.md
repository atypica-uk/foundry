[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / CommandDescriptor

# Interface: CommandDescriptor

A harness-run command node: runs in the runtime's trust domain and stores its full result.

## Properties

### args?

> `optional` **args?**: `string`[]

***

### command

> **command**: `string`

***

### continueOnError?

> `optional` **continueOnError?**: `boolean`

Record a failed command and continue with the next workflow node.

***

### cwd?

> `optional` **cwd?**: `string`

A path relative to the run directory without `..`; defaults to `"."`.

***

### failOnError?

> `optional` **failOnError?**: `boolean`

When false, a completed non-zero/signal result is stored and the workflow continues.

***

### id

> **id**: `string`

***

### produces

> **produces**: [`ArtifactSpec`](ArtifactSpec.md)

***

### retry?

> `optional` **retry?**: `Partial`\<[`RetryConfig`](RetryConfig.md)\>

Retry this command on failure. `attempts` counts the first run; `attempts:
1` disables retries. Overrides `workflow.policy.retry`.

***

### timeoutMs?

> `optional` **timeoutMs?**: `number`

The command deadline; defaults to the runtime default and must be an integer within bounds.

***

### type

> **type**: `"command"`

***

### when?

> `optional` **when?**: (`ctx`) => `boolean`

#### Parameters

##### ctx

[`WorkflowContext`](WorkflowContext.md)

#### Returns

`boolean`

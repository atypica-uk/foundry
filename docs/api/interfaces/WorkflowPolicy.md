[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / WorkflowPolicy

# Interface: WorkflowPolicy

Default policies for a workflow's atomic nodes. A node's own `retry` and
`continueOnError` override them.

## Properties

### continueOnError?

> `optional` **continueOnError?**: `boolean`

Record a failed atomic node and continue with the next workflow node.

***

### retry?

> `optional` **retry?**: `Partial`\<[`RetryConfig`](RetryConfig.md)\>

Retry a failed atomic node. Omitted means no workflow-level retry; the
runtime's own retry and model fallback still apply inside each run.

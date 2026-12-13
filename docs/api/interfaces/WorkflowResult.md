[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / WorkflowResult

# Interface: WorkflowResult

The result of a workflow run.

## Properties

### artifacts

> **artifacts**: `Record`\<`string`, `unknown`\>

***

### failures?

> `optional` **failures?**: [`WorkflowNodeFailure`](WorkflowNodeFailure.md)[]

Failures tolerated by `continueOnError`, in execution order.

***

### loops?

> `optional` **loops?**: `Record`\<`string`, \{ `converged`: `boolean`; `iterations`: `number`; \}\>

Per-loop status; a loop inside `forEach` is keyed
`<forEachID>:<itemIndex>:<loopID>`, prefixed by outer item segments when
nested deeper (for example `tasks[1]:checks:0:review`).

***

### output

> **output**: `unknown`

***

### status

> **status**: `"completed"` \| `"aborted"`

***

### usage?

> `optional` **usage?**: [`RunUsage`](RunUsage.md)

Aggregate usage for the workflow; always populated, optional so existing literals keep compiling.

***

### workflowID

> **workflowID**: `string`

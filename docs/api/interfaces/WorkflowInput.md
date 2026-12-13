[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / WorkflowInput

# Interface: WorkflowInput

Input to a workflow run.

## Properties

### artifacts?

> `optional` **artifacts?**: `Record`\<`string`, `unknown`\>

Values for the workflow's declared `inputs`. Every declared input must be
present and no extra names are accepted.

***

### budget?

> `optional` **budget?**: [`Budget`](Budget.md)

Limits for the whole workflow; step budgets compose narrow-only with the remaining workflow budget.

***

### capabilities?

> `optional` **capabilities?**: [`CapabilitySet`](CapabilitySet.md)

Narrow every step's capabilities; step capabilities are intersected with this baseline.

***

### directory?

> `optional` **directory?**: `string`

***

### files?

> `optional` **files?**: [`Attachment`](Attachment.md)[]

***

### prompt

> **prompt**: `string`

***

### signal?

> `optional` **signal?**: `AbortSignal`

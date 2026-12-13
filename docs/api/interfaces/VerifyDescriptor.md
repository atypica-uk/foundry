[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / VerifyDescriptor

# Interface: VerifyDescriptor

A verify node: runs one read-only verifier per finding and stores the aggregate.

## Properties

### agent

> **agent**: `string`

***

### budget?

> `optional` **budget?**: [`Budget`](Budget.md)

Limits for each verifier run, composed narrow-only with the workflow budget.

***

### capabilities?

> `optional` **capabilities?**: [`CapabilitySet`](CapabilitySet.md)

Narrows the verifier capability set, intersected with the workflow baseline.

***

### concurrency?

> `optional` **concurrency?**: `number`

The verifier pool bound; an integer from 1 to 16, default 4.

***

### continueOnError?

> `optional` **continueOnError?**: `boolean`

Record a failed verify node and continue with the next workflow node.

***

### findings

> **findings**: `string` \| [`FindingsResolver`](../type-aliases/FindingsResolver.md)

The findings artifact name, or a resolver that computes findings from the
current context. The resolver result must be a `string[]` or
`{ findings: string[] }`.

***

### id

> **id**: `string`

***

### mode?

> `optional` **mode?**: `"verify"` \| `"refute"`

Confirm findings (default) or actively try to refute them.

***

### model?

> `optional` **model?**: \{ `tier`: `"fast"` \| `"balanced"` \| `"powerful"`; \} \| \{ `set`: `string`; \} \| \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \}

Overrides the verifier agent's model for this node's runs. In isolated mode
the model must already be configured through the policy or an agent
descriptor.

***

### produces

> **produces**: [`ArtifactSpec`](ArtifactSpec.md)

The aggregate artifact; `schema` is validation-only.

***

### prompt?

> `optional` **prompt?**: (`ctx`) => `string`

Builds the scenario for one finding; the framework appends the reply suffix.

#### Parameters

##### ctx

[`VerifyPromptContext`](VerifyPromptContext.md)

#### Returns

`string`

***

### retry?

> `optional` **retry?**: `Partial`\<[`RetryConfig`](RetryConfig.md)\>

Retry a failed verify node. `attempts` counts the first run; `attempts: 1`
disables retries. Overrides `workflow.policy.retry`.

***

### system?

> `optional` **system?**: [`RunSystemInstruction`](RunSystemInstruction.md)

Extra system instructions for each verifier run; append only.

***

### type

> **type**: `"verify"`

***

### when?

> `optional` **when?**: (`ctx`) => `boolean`

#### Parameters

##### ctx

[`WorkflowContext`](WorkflowContext.md)

#### Returns

`boolean`

[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / StepDescriptor

# Interface: StepDescriptor

A single agent step: consumes/produces artifacts, builds a prompt, optionally
skipped by `when`. The `type` discriminator may be omitted or set to `"step"`.

## Properties

### agent

> **agent**: `string`

***

### budget?

> `optional` **budget?**: [`Budget`](Budget.md)

Limits for this step's run, composed narrow-only with the remaining workflow budget.

***

### capabilities?

> `optional` **capabilities?**: [`CapabilitySet`](CapabilitySet.md) \| ((`ctx`) => [`CapabilitySet`](CapabilitySet.md))

Narrow this step's capabilities; resolved after `when` and intersected with the workflow baseline.

***

### capture?

> `optional` **capture?**: [`RepoCapture`](../type-aliases/RepoCapture.md)[] \| `"all"`

Capture the repository state after this step and store it as the
`<step.id>.repo` artifact. Isolated mode captures inside the agent
container; embedded and client modes use a one-shot, networkless,
read-only capture container. Rejected inside a `parallel` node. In a loop
the capture happens after the step each iteration and overwrites the
artifact, so place the capturing step last: a skipped final iteration
leaves the previous artifact. `"all"` selects every field.

***

### consumes?

> `optional` **consumes?**: `string`[]

***

### continueOnError?

> `optional` **continueOnError?**: `boolean`

Record a failed step and continue with the next workflow node. The step
produces no artifact; guard downstream steps with `when`.

***

### id

> **id**: `string`

***

### model?

> `optional` **model?**: \{ `tier`: `"fast"` \| `"balanced"` \| `"powerful"`; \} \| \{ `set`: `string`; \} \| \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \}

A model tier or named model set for this step, overriding the agent's model.
Use a one-item model set for a one-off explicit model so the isolated
manifest and startup model check can see it.

***

### produces

> **produces**: [`ArtifactSpec`](ArtifactSpec.md)

***

### prompt

> **prompt**: (`ctx`) => `string`

#### Parameters

##### ctx

[`WorkflowContext`](WorkflowContext.md)

#### Returns

`string`

***

### retry?

> `optional` **retry?**: `Partial`\<[`RetryConfig`](RetryConfig.md)\>

Retry this step on failure, on top of the runtime's retry and model
fallback. `attempts` counts the first run; `attempts: 1` disables retries.
Overrides `workflow.policy.retry`.

***

### system?

> `optional` **system?**: [`RunSystemInstruction`](RunSystemInstruction.md) \| ((`ctx`) => [`RunSystemInstruction`](RunSystemInstruction.md))

Extra system instructions for this step's run; append only.

***

### type?

> `optional` **type?**: `"step"`

The step discriminator: only `"step"` is accepted; any other `type` is rejected.

***

### when?

> `optional` **when?**: (`ctx`) => `boolean`

#### Parameters

##### ctx

[`WorkflowContext`](WorkflowContext.md)

#### Returns

`boolean`

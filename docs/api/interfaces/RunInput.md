[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / RunInput

# Interface: RunInput

Input to a single agent run.

## Properties

### budget?

> `optional` **budget?**: [`Budget`](Budget.md)

Limits applied to the whole run, including retries and model fallback.

***

### capabilities?

> `optional` **capabilities?**: [`CapabilitySet`](CapabilitySet.md)

Narrow the agent manifest for this run; only supported in isolated mode.

***

### capture?

> `optional` **capture?**: [`RepoCapture`](../type-aliases/RepoCapture.md)[] \| `"all"`

Capture repository state after a successful run. Isolated mode captures in
the agent container; embedded and client modes use a one-shot read-only
sandbox container. `"all"` selects every field.

***

### directory?

> `optional` **directory?**: `string`

***

### files?

> `optional` **files?**: [`Attachment`](Attachment.md)[]

***

### model?

> `optional` **model?**: \{ `tier`: `"fast"` \| `"balanced"` \| `"powerful"`; \} \| \{ `set`: `string`; \} \| \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \}

Overrides the agent's model for this run, resolved through the model
policy. Shape-validated at run time; availability is checked when the
session switches model, and the override is not part of the startup model
check. In isolated mode the model must already be configured through the
policy or an agent descriptor.

***

### output?

> `optional` **output?**: [`StructuredOutputSpec`](StructuredOutputSpec.md)

Validate the final output and optionally send bounded repair turns.

***

### prompt

> **prompt**: `string`

***

### sessionID?

> `optional` **sessionID?**: `string`

***

### signal?

> `optional` **signal?**: `AbortSignal`

***

### system?

> `optional` **system?**: [`RunSystemInstruction`](RunSystemInstruction.md)

Additional system instructions for this run; appended to the agent's system prompt.

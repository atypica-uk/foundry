[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / BrokeredToolContext

# Interface: BrokeredToolContext

Context passed to a brokered tool handler.

## Extended by

- [`BrokeredToolSidecarContext`](BrokeredToolSidecarContext.md)

## Properties

### agentID

> **agentID**: `string`

The agent descriptor resolved by the host for that session.

***

### callID

> **callID**: `string`

The unique id of this tool call.

***

### runID

> **runID**: `string`

The run that invoked the tool.

***

### sessionID

> **sessionID**: `string`

The OpenCode session that invoked the tool.

***

### signal

> **signal**: `AbortSignal`

Aborts on caller abort, budget stop, deadline, or channel loss.

## Methods

### progress()

> **progress**(`status`): `void`

Best-effort progress; frames may be dropped after the call ends.

#### Parameters

##### status

`string`

#### Returns

`void`

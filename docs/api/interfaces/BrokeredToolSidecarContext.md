[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / BrokeredToolSidecarContext

# Interface: BrokeredToolSidecarContext

Context passed to a brokered tool handler running in a broker sidecar.

## Extends

- [`BrokeredToolContext`](BrokeredToolContext.md)

## Properties

### agentID

> **agentID**: `string`

The agent descriptor resolved by the host for that session.

#### Inherited from

[`BrokeredToolContext`](BrokeredToolContext.md).[`agentID`](BrokeredToolContext.md#agentid)

***

### callID

> **callID**: `string`

The unique id of this tool call.

#### Inherited from

[`BrokeredToolContext`](BrokeredToolContext.md).[`callID`](BrokeredToolContext.md#callid)

***

### credentials

> **credentials**: `Readonly`\<`Record`\<`string`, `string`\>\>

Credentials declared for this tool and this call only.

***

### fetch

> **fetch**: (`input`, `init?`) => `Promise`\<`Response`\>

HTTP(S) fetch constrained by the tool's egress policy and call bounds.

#### Parameters

##### input

`string` \| `URL` \| `Request`

##### init?

`RequestInit`

#### Returns

`Promise`\<`Response`\>

***

### options

> **options**: [`Json`](../type-aliases/Json.md) \| `undefined`

The tool's serializable, non-secret options.

***

### runID

> **runID**: `string`

The run that invoked the tool.

#### Inherited from

[`BrokeredToolContext`](BrokeredToolContext.md).[`runID`](BrokeredToolContext.md#runid)

***

### sessionID

> **sessionID**: `string`

The OpenCode session that invoked the tool.

#### Inherited from

[`BrokeredToolContext`](BrokeredToolContext.md).[`sessionID`](BrokeredToolContext.md#sessionid)

***

### signal

> **signal**: `AbortSignal`

Aborts on caller abort, budget stop, deadline, or channel loss.

#### Inherited from

[`BrokeredToolContext`](BrokeredToolContext.md).[`signal`](BrokeredToolContext.md#signal)

## Methods

### progress()

> **progress**(`status`): `void`

Best-effort progress; frames may be dropped after the call ends.

#### Parameters

##### status

`string`

#### Returns

`void`

#### Inherited from

[`BrokeredToolContext`](BrokeredToolContext.md).[`progress`](BrokeredToolContext.md#progress)

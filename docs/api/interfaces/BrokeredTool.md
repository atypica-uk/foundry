[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / BrokeredTool

# Interface: BrokeredTool

One tool whose handler runs outside the agent container.

## Properties

### description

> **description**: `string`

The model-visible description.

***

### egress?

> `optional` **egress?**: `object`

Sidecar HTTP(S) egress policy: exact origins (`https://host[:port]`,
`http://host[:port]`) or bare hostnames (default HTTPS). Methods default to
`GET` and `HEAD`. In sidecar mode an omitted policy allows no network.
Legacy host-mode handlers keep their own policy and are not constrained by
this declaration.

#### hosts

> **hosts**: `string`[]

#### methods?

> `optional` **methods?**: `string`[]

***

### input

> **input**: [`JSONSchema`](../type-aliases/JSONSchema.md)

The JSON Schema for the tool input.

***

### maxEgressBytes?

> `optional` **maxEgressBytes?**: `number`

Per-call sidecar request plus response body byte cap; default 1 MiB,
allowed 1..16 MiB. Legacy host-mode tools do not enforce it.

***

### maxInputBytes?

> `optional` **maxInputBytes?**: `number`

The input size bound; default 64 KiB, hard maximum 1 MiB.

***

### maxOutputBytes?

> `optional` **maxOutputBytes?**: `number`

The output size bound; default 256 KiB, hard maximum 4 MiB.

***

### name

> **name**: `string`

The model-visible tool name; it must not shadow a built-in or custom tool.

***

### namespace?

> `optional` **namespace?**: `string`

An optional OpenCode tool namespace.

***

### sidecar?

> `optional` **sidecar?**: [`SidecarBrokeredTool`](SidecarBrokeredTool.md)

Sidecar handler descriptor; required with the default
`runtime.broker.mode: "sidecar"`.

***

### timeoutMs?

> `optional` **timeoutMs?**: `number`

The call deadline; default 30_000, hard maximum 300_000.

***

### workflow?

> `optional` **workflow?**: `boolean`

Whether a workflow `tool` step may call the handler directly. Defaults to
true; set false for a tool that requires an agent/session context.

## Methods

### execute()?

> `optional` **execute**(`input`, `context`): `Promise`\<[`ToolResult`](ToolResult.md)\>

Legacy v1 host handler; honoured only with
`runtime.broker.mode: "host"`.

#### Parameters

##### input

`unknown`

##### context

[`BrokeredToolContext`](BrokeredToolContext.md)

#### Returns

`Promise`\<[`ToolResult`](ToolResult.md)\>

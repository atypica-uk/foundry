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

A declarative egress policy for auditing and first-party helpers.

#### hosts

> **hosts**: `string`[]

#### methods?

> `optional` **methods?**: `string`[]

***

### input

> **input**: [`JSONSchema`](../type-aliases/JSONSchema.md)

The JSON Schema for the tool input.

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

### timeoutMs?

> `optional` **timeoutMs?**: `number`

The call deadline; default 30_000, hard maximum 300_000.

***

### workflow?

> `optional` **workflow?**: `boolean`

Whether a workflow `tool` step may call the handler directly. Defaults to
true; set false for a tool that requires an agent/session context.

## Methods

### execute()

> **execute**(`input`, `context`): `Promise`\<[`ToolResult`](ToolResult.md)\>

Runs host-side and holds its own credentials and egress policy.

#### Parameters

##### input

`unknown`

##### context

[`BrokeredToolContext`](BrokeredToolContext.md)

#### Returns

`Promise`\<[`ToolResult`](ToolResult.md)\>

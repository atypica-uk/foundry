[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ModelCapabilities

# Interface: ModelCapabilities

What one model accepts and supports.

## Properties

### input?

> `optional` **input?**: `string`[]

Accepted input modalities, such as `text`, `image`, `audio`, `video` or `pdf`.

***

### output?

> `optional` **output?**: `string`[]

Produced output modalities, such as `text` or `image`.

***

### reasoning?

> `optional` **reasoning?**: \{ `supported`: `false`; \} \| \{ `budget?`: \{ `max?`: `number`; `min?`: `number`; \}; `effort?`: `string`[]; `supported`: `true`; `toggle?`: `boolean`; \}

Reasoning, effort and thinking-budget support.

#### Union Members

##### Type Literal

\{ `supported`: `false`; \}

***

##### Type Literal

\{ `budget?`: \{ `max?`: `number`; `min?`: `number`; \}; `effort?`: `string`[]; `supported`: `true`; `toggle?`: `boolean`; \}

##### budget?

> `optional` **budget?**: `object`

A token budget range for reasoning.

###### budget.max?

> `optional` **max?**: `number`

###### budget.min?

> `optional` **min?**: `number`

##### effort?

> `optional` **effort?**: `string`[]

Named effort levels, such as `low`, `medium` or `high`.

##### supported

> **supported**: `true`

##### toggle?

> `optional` **toggle?**: `boolean`

Whether reasoning can be toggled on and off.

***

### temperature?

> `optional` **temperature?**: `boolean`

Whether the model accepts a temperature setting.

***

### tools?

> `optional` **tools?**: `boolean`

Whether the model supports tool calls.

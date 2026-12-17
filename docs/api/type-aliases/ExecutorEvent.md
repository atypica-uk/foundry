[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ExecutorEvent

# Type Alias: ExecutorEvent

> **ExecutorEvent** = \{ `executorID`: `string`; `step`: [`ExecutorStep`](ExecutorStep.md); `type`: `"executor.step.started"`; \} \| \{ `durationMs`: `number`; `executorID`: `string`; `step`: [`ExecutorStep`](ExecutorStep.md); `type`: `"executor.step.completed"`; \} \| \{ `durationMs`: `number`; `error`: [`FoundryError`](../classes/FoundryError.md); `executorID`: `string`; `step`: [`ExecutorStep`](ExecutorStep.md); `type`: `"executor.step.failed"`; \} \| \{ `executorID`: `string`; `image`: `string`; `imageDigest`: `string`; `opencodeVersion`: `string`; `type`: `"executor.version"`; \}

A lifecycle event emitted by the isolated executor.

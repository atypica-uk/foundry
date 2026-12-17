[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / FoundryEvent

# Type Alias: FoundryEvent

> **FoundryEvent** = \{ `agentID`: `string`; `runID`: `string`; `sessionID`: `string`; `type`: `"run.started"`; \} \| \{ `attempt`: `number`; `delayMs`: `number`; `error`: [`FoundryError`](../classes/FoundryError.md); `model`: [`ConcreteModel`](ConcreteModel.md); `runID`: `string`; `type`: `"run.retrying"`; \} \| \{ `error`: [`FoundryError`](../classes/FoundryError.md); `from`: [`ConcreteModel`](ConcreteModel.md); `runID`: `string`; `to`: [`ConcreteModel`](ConcreteModel.md); `type`: `"run.fallback"`; \} \| \{ `dimension`: [`BudgetDimension`](BudgetDimension.md); `runID`: `string`; `type`: `"run.wrapUp"`; \} \| \{ `attempt`: `number`; `maxRepairs`: `number`; `message`: `string`; `runID`: `string`; `type`: `"run.repair"`; \} \| \{ `models`: `object`[]; `runID`: `string`; `type`: `"run.usage.unpriced"`; \} \| \{ `text`: `string`; `type`: `"text.delta"`; \} \| \{ `input`: [`Json`](Json.md); `tool`: `string`; `type`: `"tool.started"`; \} \| \{ `result`: `ToolResultLike`; `tool`: `string`; `type`: `"tool.completed"`; \} \| \{ `error`: [`FoundryError`](../classes/FoundryError.md); `tool`: `string`; `type`: `"tool.failed"`; \} \| \{ `result`: [`RunResult`](../interfaces/RunResult.md); `type`: `"run.completed"`; \} \| \{ `error`: [`FoundryError`](../classes/FoundryError.md); `type`: `"run.failed"`; `usage?`: [`RunUsage`](../interfaces/RunUsage.md); \}

The canonical stream of run events (text deltas, tool activity, terminal result).

## Union Members

### Type Literal

\{ `agentID`: `string`; `runID`: `string`; `sessionID`: `string`; `type`: `"run.started"`; \}

***

### Type Literal

\{ `attempt`: `number`; `delayMs`: `number`; `error`: [`FoundryError`](../classes/FoundryError.md); `model`: [`ConcreteModel`](ConcreteModel.md); `runID`: `string`; `type`: `"run.retrying"`; \}

A transient failure is being retried.

***

### Type Literal

\{ `error`: [`FoundryError`](../classes/FoundryError.md); `from`: [`ConcreteModel`](ConcreteModel.md); `runID`: `string`; `to`: [`ConcreteModel`](ConcreteModel.md); `type`: `"run.fallback"`; \}

The run is moving to the next model in a tier's fallback list.

***

### Type Literal

\{ `dimension`: [`BudgetDimension`](BudgetDimension.md); `runID`: `string`; `type`: `"run.wrapUp"`; \}

The run crossed its soft budget and asked the agent to finish.

***

### Type Literal

\{ `attempt`: `number`; `maxRepairs`: `number`; `message`: `string`; `runID`: `string`; `type`: `"run.repair"`; \}

The run's structured output failed validation and a repair turn was sent.

***

### Type Literal

\{ `models`: `object`[]; `runID`: `string`; `type`: `"run.usage.unpriced"`; \}

A token-using model had no price; its cost is unknown, not free.

***

### Type Literal

\{ `text`: `string`; `type`: `"text.delta"`; \}

***

### Type Literal

\{ `input`: [`Json`](Json.md); `tool`: `string`; `type`: `"tool.started"`; \}

***

### Type Literal

\{ `result`: `ToolResultLike`; `tool`: `string`; `type`: `"tool.completed"`; \}

***

### Type Literal

\{ `error`: [`FoundryError`](../classes/FoundryError.md); `tool`: `string`; `type`: `"tool.failed"`; \}

***

### Type Literal

\{ `result`: [`RunResult`](../interfaces/RunResult.md); `type`: `"run.completed"`; \}

***

### Type Literal

\{ `error`: [`FoundryError`](../classes/FoundryError.md); `type`: `"run.failed"`; `usage?`: [`RunUsage`](../interfaces/RunUsage.md); \}

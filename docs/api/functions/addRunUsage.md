[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / addRunUsage

# Function: addRunUsage()

> **addRunUsage**(`total`, `delta`): [`RunUsage`](../interfaces/RunUsage.md)

Adds two usage records.

Token, cost, turn, attempt and tool-count fields are summed, `reported` is
OR-combined, `costSource` is folded keeping the least trustworthy source, and
the later model wins. `durationMs` is ignored so the caller can set it once.
`totalTokens` is recomputed from the summed components.

## Parameters

### total

[`RunUsage`](../interfaces/RunUsage.md)

### delta

[`RunUsage`](../interfaces/RunUsage.md)

## Returns

[`RunUsage`](../interfaces/RunUsage.md)

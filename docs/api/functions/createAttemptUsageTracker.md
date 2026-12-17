[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / createAttemptUsageTracker

# Function: createAttemptUsageTracker()

> **createAttemptUsageTracker**(`baseline`, `declaredFreeModels?`): [`AttemptUsageTracker`](../classes/AttemptUsageTracker.md)

Creates a tracker for one attempt with the given session baseline and optional
`"providerID/modelID"` keys for models whose declared rates are all zero.

## Parameters

### baseline

[`SessionUsage`](../interfaces/SessionUsage.md) \| `undefined`

### declaredFreeModels?

`ReadonlySet`\<`string`\>

## Returns

[`AttemptUsageTracker`](../classes/AttemptUsageTracker.md)

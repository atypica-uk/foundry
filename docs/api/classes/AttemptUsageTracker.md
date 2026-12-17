[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / AttemptUsageTracker

# Class: AttemptUsageTracker

Tracks one attempt's usage from raw session events.

Cumulative `session.usage.updated` values are deltas against the baseline.
When the baseline is unavailable, the first cumulative value becomes the
baseline so the initial delta is zero. Step, recorded and failed-step values
form a fallback sum. Every field is the monotonic maximum of the sources.

## Constructors

### Constructor

> **new AttemptUsageTracker**(`baseline`, `declaredFreeModels?`): `AttemptUsageTracker`

Creates a tracker with optional `"providerID/modelID"` keys for declared-free models.

#### Parameters

##### baseline

[`SessionUsage`](../interfaces/SessionUsage.md) \| `undefined`

##### declaredFreeModels?

`ReadonlySet`\<`string`\>

#### Returns

`AttemptUsageTracker`

## Methods

### observe()

> **observe**(`raw`): `void`

Records a raw session event; callers must already have filtered by session.

#### Parameters

##### raw

[`RawEvent`](../interfaces/RawEvent.md)

#### Returns

`void`

***

### previewReconcile()

> **previewReconcile**(`final`): [`RunUsage`](../interfaces/RunUsage.md)

Returns the final reconciled usage without changing the tracker state.

#### Parameters

##### final

[`SessionUsage`](../interfaces/SessionUsage.md) \| `undefined`

#### Returns

[`RunUsage`](../interfaces/RunUsage.md)

***

### reconcile()

> **reconcile**(`final`): [`RunUsage`](../interfaces/RunUsage.md)

Reconciles the attempt with a final cumulative session value, taking the
maximum of the final delta, the live snapshot and the fallback sum.

#### Parameters

##### final

[`SessionUsage`](../interfaces/SessionUsage.md) \| `undefined`

#### Returns

[`RunUsage`](../interfaces/RunUsage.md)

***

### snapshot()

> **snapshot**(): [`RunUsage`](../interfaces/RunUsage.md)

Returns the usage observed so far, with every field at its monotonic maximum.

#### Returns

[`RunUsage`](../interfaces/RunUsage.md)

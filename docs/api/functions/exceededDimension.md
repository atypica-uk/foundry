[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / exceededDimension

# Function: exceededDimension()

> **exceededDimension**(`budget`, `used`): [`BudgetDimension`](../type-aliases/BudgetDimension.md) \| `undefined`

Returns the first dimension at or over its limit, in cost, token, turn then
duration order, or `undefined` when the budget is not exhausted.

`maxCost: 0` trips against zero recorded cost. An `unreported` cost never
trips `maxCost` except at `maxCost: 0`, so an unknown cost never looks free.
Tokens use `totalTokens` when present and otherwise the sum of every token
field.

## Parameters

### budget

[`Budget`](../interfaces/Budget.md)

### used

[`RunUsage`](../interfaces/RunUsage.md)

## Returns

[`BudgetDimension`](../type-aliases/BudgetDimension.md) \| `undefined`

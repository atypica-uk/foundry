[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / defineModelPolicy

# Function: defineModelPolicy()

> **defineModelPolicy**(`input`): `object`

Validates and returns a `ModelPolicy`; throws `FoundryError("INVALID_DESCRIPTOR")` on invalid input.

## Parameters

### input

`unknown`

## Returns

`object`

### defaultTier

> **defaultTier**: `"fast"` \| `"balanced"` \| `"powerful"` = `modelTierSchema`

### tiers

> **tiers**: `object`

#### tiers.balanced

> **balanced**: \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \} \| `object`[] = `tierModelsSchema`

#### tiers.fast

> **fast**: \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \} \| `object`[] = `tierModelsSchema`

#### tiers.powerful

> **powerful**: \{ `modelID`: `string`; `providerID`: `string`; `variant?`: `string`; \} \| `object`[] = `tierModelsSchema`

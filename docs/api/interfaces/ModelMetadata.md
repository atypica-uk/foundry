[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / ModelMetadata

# Interface: ModelMetadata

Metadata for one model supplied by a provider plugin or an unlisted provider.

Metadata is trusted configuration, not a security boundary. It fills the
context, output, pricing, capability and variant fields that the agent
runtime cannot infer for a custom provider.

## Properties

### aliases?

> `optional` **aliases?**: `string`[]

Additional model ids exposed for the same upstream model.

***

### capabilities?

> `optional` **capabilities?**: [`ModelCapabilities`](ModelCapabilities.md)

Input/output modalities and feature support.

***

### contextWindow

> **contextWindow**: `number`

The context window in tokens.

***

### family?

> `optional` **family?**: `string`

A model family label.

***

### id

> **id**: `string`

The upstream model id.

***

### maxInputTokens?

> `optional` **maxInputTokens?**: `number`

The maximum input tokens when smaller than the context window.

***

### maxOutputTokens

> **maxOutputTokens**: `number`

The maximum output tokens.

***

### name?

> `optional` **name?**: `string`

A human-readable display name.

***

### pricing?

> `optional` **pricing?**: [`ModelPricing`](ModelPricing.md)

Token pricing; used for budgets and telemetry when the provider omits cost.

***

### released?

> `optional` **released?**: `string`

The release date in `YYYY-MM-DD` form.

***

### type?

> `optional` **type?**: `string`

The model type, such as `language`.

***

### variants?

> `optional` **variants?**: [`ModelVariant`](ModelVariant.md)[]

Named variants offered by the model.

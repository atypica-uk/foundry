[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / definePlugin

# Function: definePlugin()

> **definePlugin**(`plugin`): [`FoundryPlugin`](../interfaces/FoundryPlugin.md)

Validates and returns a plugin unchanged.

Throws `FoundryError("INVALID_DESCRIPTOR")` for an unsupported `apiVersion`,
a malformed id, unknown keys, a plugin with no section, an empty section,
duplicate sink/provider-route/brokered-tool ids, a brokered name that shadows
a built-in, a malformed sink, an OAuth-shaped static credential, or a
malformed provider-route, model-metadata, egress, sidecar or brokered-tool
entry.
Cross-plugin duplicates, custom-tool shadowing and runtime mode support are
resolved by `resolvePlugins`.

## Parameters

### plugin

[`FoundryPlugin`](../interfaces/FoundryPlugin.md)

## Returns

[`FoundryPlugin`](../interfaces/FoundryPlugin.md)

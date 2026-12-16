[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / SidecarBrokeredTool

# Interface: SidecarBrokeredTool

A self-contained ESM bundle and metadata for one sidecar brokered tool.

## Properties

### credentials?

> `optional` **credentials?**: `Record`\<`string`, [`CredentialSource`](../type-aliases/CredentialSource.md)\>

Named credentials resolved host-side and delivered only to this tool.

***

### export

> **export**: `string`

Named export (or `"default"`) implementing `BrokeredToolSidecarHandler`.

***

### module

> **module**: `string`

Absolute host path to a self-contained ESM bundle for this tool. The
runtime copies only this file; no node_modules or host modules are mounted.

***

### options?

> `optional` **options?**: [`Json`](../type-aliases/Json.md)

JSON-serializable non-secret options, at most 64 KiB.

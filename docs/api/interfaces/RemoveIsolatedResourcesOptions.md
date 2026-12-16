[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / RemoveIsolatedResourcesOptions

# Interface: RemoveIsolatedResourcesOptions

Options for removing one isolated executor's resources.

## Properties

### commandTimeoutMs?

> `optional` **commandTimeoutMs?**: `number`

The per-command deadline; defaults to 30 seconds.

***

### containerCommand?

> `optional` **containerCommand?**: `string`

The container CLI executable; defaults to `docker`.

***

### instanceID

> **instanceID**: `string`

The per-instance ID exposed by `Foundry.instanceID`.

***

### ipcRoots?

> `optional` **ipcRoots?**: readonly `string`[]

Roots to scan for `foundry-ipc-<instanceID>-*` and
`foundry-broker-<instanceID>-*` directories; defaults to the executor roots.

[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / IsolatedRuntimeOptions

# Interface: IsolatedRuntimeOptions

Options for the credential-free container runtime; the agent has no network and uses an executor-owned Unix-socket IPC directory.

## Properties

### broker?

> `optional` **broker?**: [`BrokerRuntimeOptions`](BrokerRuntimeOptions.md)

Brokered-tool execution mode and sidecar resource limits. `mode` defaults
to `"sidecar"`; `"host"` is the explicit legacy v1 compatibility mode.

***

### containerCommand?

> `optional` **containerCommand?**: `string`

***

### extraPlugins?

> `optional` **extraPlugins?**: `object`[]

Trusted OpenCode plugins already present in a custom image. Paths must be
under `/opt/foundry/plugins/`; `tools` lists the tool names the guard may
allow. Opt-in and never pulled.

#### path

> **path**: `string`

#### tools?

> `optional` **tools?**: `string`[]

***

### image?

> `optional` **image?**: `string`

***

### ipcRoot?

> `optional` **ipcRoot?**: `string`

Root directory for the isolated IPC directory. Use a path on a volume
shared by the host process and a sibling Docker-in-Docker daemon. Must be
an absolute, existing directory outside the workspace.

***

### labels?

> `optional` **labels?**: `Record`\<`string`, `string`\>

Extra labels applied to the agent/proxy containers and network; keys must not start with `foundry.`.

***

### mode

> **mode**: `"isolated"`

***

### modelMetadata?

> `optional` **modelMetadata?**: `Record`\<`string`, [`ModelMetadata`](ModelMetadata.md)[]\>

Model metadata for plugin-provided routes and explicit unlisted providers,
keyed by providerID. Entries override plugin route metadata for the same
model id. Every model used on a provider without a built-in registry entry
must have metadata.

***

### pricing?

> `optional` **pricing?**: `object`

What the isolated runtime does when a run uses a model with no declared
price. `"warn"` (default) reports the cost as unknown and continues;
`"fail"` refuses with `INVALID_DESCRIPTOR` before a provider call.

#### onUnknownCost?

> `optional` **onUnknownCost?**: `"warn"` \| `"fail"`

***

### proxy?

> `optional` **proxy?**: `object`

#### credentials?

> `optional` **credentials?**: `Record`\<`string`, [`CredentialSource`](../type-aliases/CredentialSource.md)\>

#### logRequests?

> `optional` **logRequests?**: `boolean`

Emit one bounded, redacted JSON diagnostic line per proxy request to
the proxy container's stderr. Defaults to `false`.

#### providerBaseURLs?

> `optional` **providerBaseURLs?**: `Record`\<`string`, `string`\>

***

### pull?

> `optional` **pull?**: `boolean`

Pull the packaged default image by digest when it is absent. Custom
`image` values are never pulled. Defaults to true.

***

### skills?

> `optional` **skills?**: `string`[]

Host skill directories mounted read-only into the agent container and
exposed to OpenCode. Paths must be absolute, existing directories outside
the workspace.

***

### workspace?

> `optional` **workspace?**: `string` \| [`IsolatedWorkspaceOptions`](IsolatedWorkspaceOptions.md)

The workspace path, or an object enabling a read-only mount.

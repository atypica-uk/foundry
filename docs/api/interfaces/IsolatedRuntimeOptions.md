[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / IsolatedRuntimeOptions

# Interface: IsolatedRuntimeOptions

Options for the credential-free container runtime; the agent has no network and uses an executor-owned Unix-socket IPC directory.

## Properties

### containerCommand?

> `optional` **containerCommand?**: `string`

***

### image?

> `optional` **image?**: `string`

***

### labels?

> `optional` **labels?**: `Record`\<`string`, `string`\>

Extra labels applied to the agent/proxy containers and network; keys must not start with `foundry.`.

***

### mode

> **mode**: `"isolated"`

***

### proxy?

> `optional` **proxy?**: `object`

#### credentials?

> `optional` **credentials?**: `Record`\<`string`, [`CredentialSource`](../type-aliases/CredentialSource.md)\>

#### providerBaseURLs?

> `optional` **providerBaseURLs?**: `Record`\<`string`, `string`\>

***

### pull?

> `optional` **pull?**: `boolean`

Pull the packaged default image by digest when it is absent. Custom
`image` values are never pulled. Defaults to true.

***

### workspace?

> `optional` **workspace?**: `string` \| [`IsolatedWorkspaceOptions`](IsolatedWorkspaceOptions.md)

The workspace path, or an object enabling a read-only mount.

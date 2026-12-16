[**@atypica/foundry**](../README.md)

***

[@atypica/foundry](../README.md) / BrokerRuntimeOptions

# Interface: BrokerRuntimeOptions

Resource and compatibility options for the isolated broker runtime.

## Properties

### cpus?

> `optional` **cpus?**: `number`

Sidecar container CPU limit; default 1, allowed 0.25..4.

***

### memoryMb?

> `optional` **memoryMb?**: `number`

Sidecar container memory in MiB; default 512, allowed 128..4096.

***

### mode?

> `optional` **mode?**: [`BrokerMode`](../type-aliases/BrokerMode.md)

`"sidecar"` runs declared sidecar handlers in a networkless broker
container. `"host"` is the explicit v1 compatibility mode that runs
`execute` handlers in the host process. Defaults to `"sidecar"`.

***

### pidsLimit?

> `optional` **pidsLimit?**: `number`

Sidecar container PID limit; default 256, allowed 96..1024.

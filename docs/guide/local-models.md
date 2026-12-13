# Local models with Ollama

Foundry can run entirely against a model served by
[Ollama](https://ollama.com) on your machine: no cloud provider and no API key,
and prompts/completions stay on the host. (OpenCode may still refresh
models.dev metadata over the network.) This is a good way to try Foundry,
develop workflows, and run the live end-to-end smoke test.

The model must support **tool calling**. A model that can only produce text can
write prose but cannot use Foundry's tools (write, read, shell, and so on).

## Requirements

- **Node ≥ 26.4**, as for any Foundry project.
- **Ollama** installed and running (`ollama serve`, or the desktop app).
- A tool-capable model pulled locally, for example:

  ```sh
  ollama pull qwen3-coder
  ```

- OpenCode must see the model. Foundry uses the OpenCode SDK, which discovers
  Ollama models automatically:

  ```sh
  opencode models | grep ollama
  # ollama/qwen3-coder:latest
  ```

The provider ID is `ollama`; the model ID is the name Ollama lists. **The list
is not a guarantee that the embedded SDK can route a model**: some listed
models fail with `provider.no-route`. `qwen3-coder:latest` is the model this
guide and the example use.

## Configure the model policy

A `ModelPolicy` maps all three tiers to the same local model. All three tiers
must be defined; agents can then use a tier or a concrete model.

```ts
import { createFoundry, defineAgent, defineModelPolicy } from "@atypica/foundry";

const model = { providerID: "ollama", modelID: "qwen3-coder:latest" };

const modelPolicy = defineModelPolicy({
  tiers: { fast: model, balanced: model, powerful: model },
  defaultTier: "fast",
});

const assistant = defineAgent({
  id: "assistant",
  description: "A local assistant",
  system: "You are a helpful assistant.",
  tools: ["read", "grep", "glob"],
});

const foundry = await createFoundry({ modelPolicy, agents: [assistant] });
const result = await foundry.run("assistant", { prompt: "Say hello." });
console.log(result.output);
console.log(result.usage);
await foundry.close();
```

`result.usage` reports the local token counts, turns, duration and tool
activity. Local models have no price, so `cost` is `0` and `reported` is `true`
when the provider reports token usage. A workflow result's aggregate omits the
`model` field; a direct `foundry.run` result includes it.

## Run the live example

The repository ships a runnable example that writes a file with a local model
and then has the **harness** check it with a command gate:

```sh
mise run example-ollama
```

It builds the package and runs `examples/ollama.ts`. The script:

1. creates a temporary directory;
2. runs a writer agent against your Ollama model to create `hello.txt`;
3. runs a `type: "command"` step (`node -e …`) that reads the file and exits
   non-zero if the content is wrong;
4. prints the workflow status, usage, command result and file content.

A successful run ends with a completed workflow and a command result like the
following (the `check` object is an abbreviated `CommandResult`):

```json
{
  "status": "completed",
  "usage": {
    "inputTokens": 16551,
    "outputTokens": 64,
    "reasoningTokens": 0,
    "cacheReadTokens": 0,
    "cacheWriteTokens": 0,
    "totalTokens": 16615,
    "turns": 3,
    "attempts": 1,
    "durationMs": 421512,
    "cost": 0,
    "reported": true,
    "tools": { "write": { "started": 1, "completed": 1, "failed": 0 } }
  },
  "check": { "exitCode": 0, "stdout": "hello from foundry", "stderr": "", "timedOut": false }
}
```

Override the model without editing the script (use one you have confirmed the
embedded runtime can route; an `opencode models` entry alone is not enough):

```sh
FOUNDRY_OLLAMA_MODEL=qwen3-coder:latest mise run example-ollama
``` A live run can take several
minutes on a small local model; that is the model, not a hang.

## Notes and limits

- **Tool calling is the hard requirement.** If the model never calls `write`,
  the writer step completes without a file and the command gate fails closed.
  Try a code-oriented model if that happens.
- **Every tier must be set.** `defineModelPolicy` validates all three tiers even
  when you only use one.
- **Context and output limits** are the model's, not Foundry's; large prompts
  may be truncated or rejected by Ollama.
- **Local-only runs are embedded.** This guide uses the default embedded mode,
  where Foundry and OpenCode run in your process and the model is on your
  machine. Isolated mode needs a Linux Docker/Podman host: on that host, set
  `providerBaseURLs: { ollama: "http://host.docker.internal:11434" }` in the
  isolated runtime config, where `host-gateway` is the bridge gateway
  (typically `172.17.0.1`) while Ollama listens on `127.0.0.1` by default, so
  Ollama must listen on a reachable interface (for example
  `OLLAMA_HOST=0.0.0.0:11434` on a firewalled host) or bind the gateway address.
  Remote Docker hosts need an address reachable from that host. Isolated mode
  also requires metadata for each used Ollama model, because there is no
  bundled catalog:

  ```ts
  runtime: {
    mode: "isolated",
    proxy: { providerBaseURLs: { ollama: "http://host.docker.internal:11434" } },
    modelMetadata: {
      ollama: [{ id: "qwen3-coder:latest", contextWindow: 131_072, maxOutputTokens: 8_192 }],
    },
  },
  ```

  Docker Desktop and Podman VMs on macOS cannot run isolated mode because they
  do not forward the container-created Unix sockets to the host.
- **Cost budgets and cost usage** are not meaningful for a local model (`cost`
  is `0`); token, turn and duration budgets still apply. Do **not** set
  `maxCost: 0` to express "free": a zero cost limit trips immediately because
  the budget check is at-or-over.

## Troubleshooting

- `opencode models | grep ollama` shows nothing: start Ollama, pull the model,
  and check that the OpenCode installation can see the Ollama provider.
- The writer step finishes but no file appears: the model did not call the
  `write` tool. Use a tool-capable model and a direct prompt ("use the write
  tool to create …").
- The command gate fails: `runWorkflow` throws a `COMMAND_FAILED` error whose
  `details` carry the command result (`stdout`/`stderr`/`exitCode`); inspect
  those. The gate is doing its job.
- The run is very slow: local models can take minutes for a few turns. The
  example uses a single attempt and a temporary directory, which it removes on
  exit. The **command gate** has a 5-minute default timeout (`timedOut: true`,
  `exitCode: null`); the writer step has no timeout unless you add a
  `maxDurationMs` budget, and that fails as `BUDGET_EXCEEDED`, not `timedOut`.

## See also

- [Getting started](getting-started.md) — agents, model policies and workflows.
- [Runtime](runtime.md) — embedded, client and isolated modes, events and errors.
- [Workflows](workflows.md) — command gates and verify/refute nodes.

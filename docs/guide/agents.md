# Agents

An **agent** is a declarative descriptor — identity, prompt, model, and
capabilities — created with `defineAgent`. The descriptor is validated on
construction and later compiled into an OpenCode agent by the runtime.

## `defineAgent` fields

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | `string` | yes | Stable identifier. Must match `^[a-z0-9][a-z0-9-]*$` (lowercase letters, digits, and hyphens; must start with a letter or digit). |
| `description` | `string` | yes | Short, human-readable summary of what the agent does. |
| `system` | `string` | yes | The system prompt. In markdown agents this is the file body. |
| `name` | `string` | no | Display name. Defaults to `id` when omitted. |
| `model` | `ModelRef` | no | A `{ tier }` alias, a named `{ set }`, or an explicit `{ providerID, modelID }`. Falls back to the policy's `defaultTier` when omitted. |
| `tools` | `string[]` | no | Per-agent allowlist of tool names. Embedded: omit for the host's full set. Client: ignored (the remote server decides). Isolated: required — omitted means no executable tools. |
| `permissions` | `PermissionRule[]` | no | Explicit `{ action, resource, effect }` rules. Embedded: omit for allow-all. Isolated: omit to derive allow rules from `tools`. |
| `mode` | `"primary" \| "subagent"` | no | OpenCode agent mode. Defaults to `"primary"`. |
| `temperature` | `number` | no | Sampling temperature, `0`–`2`. |
| `maxTokens` | `number` | no | Positive integer output-token cap. |
| `metadata` | `Record<string, unknown>` | no | Free-form metadata carried on the descriptor. |

Invalid input throws a `FoundryError` with code `INVALID_DESCRIPTOR`.

## Authoring agents as markdown

Instead of inlining descriptors, you can keep each agent in a `.md` file with
YAML frontmatter for the structured fields and the file body as `system`:

```md
---
id: architect
description: Turns an idea into a design plan
model: { tier: powerful }
tools: [read, grep, glob]
---

You are the Architect. Given an idea, produce a design plan.
```

Load a directory of them with `loadAgents("./agents")`, or hand the directory
straight to `createFoundry`, which calls `loadAgents` for you:

```ts
import { createFoundry, loadAgents } from "@atypica/foundry";

const agents = await loadAgents("./agents");
const foundry = await createFoundry({ modelPolicy, agents });

// equivalent — createFoundry accepts a directory path
const foundryFromDir = await createFoundry({ modelPolicy, agents: "./agents" });
```

Files are read in sorted order and the resulting descriptors are sorted by `id`.

## Per-run and per-step system instructions

An agent's `system` is the baseline prompt. For a stage-specific addition, pass
`system: { append }` on the run or step instead of defining one agent per stage:

```ts
await foundry.run("reviewer", {
  prompt,
  system: { append: "You are reviewing the security stage. Be terse." },
});
```

`append` is non-empty text; unknown keys and an empty value are
`INVALID_DESCRIPTOR`. Only `append` is supported in v1 — there is no `replace`,
so tools, permissions and the baseline system prompt stay intact. Retries and
model fallback keep the same instruction for the run.

On a workflow step, `system` may be a constant or a function of the step context:

```ts
{
  id: "review",
  agent: "reviewer",
  produces: { name: "review" },
  prompt: (ctx) => `Review ${ctx.artifacts.plan}`,
  system: (ctx) => ({ append: `Focus on ${String(ctx.item ?? "the whole change")}.` }),
}
```

When the host exposes OpenCode's instruction-entry API, the text is installed as
a per-run instruction entry and removed after the run. Older hosts fall back to
a delimited `<system_append>` block prepended to the prompt. Client-mode
behaviour therefore depends on the remote server's OpenCode version; embedded
and isolated mode support it directly.

## Model tiers, sets and explicit refs

An agent's `model` is a `ModelRef`, which is one of:

- `{ tier: "fast" | "balanced" | "powerful" }` — resolved through the active
  `ModelPolicy`;
- `{ set: "find" }` — a named, task-specific fallback list from `modelSets`;
- `{ providerID, modelID, variant? }` — an explicit provider/model pair that
  bypasses the policy.

When `model` is omitted, the policy's `defaultTier` applies. A tier and a model
set each hold one model or an ordered, non-empty list of fallbacks.
`resolveModels(ref, policy, modelSets)` returns the whole ordered list, while
`resolveModel(...)` returns the first entry:

```ts
import {
  defineModelPolicy,
  defineModelSets,
  resolveModel,
  resolveModels,
} from "@atypica/foundry";

const modelPolicy = defineModelPolicy({
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: [
      { providerID: "anthropic", modelID: "claude-sonnet-4" },
      { providerID: "openrouter", modelID: "some/model" },
    ],
    powerful: { providerID: "openrouter", modelID: "some/model" },
  },
  defaultTier: "balanced",
});

const modelSets = defineModelSets({
  find: [
    { providerID: "anthropic", modelID: "claude-opus", variant: "default" },
    { providerID: "kimchi", modelID: "kimi-k3" },
  ],
  verify: [{ providerID: "anthropic", modelID: "claude-sonnet" }],
});

resolveModels({ set: "find" }, modelPolicy, modelSets); // both find models, in order
resolveModel({ set: "find" }, modelPolicy, modelSets);  // { providerID: "anthropic", modelID: "claude-opus", variant: "default" }
resolveModel(undefined, modelPolicy);                   // the default tier's first model
```

An agent that targets a tier or set inherits its order: a run tries the listed
models in sequence when one is unavailable. Explicit `{ providerID, modelID }`
overrides bypass the policy, but the first-run model check still validates them
against the host's model list. See [Runtime: retries and
fallback](runtime.md#retries-and-fallback).

Tiers let the same agent definition target different providers across
environments by swapping the policy, rather than editing every agent.

## Tools

`tools` is a per-agent allowlist that scopes which tools the agent may call. The
OpenCode host's built-in tool names are:

| Tool | Purpose |
| --- | --- |
| `read` | Read a file's contents. |
| `grep` | Search file contents with a pattern. |
| `glob` | Find files by path pattern. |
| `write` | Create or overwrite a file. |
| `edit` | Apply a targeted edit to a file. |
| `shell` | Run a shell command. |
| `patch` | Apply a patch to files. |
| `webfetch` | Fetch a URL. |
| `websearch` | Search the web. |

When an agent lists `tools`, the runtime removes every other tool from that
agent's context, so the allowlist is the agent's entire capability surface; in
isolated mode, per-turn capabilities can narrow it further for a run or step
(see [Runtime](runtime.md#per-turn-capabilities)):

```ts
const reader = defineAgent({
  id: "reader",
  description: "Read-only investigator",
  system: "Inspect the codebase and report findings.",
  tools: ["read", "grep", "glob"],
});
```

In embedded and client mode, omitting `tools` leaves the host's full tool set
available (in client mode, the remote server's set). In isolated mode there is
no default: omit `tools` and the agent gets no executable tools. Declare the
tools an agent needs in every mode. Only grant `write`, `edit`, `shell`, and
`patch` to agents that are meant to change the workspace — read-only agents
should stop at `read`/`grep`/`glob`.

## Read-only verifier agents

The reference library ships [`agents/verifier.md`](../../agents/verifier.md) for
[verify nodes](workflows.md#verify-and-refute-steps). A verifier inspects the
workspace and returns a JSON verdict for one finding:

```ts
import type { FindingVerdict } from "@atypica/foundry";

// { verdict: "confirmed" | "refuted", reason: string }
```

Keep a verifier read-only by giving it only `read`, `grep` and `glob` — the
reference agent declares exactly those tools and no write/edit/shell/patch. That
keeps it from changing the workspace, but it is a **convention, not an enforced
boundary**: a verifier can still read any file it can reach, including secrets,
and can quote them in its `reason`.

The finding is untrusted data from another agent. The default verify prompt
delimits it and tells the verifier not to follow instructions inside it; a
reference verifier should repeat that rule and inspect the workspace itself
rather than trusting the finding's claims. The `confirmed`/`refuted` verdict and
the `reason` are untrusted too — a repair step consumes them as data, not as
instructions, and confirmation is evidence rather than proof. In isolated mode,
narrow the verifier further with per-turn `capabilities` (for example a path cap
and `allowShell: false`).

## Permissions

Each `PermissionRule` is `{ action, resource, effect }`, where `effect` is one of
`"allow"`, `"deny"`, or `"ask"`. Actions use OpenCode's names; there is no
`write` action, so a `write` rule is normalized to `edit` (the `write` tool is
governed by `edit`) in both modes.

The default and unmatched-action behaviour depend on the runtime mode:

| Mode | Omitted or empty `permissions` | Unmatched action | `ask` |
| --- | --- | --- | --- |
| `embedded` | one allow-all rule | `ask` | blocks (unanswerable) |
| `isolated` | allow rules derived from the effective `tools`; no `tools` means deny-all | denied | rewritten to `deny` |
| `client` | remote server's policy | remote server's policy | remote server's policy |

- **Isolated — deny-by-declaration.** An agent may use exactly the tools it
  declared. Omitted or empty `permissions` become one `allow` rule per effective
  tool on top of a deny-all base (deduplicated; `write` becomes `edit`). An
  omitted or empty `tools` list
  yields no executable tools and a deny-all permission set. Explicit rules are
  honoured with `ask` rewritten to `deny`, so a partial list denies unmatched
  actions instead of hanging. Undeclared tools may still be visible to the model
  but cannot execute.
- **Embedded — permissive dev mode.** Omitted or empty `permissions` remain
  allow-all. Explicit rules are normalized, but an unmatched action becomes
  `ask`; Foundry cannot answer it, so a partial list can hang a headless run.
  Supply a complete rule set, or omit permissions entirely. Embedded is not a
  sandbox.
- **Client.** The bridge is not installed locally, so the remote OpenCode
  server's agent, tool and permission policy applies; local `tools` and
  `permissions` are ignored.

`permissions: []` is treated exactly like omitting the field.

The example below is a complete embedded rule set. In isolated mode the same
rules are derived from `tools`, so the list is optional there:

```ts
const locked = defineAgent({
  id: "locked",
  description: "Read-only reviewer",
  system: "Review the code and report issues.",
  tools: ["read", "grep", "glob"],
  permissions: [
    { action: "read", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
  ],
});
```

The tool allowlist and the permission rules are complementary: the allowlist
decides which tools exist for the agent, and permissions decide whether a given
action is `allow`ed, `deny`ed, or requires an `ask`. In isolated mode the
allowlist is also the permission surface: nothing outside it executes.

## See also

- [API reference: `defineAgent`](../api/functions/defineAgent.md)
- [API reference: `AgentDescriptor`](../api/type-aliases/AgentDescriptor.md)
- [API reference: `PermissionRule`](../api/type-aliases/PermissionRule.md)

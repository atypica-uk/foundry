# Isolated skills and trusted extra plugins

**Status:** implemented in `@atypica/foundry@0.2.14` (F30).
**Scope:** isolated runtime options, generated config, container mounts, guard
manifest and threat model.

## Problem

The isolated config loaded a fixed plugin set and had no `skills` field.
Review products need versioned skill directories, and some integrations need a
trusted container-side OpenCode plugin that is not a host-side broker. Inlining
skill text into a system prompt works but loses on-demand skill loading and a
single source of truth.

## Design

### Skills

- `IsolatedRuntimeOptions.skills?: string[]` lists host directories.
- Every path must be absolute, existing, readable and a directory; the
  filesystem root and any path inside or containing the workspace are rejected.
- Paths are canonicalized, deduplicated and mounted read-only at
  `/opt/foundry/skills/<index>`.
- The generated config lists those container targets in `skills`.
- Skills are host data; they are not copied into the image or workspace.

### Extra plugins

- `IsolatedRuntimeOptions.extraPlugins?: Array<{ path; tools? }>`.
- Paths are container image paths under `/opt/foundry/plugins/`, validated as
  absolute POSIX paths without traversal, whitespace or reserved built-in
  paths. Foundry never pulls, copies or host-mounts them.
- Tool names are `[A-Za-z0-9_-]+`, unique per plugin, with a 64-name total cap.
- The generated config appends each plugin path to `plugins`.
- Extra tool names are passed to `AgentManifest.extraTools`; an agent must still
  declare them in `tools`, and the guard allows exactly those names. The guard
  returns before path rewriting for an extra tool, like a brokered tool.

### Validation and precedence

- `loadFoundryConfig` accepts `skills`/`extraPlugins`; the isolated resolver
  performs the path and shape validation, so a bad value fails `createFoundry`
  with `INVALID_DESCRIPTOR`.
- The built-in guard, git-tools and broker plugin paths cannot be re-declared.
- Existing configs without skills or extra plugins are unchanged.

## Security

Skills are read-only mounts outside the workspace. Extra plugins are trusted
image code: they share the agent container's privileges and can register tools
or hooks. The explicit tool list plus the guard is defense-in-depth, not a
sandbox against a malicious plugin. The image supply chain remains the boundary.
See threat-model T22.

## Non-goals

- Host-mounted arbitrary plugin code.
- Pulling plugins at runtime.
- A skills marketplace or remote skill fetch.
- An extra plugin that can widen the proxy, workspace or network.

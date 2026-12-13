# Workflow initial artifacts and host-executed tool steps

**Status:** implemented in `@atypica/foundry@0.2.12` (F28).
**Scope:** workflow input, descriptors, events, the brokered-tool contract and
the isolated manifest.

## Problem

A workflow only gets artifacts from its nodes. A caller cannot seed prefetched
values, and a host-side tool cannot run without spending an agent turn. That
forces integrations to stuff prefetched JSON into prompt text or parse
`CommandResult.stdout` through a command node.

## Design

### Initial artifacts

- `WorkflowDescriptor.inputs?: string[]` declares the names a caller must
  supply.
- `WorkflowInput.artifacts?: Record<string, unknown>` carries their values.
- `defineWorkflow` validates input names (non-empty, unique, not reserved for
  repository state) and rejects a node that produces the same name.
- `streamWorkflow` checks the provided object before `workflow.started`: every
  declared input must be present and no extra/undeclared name is accepted.
- Seeds are copied into the artifact map, visible to `consumes` and
  `WorkflowContext.artifacts`, and included in `WorkflowResult.artifacts`.
- Inputs are host data. They are never mounted into an isolated container.

### Tool steps

A new atomic node calls a configured brokered tool on the host:

```ts
interface ToolStepDescriptor {
  type: "tool";
  id: string;
  tool: string;
  input?: unknown;
  produces: ArtifactSpec;
  failOnError?: boolean;
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
  when?: (ctx: WorkflowContext) => boolean;
}
```

- A tool node may appear at the top level, in a loop and in a `forEach`; a
  parallel group rejects it, like commands.
- `BrokeredTool.workflow` defaults to true. `false` marks a tool that requires
  an agent/session context; `streamWorkflow` rejects both unconfigured tools and
  `workflow: false` tools as `INVALID_DESCRIPTOR` before `workflow.started`.
- Execution uses the broker bounds: serialized input size, timeout and output
  size. The handler gets the workflow abort signal and a synthetic
  run/session/agent/call context. Progress is discarded.
- The artifact is the tool's `content`. `produces.schema` validates that
  content; `produces.repair` is rejected. A schema mismatch fails
  `ARTIFACT_VALIDATION_FAILED`.
- An `isError` result fails with `RUN_FAILED` unless `failOnError: false`; then
  the content is stored and `tool.completed.failed` is true.
- Tool nodes support the F6 retry/continue-on-error wrapper.
- Events: `tool.started`, `tool.completed`, `tool.failed`, `tool.skipped`.
  `WorkflowNodeType` and `WorkflowResult.failures` include `"tool"`.

## Security

A tool step is trusted host code. The handler's own credential and egress scope
apply; the container boundary is unchanged because the handler runs outside it.
The workflow cannot make a model-visible tool; the node is wiring only.

## Non-goals

- Dynamic tool input derived from workflow context.
- Tool steps in parallel groups.
- Running arbitrary host functions that are not configured brokered tools.

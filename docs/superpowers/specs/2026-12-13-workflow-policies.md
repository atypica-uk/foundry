# Workflow retry and continue-on-error policies

**Status:** implemented in `@atypica/foundry@0.2.10` (F6).
**Scope:** orchestration descriptors, workflow events and results.

## Problem

A failed atomic node failed the whole workflow. The runtime already retried
transient run errors and fell back through the model tier, but a workflow had no
way to retry a whole node (for example after invalid structured output), and no
way to mark an optional step or a non-critical parallel branch as tolerated.

## Design

### Surface

`WorkflowDescriptor.policy` supplies defaults for every atomic node:

```ts
interface WorkflowPolicy {
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
}
```

`StepDescriptor`, `CommandDescriptor` and `VerifyDescriptor` accept the same
`retry` and `continueOnError` fields; a node value overrides the workflow
default. `attempts` counts the first run, so `attempts: 1` disables retries.
Backoff uses the existing `RetryConfig` (`baseDelayMs`, doubled, capped by
`maxDelayMs`). `defineWorkflow` validates the shape, unknown retry keys, bounds
and the boolean type, and rejects the policy fields on loops, parallel groups
and `forEach`; those containers put policies on their inner nodes.

### Execution

An atomic node executes through one wrapper:

1. run the node;
2. if it failed and a retry is configured, emit `node.retrying` and sleep with
   the workflow abort signal;
3. otherwise, if `continueOnError` is set, record the failure, emit
   `node.tolerated` and return a tolerated result;
4. otherwise return the failure.

A tolerated result continues like a completed node but produces no artifact.
`INVALID_DESCRIPTOR`, `UNKNOWN_AGENT` and `BUDGET_EXCEEDED` are never retried;
an abort ends the workflow as aborted.

Failed attempts contribute usage. Before each retry the wrapper adds the prior
attempt's usage to the context and reduces a per-node budget by it, so a retry
cannot re-spend budget already consumed. The final node result carries the
accumulated usage.

### Events and result

- `node.retrying { nodeID, nodeType, attempt, delayMs, error }`
- `node.tolerated { nodeID, nodeType, error }`
- `WorkflowResult.failures?: Array<{ id, type, error }>` in execution order.

The node's normal `step.failed`, `command.failed` or `verify.failed` event is
still emitted for each failed attempt. A tolerated parallel branch does not
count in `parallel.completed.failed`.

## Non-goals

- Retrying a loop, parallel group or `forEach` as a unit.
- A new runtime retry implementation: this wraps the existing run retry.
- Persisting failures or resuming a later run.

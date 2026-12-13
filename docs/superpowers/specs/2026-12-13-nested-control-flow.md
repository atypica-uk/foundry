# Nested control flow

**Status:** implemented in `@atypica/foundry@0.2.15` (S4).
**Scope:** workflow validation, execution, event tags, budgets and docs for
nested `loop`, `forEach` and `parallel` bodies.

## Problem

`forEach` bodies rejected `parallel` groups and nested `forEach`, and loops
could not nest. A multi-stage pipeline often needs a bounded fan-out inside an
item — for each finding run several checks, or for each thread judge several
candidate replies — and expressing that required host code outside the
workflow.

## Design

### Accepted shapes

- A loop body may contain atomic steps, commands, verify nodes, loops, parallel
  groups and `forEach` nodes.
- A `forEach` body may contain the same set, including another `forEach`.
- A parallel branch stays atomic (`StepDescriptor | VerifyDescriptor`). Fan out
  with a `forEach` and put a parallel group inside each item; a parallel group
  inside a loop or `forEach` body is supported.

### Bounds

- Container nesting is limited to 4 levels (`loop`, `forEach`, `parallel` each
  count). Exceeding it fails `defineWorkflow` with `INVALID_DESCRIPTOR`.
- The product of `forEach.concurrency` along a path may not exceed 64. Each
  node keeps its existing per-node limit of 16. Validation walks the body with
  the accumulated factor, so unbounded concurrency is rejected at definition
  time.
- Parallel branch counts are unchanged; branches were already bounded by the
  declared array.

### Artifacts

- Container-produced names join the enclosing scope where they are declared:
  a nested `forEach` result is visible to later nodes in the same item body, and
  a parallel group inside an item adds its branch artifacts to that item's
  scope only.
- Existing shadowing rules still apply. Inside a `forEach` body, names may not
  shadow outer artifacts or the item aggregate.
- `WorkflowResult.loops` keys stay `<forEachID>:<itemIndex>:<loopID>` for a loop
  directly in an item and are prefixed by outer item segments when deeper, for
  example `tasks[1]:checks:0:review`. Ids are globally unique, so the segments
  identify one execution.

### Events

Container events (`forEach.*`, `loop.*`, `parallel.*`) and tagged step events
gain an optional `path`: the ancestry chain from the root. Container ids appear
as-is; an item segment appends its index, for example
`["tasks[1]", "checks", "panel"]`. The array is bounded by the depth limit
(4), so tags cannot grow without bound. Immediate-parent tags (`forEachID`,
`itemIndex`, `loopID`, `iteration`, `parallelID`) are unchanged.

A parallel branch inherits the enclosing `forEach` tags and item context, so a
branch prompt inside an item can read `ctx.item`, `ctx.index` and `ctx.total`.

### Budgets and cancellation

- Item budgets compose narrow-only exactly as before. A nested `forEach` sees
  its item step budget as the remainder and divides it across its own
  concurrency.
- A nested parallel group divides the remaining additive budget across its
  branches at group start.
- Abort propagates through every nested generator: an aborted inner node
  returns `aborted`, the enclosing item stops, and the workflow completes as
  `aborted` once in-flight work settles. Usage from completed work is counted
  once at each level.
- Failures propagate as before: the inner node emits its own terminal failure
  with its tags, the item emits `forEach.item.failed`, and the outer node
  ultimately emits `forEach.failed`/`workflow.failed`.

## Compatibility

Workflows without nested containers are unchanged: artifact names, event tags
and loop keys are the same, and the extra `path` field is optional. The only
behaviour change is that shapes previously rejected now run.

## Non-goals

- Nested containers as parallel branches (they stay atomic).
- Unbounded depth or concurrency.
- Cross-item artifact sharing inside a `forEach`; bodies stay item-isolated.

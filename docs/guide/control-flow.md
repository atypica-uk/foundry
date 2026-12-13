# Control flow

A workflow's `steps` array is a list of **nodes**. A plain step runs an agent; a
`command` node runs a harness command gate; a `verify` node confirms or refutes
review findings; a `loop` node repeats a body of steps; a `parallel` node runs
branches concurrently; a `forEach` node runs a body once per item in a runtime
list. Nodes compose the common orchestration patterns — review/fix loops,
conditional steps, review panels, and task lists.

```ts
type WorkflowNode =
  | StepDescriptor
  | CommandDescriptor
  | VerifyDescriptor
  | LoopDescriptor
  | ParallelDescriptor
  | ForEachDescriptor;
```

A command gate is a node the harness executes itself; its full shape and failure
rules are in [Workflows](workflows.md#harness-run-command-gates). A verify node
runs one verifier per finding; its shape and aggregate are in
[Workflows](workflows.md#verify-and-refute-steps). This page covers how command
and verify nodes compose with conditions, loops and events.

## Conditions: `when`

Any step, command or verify node may carry a `when` predicate. It receives the
same `WorkflowContext` as `prompt` — the workflow `input` and the latest
`artifacts` — and returns a boolean. When it returns `false`, the node is
**skipped**: the runner emits a `step.skipped` (or `command.skipped` /
`verify.skipped`) event and produces no artifact. When `true` (or absent), it
runs normally.

```ts
{
  id: "fix",
  agent: "engineer",
  when: ({ artifacts }) => !isCleanVerdict(artifacts.review),
  consumes: ["code", "review"],
  produces: { name: "code" },
  prompt: ({ artifacts }) => `Address this review:\n\n${JSON.stringify(artifacts.review, null, 2)}`,
}
```

The reference factory verifies both the review's and the security agent's findings
first and gates the fix step on the confirmed survivors from either pool; see
[Verify nodes in loops](#verify-nodes-in-loops) below. No gate should match
substrings of free text.

Conditions let one workflow branch without a separate orchestration primitive —
the fix step above only runs when the review is blocking.

## Loops

A loop node repeats a body of steps and command gates until a predicate is
satisfied:

```ts
interface LoopDescriptor {
  type: "loop";
  id: string;
  until: (ctx: WorkflowContext) => boolean;
  maxIterations: number;
  steps: LoopStep[];      // atomic steps, commands, verify, loop, parallel or forEach
}
```

- `until` is checked **after** each iteration (do-while), so the body always
  runs at least once.
- `maxIterations` is a positive-integer guard: if `until` never becomes true,
  the loop stops after this many iterations and the workflow **continues**.
- `steps` may contain atomic steps, command gates, verify nodes, loops, parallel
  groups and `forEach` nodes. Nesting is bounded to 4 container levels, and the
  product of `forEach` concurrency along a path may not exceed 64.

Artifacts written inside a loop are **latest-wins**, so a body step may
re-produce a name from an earlier iteration (or from before the loop) and later
steps see the newest value. A loop inside a `forEach` body may re-produce an
item-local artifact, but it may not shadow an artifact from before the
`forEach`. Events are tagged with the loop id and a 0-based iteration index
(`loop.started`, `loop.iteration`, `loop.completed`, and `loopID`/`iteration` on
step and command events).

Convergence is reported on the result: `WorkflowResult.loops[loopID]` is
`{ iterations, converged }`, where `converged` is `true` iff `until` returned
true and `false` if the loop hit `maxIterations`. The review/fix loop in the
[agent library](agent-library.md) is the canonical example.

## Command gates in loops

A command gate is the harness's own verdict, so a repair loop uses the recorded
exit code rather than an agent's claim. Set `failOnError: false` on the command
or the first non-zero result fails the workflow before `until` is evaluated:

```ts
import type { CommandResult } from "@atypica/foundry";

{
  type: "loop",
  id: "repair",
  maxIterations: 3,
  until: ({ artifacts }) => (artifacts.test as CommandResult).exitCode === 0,
  steps: [
    {
      type: "command",
      id: "test",
      command: "npm",
      args: ["test"],
      produces: { name: "test" },
      failOnError: false,
    },
    {
      id: "fix",
      agent: "engineer",
      consumes: ["test"],
      produces: { name: "code" },
      when: ({ artifacts }) => (artifacts.test as CommandResult).exitCode !== 0,
      prompt: ({ artifacts }) =>
        `Tests failed:\n${(artifacts.test as CommandResult).stderr}\nFix the code.`,
    },
  ],
}
```

- `when` on a command is recomputed each iteration; a false predicate emits
  `command.skipped` and leaves the previous artifact in place.
- A tolerated non-zero result is latest-wins and tagged with
  `loopID`/`iteration`, so `until` sees the run from the iteration that just
  finished.
- A caller abort ends the workflow as aborted; a timeout, launch failure,
  invalid descriptor or schema mismatch fails it, regardless of `failOnError`.
  These end the workflow instead of feeding another iteration.

Command events are ordered and loop-tagged: `command.started` is followed by
exactly one of `command.completed`, `command.failed` or `command.skipped` —
unless the workflow aborts, in which case no terminal command event is emitted.
A terminal event precedes `loop.completed`; a fatal `command.failed` is followed
by `workflow.failed`, while an abort completes the workflow with status
`"aborted"` and emits no `command.failed` event.

## Verify nodes in loops

A verify node is allowed inside a loop, so a review → verify → fix cycle can
re-run verification after every repair:

```ts
import type { VerifyResult } from "@atypica/foundry";
import { reviewSchema } from "../../examples/review.ts";

{
  type: "loop",
  id: "repair",
  maxIterations: 3,
  until: ({ artifacts }) => {
    const verified = artifacts.verified as VerifyResult | undefined;
    if (verified === undefined || verified.confirmed.length > 0) return false;
    const review = artifacts.review as { verdict?: unknown } | undefined;
    return review?.verdict === "clean" || verified.results.length > 0;
  },
  steps: [
    {
      id: "review",
      agent: "reviewer",
      produces: { name: "review", schema: reviewSchema },
      prompt: () => "Review the code and list concrete findings.",
    },
    {
      type: "verify",
      id: "verify",
      agent: "verifier",
      findings: "review",
      produces: { name: "verified" },
    },
    {
      id: "fix",
      agent: "engineer",
      consumes: ["code", "verified"],
      produces: { name: "code" },
      when: ({ artifacts }) =>
        ((artifacts.verified as VerifyResult | undefined)?.confirmed.length ?? 0) > 0,
      prompt: ({ artifacts }) => {
        const verified = artifacts.verified as VerifyResult | undefined;
        return `Address only these verified findings:\n${(verified?.confirmed ?? []).join("\n")}`;
      },
    },
  ],
}
```

Gate the loop on the verification aggregate, not the Reviewer's verdict: a
review whose findings were all refuted should converge without a repair run.
Conversely, a `changes_requested` review with no findings must not converge; the
reference review schema rejects that shape, and the predicate above also requires
a clean verdict or at least one verified finding.

The reference factory uses this `reviewSchema` for both review and security
verdicts and stops when both `verification.confirmed` and
`security-verification.confirmed` are empty; the fix step reads confirmed
survivors from either pool. Use your own equivalents if you do not reuse them.

- **Event order.** A skipped verify node emits only `verify.skipped`, with no
  `verify.started`. Otherwise `verify.started` is followed by one
  `verify.finding.completed` per finding as each verifier run finishes, in
  **completion order**, then a terminal `verify.completed` or `verify.failed`.
  The aggregate's `results`/`confirmed`/`refuted` are in **finding input
  order**, so do not infer aggregate order from event order. Finding events
  carry the loop id and iteration, or the `parallelID` inside a parallel group.
- **Abort.** A caller abort stops new verifier runs, passes the signal to
  in-flight runs, adds their usage, and completes the workflow as aborted. It
  emits no `verify.failed`; a verifier failure caused by the caller's abort is
  not reported as a second failure. A genuine verifier failure, invalid verdict
  or unexpected abort fails the node (`verify.failed`) and then the workflow,
  after in-flight runs settle.
- **Parallel groups.** A verify node may be a parallel branch. It reads findings
  that are available before the group and writes its aggregate to the shared
  artifact map for use after the group; it cannot read a sibling branch's output
  because branches run concurrently. Its internal verifier pool runs inside the
  branch, so the branch adds that concurrency on top of the other branches. The
  branch is tagged with `parallelID`, and a verifier failure fails the group and
  then the workflow after the other branches settle.
- **Stale findings.** The aggregate reflects the `findings` artifact available
  when the verify node runs. If the review step is skipped on a later iteration,
  the previous findings remain and can be verified again. Put a matching `when`
  on the verify node (or accept that stale findings can be re-checked) before
  gating a repair on the aggregate.

## Parallel groups

A parallel node runs its branches concurrently and waits for all of them:

```ts
type ParallelStep = StepDescriptor | VerifyDescriptor;

interface ParallelDescriptor {
  type: "parallel";
  id: string;
  steps: ParallelStep[]; // agent steps or verify nodes; branches stay atomic
}
```

- Branches run **concurrently** (unbounded) and the workflow joins with
  **wait-all** semantics — every branch runs to completion before the group
  finishes, even if one fails.
- Branches stay atomic: a parallel group may appear inside a loop or `forEach`
  body, but its own branches cannot be loops, `forEach` or parallel groups. Fan
  out per item with a `forEach`, then run a parallel group inside each item.
- Each branch produces a **distinctly named** artifact. Parallel names must not
  shadow each other or any artifact produced before the group, since concurrent
  writes to one name would be ambiguous.
- Branches may consume artifacts produced **before** the group, but not each
  other's outputs (they run simultaneously; there is no ordering between them).
- Command nodes are **not** allowed in a parallel group: a command may mutate the
  workspace, so command gates stay sequential. Verify nodes **are** allowed and
  fan out internally within their branch. See
  [Harness-run command gates](workflows.md#harness-run-command-gates) and
  [Verify and refute steps](workflows.md#verify-and-refute-steps).

The runner emits `parallel.started`, then each branch's events tagged with
`parallelID` (interleaved in completion order), then
`parallel.completed { branches, failed }`. The runner waits for **all** branches
to settle before continuing; if any branch failed, the workflow then fails — a
failing step branch has already emitted `step.failed`, a verify branch emits
`verify.failed`, and successful branches have emitted their terminal event. A
branch with `continueOnError` is tolerated instead: it emits `node.tolerated`,
does not count in `failed`, and is recorded in `WorkflowResult.failures`. See
[Retries and tolerated failures](workflows.md#retries-and-tolerated-failures).

## Iterating a list: `forEach`

Use `forEach` when the number of items is only known at runtime — tasks in a
plan, files to inspect, test cases to run:

```ts
{
  id: "tasks",
  type: "forEach",
  // The whole artifact value must be an array; there is no dotted-path lookup.
  items: (ctx) => (ctx.artifacts.plan as { tasks: unknown[] }).tasks,
  produces: { name: "task-results" },
  concurrency: 2, // optional; default 1, maximum 16
  budget: { maxTokens: 50_000 }, // optional per-item cap
  steps: [
    {
      id: "work",
      agent: "engineer",
      produces: { name: "code" },
      prompt: (ctx) => `Implement: ${JSON.stringify(ctx.item)}`,
    },
  ],
}
```

- `items` resolves once to an array. An empty array is valid and produces `[]`;
  any other value fails the node with `ARTIFACT_VALIDATION_FAILED`.
- Inside the body, `ctx.item`, `ctx.index` and `ctx.total` describe the current
  item. Prompts, `when` predicates, capability resolvers, verify resolvers and a
  nested loop's `until` all receive them. In a verify prompt, `ctx.index` is the
  finding index; use `ctx.itemIndex` for the item index.
- Body artifacts are **isolated per item**. They are not merged into the parent
  scope; the only output is `produces`, an ordered array of
  `{ index, item, artifacts }`. This prevents item 2 from overwriting item 1's
  `code` or `review`.
- The body may contain steps, commands, verify nodes, loops, parallel groups and
  another `forEach`. Nesting is bounded to 4 container levels and the product of
  `forEach` concurrency along a path may not exceed 64, so a nested fan-out
  cannot multiply concurrency without limit. Repository capture is rejected
  inside it. Items run sequentially by default; set `concurrency` to an integer
  from 1 to 16 to run several at once.
- The runner emits `forEach.started`, per-item
  `forEach.item.started`/`completed`/`failed`, and `forEach.completed` or
  `forEach.failed`. Body events carry `forEachID` and `itemIndex` tags, so
  concurrent items remain attributable. Tagged events also carry `path`, the
  ancestry chain from the root: container ids, with `[index]` on an item segment
  (for example `["tasks[1]", "checks", "panel"]`).
- A body failure stops scheduling new items and fails the node once in-flight
  items settle; there is no partial result. Completed item results are still
  collected in **input order**, regardless of completion order. Nested loop
  status is recorded in `WorkflowResult.loops`: `<forEachID>:<itemIndex>:<loopID>`
  for a loop directly in the item, prefixed by outer item segments when it is
  deeper (for example `tasks[1]:checks:0:review`).
- `budget` caps each item, composed narrow-only with the remaining workflow
  budget. Each item's steps share that cap; usage still counts once in the
  workflow aggregate.
- With `concurrency > 1`, additive budget dimensions are divided across the
  active item slots (H13); duration stays shared wall-clock. A per-item
  `budget` then takes the minimum of the item cap and its slot share. Usage is
  aggregated once across all items. The node does not add a separate budget
  dimension.

## Budgets across control flow

Budgets follow the node structure; the full shape is in
[Workflows](workflows.md#budgets-and-usage).

- A step budget applies to each **invocation**. In a loop, the workflow
  recomputes its remaining budget before every step and iteration, so a
  `maxTurns: 5` step can spend five turns per iteration. A loop therefore
  multiplies a step budget; use `WorkflowInput.budget` for a total cap.
- Before each step starts (after `when`), the effective budget is the minimum of
  the step budget and the workflow remainder. An exhausted remainder fails the
  step with `BUDGET_EXCEEDED` before `step.started`; a skipped `when` step does
  not fail and produces no usage.
- A parallel group computes the workflow remainder at group start and divides
  its additive dimensions (cost, tokens, turns) across the branches; duration is
  wall-clock and stays shared. Each branch's per-run budget is enforced by the
  runtime, so the branch set cannot multiply the group-start remainder. A single
  in-flight provider step can still overshoot before the next event. Results are
  summed after the group.
- A verify node composes its `budget` per verifier run with the workflow
  remainder, then divides additive dimensions by the active verifier
  concurrency; duration stays shared. Sequential batches cannot multiply the
  node-start remainder, and the pool cannot multiply it by its concurrency; a
  single in-flight provider step can still overshoot before the next event.
  Inside a parallel group the node starts from its branch budget. Its wall-clock
  contributes to the workflow duration.
- `WorkflowResult.usage` aggregates every completed, failed and aborted step
  once; an abort includes the aborting step. Turn, token, cost, attempts and
  tool counts are summed, `reported` is the OR of the steps, and the aggregate
  duration is workflow wall-clock. Command gates add no token, cost or turn
  usage, but their wall-clock time counts toward the workflow duration.

## Repository capture

A step that sets `capture` stores its repository state as the reserved
`<step.id>.repo` artifact. The runner emits an `artifact.captured` event with
that artifact **before** the step's `step.completed` event, so a stream consumer
can render the state before the step is reported done. The event has no
`parallelID` because capture is not allowed in a parallel group.

- **Loops.** A capturing body step captures after each executed iteration; the
  artifact is latest-wins and the last executed capture wins. Place the capturing
  step last in the body. A skipped final iteration does not clear or replace the
  artifact, so the previous iteration's state remains.
- **Parallel.** `defineWorkflow` rejects `capture` on a parallel node or branch,
  even when `when` would skip it. `streamWorkflow` re-validates a raw descriptor
  at entry, so a descriptor that bypassed `defineWorkflow` is rejected before any
  event is emitted rather than producing a partial run.

See [Repo-state artifacts](workflows.md#repo-state-artifacts) for the fields and
security notes.

## The review-panel pattern

Combine a parallel group with a consolidating step to review one artifact from
several angles at once, then merge the findings:

```ts
steps: [
  { id: "panel", type: "parallel", steps: [
    { id: "review-0", agent: "reviewer", produces: { name: "findings-0" }, prompt: () => "Review for correctness." },
    { id: "review-1", agent: "reviewer", produces: { name: "findings-1" }, prompt: () => "Review for security." },
    { id: "review-2", agent: "reviewer", produces: { name: "findings-2" }, prompt: () => "Review for simplicity." },
  ]},
  { id: "consolidate", agent: "reviewer", consumes: ["findings-0", "findings-1", "findings-2"],
    produces: { name: "findings" }, prompt: ({ artifacts }) => `Merge and de-duplicate:\n…` },
]
```

The three `review-*` branches run at once and each writes its own artifact; the
`consolidate` step then consumes all three and produces the merged `findings`.

## See also

- [API reference: `LoopDescriptor`](../api/interfaces/LoopDescriptor.md)
- [API reference: `ParallelDescriptor`](../api/interfaces/ParallelDescriptor.md)
- [API reference: `ForEachDescriptor`](../api/interfaces/ForEachDescriptor.md)
- [API reference: `WorkflowNode`](../api/type-aliases/WorkflowNode.md)
- [API reference: `StepDescriptor`](../api/interfaces/StepDescriptor.md)

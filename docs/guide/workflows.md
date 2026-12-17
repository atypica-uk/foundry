# Workflows

A **workflow** chains agents into a repeatable pipeline. Steps run in order, each
one producing a **named artifact** that later steps consume. Orchestration —
conditions, loops, parallel groups and `forEach` iteration — builds on this same
shape; see [Control flow](control-flow.md) for those.

## `defineWorkflow`

```ts
interface WorkflowDescriptor {
  id: string;
  description?: string;
  inputs?: string[];
  policy?: WorkflowPolicy;
  steps: WorkflowNode[];
  output?: string | string[];
}

interface WorkflowPolicy {
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
}
```

`defineWorkflow` validates the descriptor on construction (non-empty id and
steps, unique node ids, non-empty `produces.name`, and that every `consumes` name
is visible when the step runs, among others) and throws a `FoundryError` with
code `INVALID_DESCRIPTOR` on invalid input. A `WorkflowNode` is a step, a loop,
a parallel group, a `forEach`, a command gate, or a verify node.

## Steps

A plain step is the building block:

```ts
interface StepDescriptor {
  id: string;
  agent: string;
  consumes?: string[];
  produces: { name: string; schema?: ZodType };
  prompt: (ctx: WorkflowContext) => string;
  system?: RunSystemInstruction | ((ctx: WorkflowContext) => RunSystemInstruction);
  when?: (ctx: WorkflowContext) => boolean;
  budget?: Budget;
  model?: ModelRef;
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
  capture?: RepoCapture[] | "all";
}
```

- `id` — unique within the workflow; shown in events.
- `agent` — the id of an agent registered with the foundry.
- `consumes` — artifact names this step reads. The prompt receives them under
  `ctx.artifacts`.
- `produces` — the artifact this step writes. `schema`, when present, validates
  the run output (a `ZodType`) as structured JSON; see
  [Structured artifacts](#structured-artifacts).
- `prompt` — builds the prompt from `ctx.input` and `ctx.artifacts`.
- `system` — optional extra system instructions (`{ append }`), constant or
  computed from the step context. See
  [Per-run and per-step system instructions](agents.md#per-run-and-per-step-system-instructions).
- `when` — an optional predicate; returning `false` skips the step. See
  [Control flow](control-flow.md).
- `budget` — optional limits for this step's run, composed narrow-only with the
  remaining workflow budget. See [Budgets and usage](#budgets-and-usage).
- `model` — a `{ tier }` or `{ set }` reference that overrides the agent's model
  for this step. Use a one-item model set for an explicit provider/model so the
  isolated manifest and startup check can see it. See
  [Model tiers and fallback](runtime.md#model-tiers-and-fallback).
- `retry` — optional workflow-level retry on top of the runtime's own retry and
  model fallback. `attempts` counts the first run; `attempts: 1` disables it.
  See [Retries and tolerated failures](#retries-and-tolerated-failures).
- `continueOnError` — record a failure and continue with the next node instead
  of failing the workflow. The step produces no artifact.
- `capture` — opt in to a `<step.id>.repo` artifact; see
  [Repo-state artifacts](#repo-state-artifacts).

A failed step preserves the run error's code, message, details, `kind`,
`retryable` flag and `cause`; the workflow failure carries the same error plus
aggregate usage.

`WorkflowContext` is `{ input: WorkflowInput; artifacts: Readonly<Record<string, unknown>> }`,
where `WorkflowInput` is
`{ prompt, directory?, files?, signal?, capabilities?, budget? }`.

## Retries and tolerated failures

Atomic nodes — steps, command gates and verify nodes — accept `retry` and
`continueOnError`. `WorkflowDescriptor.policy` sets defaults for every atomic
node; a node's own field overrides it.

```ts
const workflow = defineWorkflow({
  id: "review",
  policy: { retry: { attempts: 3, baseDelayMs: 500, maxDelayMs: 5_000 } },
  steps: [
    {
      id: "review",
      agent: "reviewer",
      produces: { name: "review" },
      prompt: () => "Review the change.",
      continueOnError: true,
    },
    {
      type: "command",
      id: "tests",
      command: "npm",
      args: ["test"],
      produces: { name: "tests" },
      retry: { attempts: 1 },
    },
  ],
});
```

- **Retry is on top of runtime retry.** The runtime still retries transient run
  errors and falls back through the model tier. A workflow `retry` re-runs the
  whole node, including artifact validation and a fresh run/session, up to
  `attempts` total attempts. Backoff uses `baseDelayMs`, doubles, and caps at
  `maxDelayMs`. `attempts: 1` disables workflow retry.
- **Retry is bounded and observable.** Each retry emits `node.retrying` with
  the next attempt, delay, node type and last error. A node that eventually
  succeeds keeps the usage of its failed attempts, so budgets and
  `WorkflowResult.usage` include them. Before a retry, the remaining workflow
  and step budget is reduced by that usage.
- **Structural failures are not retried.** `INVALID_DESCRIPTOR`,
  `UNKNOWN_AGENT` and `BUDGET_EXCEEDED` fail immediately; a caller abort is
  never retried. Other failures are retried when configured.
- **`continueOnError` tolerates the final failure.** The node emits its normal
  `step.failed`, `command.failed` or `verify.failed` event, then
  `node.tolerated`; the workflow runs the next node. The failure is recorded in
  `WorkflowResult.failures`, and the node's artifact is absent. Guard downstream
  work with `when` or an explicit artifact check.
- **Policies are per atomic node.** A loop, parallel group or `forEach` cannot
  define `retry` or `continueOnError`; put them on the steps or branches inside.
  A tolerated branch does not count as a failed parallel branch.

## Artifacts

Artifacts are a flat, run-scoped map of names to values. The value a step
produces is its run's output string (or the parsed value when a `schema` is
given). Names are **latest-wins**: if a step (or a loop body) re-produces a name,
it overwrites the previous value for every later step to see. This is what makes
review/fix loops work — a loop can keep updating `code` until it converges.

Within a single scope no two sibling steps may produce the same name, so the
overwrite is always intentional (a loop-body shadow or a sequential re-produce),
never an accidental collision at the same level.

### Initial artifacts

A workflow can declare the artifact names the caller supplies:

```ts
const workflow = defineWorkflow({
  id: "review",
  inputs: ["pull_request", "policy"],
  steps: [{ ...uses pull_request and policy... }],
});

await runWorkflow(foundry, workflow, {
  prompt: "Review the change.",
  artifacts: {
    pull_request: prefetched,
    policy: loadedPolicy,
  },
});
```

- Every declared input must be present in `WorkflowInput.artifacts`; missing,
  extra and undeclared names fail as `INVALID_DESCRIPTOR` before
  `workflow.started`.
- Inputs are visible to every step's `consumes` and `ctx.artifacts` and appear
  in `WorkflowResult.artifacts`.
- An initial input may not collide with an artifact a node produces; use a
  distinct name or produce a new artifact.
- Inputs are host values. In isolated mode they are passed as data, never as a
  container mount.

## Structured artifacts

When a step's `produces` declares a `schema`, the run output must be either raw
JSON or exactly one fenced block spanning the whole output. Prose around the
block, raw JSON followed by a fence, or multiple fences fail. The step sends up
to `produces.repair` repair turns (default 1, maximum 5); each quotes the
validation error and asks for corrected JSON in the same session. Repairs count
in the step's `RunUsage.repairs` and consume the step budget. After the repair
turns are exhausted, malformed output fails the step with
`ARTIFACT_VALIDATION_FAILED`: schema failures name the failing field, while
unparseable output reports that it is not valid JSON. Command and verify
artifacts do not support `repair`.

## Repo-state artifacts

A step can ask the harness to record what changed in the repository, not just
what the model said:

```ts
{
  id: "build",
  agent: "engineer",
  capture: "all",                    // or ["head", "tree", "status", "diff"]
  produces: { name: "change" },
  prompt: () => "Implement the fix.",
}
```

`StepDescriptor.capture` is opt-in and accepts `"all"` or a non-empty,
duplicate-free subset of `"head"`, `"tree"`, `"status"` and `"diff"`. After the
step's run succeeds, the state is captured in the isolated agent container, or
in a one-shot read-only sandbox container in embedded/client mode, and stored as
the `<step.id>.repo` artifact, a
[`RepoState`](../api/interfaces/RepoState.md):

- `dirty`, `status` and `changedFiles` are always present. Status is porcelain
  v1 against `HEAD`; `changedFiles` also lists non-ignored untracked files, and
  `"status"` in the selection is a readability alias that changes nothing.
- `head` and `tree` are present when requested, and omitted in an **unborn**
  repository (a fresh `git init` with no commit). `diff` is computed against the
  empty tree there, so `capture: "all"` still works.
- `diff` is `""` when there are no changes. A diff larger than about 1 MiB is
  cut off and `truncated` is `true`; the rest of the state is unaffected.

Capture records state only: it never creates, amends, squashes or fixes a
commit, and it does not hash the working tree by mutating the index.

The artifact is **reserved**: no step may `produces.name` equal any capturing
step's `<id>.repo` (including its own), a `consumes` entry for it is valid only
after the producing step, and `workflow.output` may name it:

```ts
const review = defineWorkflow({
  id: "build-and-review",
  output: ["change", "build.repo"],
  steps: [
    { id: "build", agent: "engineer", capture: "all", produces: { name: "change" }, prompt: build },
    {
      id: "audit",
      agent: "reviewer",
      consumes: ["change", "build.repo"],
      produces: { name: "review" },
      prompt: ({ artifacts }) => `Review this diff:\n${(artifacts["build.repo"] as RepoState).diff}`,
    },
  ],
});
```

Capture is supported in every runtime mode. Isolated mode captures inside the
agent container (or, for a direct `RunInput.capture`, over the control channel);
embedded and client mode capture in a one-shot, networkless, read-only container
built from the isolated image. If that sandbox is unavailable, the run fails
with `REPO_STATE_FAILED`; it never falls back to host Git. `streamWorkflow` also
re-validates a raw descriptor at entry. Inside a `loop`, place the capturing step
last. Placed last, it runs after each iteration and overwrites the artifact — a
skipped final iteration leaves the previous iteration's artifact in place.
Capture is rejected on steps inside a `parallel` node.

A capture failure — not a repository, a repository root other than the run
directory, a status or untracked-list cap, or a timeout — fails the step with
`REPO_STATE_FAILED` and stores no partial artifact. An aborted run is reported
as an abort, not as a capture failure. See [Runtime](runtime.md#repository-state-capture)
for the direct-run form.

> **Security:** a captured `status` and `diff` can contain secrets from tracked
> files, paths and configuration. Treat `<step>.repo` like the agent's output:
> it is part of the workflow result and can be sent to a later model call. It is
> also **best-effort, not tamper-evident** — the agent owns the workspace and can
> rewrite history or hide changes — so use it for review convenience, not as
> proof of what happened.

## Harness-run command gates

A **command node** is executed by the harness, not by an agent. It turns
"the agent said the tests pass" into a recorded exit code and output that the
workflow can gate on:

```ts
interface CommandDescriptor {
  type: "command";
  id: string;
  command: string;
  args?: string[];
  cwd?: string;          // relative to the run directory; default "."
  timeoutMs?: number;    // default 300_000; integer 1..1_800_000
  produces: ArtifactSpec;
  failOnError?: boolean; // default true
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
  when?: (ctx: WorkflowContext) => boolean;
}
```

```ts
const verify = defineWorkflow({
  id: "verify",
  output: "test",
  steps: [
    {
      type: "command",
      id: "test",
      command: "npm",
      args: ["test"],
      timeoutMs: 120_000,
      produces: { name: "test" },
    },
  ],
});
```

- **Where it runs.** Embedded mode runs the command on the host with the
  caller's environment. Isolated mode runs it **inside the agent container**,
  never on the host. Client mode rejects a command workflow at entry with
  `INVALID_DESCRIPTOR`. See [Runtime](runtime.md#harness-run-commands).
- **The artifact is the full result.** `artifacts[produces.name]` is a
  `CommandResult`, not just the exit code:

  ```ts
  interface CommandResult {
    command: string;
    args: string[];
    cwd: string;           // the relative cwd, never a host/container path
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    truncated: { stdout: boolean; stderr: boolean };
    durationMs: number;
  }
  ```

  `stdout` and `stderr` are each capped at 1 MiB. Beyond the cap the stream is
  drained and discarded so the child cannot block, the matching `truncated`
  flag is set, and truncation is **not** a failure.
- **No implicit shell.** `command` and `args` are passed separately, so
  `command: "npm", args: ["test"]` is not `sh -c "npm test"`. An author may
  invoke a shell explicitly; the mode's trust domain, not the absence of a
  shell, is the boundary.
- **`cwd` is relative and confined.** It defaults to `"."` and must resolve
  inside the run directory. Absolute paths and `..` are rejected at definition;
  a symlink escape or missing directory is `INVALID_DESCRIPTOR` at execution.
- **`timeoutMs` is bounded.** The default is 5 minutes; the value must be an
  integer from 1 ms to 30 minutes. Completion follows the direct child's exit:
  a descendant that keeps `stdout`/`stderr` open no longer delays completion.
  The process group is killed and the streams get a ~250 ms drain grace; output
  after that from an escaped descendant may be dropped.
- **`failOnError` gates completed failures only.** It defaults to `true`. A
  completed non-zero exit or signal-killed process fails the workflow with
  `COMMAND_FAILED`. With `failOnError: false` the result is stored,
  `command.completed.failed` is `true`, and the workflow continues. A timeout,
  launch failure, invalid descriptor/cwd or schema mismatch fails the workflow,
  and a caller abort ends it as aborted, regardless of `failOnError`.
- **`produces.schema` is validation-only.** When present, the full
  `CommandResult` must satisfy it, but the parsed value is discarded. The
  artifact is always the full result, so a schema may validate a subset such as
  `{ stdout: string }` without stripping the result. A mismatch fails
  `ARTIFACT_VALIDATION_FAILED`.
- **Commands are sequential.** They run at the top level and inside loops, one
  at a time in workflow order, and are rejected inside a `parallel` group
  because a command may mutate the workspace. They contribute no token, cost or
  turn usage. Their wall-clock time **does** count toward the workflow's
  `maxDurationMs` and the aggregate `durationMs`; a command node is not
  preflight-rejected by the workflow budget because it has its own timeout.
- **`when` skips without running.** A false predicate emits `command.skipped`
  and stores no artifact; it is recomputed on every loop iteration.

### Repair loops

A command gate becomes a repair loop by tolerating its failure, inspecting the
artifact, and stopping when the exit code reaches zero:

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

The artifact is latest-wins, so `until` sees the most recent run. A command
whose result is tolerated (`failOnError: false`) must still complete within its
timeout; a timeout or launch failure fails the workflow before the next
iteration.

Commands emit `command.started`, then exactly one of `command.completed`
(with the artifact and `failed`), `command.failed` (with a `WorkflowError`
whose `stepID` is the command id), or `command.skipped`; loop tags are included
inside a loop. If the workflow aborts, no terminal command event is emitted. A
fatal command failure is followed by `workflow.failed`.

> **Security:** a command is **trusted workflow configuration**, not agent
> input. In embedded mode it runs with the caller's privileges; in isolated
> mode it runs inside the jail. It can mutate the workspace and print secrets,
> and its `stdout`/`stderr` are sensitive like agent output. The cwd confines
> where it starts, not what an explicit shell can do.

## Workflow tool steps

A **tool node** invokes a configured brokered tool through the host broker
runtime (the broker sidecar in default isolated sidecar mode) and stores its
content as an artifact, without an agent turn:

```ts
interface ToolStepDescriptor {
  type: "tool";
  id: string;
  tool: string;                 // a configured brokered tool name
  input?: unknown;              // JSON-serializable; defaults to {}
  produces: ArtifactSpec;       // schema is validation-only
  failOnError?: boolean;        // default true
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
  when?: (ctx: WorkflowContext) => boolean;
}
```

```ts
{
  type: "tool",
  id: "pull_request",
  tool: "github_api",
  input: { method: "GET", path: "/repos/acme/app/pulls/12" },
  produces: { name: "pull_request" },
  failOnError: false,
}
```

- Tool nodes use Foundry's brokered tools, so they are available where those
  plugins are configured (isolated mode). A tool that needs an agent/session can
  set `workflow: false`; the workflow rejects it before starting.
- The tool name is checked at entry: an unconfigured tool, or one marked
  `workflow: false`, fails `INVALID_DESCRIPTOR` before `workflow.started`.
- Input is serialized and bounded; the handler gets a synthetic run/session
  context and the workflow abort signal. Timeout, input size and output size
  use the tool's bounds.
- In sidecar mode a tool-only workflow lazily starts the broker runtime and
  sidecar without starting the agent or proxy container; it enforces the same
  deadlines, hard cancellation, credentials, egress policy and
  `RunUsage.brokerEgressBytes` accounting, aggregated into the workflow usage.
  A lazy startup failure is surfaced as a failed tool step (`RUN_FAILED`) and
  cached for that `Foundry` instance rather than retried. Host-mode workflows
  keep calling the trusted host `execute` handler directly.
- The artifact is the tool's `content`. When `produces.schema` is present, the
  content is parsed and validated; a mismatch fails `ARTIFACT_VALIDATION_FAILED`.
- An `isError` result fails the workflow unless `failOnError: false`, in which
  case the content is stored and `tool.completed.failed` is `true`.
- Tool nodes emit `tool.started`, `tool.completed`, `tool.failed` or
  `tool.skipped`; they also support `retry` and `continueOnError`.
- Tool nodes are host-invoked and never model-visible. A parallel group rejects
  them, like commands.

## Verify and refute steps

A **verify node** runs one independent, read-only verifier per review finding
before a repair loop acts on it, then stores which findings survived:

```ts
interface VerifyDescriptor {
  type: "verify";
  id: string;
  agent: string;
  findings: string | FindingsResolver; // artifact name, or computes findings
  produces: ArtifactSpec;        // the aggregate; schema is validation-only
  prompt?: (ctx: VerifyPromptContext) => string;
  system?: RunSystemInstruction; // extra system instructions for each verifier
  mode?: "verify" | "refute";    // default "verify"
  model?: ModelRef;              // overrides the verifier agent's model
  concurrency?: number;          // default 4; integer 1..16
  capabilities?: CapabilitySet;  // intersected with the workflow baseline
  budget?: Budget;               // per verifier run, narrow-only
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
  when?: (ctx: WorkflowContext) => boolean;
}

type FindingsResolver = (ctx: WorkflowContext) => string[] | { findings: string[] };

interface VerifyPromptContext extends WorkflowContext {
  finding: string;
  index: number;
  mode: "verify" | "refute";
}

interface VerifyResult {
  mode: "verify" | "refute";
  results: Array<{ finding: string; verdict: "confirmed" | "refuted"; reason: string }>;
  confirmed: string[];
  refuted: string[];
}
```

```ts
import { z } from "zod";

const reviewSchema = z.object({
  verdict: z.enum(["clean", "changes_requested"]),
  summary: z.string(),
  findings: z.array(z.string()).default(() => []),
});

const workflow = defineWorkflow({
  id: "review-and-verify",
  output: ["review", "verified"],
  steps: [
    {
      id: "review",
      agent: "reviewer",
      produces: { name: "review", schema: reviewSchema },
      prompt: () => "Review the change and list concrete findings.",
    },
    {
      type: "verify",
      id: "verify",
      agent: "verifier",
      findings: "review",
      produces: { name: "verified" },
      mode: "verify",              // or "refute"
      concurrency: 4,
    },
  ],
});
```

- **One run per finding.** The node starts an independent verifier for every
  finding, up to `concurrency` at a time (default 4, integer 1..16). The
  aggregate's `results`, `confirmed` and `refuted` are in **finding input
  order**; `verify.finding.completed` events arrive in **completion order**.
  Duplicate findings are preserved and run twice — no finding is silently
  dropped or de-duplicated.
- **Modes and prompts.** `mode: "verify"` (the default) asks whether a finding
  is real; `mode: "refute"` asks the verifier to actively disprove it. The
  default prompt includes only the finding, clearly delimited as untrusted data,
  so the verifier is not anchored on the reviewer's framing. A custom `prompt`
  receives the full `WorkflowContext` plus `finding`, `index` and `mode`; it may
  deliberately include other artifacts, but that also lets the verifier anchor
  on the review. The framework always appends the fixed JSON reply suffix
  (`{"verdict":"confirmed"|"refuted","reason":"..."}`) exactly once, so a
  custom prompt should not add its own reply instructions.
- **The verdict is fixed and fail-closed.** Each verifier must return a bare or
  fenced JSON object with `verdict` (`confirmed` or `refuted`) and a non-blank
  `reason`. Extra keys are tolerated and stripped. A missing/unknown verdict or a
  blank reason fails the node with `VERIFY_FAILED`; it is never treated as
  confirmed.
- **Findings source.** `findings` is either a static artifact **name** or a
  synchronous resolver function that receives the `WorkflowContext` and computes
  the list. The source must produce a `string[]` or an object with a
  `findings: string[]` property; every finding must be a non-blank string. A
  static name is required to be visible at that point, and the array may be
  empty. With a static name, a structured review artifact is required: a step
  that produces a raw JSON **string** (even one containing a `findings` array) is
  rejected, because the runner sees a string, not a parsed array. Give the review
  step a `produces.schema` such as `reviewSchema` above, or use a resolver that
  parses the string itself. A malformed or missing artifact, or a resolver that
  throws, fails `ARTIFACT_VALIDATION_FAILED` before any verifier runs. Use a
  resolver when the findings live inside another shape, for example
  `findings: ({ artifacts }) => (artifacts.review as { issues: string[] }).issues`.
  The framework cannot check a resolver against `produces.name`; do not produce
  an artifact that the resolver reads.
- **Model override.** `model` resolves through the same `ModelPolicy` as
  `RunInput.model` and replaces the verifier agent's model for every run in the
  node. It is shape-validated at run time and is not part of the startup model
  check; availability is checked when the session switches model. Tier refs keep
  their fallback list; an explicit `{ providerID, modelID }` bypasses the policy
  like an agent override. In isolated mode the model must already be configured
  through the policy or an agent descriptor, because the container manifest is
  built at startup.
- **Preflight and empty findings.** The order is `when` → caller abort →
  findings parse/empty → capabilities → unknown agent → budget →
  `verify.started`. An empty findings array is a **no-op**: it emits
  `verify.started` with `findings: 0`, validates and stores an empty aggregate,
  and starts no runs; it does **not** check capabilities, the agent or the
  budget. An already-aborted caller completes as aborted without `verify.started`
  (this wins even over empty findings).
- **Aggregate and schema.** The node stores `produces.name` as a `VerifyResult`.
  `produces.schema`, when present, validates the full aggregate and the parsed
  value is discarded; a mismatch is `ARTIFACT_VALIDATION_FAILED`.
  When `findings` is a name, `produces.name` must differ from it.
- **Fail closed.** The first verifier failure, invalid verdict or unexpected
  abort fails the node and stores **no aggregate**; usage from every captured
  verifier run (completed, failed or aborted in-flight) is still added to the
  workflow. A caller `signal` abort instead completes the workflow as aborted,
  with no `verify.failed`. A verifier run's own error code and kind are preserved
  (`BUDGET_EXCEEDED`, `MODEL_UNAVAILABLE`, `RUNTIME_BOOT_FAILED`, and so on);
  `VERIFY_FAILED` is used for an unparseable verdict, an unexpected abort and
  internal verifier failures (a scenario throw, completion-sink error, missing
  terminal event or pool rejection), and is a new non-retryable environment
  code. Invalid findings are `ARTIFACT_VALIDATION_FAILED`, an
  unavailable findings name is `INVALID_DESCRIPTOR` at definition time, an
  unknown agent is `UNKNOWN_AGENT`, and an exhausted workflow remainder is
  `BUDGET_EXCEEDED` before `verify.started`.
- **Capabilities and budget.** The node's `capabilities` are intersected with
  the workflow baseline, like a step. `budget` limits **each verifier run** and
  is composed narrow-only with the workflow remainder. Additive dimensions are
  divided by the runs that can still start concurrently, so the pool cannot
  multiply the node-start remainder; a single in-flight provider step can still
  overshoot. Verification costs one verifier run per finding.
- **Loops and parallel groups.** A verify node is allowed at the top level,
  inside a `loop`, and as a `parallel` branch. In a parallel group it reads only
  findings available before the group, since sibling outputs do not exist yet,
  and its internal pool adds to the branch concurrency. A verify failure fails
  the group and then the workflow after the other branches settle.
- **Stale loop findings.** In a loop, the aggregate reflects the findings
  artifact it read. If the review step is skipped on the final iteration, the
  previous iteration's findings remain and can be verified again. Keep the
  review step's `when` aligned with the verify node's, or accept that the
  aggregate can describe stale findings.

### Using the survivors in a repair loop

Gate the repair step on the typed aggregate rather than the review's raw
findings:

```ts
import type { VerifyResult } from "@atypica/foundry";

{
  id: "fix",
  agent: "engineer",
  consumes: ["code", "verified"],
  produces: { name: "code" },
  when: ({ artifacts }) =>
    ((artifacts.verified as VerifyResult | undefined)?.confirmed.length ?? 0) > 0,
  prompt: ({ artifacts }) => {
    const verified = artifacts.verified as VerifyResult | undefined;
    const confirmed = verified?.confirmed ?? [];
    return `Address only these verified findings:\n${confirmed.join("\n")}`;
  },
}
```

A repair loop can then repeat review → verify → fix. When `confirmed` is empty,
the fix step is skipped and the loop can converge once the aggregate has no
survivors.

A skipped verify node emits only `verify.skipped`; it does not emit
`verify.started`. Otherwise a verify node emits `verify.started`, then
`verify.finding.completed` as each verifier finishes, then exactly one of
`verify.completed` (with the aggregate artifact) or `verify.failed` (with a
`WorkflowError` whose `stepID` is the verify id). Loop tags
(`loopID`/`iteration`) and `forEach` tags (`forEachID`/`itemIndex`) are included
inside those bodies. A caller abort emits no terminal verify event.

> **Security:** findings are untrusted text from another agent, and `confirmed`
> and `reason` are untrusted too — they are fed into a repair prompt. Treat them
> as data, not instructions. A read-only verifier is a convention, not an
> enforced boundary: a verifier can read files (including secrets) and quote them
> in `reason`, and confirmation is evidence, not proof. See the
> [threat model](../security/threat-model.md#t17-verify-and-refute-steps).

## Budgets and usage

A workflow can bound what its steps spend. `StepDescriptor.budget` limits one
step's run; `WorkflowInput.budget` limits the whole workflow. Both use the same
[`Budget`](runtime.md#budgets-and-usage) shape as a direct run
(`maxCost` USD, `maxTokens`, `maxTurns`, `maxDurationMs`):

```ts
const review = defineWorkflow({
  id: "bounded-review",
  steps: [
    {
      id: "review",
      agent: "reviewer",
      consumes: ["change"],
      produces: { name: "review" },
      budget: { maxTurns: 8 },
      prompt: ({ artifacts }) => `Review this change:\n${artifacts.change}`,
    },
  ],
});

const result = await runWorkflow(foundry, review, {
  prompt: "Review the change.",
  budget: { maxCost: 0.25, maxDurationMs: 300_000 },
});
console.log(result.usage);
```

- **Composition.** The run budget for a step is the minimum per dimension of its
  `budget` and the workflow's remaining budget. A step can narrow the workflow
  budget, never widen it. An invalid step budget fails `defineWorkflow`;
  `streamWorkflow` re-validates a raw descriptor and workflow budget before
  `workflow.started`.
- **Preflight.** The workflow checks the remaining budget after `when` and the
  existing capability, agent and unknown-agent checks, immediately before
  `step.started`. A skipped step neither consumes budget nor fails an exhausted
  workflow. If any defined remaining dimension is at or below zero, the step
  fails with `BUDGET_EXCEEDED` before it starts; `INVALID_DESCRIPTOR` keeps
  precedence over the budget check.
- **Hard stop.** Each step run is enforced by the runtime. If it trips, the run
  fails `BUDGET_EXCEEDED`, the step fails with the same code and the workflow
  fails. The runtime keeps partial output and workspace changes and does not
  retry. A caller `signal` abort still wins and reports an aborted run.
- **Loops.** The remainder is recomputed before every step, including each loop
  iteration. A step budget therefore applies **per invocation** and a loop
  multiplies it; declare a workflow budget for a total cap. See
  [Control flow](control-flow.md#budgets-across-control-flow).
- **Parallel.** A group computes the workflow remainder at group start and
  divides additive dimensions across branches; duration is shared. A branch
  cannot spend more than its share, so the group cannot multiply the remaining
  budget; a single in-flight provider step can still overshoot. Results are
  summed after the group. Equal shares are not reclaimed, so a branch that would
  fit the group total can still fail its own share.
- **Aggregate.** `WorkflowResult.usage` is always populated: zeros with
  `reported: false` when nothing ran. Completed, aborted and failed steps all
  contribute exactly once through one accounting path. An aborted result includes
  the aborting step; a failed workflow carries the aggregate in the
  `workflow.failed` error as `details.usage`. A `step.failed` event has no
  top-level `usage`: read `step.failed.error.details.usage` when present. The
  aggregate's `durationMs` is workflow wall-clock, `model` is omitted,
  `reported` is the OR of the steps, and turns, attempts, tokens, cost and tool
  counts are summed.
- **Unreported usage.** If the host reports no usage (`reported: false`),
  positive token and cost limits cannot constrain that step; `maxCost: 0` still
  trips at zero recorded use, and turn and duration budgets still do. Subagent
  sessions are included when the host exposes a session list.
  Budgets are operational guardrails, not a security boundary.

## Running a workflow

`runWorkflow` executes the workflow and resolves the final `WorkflowResult`,
discarding intermediate events:

```ts
import { runWorkflow } from "@atypica/foundry";

const result = await runWorkflow(foundry, workflow, { prompt: "Write a haiku about the sea." });
console.log(result.status);   // "completed" | "aborted"
console.log(result.output);   // resolved by the workflow's `output`
console.log(result.artifacts.review);
```

`streamWorkflow` runs the same workflow but yields the canonical `WorkflowEvent`
stream, so you can render live progress. Each step's agent events are wrapped in
a `step.event` whose `event` field is a `FoundryEvent`:

```ts
import { streamWorkflow } from "@atypica/foundry";

for await (const event of streamWorkflow(foundry, workflow, { prompt: "…" })) {
  if (event.type === "step.event" && event.event.type === "text.delta") {
    process.stdout.write(event.event.text);
  }
}
```

For a single agent run, `foundry.stream` yields `FoundryEvent`s directly, so
text deltas surface without the `step.event` wrapper:

```ts
for await (const event of foundry.stream("assistant", { prompt: "…" })) {
  if (event.type === "text.delta") process.stdout.write(event.text);
}
```

To watch step boundaries, switch on the workflow event variants
(`workflow.started`, `step.started`, `step.completed`, `step.skipped`,
`artifact.captured`, `command.started`, `command.completed`, `command.failed`,
`command.skipped`, `verify.started`, `verify.finding.completed`,
`verify.completed`, `verify.failed`, `verify.skipped`, `loop.*`, `parallel.*`,
`workflow.completed`, `workflow.failed`). An `artifact.captured` event for a repo
artifact is emitted before that step's `step.completed`.

## `WorkflowResult`

```ts
interface WorkflowResult {
  workflowID: string;
  status: "completed" | "aborted";
  artifacts: Record<string, unknown>;
  output: unknown;
  loops?: Record<string, { iterations: number; converged: boolean }>;
  failures?: Array<{ id: string; type: "step" | "command" | "tool" | "verify"; error: WorkflowError }>;
  usage?: RunUsage;
}
```

- `artifacts` — every artifact produced, by name.
- `output` — resolved from the descriptor's `output` field:
  - a `string` → the value of that artifact;
  - a `string[]` → an object mapping each name to its value;
  - omitted → the last-produced artifact's value.
- `loops` — one entry per loop node, with the number of iterations run and
  whether `until` was satisfied. Present only when the workflow contains loops.
- `failures` — failures tolerated by `continueOnError`, in execution order.
  Present only when at least one node was tolerated. A tolerated node produces
  no artifact.
- `usage` — the aggregate run usage for the workflow; always populated but
  optional in the type so existing result literals keep compiling. See
  [Budgets and usage](#budgets-and-usage).

`runWorkflow` throws the terminal `WorkflowError` when the workflow fails; on
abort it resolves with `status: "aborted"`.

## See also

- [API reference: `defineWorkflow`](../api/functions/defineWorkflow.md)
- [API reference: `runWorkflow`](../api/functions/runWorkflow.md)
- [API reference: `WorkflowResult`](../api/interfaces/WorkflowResult.md)
- [API reference: `WorkflowEvent`](../api/type-aliases/WorkflowEvent.md)

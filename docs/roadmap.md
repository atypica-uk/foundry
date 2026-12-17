# Foundry Roadmap

The single working list for Foundry: what we are doing next, why, and what it
closes. Every future task should trace to a row here. Source references point
at the design record; update them when a spec changes.

**Status:** `Now` is queued work, `Next` is specced or near-specced, `Later` is
parked. IDs are stable and never reused. Size: S ≈ under a day, M ≈ a few days,
L ≈ needs its own spec first.

## Principles

1. Harden before growing: cheap hardening first, then features.
2. Client mode before isolated mode: isolation reuses the client path.
3. Nothing in `Later` blocks a release; nothing in `Before going public` ships
   without being closed.

## Now

| ID | Item | Closes / source | Depends on | Size |
|----|------|-----------------|------------|------|
| F16 | Plugin contract: provider routes, brokered tools and event sinks. Core skeleton #142, lifecycle events #134, provider routes/credential sources #127, brokered tools #128 and the first-party `http_get` brokered tool (#139) are done; the OpenTelemetry exporter (#137) and the Vertex AI provider (#138) are published at 0.1.0; the live GCP check for Vertex is pending with an external contributor. | [#126](https://github.com/atypica-uk/foundry/issues/126); [spec](superpowers/specs/2026-12-07-plugin-contract-design.md); [credential addendum](superpowers/specs/2026-12-07-refreshing-credentials-addendum.md); [plugins repo](https://github.com/atypica-uk/foundry-plugins) | — | L |

## Next

| ID | Item | Closes / source | Depends on | Size |
|----|------|-----------------|------------|------|

## Later

| ID | Item | Closes / source | Depends on | Size |
|----|------|-----------------|------------|------|
| F3 | Agents-as-tools and dynamic delegation | [orchestration design §9](superpowers/specs/2026-11-29-foundry-orchestration-design.md#9-future-phases-out-of-scope-for-this-spec); [agent-library design §8](superpowers/specs/2026-11-29-foundry-agent-library-design.md#8-future-phases--open-questions) | F1 | L |
| F4 | Human-in-the-loop checkpoints | [orchestration design §9](superpowers/specs/2026-11-29-foundry-orchestration-design.md#9-future-phases-out-of-scope-for-this-spec) | — | L |
| F5 | Run persistence, resumability and a workflow registry | [orchestration design §9](superpowers/specs/2026-11-29-foundry-orchestration-design.md#9-future-phases-out-of-scope-for-this-spec); [core design §11](superpowers/specs/2026-11-28-foundry-core-design.md#11-future-layers-out-of-scope-for-this-spec) | — | L |
| F7 | Declarative workflow authoring | [orchestration design §9](superpowers/specs/2026-11-29-foundry-orchestration-design.md#9-future-phases-out-of-scope-for-this-spec) | — | L |
| F8 | Pluggable artifact stores | [orchestration design §9](superpowers/specs/2026-11-29-foundry-orchestration-design.md#9-future-phases-out-of-scope-for-this-spec) | H9 | M |
| S1 | Evals | [core design §11](superpowers/specs/2026-11-28-foundry-core-design.md#11-future-layers-out-of-scope-for-this-spec) | F1 | L |
| S2 | CLI and bin (interfaces layer) | [progress-output design §2](superpowers/specs/2026-11-29-foundry-progress-output-design.md#2-scope); [core design §11](superpowers/specs/2026-11-28-foundry-core-design.md#11-future-layers-out-of-scope-for-this-spec) | F2 | L |
| S3 | Docs site phase 2: hosted, search, versioning | [docs design §2](superpowers/specs/2026-11-29-foundry-docs-design.md#2-scope) | — | M |
| R2 | Release Please PRs are created with `GITHUB_TOKEN`, so they do not trigger CI. Use a GitHub App/PAT token for the action or accept the publish job's checks as the gate. | GitHub App support is wired in `release.yml`; add the `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY` secrets. | — | S |
| R3 | Re-evaluate the Node ≥ 26.4 floor when `@opencode/sdk` stops pulling `@opentui/core`; Foundry's own code still runs on Node 24. | FUP-23 / PR #116 | — | S |
| R4 | Remove the Release workflow fallback once release-please fixes tagging for single-package Node repos with `include-component-in-tag: false` ([issue #1205](https://github.com/googleapis/release-please-action/issues/1205)). | PR #124 | — | S |
| S8 | Add an exec-based socket transport for isolated mode when the daemon cannot share the IPC directory (remote `DOCKER_HOST`, VM-backed runtimes, sibling DinD without a shared volume). The shared `runtime.ipcRoot` interim shipped in 0.2.7. | [S6 spec](superpowers/specs/2026-12-12-isolated-transport-topologies.md); [#131](https://github.com/atypica-uk/foundry/issues/131) | — | M |
| F32 | `run.usage.unpriced` is emitted per attempt, not once per run, when an attempt ends `unreported`: a retried, wrapped-up or repaired attempt each emit one before their terminal event. A once-per-run event would need run-scoped model and cost provenance instead of per-attempt `runUsage`. | [cost accounting plan](superpowers/plans/2026-12-17-isolated-cost-accounting.md) Task 4 | — | S |
| C1 | Catalog pinning and `google-vertex-anthropic`: decide whether Foundry tracks a catalog that has that provider or documents its absence; also whether the container should pin the models.dev catalog. | [#235](https://github.com/atypica-uk/foundry/issues/235); [cost accounting design](superpowers/specs/2026-12-17-isolated-cost-accounting-design.md) Follow-ups | — | M |
| C2 | `costSource: "reported"`: OpenCode's `session.usage.*` events carry no provenance, so Foundry cannot tell an upstream-supplied price from a computed one. Needs a per-step upstream-price signal. | [cost accounting design](superpowers/specs/2026-12-17-isolated-cost-accounting-design.md); [cost accounting plan](superpowers/plans/2026-12-17-isolated-cost-accounting.md) Task 1 | — | M |
| C3 | Lazy `"fail"` check on the fallback path: `runtime.pricing.onUnknownCost: "fail"` checks selected models at setup but does not yet refuse a fallback call to an unpriced model. | [cost accounting design](superpowers/specs/2026-12-17-isolated-cost-accounting-design.md) | — | S |
| C4 | Derive `AttemptUsageTracker` cost-source provenance before component-wise `maxValues` folding so a cost and tokens from different sources cannot assemble an `estimated` label. | PR #236 final review; cost accounting Task 1 | — | S |
| C5 | Share `session.step.started` model parsing between the run stream and `AttemptUsageTracker` so unpriced-event names and usage attribution cannot drift. | PR #236 final review; cost accounting Task 4 | — | S |
| C6 | Treat a baked OpenCode version that fails the Dockerfile's numeric-prefix check as unknown, or support it explicitly, rather than failing the image build. | PR #236 final review; cost accounting Task 6 | — | S |
| C7 | Distinguish an absent image from other non-zero image-inspect exits so daemon and permission failures are not misreported as a missing image. | PR #236 final review; cost accounting Task 7 | — | S |
| C8 | Descendant/subagent session usage can mask unpriced spend or misattribute `run.usage.unpriced`: `familySessionUsage` aggregates parent + descendant cost/tokens before provenance is derived, so a priced parent with an unpriced subagent yields `"estimated"` and no warning, and an all-zero family can name the parent rather than the child. Applies to embedded/client accounting (isolated mode denies subagent tools, so the container has no descendants). | PR #236 final review | C4 | M |

## Before going public

- [x] npm scope and package name confirmed: `@atypica/foundry` under the `atypica` npm organisation ([core design §10](superpowers/specs/2026-11-28-foundry-core-design.md#10-open-questions))
- [x] Repository is public
- [x] First `0.1.0` published, `v0.1.0` tagged, and npm trusted publishing configured for the automated workflow
- [x] Isolated-mode platform support decided for 0.1.0: Linux-only. Docker Desktop/Podman VMs do not forward container-created Unix sockets to the host (FUP-22, closed); documented in the README and runtime guide.
- [x] Gated isolated security suite runs on Linux CI on every push and pull request (#106)
- [x] GitHub private vulnerability reporting enabled
- [ ] Release GitHub App configured (`RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY`) so Actions can create tags and releases
- [x] Threat model updated for every implemented executor mode and host/container execution surface (H7a, H8a)
- [x] Per-turn capabilities shipped (H7b)
- [x] Safe defaults shipped (H4)
- [x] `SECURITY.md` and threat model in place (H5)
- [x] Personal environment details removed from live examples and guides (#28);
  historical design records keep their original example paths
- [x] All `Now` and `Next` *hardening* items closed (`F1` is a feature, not
  hardening)

## Open decisions

- Deterministic test model for runtime integration tests ([core design §10](superpowers/specs/2026-11-28-foundry-core-design.md#10-open-questions)).

## Done

- F19: Broker sidecar for isolated brokered tools. Declarative sidecar
  descriptors run self-contained ESM bundles in a networkless, read-only,
  resource-bounded broker container with worker process groups and hard
  cancellation, a lazy independent broker runtime for agent and workflow-only
  use, mutual control authentication with a host container-kill backstop, a
  host-owned egress relay enforcing scheme-pinned exact origins/methods,
  SSRF/DNS pinning, TLS validation and `maxEgressBytes`, in-memory per-tool
  credential delivery, and additive `RunUsage.brokerEgressBytes`. Isolated mode
  defaults to sidecar with explicit `runtime.broker.mode: "host"` compatibility;
  FUP-24 closed, FUP-27/FUP-28 retained for host-mode removal and declarative
  policy hooks. First-party sidecar bundles are published in
  `@atypica/foundry-plugin-http-get@0.2.0` and
  `@atypica/foundry-plugin-github@0.2.0` (foundry-plugins #23/#24/#25), with
  callback-based configurations still on explicit host mode until declarative
  hooks are designed (FUP-28).
  Implemented in the #224–#228 stack (final PR #228)
  ([design](superpowers/specs/2026-12-16-broker-sidecar-design.md);
  [issue #222](https://github.com/atypica-uk/foundry/issues/222)).
- S6: Isolated daemon topology spike. The topology probe and manual workflow
  confirmed that a local Linux daemon sees container-created sockets, while a
  Docker-in-Docker sidecar (and a remote daemon without a shared path) rejects
  the host bind source and fails closed at container start. The runtime guide
  now documents the supported topologies; the exec-based transport for
  unsupported daemons is S8
  ([spec](superpowers/specs/2026-12-12-isolated-transport-topologies.md);
  [#131](https://github.com/atypica-uk/foundry/issues/131)).
- S7: Shared-volume IPC root. `runtime.ipcRoot` puts the isolated IPC directory
  on a volume visible to both the host process and the daemon, covering sibling
  DinD with a shared volume and all four sockets (server, control, proxy and
  broker). Shipped in 0.2.7. The exec relay for remote `DOCKER_HOST`, VM-backed
  runtimes and sibling DinD without a shared volume remains S8 (#189).
- F25: Read-only local Git history tools. The isolated image registers
  `git_log`, `git_show`, `git_diff` and `git_blame` as a container-side
  OpenCode plugin; they run Git inside the jail against the read-only
  workspace, with bounded output/time, no shell and no host Git. Shipped in
  0.2.8 (#191).
- F26: Model metadata for plugin-provided and custom provider routes. Provider
  routes and `runtime.modelMetadata` declare context/output limits, pricing,
  modalities, capabilities, variants and aliases; the generated isolated config
  passes them to OpenCode, budgets/telemetry use declared pricing when the
  provider omits cost, and missing metadata for a custom provider fails
  `MODEL_UNAVAILABLE`. Routes may set `canonical` to inherit a bundled catalog;
  the Vertex plugin 0.1.1 uses the legacy `googleVertex` spelling (normalized to
  `google-vertex`) and requires core ^0.2.9. Shipped in 0.2.9
  ([spec](superpowers/specs/2026-12-12-model-metadata.md);
  [#186](https://github.com/atypica-uk/foundry/issues/186);
  [foundry-plugins#15](https://github.com/atypica-uk/foundry-plugins/pull/15)).
- F24: First-party GitHub API brokered-tool plugin. `@atypica/foundry-plugin-github@0.1.0`
  registers `github_api` with a host-held static or refreshing token, a fixed
  `api.github.com` path allowlist for repository/PR/issue/review/check/search
  reads, opt-in bounded writes for issues, comments, PR reviews and labels,
  optional authorization and structured audit, and bounded pagination,
  responses and time. Published with provenance; bootstrap and trusted
  publisher configured
  ([foundry-plugins#17](https://github.com/atypica-uk/foundry-plugins/pull/17);
  [#183](https://github.com/atypica-uk/foundry/issues/183)).
- F6: Workflow-level retry and continue-on-error policies. Workflows and atomic
  nodes accept a retry policy and `continueOnError`; retries emit
  `node.retrying`, tolerated failures emit `node.tolerated`, aggregate usage
  includes failed attempts, and `WorkflowResult.failures` records tolerated
  nodes. Shipped in 0.2.10
  ([spec](superpowers/specs/2026-12-13-workflow-policies.md)).
- F31: Named model sets. `modelSets` defines reusable, ordered, cross-provider
  fallback chains (`find`, `verify`, `classify`, ...); `ModelRef` accepts
  `{ set }`, and agents, runs, verify nodes and steps can reference one. Sets
  are validated, collected into the isolated manifest and startup check, and
  can mix providers and variants. Shipped in 0.2.11
  ([spec](superpowers/specs/2026-12-13-named-model-sets.md);
  [#202](https://github.com/atypica-uk/foundry/issues/202)).
- F27: Per-step model selection. `StepDescriptor.model` selects a tier or named
  set for one workflow step, overriding the agent model; explicit step models
  use a one-item set so the isolated manifest stays complete. Shipped in 0.2.11
  ([#197](https://github.com/atypica-uk/foundry/issues/197)).
- F28: Workflow inputs and host-executed tool steps. Workflows declare
  `inputs` and receive `WorkflowInput.artifacts`; tool nodes call configured
  brokered tools without an agent turn with broker bounds, `workflow` opt-in,
  retry/continue-on-error and tool events. Shipped in 0.2.12
  ([spec](superpowers/specs/2026-12-13-workflow-inputs-and-tool-steps.md);
  [#198](https://github.com/atypica-uk/foundry/issues/198)).
- F29: Provider adapter package and settings. Provider routes can declare an
  OpenCode adapter `package` and bounded `settings` (for example an
  OpenAI-compatible adapter with `includeUsage`); proxy `baseURL`/`apiKey` are
  applied last and cannot be overridden. Shipped in 0.2.13
  ([spec](superpowers/specs/2026-12-13-provider-adapter-settings.md);
  [#199](https://github.com/atypica-uk/foundry/issues/199)).
- F30: Isolated skills and trusted extra plugins. `runtime.skills` mounts
  validated host directories read-only and lists them in the generated config;
  `runtime.extraPlugins` loads trusted image plugins under
  `/opt/foundry/plugins/` with explicit guard/agent tool allowlists. Shipped in
  0.2.14
  ([spec](superpowers/specs/2026-12-13-isolated-skills-and-extra-plugins.md);
  [#200](https://github.com/atypica-uk/foundry/issues/200)).
- S4: Nested control flow. Loops and `forEach` bodies accept loops, nested
  `forEach` and parallel groups, bounded to 4 container levels and a composed
  `forEach` concurrency of 64. Nested container events carry a bounded `path`
  ancestry tag, loop keys stay unique across items, and budgets, abort and usage
  compose through the nesting. Parallel branches stay atomic. Shipped in 0.2.15
  ([spec](superpowers/specs/2026-12-13-nested-control-flow.md);
  [#201](https://github.com/atypica-uk/foundry/issues/201)).
- R5: Isolated image registry. `@atypica/foundry@0.2.6` pins
  `ghcr.io/atypica-uk/foundry-isolated@sha256:398b2bb2069c0706096fcfec72cd3270bc3d9d833537012392265035a3393125`.
  The release workflow builds multi-arch `linux/amd64`/`linux/arm64` images with
  provenance, pins the index digest before npm publish, and a
  `workflow_dispatch` dry run proves the version/tag/digest pairing. The
  executor pulls the packaged default by digest when absent; `runtime.pull:
  false` opts out and custom images are never pulled. The GHCR package is public
  and anonymous pulls are verified. `0.2.5` was superseded by `0.2.6` after a
  host-capture default fix (#167, #169, #170; [#130](https://github.com/atypica-uk/foundry/issues/130)).
- R6: First-party plugin releases. `foundry-plugins` uses independent
  per-package Release Please versions (`<package>-v<version>` tags), a
  trusted-publishing release workflow with provenance, a pack-smoke
  installability check and `RELEASING.md`. `http-get` 0.1.0 was bootstrapped
  manually, its npm trusted publisher is configured with the `npm` environment,
  and 0.1.1 published through OIDC
  ([foundry-plugins#2](https://github.com/atypica-uk/foundry-plugins/pull/2),
  [#3](https://github.com/atypica-uk/foundry-plugins/pull/3),
  [#4](https://github.com/atypica-uk/foundry-plugins/pull/4)).
- F15: Security joins the project integration review. The reference project now
  runs a Reviewer and a Security audit over `project-results`, verifies each
  pool independently, and fails the exit code if either verified pool has a
  confirmed finding.
- F13: Project task dependencies and topological ordering. Task plans accept
  optional `dependsOn` ids; the schema rejects unknown, self, duplicate and
  cyclic dependencies. The project workflow runs tasks in stable topological
  order, keeps independent tasks in Planner order, notes completed dependencies
  in the Engineer prompt, and collects `project-results` in that order.
- F14: Per-task budgets. `ForEachDescriptor.budget` caps each item, composed
  narrow-only with the remaining workflow budget; concurrent items take the
  minimum of the cap and their H13 slot share. The reference project workflow
  exposes `taskBudget`, and the budget applies across each task's Engineer,
  Review, Verify and Fix runs.
- F11: Parallel `forEach` items. `ForEachDescriptor.concurrency` (1–16, default
  1) runs item bodies through a bounded worker pool; results stay in input order,
  body events carry `forEachID`/`itemIndex`, a failure stops new items and fails
  after in-flight work settles, and additive budgets are divided across active
  slots with shared wall-clock duration (H13).
- F21: Schema-validated single-run output with bounded repair turns.
  `RunInput.output = { schema, repair? }` extracts plain or fenced JSON,
  validates it, returns the parsed value on `RunResult.value`, and sends up to
  five repair prompts in the same session. Exhausted repairs fail
  `ARTIFACT_VALIDATION_FAILED`; repairs count in `RunUsage.repairs`.
  `ArtifactSpec.repair` reuses the same validator for workflow step artifacts
  ([#133](https://github.com/atypica-uk/foundry/issues/133)).
- F17/F18/S5: Plugin validation and packaging/docs cleanup. `definePlugin` now
  rejects intra-plugin duplicate provider routes and brokered tool names plus
  built-in shadowing; pack-smoke checks the plugin fixture's `@types/node`
  against the root; `docs:check` verifies hand-written relative links with
  exact-case file names.
- F20: Per-run and per-step system instructions. `RunInput.system` and
  `StepDescriptor.system` accept `{ append }` (constant or a step-context
  function); verify nodes accept it too. The runtime installs a per-session
  instruction entry and removes it after the run, falling back to a delimited
  prompt prefix on hosts without that API. Append-only in v1, with no effect on
  tools or permissions ([#132](https://github.com/atypica-uk/foundry/issues/132)).
- F23: Budget wrap-up. `Budget.wrapUp` sets a soft fraction of every defined
  limit; crossing it emits `run.wrapUp`, interrupts the turn and sends a
  final-answer prompt in the same session. Hard limits still apply to the
  wrap-up turn, `RunUsage.wrapUp` records it, and the prompt is sent at most once
  ([#136](https://github.com/atypica-uk/foundry/issues/136)).
- F22: Public isolated instance ID, caller labels and standalone cleanup.
  `Foundry.instanceID` is available after the executor starts,
  `runtime.labels` adds non-reserved labels to containers/network, and
  `removeIsolatedResources({ instanceID })` removes the instance's containers,
  network and `foundry-ipc-<instanceID>-*` directory for a watchdog in another
  process ([#135](https://github.com/atypica-uk/foundry/issues/135)).
- H21: Optional read-only isolated workspace. `workspace: { path, readOnly: true }`
  mounts `/workspace` read-only, rejects agents that declare `write`/`edit`,
  keeps read-only Git and repository capture working with `GIT_OPTIONAL_LOCKS=0`,
  and makes shell/file writes fail at the filesystem boundary
  ([#129](https://github.com/atypica-uk/foundry/issues/129)).
- F16 (#134): Model fallback and executor lifecycle events. Adds `run.fallback`,
  executor boot-step events to plugin sinks and stable error labels
  ([#134](https://github.com/atypica-uk/foundry/issues/134); #145).
- F16 (#128): Brokered tools in isolated mode. Plugins declare host-executed
  tools; the executor starts an authenticated broker socket only when needed,
  mounts a read-only tool manifest and per-instance token, and keeps the agent
  on `--network none`. The guard recognizes declared brokered names and skips
  path rewriting, per-turn capabilities narrow them, and the host re-checks the
  active run, declared tool, input/output bytes and deadline. Adds the
  agent-side broker plugin, unit and gated integration coverage, and threat
  model T18 ([spec](superpowers/specs/2026-12-07-plugin-contract-design.md) §5.4,
  §7, §10.3; #128).
- F10: Project reference workflow: Planner produces a validated task plan;
  `forEach` runs Engineer → Review → Verify → Fix per task with isolated
  artifacts; an integration review checks the combined result. Adds the Planner
  agent, task-plan schema, project runner and `mise run project`
  ([spec](superpowers/specs/2026-12-06-for-each-project-workflow-design.md); #123).
- F12: Core `forEach` node: iterates a runtime array artifact or resolver, exposes
  `item`/`index`/`total` to prompts and predicates, isolates body artifacts per
  item, collects ordered `{ index, item, artifacts }` results, tags body events,
  supports nested loops, and fails fast on body errors. Parallel/nested forEach
  and capture are rejected; items run sequentially
  ([spec](superpowers/specs/2026-12-06-for-each-project-workflow-design.md); #121).
- F1: Product and Security reference agents. Product turns an idea into a brief
  before the Architect; Security audits the plan and code with the same
  structured verdict as the Reviewer; both finding pools are verified
  independently and the factory converges only when both are clean. Includes
  agent files, factory workflow, guides and tests
  ([spec](superpowers/specs/2026-12-06-product-security-agents-design.md); #119).
- Release `0.2.0`: published `@atypica/foundry@0.2.0` through Release Please and
  npm trusted publishing (OIDC) with a SLSA provenance attestation; `latest`
  points to `0.2.0`.
- F2: `foundry.config.ts` project config: `loadFoundryConfig` discovers
  `foundry.config.ts`/`.mts`/`.js`/`.mjs`, validates the default export, model
  policy, inline agents/tools, runtime and retry, resolves a relative agents
  directory against the config file, and is exported with JSDoc and a
  getting-started guide (#111).
- Release: `@atypica/foundry@0.1.0` published to npm, `v0.1.0` tagged and
  released on GitHub, repository made public, private vulnerability reporting
  enabled, and npm trusted publishing configured for `release.yml` (#107,
  #108).
- CI: the gated isolated security suite (container boundary, capabilities,
  capture, command gates and the host capture sandbox) runs on Linux on every
  push and pull request (#106).
- R1: `pack-smoke`'s peer consumer installs from a committed fixture lockfile
  (`scripts/pack-smoke/fixture`) with `npm ci`, then installs the tarball with
  `--no-save`. The peer tree is pinned instead of floating on live registry
  transitives; the solo tarball-only pass still checks the package's own
  dependencies (PR #102 review; #105).
- H11: Repository-state capture works in embedded and client modes through a
  one-shot, networkless, read-only capture container built from the isolated
  image (`runtime.captureSandbox` selects the CLI, image and timeout). The host
  never runs Git on the worktree, the sandbox has no credentials or network, and
  an unavailable sandbox fails closed with `REPO_STATE_FAILED`
  ([host capture design](superpowers/specs/2026-12-05-host-capture-sandbox.md);
  #103).
- H14: Descendant/subagent session usage is included in embedded and client
  budgets when the host exposes a session list. Family usage is summed
  recursively for baseline and final reconciliation, and a final over-budget
  reconciliation trips `BUDGET_EXCEEDED`. Descendants are sampled at
  reconciliation, not live, and interrupts do not cascade. Isolated mode still
  denies those tools
  ([shared-budgets addendum](superpowers/specs/2026-12-05-shared-budgets-addendum.md);
  #99).
- H13: Parallel groups and verifier pools split additive budget dimensions
  (cost, tokens, turns) across their branches or the runs that can still start
  concurrently; duration remains shared wall-clock. Equal shares are not
  reclaimed and an exhausted share fails closed. A single in-flight provider
  step can still overshoot, but the group cannot multiply the remaining budget
  by its branch count
  ([shared-budgets addendum](superpowers/specs/2026-12-05-shared-budgets-addendum.md);
  #99).
- H15: Command completion now follows the direct child's exit instead of waiting
  for detached descendants to close `stdout`/`stderr`. The process group is
  killed and the streams get a short drain grace, so a descendant that keeps the
  pipes open no longer delays the gate until its timeout
  (H8a Task 1 review; #97).
- H12: A duration budget deadline now races host preparation, session-usage
  lookups, session removal and repository capture, so a hung host call cannot
  hold the run past the deadline. A run that trips this way fails
  `BUDGET_EXCEEDED`; cleanup is best-effort (H10 Task 3 review; #97).
- H17: Verify nodes are allowed as `parallel` branches. A branch may read
  findings produced before the group, must use a distinct artifact name, runs its
  internal verifier pool inside the branch, and tags its events with
  `parallelID`; a verifier failure fails the group and then the workflow after
  the other branches settle
  ([verify/refute design §3, §11](superpowers/specs/2026-12-04-verify-refute-steps-design.md#3-non-goals);
  [parallel addendum](superpowers/specs/2026-12-05-verify-parallel-addendum.md);
  #83). This supersedes the original design's sequential-only rule.
- H20: `runVerifiers` never throws: an unexpected internal failure is returned as
  a non-retryable `VERIFY_FAILED` outcome with the usage captured so far, and a
  per-run catch aborts the pool and waits for in-flight runs
  (H8b Task 2 review; #82).
- H19: Verify nodes accept `model?: ModelRef`, which overrides the verifier
  agent's model for every run in the node. `RunInput.model` exposes the same
  per-run override, resolved through the model policy, shape-validated at run
  time and still using tier fallback for `{ tier }` refs; explicit pairs bypass
  the policy
  ([verify/refute design §3, §11](superpowers/specs/2026-12-04-verify-refute-steps-design.md#3-non-goals);
  #82).
- H18: `VerifyDescriptor.findings` accepts a synchronous resolver function in
  addition to a static artifact name. The resolver receives the
  `WorkflowContext` and returns `string[]` or `{ findings: string[] }`; a throw
  or malformed result fails with `ARTIFACT_VALIDATION_FAILED` before any verifier
  starts
  ([verify/refute design §3, §11](superpowers/specs/2026-12-04-verify-refute-steps-design.md#3-non-goals);
  #82).
- F9: Agent-library defaults: the Reviewer runs on the `powerful` tier, and the
  Engineer is instructed to run the project's tests, typechecker and linter where
  available and to report when no checks exist rather than claim they passed
  ([agent-library design §8](superpowers/specs/2026-11-29-foundry-agent-library-design.md#8-future-phases--open-questions);
  #81).
- H16: The reference factory adopts verify nodes:
  Architect → Engineer → (Review → Verify → Fix)\*. One independent verifier
  checks each review finding, only confirmed findings reach the fix prompt, and
  the loop converges when `verification.confirmed` is empty (no findings, or all
  findings refuted). A verifier failure fails the run rather than being dropped.
  Guides and unit coverage updated
  ([verify/refute design §3, §11](superpowers/specs/2026-12-04-verify-refute-steps-design.md#3-non-goals);
  #81).
- H8b: Verify and refute steps: a `type: "verify"` workflow node takes a
  structured review's `findings` and runs one independent, read-only verifier per
  finding, bounded by `concurrency`, in `verify` or `refute` mode. It stores
  `{ mode, results, confirmed, refuted }` in finding input order, preserves a
  verifier run's error code (`BUDGET_EXCEEDED`, `MODEL_UNAVAILABLE`, and so on),
  fails closed with `VERIFY_FAILED` for invalid verdicts and unexpected aborts,
  and also uses it for internal verifier failures (a scenario throw,
  completion-sink error, missing terminal event or pool rejection). It no-ops on
  empty findings and adds usage from every captured verifier run (completed,
  failed or aborted) to the workflow. It works at the top level, in loops and, as
  of H17, as a parallel branch; command nodes remain sequential. Includes a reference `verifier` agent, guides,
  threat model and a
  gated isolated proof with one confirmed and one refuted finding
  ([verify/refute design](superpowers/specs/2026-12-04-verify-refute-steps-design.md);
  issue #28 lesson 4; #77–#79). The original row's idea of comparing a recorded command
  result with an expected outcome is already covered by H8a's `failOnError` and
  the `CommandResult` exit status; H8b verifies review findings instead. The
  per-run budget is recomputed from pool spend, but concurrent in-flight runs can
  overshoot by the in-flight set; strict shared tracking was H13 (done).
- H8a: Harness-run command gates: a `type: "command"` workflow node and
  `Foundry.runCommand` execute in the mode's trust domain (embedded host,
  isolated `docker exec` inside the agent container, client rejected), with a
  full `CommandResult` artifact, bounded output and time, confined relative
  cwd, `failOnError` for completed failures, loop-aware repair gates,
  validation-only schemas, `command.*` events, guides, threat model and a gated
  isolated test that proves the host never ran the command (#72–#75). Command-
  outcome checks are already covered by `failOnError` and the `CommandResult`
  exit status; verify and refute review findings is H8b. The timeout/abort
  teardown effect was resolved by FUP-20 (#98): commands kill their in-container
  process group without tearing down the shared executor.
- H4: Safe isolated defaults: isolated mode grants exactly the tools an agent
  declares and denies the rest; `write` permission rules normalize to `edit` in
  both modes; `permissions: []` is treated as omitted; an omitted `tools` list
  means no executable tools. Embedded keeps allow-all and the client uses the
  remote server's policy; the guard denies unmatched `ask`. Gated proof, guides,
  threat model and FUP-11 closure (#69, #70). The reference agents already
  declared `tools` and are unchanged.
- H10: Budgets and telemetry: opt-in `Budget` on runs, steps and workflows with
  min composition, hard `BUDGET_EXCEEDED` stops, always-on `RunUsage` on runs and
  `WorkflowResult.usage` aggregates, guides, threat model and a gated isolated
  test against a usage-reporting stub (#63–#67).
  Strict shared parallel tracking and descendant accounting are done (H13/H14);
  resume remains F5.
- H9: Repo-state artifacts: opt-in `<step>.repo` capture of `head`, `tree`,
  `status` and `diff`, harness-run inside the isolated container; direct
  `RunInput.capture`/`RunResult.repo`, `artifact.captured`, reserved names,
  loop/parallel rules, guides, threat model and a gated end-to-end test
  (#57–#61). Embedded/client capture is parked as H11.
- H7b: Per-turn capabilities: a narrow-only `CapabilitySet` on runs and steps,
  an authenticated control token/socket and per-session state, guard
  enforcement, set/clear wiring, gated end-to-end coverage and docs (#55). H4
  then depended on H10 only; that dependency is now cleared.
- H7a: Isolated executor mode: credential-free container, model proxy,
  repository config suppression, confinement/denial guards, docs and threat
  model (#46–#50). Known gaps are tracked in
  [isolated-executor-followups.md](isolated-executor-followups.md).
- H5: `SECURITY.md` and per-mode threat model (embedded, client and isolated).
- H3: Error classes, retry, model fallback and startup model check (#41, #42, #43).
- H2: Structured, fail-closed review verdicts (#39).
- H1: Fail-closed review gate on the final `STATUS:` line (#37; #28 lesson 3).
- Docs: TypeDoc, guides, README, CONTRIBUTING (#32, #33, #34, #35).
- Parallel groups (#29, #30).
- Progress output (#23, #24).
- Control flow: `when`, `loop`/`until` (#19, #20, #21, #22).
- Agent library: architect, engineer, reviewer (#14, #15, #17, #18).
- Orchestration and artifacts (#4–#13).
- Client runtime mode and adapter (#3).
- Core foundation and integration tests (#1, #2).

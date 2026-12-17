# Honest Cost Accounting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make isolated runs report a truthful `costSource` (reported/estimated/unreported), emit a `run.usage.unpriced` warning, gate on unknown cost at the caller's choice, and log the container's OpenCode version and image digest at boot.

**Architecture:** `costSource` is a provenance label on `RunUsage` derived at runtime from the cumulative cost OpenCode already reports (non-zero cost with tokens = priced). Declared pricing (plugin `models[].pricing`, already written to the generated config as `cost[]`) only drives the pre-flight `"fail"` policy check. The container bakes its OpenCode version and returns it on control `/health`; the host prints it with the image digest at boot.

**Tech Stack:** TypeScript, Node ≥ 26.4, Zod, vitest, Docker/Podman, `@opencode/server` 2.5.x.

**Spec:** `docs/superpowers/specs/2026-12-17-isolated-cost-accounting-design.md`

## Global Constraints

- No comments in `src/` except JSDoc on exported/public symbols.
- Public API changes carry JSDoc, update affected guides under `docs/guide/`, and pass `mise run docs-check`.
- `RunUsage.costSource` is optional; absent means "behave exactly as today" (embedded/client mode).
- `maxCost` skips only when the folded `costSource` is `"unreported"`, except `maxCost: 0`, which still refuses.
- `onUnknownCost` lives on `runtime.pricing`, never on `Budget`.
- `"fail"` is `INVALID_DESCRIPTOR`, raised at setup for selected models and lazily before a fallback call.
- Never show `$0.0000` for an unpriced token-using model; report `costSource: "unreported"`.
- No new dependencies.

## Review Focus

- **Catalog-priced `canonical` route with no plugin `cost[]`:** still reads `"estimated"` because cumulative cost is non-zero; must not be mislabelled `"unreported"`.
- **Unpriced model with tokens:** `"unreported"`, `run.usage.unpriced` raises once, `maxCost` does not trip, `maxCost: 0` refuses.
- **Fallback from a priced model to an unpriced one under `"fail"`:** refuses before the fallback call, keeps the primary model's spend. (Follow-up if deferred: the lazy check lands in Task 5 only for the selected model; the fallback path is tracked as a roadmap row.)
- **Image without a baked version (dev image / older image):** `executor.version` reports `opencodeVersion: "unknown"` and digest `"unpinned: <tag>"`, and readiness still succeeds.
- **Embedded/client usage with no `costSource`:** budget and workflow behaviour is byte-for-byte as today.

---

## File Structure

- **Modify** `src/runtime/events.ts` — `RunUsage.costSource`, `run.usage.unpriced` event.
- **Modify** `src/runtime/usage.ts` — track source in `AttemptUsageTracker`, fold in `addRunUsage`, keep `usageToJson`.
- **Modify** `src/runtime/budget.ts` — `maxCost` provenance gate.
- **Modify** `src/config/config.ts` — `IsolatedRuntimeOptions.pricing.onUnknownCost`.
- **Modify** `src/runtime/isolated/config.ts` — resolve the policy onto `ResolvedIsolatedConfig`.
- **Modify** `src/runtime/isolated/configFile.ts` — export the declared-price model set.
- **Modify** `src/runtime/foundry.ts` — emit `run.usage.unpriced`, apply the `"fail"` checks, log the boot version.
- **Modify** `src/orchestration/run.ts` — carry `costSource` through `aggregateUsage`.
- **Modify** `src/plugins/contract.ts` — add `"version"` to `ExecutorStep`.
- **Modify** `isolated/src/control.ts` — `/health` returns `opencodeVersion`.
- **Modify** `isolated/src/server.ts` — read the baked version file.
- **Modify** `isolated/Dockerfile` — bake the version file at build.
- **Modify** `src/runtime/isolated/container.ts` — capture image digest, emit version event.
- **Modify** `src/runtime/isolated/controlClient.ts` — `health` returns the reported version.
- **Modify** docs: `docs/guide/runtime.md`, `docs/roadmap.md`.

The plugin change (`models[].pricing` in `foundry-plugins`) is a separate PR in another repo and is **not** part of this plan.

---

### Task 1: `costSource` on usage and in the attempt tracker

**Files:**
- Modify: `src/runtime/events.ts:51-71`
- Modify: `src/runtime/usage.ts` (`UsageValues`, `AttemptUsageTracker`, `addRunUsage`, `usageToJson`)
- Test: `test/runtime/usage.test.ts`

**Interfaces:**
- Produces:
  - `type CostSource = "reported" | "estimated" | "unreported"` (exported from `src/runtime/events.ts`)
  - `RunUsage.costSource?: CostSource`
  - `foldCostSource(left?: CostSource, right?: CostSource): CostSource | undefined` (exported from `src/runtime/usage.ts`)
  - `AttemptUsageTracker` labels from the cumulative cost only

- [ ] **Step 1: Write failing tests**

```ts
it("marks a token-using step with non-zero cost as estimated", () => {
  const t = createAttemptUsageTracker(undefined);
  t.observe({ type: "session.step.started", data: { model: { providerID: "vertex", id: "claude-sonnet-5-5" } } } as RawEvent);
  t.observe({ type: "session.usage.updated", data: { cost: 0.42, tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } } as RawEvent);
  expect(t.snapshot().costSource).toBe("estimated");
});

it("marks tokens with zero cost as unreported", () => {
  const t = createAttemptUsageTracker(undefined);
  t.observe({ type: "session.step.started", data: { model: { providerID: "vertex", id: "mystery" } } } as RawEvent);
  t.observe({ type: "session.usage.updated", data: { cost: 0, tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } } as RawEvent);
  expect(t.snapshot().costSource).toBe("unreported");
});

it("leaves costSource undefined for a run with no tokens", () => {
  const t = createAttemptUsageTracker(undefined);
  t.observe({ type: "session.usage.updated", data: { cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } } as RawEvent);
  expect(t.snapshot().costSource).toBeUndefined();
});

it("folds costSource worst-wins in addRunUsage", () => {
  const unreported = { ...emptyRunUsage(), inputTokens: 5, costSource: "unreported" as const };
  const estimated = { ...emptyRunUsage(), inputTokens: 5, cost: 1, costSource: "estimated" as const };
  expect(addRunUsage(unreported, estimated).costSource).toBe("unreported");
  expect(addRunUsage(estimated, unreported).costSource).toBe("unreported");
});

it("keeps costSource undefined when no source was seen", () => {
  expect(addRunUsage(emptyRunUsage(), emptyRunUsage()).costSource).toBeUndefined();
});
```

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `mise run test -- test/runtime/usage.test.ts`
Expected: FAIL — `costSource` is not a property of `RunUsage`.

- [ ] **Step 3: Implement**

Add to `src/runtime/events.ts` above `RunUsage`:

```ts
/** Where a run's cost came from, or why it is unknown. */
export type CostSource = "reported" | "estimated" | "unreported";
```

and on `RunUsage`:

```ts
  /** `"estimated"` catalog/config-derived, `"unreported"` tokens with no price. */
  costSource?: CostSource;
```

Note on `"reported"`: OpenCode's `session.usage.updated` and step events carry no
provenance field, so Foundry cannot observe upstream-supplied prices cheaply.
This plan labels non-zero cost `"estimated"`. Adding `"reported"` is a follow-up
row (see Task 8) because it needs a per-step signal that is not in the event
schema.

In `src/runtime/usage.ts`:

- Add `costSource?: CostSource` to `UsageValues` and leave it `undefined` in `zeroValues()`.
- `maxValues`: carry `costSource` with `foldCostSource(left.costSource, right.costSource)`.
- `subtractValues`: pass through `latest.costSource`.
- `sessionToValues`: leave `costSource` undefined (session payloads carry none).
- Export:

```ts
const COST_SOURCE_RANK: Record<CostSource, number> = {
  reported: 0,
  estimated: 1,
  unreported: 2,
};

/** Folds two cost sources, keeping the least trustworthy one present. */
export function foldCostSource(
  left?: CostSource,
  right?: CostSource,
): CostSource | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return COST_SOURCE_RANK[left] >= COST_SOURCE_RANK[right] ? left : right;
}
```

- In `toRunUsage`, before building `result`:

```ts
const hasTokens =
  values.input + values.output + values.reasoning + values.cacheRead + values.cacheWrite > 0;
const costSource: CostSource | undefined = hasTokens
  ? values.cost > 0
    ? "estimated"
    : "unreported"
  : values.costSource;
```

and spread it in: `...(costSource === undefined ? {} : { costSource }),`.
- `addRunUsage` sets `costSource` via `foldCostSource(total.costSource, delta.costSource)`.
- `usageToJson` writes `result.costSource = usage.costSource` when defined.

- [ ] **Step 4: Run the tests to confirm they pass**

Run: `mise run test -- test/runtime/usage.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/events.ts src/runtime/usage.ts test/runtime/usage.test.ts
git commit -m "feat: add costSource provenance to run usage"
```

---

### Task 2: `maxCost` provenance gate

**Files:**
- Modify: `src/runtime/budget.ts:166-187`
- Test: `test/runtime/budget.test.ts`

**Interfaces:**
- Consumes: `RunUsage.costSource` (Task 1).
- Produces: unchanged `exceededDimension(budget, used)` signature; `maxCost` is skipped when `used.costSource === "unreported"` and `budget.maxCost !== 0`.

- [ ] **Step 1: Write failing tests**

```ts
it("does not trip maxCost on an unreported cost", () => {
  const used = { ...emptyRunUsage(), inputTokens: 1_000, cost: 0, costSource: "unreported" as const };
  expect(exceededDimension({ maxCost: 0.01 }, used)).toBeUndefined();
});

it("still refuses with maxCost 0 when cost is unreported", () => {
  const used = { ...emptyRunUsage(), inputTokens: 1_000, cost: 0, costSource: "unreported" as const };
  expect(exceededDimension({ maxCost: 0 }, used)).toBe("maxCost");
});

it("trips maxCost normally when cost is estimated", () => {
  const used = { ...emptyRunUsage(), cost: 0.5, costSource: "estimated" as const };
  expect(exceededDimension({ maxCost: 0.1 }, used)).toBe("maxCost");
});
```

- [ ] **Step 2: Run tests to confirm they fail**

Run: `mise run test -- test/runtime/budget.test.ts`
Expected: FAIL — the unreported case trips.

- [ ] **Step 3: Implement**

Replace the first check in `exceededDimension`:

```ts
if (
  budget.maxCost !== undefined &&
  !(used.costSource === "unreported" && budget.maxCost !== 0) &&
  used.cost >= budget.maxCost
) {
  return "maxCost";
}
```

Update the function's JSDoc to state that an `unreported` cost never trips `maxCost` except at `maxCost: 0`.

- [ ] **Step 4: Run tests to confirm they pass**

Run: `mise run test -- test/runtime/budget.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/budget.ts test/runtime/budget.test.ts
git commit -m "fix: do not trip maxCost on unreported cost"
```

---

### Task 3: Carry `costSource` through workflow aggregation

**Files:**
- Modify: `src/orchestration/run.ts:397-416`
- Test: `test/orchestration/workflow.test.ts`

**Interfaces:**
- Consumes: `foldCostSource` (Task 1).
- Produces: `aggregateUsage` copies `costSource`; workflow `usage.costSource` survives to `WorkflowResult`.

- [ ] **Step 1: Write failing test**

```ts
it("carries costSource into workflow usage", async () => {
  const foundry = fakeFoundryWithUsage({ ...emptyRunUsage(), inputTokens: 100, cost: 0, costSource: "unreported" });
  const result = await foundry.workflow({ id: "wf", steps: [{ id: "a", agent: "engineer", prompt: "x" }] });
  expect(result.usage?.costSource).toBe("unreported");
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `mise run test -- test/orchestration/workflow.test.ts -t "carries costSource"`
Expected: FAIL — `usage.costSource` is `undefined`.

- [ ] **Step 3: Implement**

In `aggregateUsage`, replace `reported: usage.reported,` so the object also carries the source:

```ts
    reported: usage.reported,
    ...(usage.costSource === undefined ? {} : { costSource: usage.costSource }),
```

- [ ] **Step 4: Run it to confirm it passes**

Run: `mise run test -- test/orchestration/workflow.test.ts -t "carries costSource"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/orchestration/run.ts test/orchestration/workflow.test.ts
git commit -m "fix: carry costSource into workflow usage"
```

---

### Task 4: `run.usage.unpriced` event

**Files:**
- Modify: `src/runtime/events.ts:90-128`
- Modify: `src/runtime/foundry.ts` (attempt loop)
- Test: `test/runtime/foundry.test.ts`

**Interfaces:**
- Consumes: `RunUsage.costSource`, `AttemptUsageTracker.snapshot()` (Task 1).
- Produces: `FoundryEvent` member `{ type: "run.usage.unpriced"; runID: string; models: Array<{ providerID: string; modelID: string }> }`, emitted at most once per run. It reaches workflows automatically as `step.event`.

- [ ] **Step 1: Write failing test**

```ts
it("emits one run.usage.unpriced event for a token-using unpriced model", async () => {
  const events = await collectEvents(fakeRun({ costSource: "unreported", cost: 0, inputTokens: 100, model: { providerID: "vertex", modelID: "mystery" } }));
  const unpriced = events.filter((e) => e.type === "run.usage.unpriced");
  expect(unpriced).toHaveLength(1);
  expect(unpriced[0]).toMatchObject({ models: [{ providerID: "vertex", modelID: "mystery" }] });
});

it("does not emit run.usage.unpriced when cost is estimated", async () => {
  const events = await collectEvents(fakeRun({ costSource: "estimated", cost: 1, inputTokens: 100 }));
  expect(events.some((e) => e.type === "run.usage.unpriced")).toBe(false);
});
```

- [ ] **Step 2: Run to confirm failure**

Run: `mise run test -- test/runtime/foundry.test.ts -t "run.usage.unpriced"`
Expected: FAIL — event type does not exist.

- [ ] **Step 3: Implement**

Add to the `FoundryEvent` union in `src/runtime/events.ts`:

```ts
  /** A token-using model had no price; its cost is unknown, not free. */
  | {
      type: "run.usage.unpriced";
      runID: string;
      models: Array<{ providerID: string; modelID: string }>;
    }
```

In `runAttempt` in `src/runtime/foundry.ts`, hold `const unpricedModels = new Map<string, { providerID: string; modelID: string }>()`. In the existing `session.step.started` branch that records the model, also record it into `unpricedModels` keyed by `${providerID}/${modelID}`. Just before the terminal `run.completed` yield, if the final usage's `costSource === "unreported"` and `unpricedModels.size > 0`, yield one `{ type: "run.usage.unpriced", runID, models: [...unpricedModels.values()] }` before the terminal event.

- [ ] **Step 4: Run to confirm pass**

Run: `mise run test -- test/runtime/foundry.test.ts -t "run.usage.unpriced"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/events.ts src/runtime/foundry.ts test/runtime/foundry.test.ts
git commit -m "feat: emit run.usage.unpriced for unpriced models"
```

---

### Task 5: `runtime.pricing.onUnknownCost` and the `"fail"` checks

**Files:**
- Modify: `src/config/config.ts:30-77`
- Modify: `src/runtime/isolated/config.ts` (resolve the policy; expose the priced model set)
- Modify: `src/runtime/isolated/configFile.ts` (return the per-model declared-price set alongside the JSON)
- Modify: `src/runtime/foundry.ts` (setup and fallback checks)
- Test: `test/runtime/isolated/config.test.ts`, `test/runtime/foundry.test.ts`

**Interfaces:**
- Produces:
  - `IsolatedRuntimeOptions.pricing?: { onUnknownCost?: "warn" | "fail" }`
  - `ResolvedIsolatedConfig.pricing: { onUnknownCost: "warn" | "fail" }`
  - `declaredPriceModels(resolved: ResolvedIsolatedConfig, manifest: AgentManifest): Set<string>` exported from `src/runtime/isolated/configFile.ts`, keyed `"providerID/modelID"`, holding only models whose route declares explicit `pricing` (ids and aliases)

- [ ] **Step 1: Write failing tests**

```ts
it("defaults onUnknownCost to warn", () => {
  expect(resolveIsolatedConfig(baseOptions()).pricing.onUnknownCost).toBe("warn");
});

it("rejects an unknown onUnknownCost value", () => {
  expect(() => resolveIsolatedConfig({ ...baseOptions(), pricing: { onUnknownCost: "nope" } })).toThrow(/onUnknownCost/);
});

it("fails setup before any call when a selected model is unpriced under fail", async () => {
  const foundry = isolatedWith({ pricing: { onUnknownCost: "fail" } });
  await expect(foundry.run("engineer", { prompt: "x" })).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
});

it("keeps a canonical-only route out of the declared set", () => {
  const set = declaredPriceModels(resolvedWithCanonicalOnly(), manifest);
  expect(set.has("vertex/claude-sonnet-5-5")).toBe(false);
});
```

- [ ] **Step 2: Run to confirm failure**

Run: `mise run test -- test/runtime/isolated/config.test.ts -t onUnknownCost`
Expected: FAIL — `pricing` is not an option.

- [ ] **Step 3: Implement**

Add to `IsolatedRuntimeOptions` in `src/config/config.ts`:

```ts
  /**
   * What the isolated runtime does when a run uses a model with no declared
   * price. `"warn"` (default) reports the cost as unknown and continues;
   * `"fail"` refuses with `INVALID_DESCRIPTOR` before a provider call.
   */
  pricing?: { onUnknownCost?: "warn" | "fail" };
```

In `resolveIsolatedConfig`, validate `options.pricing` with a strict object (unknown key or a value outside `"warn" | "fail"` → `INVALID_DESCRIPTOR` via the existing `invalid(...)` helper), default `{ onUnknownCost: "warn" }`, and put `pricing` on `ResolvedIsolatedConfig`. Validate before the route loop so a bad value fails without touching the filesystem.

In `src/runtime/isolated/configFile.ts`, export:

```ts
/**
 * The models whose route declares explicit pricing, keyed `"providerID/modelID"`.
 * A `canonical`-only route is absent: its price comes from the catalog, which
 * this host cannot see.
 */
export function declaredPriceModels(
  resolved: ResolvedIsolatedConfig,
  manifest: AgentManifest,
): Set<string> { /* route.models entries with pricing → id and each alias */ }
```

In `src/runtime/foundry.ts`, in the isolated run setup that already resolves capabilities and agent models, when `resolved.pricing.onUnknownCost === "fail"`, build the selected set from the agent model plus any per-run `model` override, and `throw new FoundryError({ code: "INVALID_DESCRIPTOR", message })` naming each `"providerID/modelID"` absent from `declaredPriceModels(...)` — before the first `sessions.prompt`. Only apply this in isolated mode.

- [ ] **Step 4: Run to confirm pass**

Run: `mise run test -- test/runtime/isolated/config.test.ts -t onUnknownCost && mise run test -- test/runtime/foundry.test.ts -t "onUnknownCost"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/config/config.ts src/runtime/isolated/config.ts src/runtime/isolated/configFile.ts src/runtime/foundry.ts test/runtime/isolated/config.test.ts test/runtime/foundry.test.ts
git commit -m "feat: add runtime.pricing.onUnknownCost policy"
```

---

### Task 6: Bake and expose `opencodeVersion`

**Files:**
- Modify: `isolated/Dockerfile`
- Modify: `isolated/src/server.ts` (resolve the version file)
- Modify: `isolated/src/control.ts:309-317`
- Test: `test/isolated/serverRole.test.ts` (control tests live beside it; add there if none exists)

**Interfaces:**
- Produces: `/health` body `{ ok: true, opencodeVersion: string }`; `resolveOpenCodeVersion(env: ServerEnvironment): string` returning `"unknown"` when the file is absent or unparseable.

- [ ] **Step 1: Write failing tests**

```ts
it("reports opencodeVersion in /health", async () => {
  const body = await getHealth({ ...process.env, FOUNDRY_VERSION_FILE: versionFileFor("2.5.0") });
  expect(body).toEqual({ ok: true, opencodeVersion: "2.5.0" });
});

it("reports unknown when no version is available", async () => {
  const body = await getHealth({ ...process.env, FOUNDRY_VERSION_FILE: "/nonexistent/version.json" });
  expect(body).toEqual({ ok: true, opencodeVersion: "unknown" });
});
```

- [ ] **Step 2: Run to confirm failure**

Run: `mise run test -- test/isolated`
Expected: FAIL — `opencodeVersion` missing.

- [ ] **Step 3: Implement**

- `isolated/Dockerfile`: after `npm ci`, write the server version to `/opt/foundry/version.json`, e.g.
  `RUN node -e "require('fs').writeFileSync('/opt/foundry/version.json', JSON.stringify({ opencodeVersion: require('@opencode/server/package.json').version }))"`.
- `isolated/src/server.ts`: add `export function resolveOpenCodeVersion(env: ServerEnvironment = process.env): string` reading `env.FOUNDRY_VERSION_FILE ?? "/opt/foundry/version.json"`, returning `"unknown"` on any read or parse failure; pass it into `startControlServer`.
- `isolated/src/control.ts`: accept `opencodeVersion: string` in the handler options (default `"unknown"`) and send `{ ok: true, opencodeVersion }` from `/health`.

- [ ] **Step 4: Run to confirm pass**

Run: `mise run test -- test/isolated`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add isolated/Dockerfile isolated/src/server.ts isolated/src/control.ts test/isolated
git commit -m "feat: bake and report the container OpenCode version"
```

---

### Task 7: Boot version and digest on the executor stream

**Files:**
- Modify: `src/plugins/contract.ts:255-265` (`ExecutorStep`)
- Modify: `src/runtime/isolated/container.ts:736-773` and its caller around `:1128`
- Modify: `src/runtime/isolated/controlClient.ts:340-341` (`health` return type)
- Test: `test/runtime/isolated/container.test.ts`, `test/runtime/isolated/controlClient.test.ts`

**Interfaces:**
- Consumes: `/health` `opencodeVersion` (Task 6).
- Produces:
  - `ExecutorStep` gains `"version"`.
  - `ExecutorEvent` gains `{ type: "executor.version"; executorID: string; image: string; imageDigest: string; opencodeVersion: string }`, emitted once after readiness.
  - `ControlClient.health(signal?): Promise<{ opencodeVersion?: string }>`.

- [ ] **Step 1: Write failing tests**

```ts
it("emits one executor.version event with digest and version", async () => {
  const events: ExecutorEvent[] = [];
  await startContainerSet({ onEvent: (e) => events.push(e), inspectDigest: "sha256:abc", healthVersion: "2.5.0" });
  const version = events.filter((e) => e.type === "executor.version");
  expect(version).toHaveLength(1);
  expect(version[0]).toMatchObject({ imageDigest: "sha256:abc", opencodeVersion: "2.5.0" });
});

it("reports unpinned when the image has no digest", async () => {
  const events: ExecutorEvent[] = [];
  await startContainerSet({ onEvent: (e) => events.push(e), inspectDigest: undefined, image: "foundry/isolated:dev" });
  const version = events.find((e) => e.type === "executor.version");
  expect(version).toMatchObject({ imageDigest: "unpinned: foundry/isolated:dev" });
});

it("tolerates an /health body without opencodeVersion", async () => {
  await expect(client.health()).resolves.toEqual({});
});
```

- [ ] **Step 2: Run to confirm failure**

Run: `mise run test -- test/runtime/isolated/container.test.ts -t "executor.version"`
Expected: FAIL — no such event.

- [ ] **Step 3: Implement**

- `src/plugins/contract.ts`: add `"version"` to `ExecutorStep` and the `executor.version` member to `ExecutorEvent`.
- `ensureImage` in `container.ts`: on the success path parse `RepoDigests` from `image inspect --format '{{json .RepoDigests}}'` (as `string[]`), keep `[0]`, and return it as `string | undefined` from `ensureImage`.
- `ControlClient.health` in `controlClient.ts`: parse the JSON body and return `{ ...(typeof opencodeVersion === "string" ? { opencodeVersion } : {}) }`; keep it non-throwing on a missing body.
- In the container boot sequence, after `waitReady`, emit one `{ type: "executor.version", executorID, image: resolved.image, imageDigest: digest ?? \`unpinned: ${resolved.image}\`, opencodeVersion: (await controlClient.health()).opencodeVersion ?? "unknown" }` through the same `onEvent` sink `createStepRunner` uses.

- [ ] **Step 4: Run to confirm pass**

Run: `mise run test -- test/runtime/isolated/container.test.ts -t "executor.version" && mise run test -- test/runtime/isolated/controlClient.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/plugins/contract.ts src/runtime/isolated/container.ts src/runtime/isolated/controlClient.ts test/runtime/isolated
git commit -m "feat: report image digest and OpenCode version on the executor stream"
```

---

### Task 8: Docs and roadmap

**Files:**
- Modify: `docs/guide/runtime.md` (usage/budget sections, `executor.version`, `run.usage.unpriced`, `runtime.pricing`)
- Modify: `docs/roadmap.md` (`Later` row for catalog pinning / `google-vertex-anthropic`)
- Test: `mise run docs-check`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Update the runtime guide**

In the budget section, document `costSource`, the `maxCost` exception, `runtime.pricing.onUnknownCost`, and `run.usage.unpriced`; in the isolated section, document the `executor.version` event fields. Add `costSource` to the `RunUsage` block in the guide.

- [ ] **Step 2: Add the roadmap rows**

Add `Later` rows:
- `C1` — catalog pinning and `google-vertex-anthropic` (sourced to #235 and the spec's Follow-ups).
- `C2` — `costSource: "reported"`: needs a per-step upstream-price signal the OpenCode event schema does not expose (sourced to this plan's Task 1 note).
- `C3` — lazy `"fail"` check on the fallback path (the selected-model check lands in Task 5).

- [ ] **Step 3: Run the docs check**

Run: `mise run docs-check`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add docs/guide/runtime.md docs/roadmap.md docs/api
git commit -m "docs: document cost provenance and isolated boot logging"
```

---

### Task 9: Full verification

- [ ] **Step 1: Run the definition-of-done checks**

```bash
mise run test
mise run typecheck
mise run build
mise run pack-smoke   # public API changed (costSource, runtime.pricing)
mise run docs-check
```

Expected: all pass. Run `mise run test-examples` only if `examples/` changed (it should not).

- [ ] **Step 2: Confirm no deferrals are lost**

List every deferred item from the spec's Follow-ups; confirm each is in `docs/roadmap.md` (`C1`) or named in the PR body with its location.

- [ ] **Step 3: Commit any fixes from Step 1/2, then open the PR**

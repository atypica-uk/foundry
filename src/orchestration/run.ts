import { parseArtifact } from "./artifacts";
import { WorkflowError } from "./errors";
import { FoundryError, isFoundryError, normalizeError } from "../runtime/errors";
import type {
  WorkflowEvent,
  WorkflowInput,
  WorkflowNodeFailure,
  WorkflowNodeType,
  WorkflowResult,
} from "./events";
import type { RunResult, RunUsage } from "../runtime/events";
import {
  defineWorkflow,
  type CommandDescriptor,
  type ForEachDescriptor,
  type ForEachItemResult,
  type LoopDescriptor,
  type ParallelDescriptor,
  type ParallelStep,
  type StepDescriptor,
  type ToolStepDescriptor,
  type VerifyDescriptor,
  type WorkflowContext,
  type WorkflowDescriptor,
  type WorkflowNode,
} from "./workflow";
import {
  defaultVerifyPrompt,
  parseFindings,
  runVerifiers,
  type VerifyOutcome,
  type VerifyResult,
} from "./verify";
import type { Foundry } from "../runtime/foundry";
import { commandResultToJson, type CommandResult } from "../runtime/command";
import {
  composeBudgets,
  divideBudget,
  exceededDimension,
  isBudgetExhausted,
  remainingBudget,
  validateBudget,
  type Budget,
} from "../runtime/budget";
import { addRunUsage, emptyRunUsage, usageToJson } from "../runtime/usage";
import { resolveRetryConfig, retryDelayMs, type RetryConfig } from "../runtime/resilience";
import type { Json } from "../types";
import {
  intersectCapabilities,
  validateCapabilities,
  type CapabilitySet,
} from "../runtime/capabilities";
import { newID } from "../runtime/ids";
import {
  validateRunSystem,
  type RunSystemInstruction,
} from "../runtime/system";
import {
  BROKER_DEFAULT_MAX_INPUT_BYTES,
  BROKER_DEFAULT_MAX_OUTPUT_BYTES,
  BROKER_DEFAULT_TIMEOUT_MS,
  BROKER_MAX_TIMEOUT_MS,
  MAX_BROKER_INPUT_BYTES,
  MAX_BROKER_OUTPUT_BYTES,
} from "../plugins/limits";
import type { ToolResult } from "../descriptors/tool";
import {
  brokerToolInvoker,
  brokeredTool,
  dispatchSink,
  knownBrokeredTools,
  withSinkContext,
} from "../plugins/sinkContext";

interface StepTag {
  loopID?: string;
  iteration?: number;
  parallelID?: string;
  forEachID?: string;
  itemIndex?: number;
  path?: string[];
}

interface StepContext extends StepTag {
  runID: string;
  used: RunUsage;
  workflowStart: number;
  budget?: Budget;
  item?: unknown;
  index?: number;
  total?: number;
  failures: WorkflowNodeFailure[];
}

type StepResult =
  | {
      outcome: "completed" | "skipped" | "aborted" | "tolerated";
      error?: undefined;
      usage?: RunUsage;
    }
  | { outcome: "failed"; error: WorkflowError; usage?: RunUsage };

interface EventQueue<T> {
  push(item: T): void;
  close(): void;
  drain(): AsyncGenerator<T>;
}

function createEventQueue<T>(): EventQueue<T> {
  const buffer: T[] = [];
  let notify: (() => void) | undefined;
  let closed = false;
  const wake = (): void => {
    if (notify) {
      const resolve = notify;
      notify = undefined;
      resolve();
    }
  };
  return {
    push(item) {
      buffer.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async *drain() {
      for (;;) {
        while (buffer.length > 0) yield buffer.shift() as T;
        if (closed) return;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    },
  };
}

function isLoop(node: WorkflowNode): node is LoopDescriptor {
  return (node as LoopDescriptor).type === "loop";
}

function isParallel(node: WorkflowNode): node is ParallelDescriptor {
  return (node as ParallelDescriptor).type === "parallel";
}

function isForEach(node: WorkflowNode): node is ForEachDescriptor {
  return (node as ForEachDescriptor).type === "forEach";
}

function isCommand(node: WorkflowNode): node is CommandDescriptor {
  return (node as CommandDescriptor).type === "command";
}

function isTool(node: WorkflowNode): node is ToolStepDescriptor {
  return (node as ToolStepDescriptor).type === "tool";
}

function isVerify(node: WorkflowNode): node is VerifyDescriptor {
  return (node as VerifyDescriptor).type === "verify";
}

function hasCommandNode(workflow: WorkflowDescriptor): boolean {
  const visit = (nodes: readonly WorkflowNode[]): boolean =>
    nodes.some((node) => {
      if (isCommand(node)) return true;
      if (isLoop(node) || isForEach(node)) return visit(node.steps as WorkflowNode[]);
      if (isParallel(node)) return visit(node.steps as WorkflowNode[]);
      return false;
    });
  return visit(workflow.steps);
}

function validateWorkflowTools(foundry: Foundry, workflow: WorkflowDescriptor): void {
  const visit = (nodes: readonly WorkflowNode[]): void => {
    for (const node of nodes) {
      if (isLoop(node) || isForEach(node)) {
        visit(node.steps as WorkflowNode[]);
        continue;
      }
      if (isParallel(node)) {
        visit(node.steps as WorkflowNode[]);
        continue;
      }
      if (!isTool(node)) continue;
      const tool = brokeredTool(foundry, node.tool);
      if (tool === undefined) {
        throw new FoundryError({
          code: "INVALID_DESCRIPTOR",
          message: `Workflow "${workflow.id}" tool "${node.id}" references unconfigured tool "${node.tool}"`,
        });
      }
      if (tool.workflow === false) {
        throw new FoundryError({
          code: "INVALID_DESCRIPTOR",
          message: `Workflow "${workflow.id}" tool "${node.id}" cannot use "${node.tool}" from a workflow step`,
        });
      }
    }
  };
  visit(workflow.steps);
}

function tagFieldsOf(context: StepTag): StepTag {
  const fields: StepTag = {};
  if (context.loopID !== undefined) fields.loopID = context.loopID;
  if (context.iteration !== undefined) fields.iteration = context.iteration;
  if (context.parallelID !== undefined) fields.parallelID = context.parallelID;
  if (context.forEachID !== undefined) fields.forEachID = context.forEachID;
  if (context.itemIndex !== undefined) fields.itemIndex = context.itemIndex;
  if (context.path !== undefined) fields.path = [...context.path];
  return fields;
}

function itemFields(context: StepContext): {
  item?: unknown;
  index?: number;
  total?: number;
} {
  return {
    ...(context.item !== undefined ? { item: context.item } : {}),
    ...(context.index !== undefined ? { index: context.index } : {}),
    ...(context.total !== undefined ? { total: context.total } : {}),
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function lastProducedName(node: WorkflowNode): string {
  if (isLoop(node) || isParallel(node)) {
    return lastProducedName(node.steps[node.steps.length - 1] as WorkflowNode);
  }
  return node.produces.name;
}

function resolveOutput(workflow: WorkflowDescriptor, artifacts: Record<string, unknown>): unknown {
  if (workflow.output === undefined) {
    return artifacts[lastProducedName(workflow.steps[workflow.steps.length - 1] as WorkflowNode)];
  }
  if (Array.isArray(workflow.output)) {
    const out: Record<string, unknown> = {};
    for (const name of workflow.output) out[name] = artifacts[name];
    return out;
  }
  return artifacts[workflow.output];
}

function seedWorkflowArtifacts(
  workflow: WorkflowDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
): void {
  const declared = workflow.inputs ?? [];
  const provided = input.artifacts;
  if (provided !== undefined) {
    if (typeof provided !== "object" || provided === null || Array.isArray(provided)) {
      throw new FoundryError({
        code: "INVALID_DESCRIPTOR",
        message: `Workflow "${workflow.id}" artifacts must be an object`,
      });
    }
  }
  for (const name of declared) {
    if (provided === undefined || !Object.hasOwn(provided, name)) {
      throw new FoundryError({
        code: "INVALID_DESCRIPTOR",
        message: `Workflow "${workflow.id}" is missing input artifact "${name}"`,
      });
    }
    artifacts[name] = provided[name];
  }
  for (const name of Object.keys(provided ?? {})) {
    if (!declared.includes(name)) {
      throw new FoundryError({
        code: "INVALID_DESCRIPTOR",
        message: `Workflow "${workflow.id}" received undeclared input artifact "${name}"`,
      });
    }
  }
}

interface CapabilityNode {
  id: string;
  capabilities?: CapabilitySet | ((ctx: WorkflowContext) => CapabilitySet);
}

function resolveCapabilities(
  node: CapabilityNode,
  input: WorkflowInput,
  context: WorkflowContext,
  knownTools: readonly string[],
): CapabilitySet | undefined {
  const workflow =
    input.capabilities === undefined
      ? undefined
      : validateCapabilities(input.capabilities, { knownTools });
  const stepCaps =
    node.capabilities === undefined
      ? undefined
      : validateCapabilities(
          typeof node.capabilities === "function" ? node.capabilities(context) : node.capabilities,
          { knownTools },
        );
  return intersectCapabilities(workflow, stepCaps);
}

function capabilityFailure(
  workflow: WorkflowDescriptor,
  node: { id: string },
  error: unknown,
): WorkflowError {
  const detail = error instanceof Error ? error.message : String(error);
  const cause = isFoundryError(error) ? error : undefined;
  return new WorkflowError({
    code: "INVALID_DESCRIPTOR",
    message: `Workflow "${workflow.id}" step "${node.id}" has invalid capabilities: ${detail}`,
    details: cause?.details,
    kind: cause?.kind,
    retryable: cause?.retryable,
    cause: error,
    stepID: node.id,
  });
}

function abortedResult(
  workflowID: string,
  artifacts: Record<string, unknown>,
  loops: Record<string, { iterations: number; converged: boolean }>,
  failures: WorkflowNodeFailure[],
  usage: RunUsage,
): WorkflowResult {
  return {
    workflowID,
    status: "aborted",
    artifacts: { ...artifacts },
    output: undefined,
    loops,
    ...(failures.length === 0 ? {} : { failures: [...failures] }),
    usage,
  };
}

function mergeUsageDetails(details: Json | undefined, usage: RunUsage): Json {
  const usageJson = usageToJson(usage);
  if (details === undefined) return { usage: usageJson };
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return { details, usage: usageJson };
  }
  return { ...details, usage: usageJson };
}

function budgetFailure(
  workflow: WorkflowDescriptor,
  node: { id: string },
  budget: Budget,
  used: RunUsage,
): WorkflowError {
  const dimension = exceededDimension(budget, used);
  return new WorkflowError({
    code: "BUDGET_EXCEEDED",
    kind: "environment",
    retryable: false,
    message: `Workflow "${workflow.id}" step "${node.id}" exceeded the workflow budget`,
    details: {
      dimension: dimension ?? "unknown",
      limit: dimension === undefined ? 0 : (budget[dimension] ?? 0),
      usage: usageToJson(used),
    },
    stepID: node.id,
  });
}

function withWorkflowUsage(error: WorkflowError, usage: RunUsage): WorkflowError {
  return new WorkflowError({
    code: error.code,
    message: error.message,
    details: mergeUsageDetails(error.details, usage),
    kind: error.kind,
    retryable: error.retryable,
    cause: error,
    stepID: error.stepID,
  });
}

function aggregateUsage(usage: RunUsage, workflowStart: number): RunUsage {
  const result: RunUsage = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    totalTokens: usage.totalTokens,
    cost: usage.cost,
    turns: usage.turns,
    attempts: usage.attempts,
    reported: usage.reported,
    ...(usage.costSource === undefined ? {} : { costSource: usage.costSource }),
    durationMs: Date.now() - workflowStart,
  };
  if (usage.tools !== undefined) result.tools = usage.tools;
  if (usage.brokerEgressBytes !== undefined) {
    result.brokerEgressBytes = usage.brokerEgressBytes;
  }
  return result;
}

function brokerEgressUsage(bytes: number): RunUsage | undefined {
  if (bytes <= 0) return undefined;
  const usage = emptyRunUsage();
  usage.brokerEgressBytes = bytes;
  return usage;
}

function addStepUsage(total: RunUsage, result: StepResult): RunUsage {
  return result.usage === undefined ? total : addRunUsage(total, result.usage);
}

type AtomicNode = StepDescriptor | CommandDescriptor | ToolStepDescriptor | VerifyDescriptor;

function nodeTypeOf(node: AtomicNode): WorkflowNodeType {
  if (isCommand(node)) return "command";
  if (isTool(node)) return "tool";
  if (isVerify(node)) return "verify";
  return "step";
}

interface ResolvedNodePolicy {
  retry?: RetryConfig;
  continueOnError: boolean;
}

function resolveNodePolicy(
  workflow: WorkflowDescriptor,
  node: AtomicNode,
): ResolvedNodePolicy {
  const policy = workflow.policy;
  const retryInput =
    policy?.retry === undefined && node.retry === undefined
      ? undefined
      : { ...(policy?.retry ?? {}), ...(node.retry ?? {}) };
  const retry = retryInput === undefined ? undefined : resolveRetryConfig(retryInput);
  return {
    ...(retry === undefined ? {} : { retry }),
    continueOnError: node.continueOnError ?? policy?.continueOnError ?? false,
  };
}

const NON_RETRYABLE_WORKFLOW_CODES: ReadonlySet<string> = new Set([
  "INVALID_DESCRIPTOR",
  "UNKNOWN_AGENT",
  "BUDGET_EXCEEDED",
]);

function isWorkflowRetryable(error: WorkflowError): boolean {
  return !NON_RETRYABLE_WORKFLOW_CODES.has(error.code);
}

function sleepWithAbort(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<"slept" | "aborted"> {
  if (delayMs <= 0) return Promise.resolve(signal?.aborted ? "aborted" : "slept");
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve("aborted");
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve("aborted");
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve("slept");
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function nodeFailureEvent(
  workflow: WorkflowDescriptor,
  node: AtomicNode,
  error: WorkflowError,
  tagFields: StepTag,
): WorkflowEvent {
  if (isCommand(node)) {
    return {
      type: "command.failed",
      workflowID: workflow.id,
      commandID: node.id,
      error,
      ...tagFields,
    };
  }
  if (isTool(node)) {
    return {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error,
      ...tagFields,
    };
  }
  if (isVerify(node)) {
    return {
      type: "verify.failed",
      workflowID: workflow.id,
      verifyID: node.id,
      error,
      ...tagFields,
    };
  }
  return {
    type: "step.failed",
    workflowID: workflow.id,
    stepID: node.id,
    error,
    ...tagFields,
  };
}

function thrownNodeFailure(
  workflow: WorkflowDescriptor,
  node: AtomicNode,
  thrown: unknown,
): WorkflowError {
  const normalized = normalizeError(thrown, "RUN_FAILED");
  return new WorkflowError({
    code: normalized.code,
    message: normalized.message,
    details: normalized.details,
    kind: normalized.kind,
    retryable: normalized.retryable,
    cause: thrown,
    stepID: node.id,
  });
}

async function* executeNode(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  node: AtomicNode,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const policy = resolveNodePolicy(workflow, node);
  const tagFields = tagFieldsOf(context);
  const nodeType = nodeTypeOf(node);
  let usage: RunUsage | undefined;
  let attempt = 1;

  for (;;) {
    const attemptContext: StepContext =
      usage === undefined
        ? context
        : {
            ...context,
            used: addRunUsage(context.used, usage),
            ...(context.budget === undefined
              ? {}
              : { budget: remainingBudget(context.budget, usage) }),
          };
    const generator = isCommand(node)
      ? executeCommand(foundry, workflow, node, input, artifacts, attemptContext)
      : isTool(node)
        ? executeTool(foundry, workflow, node, input, artifacts, attemptContext)
        : isVerify(node)
          ? executeVerify(foundry, workflow, node, input, artifacts, attemptContext)
          : executeStep(foundry, workflow, node, input, artifacts, attemptContext);

    let result: StepResult;
    try {
      let next = await generator.next();
      while (!next.done) {
        yield next.value;
        next = await generator.next();
      }
      result = next.value;
    } catch (error) {
      const failure = thrownNodeFailure(workflow, node, error);
      yield nodeFailureEvent(workflow, node, failure, tagFields);
      result = { outcome: "failed", error: failure };
    }

    if (result.usage !== undefined) {
      usage = usage === undefined ? result.usage : addRunUsage(usage, result.usage);
    }

    if (result.outcome !== "failed") {
      return usage === undefined ? result : { ...result, usage };
    }

    if (
      policy.retry !== undefined &&
      attempt < policy.retry.attempts &&
      isWorkflowRetryable(result.error)
    ) {
      const delayMs = retryDelayMs(policy.retry, attempt);
      yield {
        type: "node.retrying",
        workflowID: workflow.id,
        nodeID: node.id,
        nodeType,
        attempt: attempt + 1,
        delayMs,
        error: result.error,
        ...tagFields,
      };
      const slept = await sleepWithAbort(delayMs, input.signal);
      if (slept === "aborted") {
        return { outcome: "aborted", ...(usage === undefined ? {} : { usage }) };
      }
      attempt += 1;
      continue;
    }

    if (policy.continueOnError) {
      context.failures.push({ id: node.id, type: nodeType, error: result.error });
      yield {
        type: "node.tolerated",
        workflowID: workflow.id,
        nodeID: node.id,
        nodeType,
        error: result.error,
        ...tagFields,
      };
      return { outcome: "tolerated", ...(usage === undefined ? {} : { usage }) };
    }

    return usage === undefined ? result : { ...result, usage };
  }
}

async function* executeStep(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  step: StepDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const tagFields = tagFieldsOf(context);
  const readContext = { ...artifacts };
  const promptContext: WorkflowContext = {
    input,
    artifacts: readContext,
    ...itemFields(context),
  };

  if (step.when && !step.when(promptContext)) {
    yield { type: "step.skipped", workflowID: workflow.id, stepID: step.id, ...tagFields };
    return { outcome: "skipped" };
  }

  let capabilities: CapabilitySet | undefined;
  try {
    capabilities = resolveCapabilities(step, input, promptContext, knownBrokeredTools(foundry));
  } catch (error) {
    const failure = capabilityFailure(workflow, step, error);
    yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error: failure, ...tagFields };
    return { outcome: "failed", error: failure };
  }

  if (!foundry.agents.has(step.agent)) {
    const error = new WorkflowError({
      code: "UNKNOWN_AGENT",
      message: `Workflow "${workflow.id}" step "${step.id}" references unknown agent "${step.agent}"`,
      stepID: step.id,
    });
    yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error, ...tagFields };
    return { outcome: "failed", error };
  }

  const workflowUsed = aggregateUsage(context.used, context.workflowStart);
  const remaining = remainingBudget(input.budget, workflowUsed);
  const available = context.budget ?? remaining;
  if (
    input.budget !== undefined &&
    available !== undefined &&
    isBudgetExhausted(available, emptyRunUsage())
  ) {
    const error = budgetFailure(workflow, step, input.budget, workflowUsed);
    yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error, ...tagFields };
    return { outcome: "failed", error };
  }
  const effectiveBudget = composeBudgets(step.budget, available);

  yield { type: "step.started", workflowID: workflow.id, stepID: step.id, agentID: step.agent, ...tagFields };

  const consumed: Record<string, unknown> = {};
  for (const name of step.consumes ?? []) consumed[name] = readContext[name];
  const prompt = step.prompt({ ...promptContext, artifacts: consumed });

  let system: RunSystemInstruction | undefined;
  if (step.system !== undefined) {
    try {
      system = validateRunSystem(
        typeof step.system === "function" ? step.system(promptContext) : step.system,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const failure = new WorkflowError({
        code: "INVALID_DESCRIPTOR",
        message: `Workflow "${workflow.id}" step "${step.id}" has invalid system instruction: ${detail}`,
        stepID: step.id,
      });
      yield {
        type: "step.failed",
        workflowID: workflow.id,
        stepID: step.id,
        error: failure,
        ...tagFields,
      };
      return { outcome: "failed", error: failure };
    }
  }

  let result: RunResult | undefined;
  let usage: RunUsage | undefined;
  for await (const event of foundry.stream(
    step.agent,
    withSinkContext(
      {
        prompt,
        directory: input.directory,
        files: input.files,
        signal: input.signal,
        ...(system !== undefined ? { system } : {}),
        ...(step.model !== undefined ? { model: step.model } : {}),
        capabilities,
        ...(effectiveBudget !== undefined ? { budget: effectiveBudget } : {}),
        ...(step.produces.schema !== undefined
          ? {
              output: {
                schema: step.produces.schema,
                ...(step.produces.repair === undefined
                  ? {}
                  : { repair: step.produces.repair }),
              },
            }
          : {}),
        ...(step.capture !== undefined ? { capture: step.capture } : {}),
      },
      {
        workflowID: workflow.id,
        stepID: step.id,
        ...(tagFields.parallelID === undefined ? {} : { parallelID: tagFields.parallelID }),
      },
    ),
  )) {
    yield { type: "step.event", workflowID: workflow.id, stepID: step.id, event, ...tagFields };
    if (event.type === "run.completed") {
      result = event.result;
      usage = event.result.usage;
    }
    if (event.type === "run.failed") {
      const runUsage = event.usage;
      const error = new WorkflowError({
        code: event.error.code,
        message: event.error.message,
        details:
          runUsage === undefined
            ? event.error.details
            : mergeUsageDetails(event.error.details, runUsage),
        kind: event.error.kind,
        retryable: event.error.retryable,
        cause: event.error,
        stepID: step.id,
      });
      yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error, ...tagFields };
      return { outcome: "failed", error, usage: runUsage };
    }
  }

  if (!result) {
    const error = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" step "${step.id}" produced no result`,
      stepID: step.id,
    });
    yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error, ...tagFields };
    return { outcome: "failed", error };
  }

  if (result.status === "aborted") return { outcome: "aborted", usage };

  if (result.status === "failed") {
    const cause = result.error;
    const error = new WorkflowError({
      code: cause?.code ?? "RUN_FAILED",
      message: cause?.message ?? `Workflow "${workflow.id}" step "${step.id}" failed`,
      details:
        usage === undefined
          ? cause?.details
          : mergeUsageDetails(cause?.details, usage),
      kind: cause?.kind,
      retryable: cause?.retryable,
      cause,
      stepID: step.id,
    });
    yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error, ...tagFields };
    return { outcome: "failed", error, usage };
  }

  const parsed =
    step.produces.schema !== undefined && Object.hasOwn(result, "value")
      ? { ok: true as const, value: result.value }
      : parseArtifact(step.produces, result.output);
  if (!parsed.ok) {
    const error = new WorkflowError({
      code: "ARTIFACT_VALIDATION_FAILED",
      message: parsed.message,
      details: usage === undefined ? undefined : mergeUsageDetails(undefined, usage),
      stepID: step.id,
    });
    yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error, ...tagFields };
    return { outcome: "failed", error, usage };
  }

  if (step.capture !== undefined) {
    if (!result.repo) {
      const error = new WorkflowError({
        code: "REPO_STATE_FAILED",
        message: `Workflow "${workflow.id}" step "${step.id}" did not return captured repository state`,
        details: usage === undefined ? undefined : mergeUsageDetails(undefined, usage),
        stepID: step.id,
      });
      yield { type: "step.failed", workflowID: workflow.id, stepID: step.id, error, ...tagFields };
      return { outcome: "failed", error, usage };
    }
    const name = `${step.id}.repo`;
    artifacts[name] = result.repo;
    yield {
      type: "artifact.captured",
      workflowID: workflow.id,
      stepID: step.id,
      artifact: { name, value: result.repo },
      ...(tagFields.loopID !== undefined ? { loopID: tagFields.loopID } : {}),
      ...(tagFields.iteration !== undefined ? { iteration: tagFields.iteration } : {}),
    };
  }

  artifacts[step.produces.name] = parsed.value;
  yield {
    type: "step.completed",
    workflowID: workflow.id,
    stepID: step.id,
    artifact: { name: step.produces.name, value: parsed.value },
    ...tagFields,
  };
  return { outcome: "completed", usage };
}

async function* executeCommand(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  command: CommandDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const tagFields = tagFieldsOf(context);
  const readContext = { ...artifacts };

  if (command.when && !command.when({ input, artifacts: readContext, ...itemFields(context) })) {
    yield {
      type: "command.skipped",
      workflowID: workflow.id,
      commandID: command.id,
      ...tagFields,
    };
    return { outcome: "skipped" };
  }

  yield {
    type: "command.started",
    workflowID: workflow.id,
    commandID: command.id,
    ...tagFields,
  };

  let result: CommandResult;
  try {
    result = await foundry.runCommand({
      command: command.command,
      args: command.args,
      directory: input.directory ?? process.cwd(),
      cwd: command.cwd,
      timeoutMs: command.timeoutMs,
      signal: input.signal,
    });
  } catch (error) {
    if (input.signal?.aborted === true || isAbortError(error)) {
      return { outcome: "aborted" };
    }
    const cause = isFoundryError(error) ? error : undefined;
    const failure = new WorkflowError({
      code: cause?.code ?? "COMMAND_FAILED",
      message: cause?.message ?? (error instanceof Error ? error.message : String(error)),
      details: cause?.details,
      kind: cause?.kind,
      retryable: cause?.retryable,
      cause: error,
      stepID: command.id,
    });
    yield {
      type: "command.failed",
      workflowID: workflow.id,
      commandID: command.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }

  if (input.signal?.aborted === true) return { outcome: "aborted" };

  if (result.timedOut) {
    const failure = new WorkflowError({
      code: "COMMAND_FAILED",
      kind: "environment",
      retryable: false,
      message: `Workflow "${workflow.id}" command "${command.id}" timed out`,
      details: commandResultToJson(result),
      stepID: command.id,
    });
    yield {
      type: "command.failed",
      workflowID: workflow.id,
      commandID: command.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }

  if (command.produces.schema) {
    const parsed = command.produces.schema.safeParse(result);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const issuePath = issue.path.join(".");
      const location = issuePath ? `${issuePath}: ` : "";
      const failure = new WorkflowError({
        code: "ARTIFACT_VALIDATION_FAILED",
        message: `Artifact "${command.produces.name}" failed schema validation: ${location}${issue.message}`,
        stepID: command.id,
      });
      yield {
        type: "command.failed",
        workflowID: workflow.id,
        commandID: command.id,
        error: failure,
        ...tagFields,
      };
      return { outcome: "failed", error: failure };
    }
  }

  const failed = result.signal !== null || result.exitCode !== 0;
  if (failed && command.failOnError !== false) {
    const failure = new WorkflowError({
      code: "COMMAND_FAILED",
      kind: "environment",
      retryable: false,
      message: `Workflow "${workflow.id}" command "${command.id}" failed`,
      details: commandResultToJson(result),
      stepID: command.id,
    });
    yield {
      type: "command.failed",
      workflowID: workflow.id,
      commandID: command.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }

  artifacts[command.produces.name] = result;
  yield {
    type: "command.completed",
    workflowID: workflow.id,
    commandID: command.id,
    artifact: { name: command.produces.name, value: result },
    failed,
    ...tagFields,
  };
  return { outcome: "completed" };
}

async function* executeTool(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  node: ToolStepDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const tagFields = tagFieldsOf(context);
  const readContext = { ...artifacts };

  if (node.when && !node.when({ input, artifacts: readContext, ...itemFields(context) })) {
    yield { type: "tool.skipped", workflowID: workflow.id, toolID: node.id, ...tagFields };
    return { outcome: "skipped" };
  }

  const tool = brokeredTool(foundry, node.tool);
  if (tool === undefined) {
    const error = new WorkflowError({
      code: "INVALID_DESCRIPTOR",
      message: `Workflow "${workflow.id}" tool "${node.id}" references unconfigured tool "${node.tool}"`,
      stepID: node.id,
    });
    yield { type: "tool.failed", workflowID: workflow.id, toolID: node.id, error, ...tagFields };
    return { outcome: "failed", error };
  }

  yield {
    type: "tool.started",
    workflowID: workflow.id,
    toolID: node.id,
    tool: node.tool,
    ...tagFields,
  };

  const startedAt = Date.now();
  const toolInput = node.input ?? {};
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(toolInput);
  } catch (error) {
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" tool "${node.id}" input is not serializable`,
      cause: error,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }
  if (serialized === undefined) {
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" tool "${node.id}" input is not serializable`,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }

  const maxInputBytes = Math.min(
    tool.maxInputBytes ?? BROKER_DEFAULT_MAX_INPUT_BYTES,
    MAX_BROKER_INPUT_BYTES,
  );
  const inputBytes = byteLength(serialized);
  if (inputBytes > maxInputBytes) {
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" tool "${node.id}" input exceeds ${maxInputBytes} bytes`,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }

  const timeoutMs = Math.min(
    tool.timeoutMs ?? BROKER_DEFAULT_TIMEOUT_MS,
    BROKER_MAX_TIMEOUT_MS,
  );
  const maxOutputBytes = Math.min(
    tool.maxOutputBytes ?? BROKER_DEFAULT_MAX_OUTPUT_BYTES,
    MAX_BROKER_OUTPUT_BYTES,
  );
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = (): void => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  const invoker = brokerToolInvoker(foundry);
  let egressBytes = 0;
  const withUsage = (stepResult: StepResult): StepResult => {
    const usage = brokerEgressUsage(egressBytes);
    return usage === undefined ? stepResult : { ...stepResult, usage };
  };
  const toolContext = {
    signal: controller.signal,
    runID: context.runID,
    sessionID: context.runID,
    agentID: "workflow",
    callID: newID("tool"),
    progress: () => undefined,
  };
  let result: ToolResult;
  try {
    if (invoker !== undefined) {
      result = await invoker({
        tool,
        input: toolInput,
        context: toolContext,
        timeoutMs,
        onEgressBytes: (bytes) => {
          egressBytes = bytes;
        },
      });
    } else {
      if (tool.execute === undefined) {
        throw new Error(`Brokered tool "${node.tool}" has no execute handler in host broker mode`);
      }
      result = await tool.execute(toolInput, toolContext);
    }
  } catch (error) {
    if (input.signal?.aborted && !timedOut) return withUsage({ outcome: "aborted" });
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: timedOut
        ? `Workflow "${workflow.id}" tool "${node.id}" timed out after ${timeoutMs}ms`
        : `Workflow "${workflow.id}" tool "${node.id}" failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
      cause: error,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return withUsage({ outcome: "failed", error: failure });
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }

  if (timedOut) {
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" tool "${node.id}" timed out after ${timeoutMs}ms`,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return withUsage({ outcome: "failed", error: failure });
  }
  if (!isRecord(result) || typeof result.content !== "string") {
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" tool "${node.id}" returned an invalid result`,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return withUsage({ outcome: "failed", error: failure });
  }
  const outputBytes = byteLength(result.content);
  if (outputBytes > maxOutputBytes) {
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" tool "${node.id}" output exceeds ${maxOutputBytes} bytes`,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return withUsage({ outcome: "failed", error: failure });
  }

  const failed = result.isError === true;
  if (failed && node.failOnError !== false) {
    const failure = new WorkflowError({
      code: "RUN_FAILED",
      message: `Workflow "${workflow.id}" tool "${node.id}" returned an error`,
      details: { tool: node.tool },
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return withUsage({ outcome: "failed", error: failure });
  }

  const parsed = parseArtifact(node.produces, result.content);
  if (!parsed.ok) {
    const failure = new WorkflowError({
      code: "ARTIFACT_VALIDATION_FAILED",
      message: parsed.message,
      stepID: node.id,
    });
    yield {
      type: "tool.failed",
      workflowID: workflow.id,
      toolID: node.id,
      error: failure,
      ...tagFields,
    };
    return withUsage({ outcome: "failed", error: failure });
  }

  artifacts[node.produces.name] = parsed.value;
  yield {
    type: "tool.completed",
    workflowID: workflow.id,
    toolID: node.id,
    artifact: { name: node.produces.name, value: parsed.value },
    failed,
    durationMs: Date.now() - startedAt,
    inputBytes,
    outputBytes,
    ...tagFields,
  };
  return withUsage({ outcome: "completed" });
}

async function* executeVerify(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  verify: VerifyDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const tagFields = tagFieldsOf(context);
  const readContext = { ...artifacts };
  const promptContext: WorkflowContext = {
    input,
    artifacts: readContext,
    ...itemFields(context),
  };
  const mode = verify.mode ?? "verify";

  if (verify.when && !verify.when(promptContext)) {
    yield {
      type: "verify.skipped",
      workflowID: workflow.id,
      verifyID: verify.id,
      ...tagFields,
    };
    return { outcome: "skipped" };
  }

  if (input.signal?.aborted) {
    return { outcome: "aborted" };
  }

  let findings: string[];
  try {
    const source =
      typeof verify.findings === "function"
        ? verify.findings(promptContext)
        : readContext[verify.findings];
    findings = parseFindings(source);
  } catch (error) {
    const cause = isFoundryError(error) ? error : undefined;
    const failure = new WorkflowError({
      code: "ARTIFACT_VALIDATION_FAILED",
      message: error instanceof Error ? error.message : String(error),
      details: cause?.details,
      kind: cause?.kind,
      retryable: cause?.retryable,
      cause: error,
      stepID: verify.id,
    });
    yield {
      type: "verify.failed",
      workflowID: workflow.id,
      verifyID: verify.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }

  if (findings.length === 0) {
    yield {
      type: "verify.started",
      workflowID: workflow.id,
      verifyID: verify.id,
      findings: 0,
      mode,
      ...tagFields,
    };
    const aggregate: VerifyResult = { mode, results: [], confirmed: [], refuted: [] };
    const parsed = parseArtifact(verify.produces, JSON.stringify(aggregate));
    if (!parsed.ok) {
      const failure = new WorkflowError({
        code: "ARTIFACT_VALIDATION_FAILED",
        message: parsed.message,
        stepID: verify.id,
      });
      yield {
        type: "verify.failed",
        workflowID: workflow.id,
        verifyID: verify.id,
        error: failure,
        ...tagFields,
      };
      return { outcome: "failed", error: failure };
    }
    artifacts[verify.produces.name] = aggregate;
    yield {
      type: "verify.completed",
      workflowID: workflow.id,
      verifyID: verify.id,
      artifact: { name: verify.produces.name, value: aggregate },
      ...tagFields,
    };
    return { outcome: "completed" };
  }

  let capabilities: CapabilitySet | undefined;
  try {
    capabilities = resolveCapabilities(verify, input, promptContext, knownBrokeredTools(foundry));
  } catch (error) {
    const failure = capabilityFailure(workflow, verify, error);
    yield {
      type: "verify.failed",
      workflowID: workflow.id,
      verifyID: verify.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure };
  }

  if (!foundry.agents.has(verify.agent)) {
    const error = new WorkflowError({
      code: "UNKNOWN_AGENT",
      message: `Workflow "${workflow.id}" verify "${verify.id}" references unknown agent "${verify.agent}"`,
      stepID: verify.id,
    });
    yield {
      type: "verify.failed",
      workflowID: workflow.id,
      verifyID: verify.id,
      error,
      ...tagFields,
    };
    return { outcome: "failed", error };
  }

  const workflowUsed = aggregateUsage(context.used, context.workflowStart);
  const remaining = remainingBudget(input.budget, workflowUsed);
  const available = context.budget ?? remaining;
  if (
    input.budget !== undefined &&
    available !== undefined &&
    isBudgetExhausted(available, emptyRunUsage())
  ) {
    const error = budgetFailure(workflow, verify, input.budget, workflowUsed);
    yield {
      type: "verify.failed",
      workflowID: workflow.id,
      verifyID: verify.id,
      error,
      ...tagFields,
    };
    return { outcome: "failed", error };
  }

  yield {
    type: "verify.started",
    workflowID: workflow.id,
    verifyID: verify.id,
    findings: findings.length,
    mode,
    ...tagFields,
  };

  const queue = createEventQueue<WorkflowEvent>();
  const pool = runVerifiers({
    foundry,
    agent: verify.agent,
    findings,
    mode,
    context: promptContext,
    scenario: (ctx) => (verify.prompt ? verify.prompt(ctx) : defaultVerifyPrompt(ctx, ctx.mode)),
    system: verify.system,
    model: verify.model,
    directory: input.directory,
    files: input.files,
    signal: input.signal,
    workflowRemaining: available,
    budget: verify.budget,
    capabilities,
    concurrency: verify.concurrency ?? 4,
    sinkContext: {
      workflowID: workflow.id,
      stepID: verify.id,
      ...(tagFields.parallelID === undefined ? {} : { parallelID: tagFields.parallelID }),
    },
    onFindingCompleted: (event) => {
      queue.push({
        type: "verify.finding.completed",
        workflowID: workflow.id,
        verifyID: verify.id,
        index: event.index,
        verdict: event.verdict,
        ...(event.model !== undefined ? { model: event.model } : {}),
        ...(event.usage !== undefined ? { usage: event.usage } : {}),
        ...tagFields,
      });
    },
  });
  void pool.then(
    () => queue.close(),
    () => queue.close(),
  );

  for await (const event of queue.drain()) yield event;

  const outcome: VerifyOutcome = await pool;

  if (!outcome.ok) {
    if (outcome.aborted) {
      return { outcome: "aborted", usage: outcome.usage };
    }
    const failure = new WorkflowError({
      code: outcome.error.code,
      message: outcome.error.message,
      details: mergeUsageDetails(outcome.error.details, outcome.usage),
      kind: outcome.error.kind,
      retryable: outcome.error.retryable,
      cause: outcome.error,
      stepID: verify.id,
    });
    yield {
      type: "verify.failed",
      workflowID: workflow.id,
      verifyID: verify.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure, usage: outcome.usage };
  }

  const parsed = parseArtifact(verify.produces, JSON.stringify(outcome.result));
  if (!parsed.ok) {
    const failure = new WorkflowError({
      code: "ARTIFACT_VALIDATION_FAILED",
      message: parsed.message,
      details: mergeUsageDetails(undefined, outcome.usage),
      stepID: verify.id,
    });
    yield {
      type: "verify.failed",
      workflowID: workflow.id,
      verifyID: verify.id,
      error: failure,
      ...tagFields,
    };
    return { outcome: "failed", error: failure, usage: outcome.usage };
  }

  artifacts[verify.produces.name] = outcome.result;
  yield {
    type: "verify.completed",
    workflowID: workflow.id,
    verifyID: verify.id,
    artifact: { name: verify.produces.name, value: outcome.result },
    ...tagFields,
  };
  return { outcome: "completed", usage: outcome.usage };
}

function loopKey(context: StepTag, id: string): string {
  const trail = context.path ?? [];
  if (context.forEachID === undefined) {
    return trail.length === 0 ? id : `${trail.join(":")}:${id}`;
  }
  const outer = trail.slice(0, -1);
  return [...outer, `${context.forEachID}:${context.itemIndex ?? 0}:${id}`].join(":");
}

function childPath(context: StepTag, segment: string): string[] {
  return [...(context.path ?? []), segment];
}

async function* executeLoop(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  loop: LoopDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
  loops: Record<string, { iterations: number; converged: boolean }>,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const path = childPath(context, loop.id);
  yield {
    type: "loop.started",
    workflowID: workflow.id,
    ...tagFieldsOf(context),
    loopID: loop.id,
    path,
  };
  let iterations = 0;
  let converged = false;
  let usage = emptyRunUsage();

  for (;;) {
    yield {
      type: "loop.iteration",
      workflowID: workflow.id,
      ...tagFieldsOf(context),
      loopID: loop.id,
      iteration: iterations,
      path,
    };

    for (const step of loop.steps) {
      const stepBudget =
        context.budget === undefined
          ? undefined
          : remainingBudget(context.budget, usage);
      const stepContext: StepContext = {
        ...context,
        loopID: loop.id,
        iteration: iterations,
        used: addRunUsage(context.used, usage),
        path,
        ...(stepBudget === undefined ? {} : { budget: stepBudget }),
      };
      let stepResult: StepResult;
      if (isLoop(step as WorkflowNode)) {
        stepResult = yield* executeLoop(
          foundry,
          workflow,
          step as LoopDescriptor,
          input,
          artifacts,
          stepContext,
          loops,
        );
      } else if (isForEach(step as WorkflowNode)) {
        stepResult = yield* executeForEach(
          foundry,
          workflow,
          step as ForEachDescriptor,
          input,
          artifacts,
          stepContext,
          loops,
        );
      } else if (isParallel(step as WorkflowNode)) {
        stepResult = yield* executeParallel(
          foundry,
          workflow,
          step as ParallelDescriptor,
          input,
          artifacts,
          stepContext,
        );
      } else {
        stepResult = yield* executeNode(
          foundry,
          workflow,
          step as AtomicNode,
          input,
          artifacts,
          stepContext,
        );
      }
      usage = addStepUsage(usage, stepResult);
      if (stepResult.outcome === "failed") {
        return { outcome: "failed", error: stepResult.error, usage };
      }
      if (stepResult.outcome === "aborted") {
        return { outcome: "aborted", usage };
      }
    }

    iterations += 1;
    if (loop.until({ input, artifacts: { ...artifacts }, ...itemFields(context) })) {
      converged = true;
      break;
    }
    if (iterations >= loop.maxIterations) {
      converged = false;
      break;
    }
  }

  loops[loopKey(context, loop.id)] = { iterations, converged };
  yield {
    type: "loop.completed",
    workflowID: workflow.id,
    ...tagFieldsOf(context),
    loopID: loop.id,
    iterations,
    converged,
    path,
  };
  return { outcome: "completed", usage };
}

async function* executeForEach(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  node: ForEachDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
  loops: Record<string, { iterations: number; converged: boolean }>,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const path = childPath(context, node.id);
  let items: unknown[];
  try {
    const source =
      typeof node.items === "function"
        ? node.items({ input, artifacts: { ...artifacts }, ...itemFields(context) })
        : artifacts[node.items];
    if (!Array.isArray(source)) {
      throw new Error(`ForEach "${node.id}" items must resolve to an array`);
    }
    items = source;
  } catch (error) {
    const cause = isFoundryError(error) ? error : undefined;
    const failure = new WorkflowError({
      code: cause?.code ?? "ARTIFACT_VALIDATION_FAILED",
      message: error instanceof Error ? error.message : String(error),
      details: cause?.details,
      kind: cause?.kind,
      retryable: cause?.retryable,
      cause: error,
      stepID: node.id,
    });
    yield {
      type: "forEach.failed",
      workflowID: workflow.id,
      forEachID: node.id,
      error: failure,
      path,
    };
    return { outcome: "failed", error: failure };
  }

  yield {
    type: "forEach.started",
    workflowID: workflow.id,
    forEachID: node.id,
    items: items.length,
    path,
  };

  const results: ForEachItemResult[] = [];
  let usage = emptyRunUsage();
  const concurrency = Math.min(node.concurrency ?? 1, Math.max(1, items.length));
  const initialRemaining = remainingBudget(
    input.budget,
    aggregateUsage(context.used, context.workflowStart),
  );
  const concurrentShare =
    concurrency > 1
      ? divideBudget(context.budget ?? initialRemaining, concurrency)
      : undefined;
  const queue = createEventQueue<WorkflowEvent>();
  let nextIndex = 0;
  let failure: { index: number; error: WorkflowError } | undefined;
  let aborted = false;

  const drain = async <Y extends WorkflowEvent, R>(
    generator: AsyncGenerator<Y, R>,
  ): Promise<R> => {
    let next = await generator.next();
    while (!next.done) {
      queue.push(next.value);
      next = await generator.next();
    }
    return next.value;
  };

  const itemFailure = (index: number, error: unknown): WorkflowError => {
    const normalized = normalizeError(error, "RUN_FAILED");
    return new WorkflowError({
      code: normalized.code,
      message: normalized.message,
      details: normalized.details,
      kind: normalized.kind,
      retryable: normalized.retryable,
      cause: error,
      stepID: node.id,
    });
  };

  const runItem = async (index: number): Promise<void> => {
    if (aborted || failure !== undefined || input.signal?.aborted) return;
    const item = items[index];
    const itemPath = childPath(context, `${node.id}[${index}]`);
    queue.push({
      type: "forEach.item.started",
      workflowID: workflow.id,
      forEachID: node.id,
      index,
      total: items.length,
      path: itemPath,
    });

    const itemArtifacts = { ...artifacts };
    const before = new Set(Object.keys(itemArtifacts));
    const itemSource =
      concurrentShare ??
      context.budget ??
      remainingBudget(
        input.budget,
        aggregateUsage(addRunUsage(context.used, usage), context.workflowStart),
      );
    const itemBudget = composeBudgets(node.budget, itemSource);
    const itemContext: StepContext = {
      ...context,
      forEachID: node.id,
      itemIndex: index,
      item,
      index,
      total: items.length,
      path: itemPath,
      ...(itemBudget !== undefined ? { budget: itemBudget } : {}),
    };
    let itemUsage = emptyRunUsage();

    try {
      for (const step of node.steps) {
        if (input.signal?.aborted) {
          aborted = true;
          usage = addRunUsage(usage, itemUsage);
          return;
        }
        const stepBudget =
          itemBudget === undefined
            ? undefined
            : remainingBudget(itemBudget, itemUsage);
        const stepContext: StepContext = {
          ...itemContext,
          used: addRunUsage(context.used, addRunUsage(usage, itemUsage)),
          ...(stepBudget !== undefined ? { budget: stepBudget } : {}),
        };
        let stepResult: StepResult;
        if (isLoop(step as WorkflowNode)) {
          stepResult = await drain(
            executeLoop(
              foundry,
              workflow,
              step as LoopDescriptor,
              input,
              itemArtifacts,
              stepContext,
              loops,
            ),
          );
        } else if (isForEach(step as WorkflowNode)) {
          stepResult = await drain(
            executeForEach(
              foundry,
              workflow,
              step as ForEachDescriptor,
              input,
              itemArtifacts,
              stepContext,
              loops,
            ),
          );
        } else if (isParallel(step as WorkflowNode)) {
          stepResult = await drain(
            executeParallel(
              foundry,
              workflow,
              step as ParallelDescriptor,
              input,
              itemArtifacts,
              stepContext,
            ),
          );
        } else {
          stepResult = await drain(
            executeNode(
              foundry,
              workflow,
              step as AtomicNode,
              input,
              itemArtifacts,
              stepContext,
            ),
          );
        }
        itemUsage = addStepUsage(itemUsage, stepResult);
        if (stepResult.outcome === "failed") {
          usage = addRunUsage(usage, itemUsage);
          queue.push({
            type: "forEach.item.failed",
            workflowID: workflow.id,
            forEachID: node.id,
            index,
            error: stepResult.error,
          });
          failure ??= { index, error: stepResult.error };
          return;
        }
        if (stepResult.outcome === "aborted") {
          usage = addRunUsage(usage, itemUsage);
          aborted = true;
          return;
        }
      }

      usage = addRunUsage(usage, itemUsage);
      const produced: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(itemArtifacts)) {
        if (!before.has(name)) produced[name] = value;
      }
      results[index] = { index, item, artifacts: produced };
      queue.push({
        type: "forEach.item.completed",
        workflowID: workflow.id,
        forEachID: node.id,
        index,
        artifacts: Object.keys(produced).length,
        path: itemPath,
      });
    } catch (error) {
      const workflowError = itemFailure(index, error);
      usage = addRunUsage(usage, itemUsage);
      queue.push({
        type: "forEach.item.failed",
        workflowID: workflow.id,
        forEachID: node.id,
        index,
        error: workflowError,
        path: itemPath,
      });
      failure ??= { index, error: workflowError };
    }
  };

  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      if (aborted || failure !== undefined || input.signal?.aborted) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      await runItem(index);
    }
  });
  void Promise.allSettled(workers).then(() => queue.close());

  for await (const event of queue.drain()) {
    yield event;
  }
  await Promise.allSettled(workers);

  if (input.signal?.aborted || aborted) {
    return { outcome: "aborted", usage };
  }

  if (failure !== undefined) {
    yield {
      type: "forEach.failed",
      workflowID: workflow.id,
      forEachID: node.id,
      index: failure.index,
      error: failure.error,
      path,
    };
    return { outcome: "failed", error: failure.error, usage };
  }

  let value: unknown = results;
  if (node.produces.schema) {
    const parsed = node.produces.schema.safeParse(results);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const issuePath = issue.path.join(".");
      const location = issuePath ? `${issuePath}: ` : "";
      const schemaFailure = new WorkflowError({
        code: "ARTIFACT_VALIDATION_FAILED",
        message: `Artifact "${node.produces.name}" failed schema validation: ${location}${issue.message}`,
        stepID: node.id,
      });
      yield {
        type: "forEach.failed",
        workflowID: workflow.id,
        forEachID: node.id,
        error: schemaFailure,
        path,
      };
      return { outcome: "failed", error: schemaFailure, usage };
    }
    value = parsed.data;
  }
  artifacts[node.produces.name] = value;
  yield {
    type: "forEach.completed",
    workflowID: workflow.id,
    forEachID: node.id,
    items: items.length,
    failed: 0,
    path,
  };
  return { outcome: "completed", usage };
}

async function runBranch(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  step: ParallelStep,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  queue: EventQueue<WorkflowEvent>,
  parallelID: string,
  used: RunUsage,
  workflowStart: number,
  runID: string,
  failures: WorkflowNodeFailure[],
  budget?: Budget,
  tags: StepTag & Partial<Pick<StepContext, "item" | "index" | "total">> = {},
): Promise<StepResult> {
  const context: StepContext = {
    ...tags,
    parallelID,
    runID,
    used,
    workflowStart,
    failures,
    ...(budget !== undefined ? { budget } : {}),
  };
  const generator = executeNode(foundry, workflow, step, input, artifacts, context);
  try {
    let next = await generator.next();
    while (!next.done) {
      queue.push(next.value);
      next = await generator.next();
    }
    return next.value;
  } catch (error) {
    const normalized = normalizeError(error, "RUN_FAILED");
    const failure = new WorkflowError({
      code: normalized.code,
      message: normalized.message,
      details: normalized.details,
      kind: normalized.kind,
      retryable: normalized.retryable,
      cause: error,
      stepID: step.id,
    });
    if (isVerify(step)) {
      queue.push({
        type: "verify.failed",
        workflowID: workflow.id,
        verifyID: step.id,
        error: failure,
        parallelID,
        ...tags,
      });
    } else {
      queue.push({
        type: "step.failed",
        workflowID: workflow.id,
        stepID: step.id,
        error: failure,
        parallelID,
        ...tags,
      });
    }
    return { outcome: "failed", error: failure };
  }
}

async function* executeParallel(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  node: ParallelDescriptor,
  input: WorkflowInput,
  artifacts: Record<string, unknown>,
  context: StepContext,
): AsyncGenerator<WorkflowEvent, StepResult> {
  const tagFields = tagFieldsOf(context);
  const path = childPath(context, node.id);
  const branchTags: StepTag &
    Pick<StepContext, "item" | "index" | "total"> = {
    ...tagFields,
    parallelID: node.id,
    path,
    ...(context.item !== undefined ? { item: context.item } : {}),
    ...(context.index !== undefined ? { index: context.index } : {}),
    ...(context.total !== undefined ? { total: context.total } : {}),
  };
  yield {
    type: "parallel.started",
    workflowID: workflow.id,
    ...tagFields,
    parallelID: node.id,
    path,
  };

  const queue = createEventQueue<WorkflowEvent>();
  const used = context.used;
  const groupRemaining = remainingBudget(
    input.budget,
    aggregateUsage(used, context.workflowStart),
  );
  const branchBudget = divideBudget(groupRemaining, node.steps.length);
  if (
    input.budget !== undefined &&
    branchBudget !== undefined &&
    isBudgetExhausted(branchBudget, emptyRunUsage())
  ) {
    return {
      outcome: "failed",
      error: budgetFailure(
        workflow,
        node,
        input.budget,
        aggregateUsage(used, context.workflowStart),
      ),
    };
  }

  const branches = node.steps.map((step) =>
    runBranch(
      foundry,
      workflow,
      step,
      input,
      artifacts,
      queue,
      node.id,
      used,
      context.workflowStart,
      context.runID,
      context.failures,
      branchBudget,
      branchTags,
    ),
  );
  void Promise.allSettled(branches).then(() => queue.close());

  for await (const event of queue.drain()) yield event;

  const settled = await Promise.allSettled(branches);
  const results: StepResult[] = settled.map((entry) =>
    entry.status === "fulfilled"
      ? entry.value
      : { outcome: "failed", error: normalizeError(entry.reason, "RUN_FAILED") },
  );
  let usage = emptyRunUsage();
  for (const result of results) usage = addStepUsage(usage, result);

  if (input.signal?.aborted || results.some((result) => result.outcome === "aborted")) {
    return { outcome: "aborted", usage };
  }

  const branchFailures = results.filter(
    (result): result is { outcome: "failed"; error: WorkflowError } =>
      result.outcome === "failed",
  );
  yield {
    type: "parallel.completed",
    workflowID: workflow.id,
    ...tagFields,
    parallelID: node.id,
    branches: node.steps.length,
    failed: branchFailures.length,
    path,
  };
  if (branchFailures.length > 0) {
    return { outcome: "failed", error: branchFailures[0].error, usage };
  }
  return { outcome: "completed", usage };
}

/**
 * Streams a workflow's canonical events.
 *
 * Re-validates the descriptor and the workflow budget at entry, so an invalid
 * or raw descriptor throws `FoundryError("INVALID_DESCRIPTOR")` before
 * `workflow.started` instead of yielding `workflow.failed`.
 *
 * In client mode a workflow containing a command node throws
 * `INVALID_DESCRIPTOR` before `workflow.started`, even when its `when`
 * predicate is false.
 */
export async function* streamWorkflow(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  input: WorkflowInput,
): AsyncIterable<WorkflowEvent> {
  for await (const event of streamWorkflowInternal(foundry, workflow, input)) {
    dispatchSink(foundry, { scope: "workflow", event });
    yield event;
  }
}

async function* streamWorkflowInternal(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  input: WorkflowInput,
): AsyncIterable<WorkflowEvent> {
  workflow = defineWorkflow(workflow);
  validateWorkflowTools(foundry, workflow);
  if (input.budget !== undefined) {
    input = { ...input, budget: validateBudget(input.budget) };
  }
  if (foundry.mode === "client" && hasCommandNode(workflow)) {
    throw new WorkflowError({
      code: "INVALID_DESCRIPTOR",
      message: `Workflow "${workflow.id}" cannot contain command nodes in client mode`,
    });
  }
  const runID = newID("wf");
  const workflowStart = Date.now();
  const artifacts: Record<string, unknown> = {};
  const loops: Record<string, { iterations: number; converged: boolean }> = {};
  const failures: WorkflowNodeFailure[] = [];
  let workflowUsage = emptyRunUsage();
  seedWorkflowArtifacts(workflow, input, artifacts);

  yield { type: "workflow.started", workflowID: workflow.id, runID };

  for (const node of workflow.steps) {
    if (isLoop(node)) {
      const result = yield* executeLoop(
        foundry,
        workflow,
        node,
        input,
        artifacts,
        { runID, used: workflowUsage, workflowStart, failures },
        loops,
      );
      workflowUsage = addStepUsage(workflowUsage, result);
      if (result.outcome === "failed") {
        yield {
          type: "workflow.failed",
          workflowID: workflow.id,
          error: withWorkflowUsage(
            result.error,
            aggregateUsage(workflowUsage, workflowStart),
          ),
        };
        return;
      }
      if (result.outcome === "aborted") {
        yield {
          type: "workflow.completed",
          workflowID: workflow.id,
          result: abortedResult(
            workflow.id,
            artifacts,
            loops,
            failures,
            aggregateUsage(workflowUsage, workflowStart),
          ),
        };
        return;
      }
      continue;
    }

    if (isForEach(node)) {
      const result = yield* executeForEach(
        foundry,
        workflow,
        node,
        input,
        artifacts,
        { runID, used: workflowUsage, workflowStart, failures },
        loops,
      );
      workflowUsage = addStepUsage(workflowUsage, result);
      if (result.outcome === "failed") {
        yield {
          type: "workflow.failed",
          workflowID: workflow.id,
          error: withWorkflowUsage(
            result.error,
            aggregateUsage(workflowUsage, workflowStart),
          ),
        };
        return;
      }
      if (result.outcome === "aborted") {
        yield {
          type: "workflow.completed",
          workflowID: workflow.id,
          result: abortedResult(
            workflow.id,
            artifacts,
            loops,
            failures,
            aggregateUsage(workflowUsage, workflowStart),
          ),
        };
        return;
      }
      continue;
    }

    if (isParallel(node)) {
      const result = yield* executeParallel(foundry, workflow, node, input, artifacts, {
        runID,
        used: workflowUsage,
        workflowStart,
        failures,
      });
      workflowUsage = addStepUsage(workflowUsage, result);
      if (result.outcome === "failed") {
        yield {
          type: "workflow.failed",
          workflowID: workflow.id,
          error: withWorkflowUsage(
            result.error,
            aggregateUsage(workflowUsage, workflowStart),
          ),
        };
        return;
      }
      if (result.outcome === "aborted") {
        yield {
          type: "workflow.completed",
          workflowID: workflow.id,
          result: abortedResult(
            workflow.id,
            artifacts,
            loops,
            failures,
            aggregateUsage(workflowUsage, workflowStart),
          ),
        };
        return;
      }
      continue;
    }

    const stepResult = yield* executeNode(
      foundry,
      workflow,
      node,
      input,
      artifacts,
      { runID, used: workflowUsage, workflowStart, failures },
    );
    if (stepResult.outcome === "failed") {
      workflowUsage = addStepUsage(workflowUsage, stepResult);
      yield {
        type: "workflow.failed",
        workflowID: workflow.id,
        error: withWorkflowUsage(
          stepResult.error,
          aggregateUsage(workflowUsage, workflowStart),
        ),
      };
      return;
    }
    if (stepResult.outcome === "aborted") {
      workflowUsage = addStepUsage(workflowUsage, stepResult);
      yield {
        type: "workflow.completed",
        workflowID: workflow.id,
        result: abortedResult(
          workflow.id,
          artifacts,
          loops,
          failures,
          aggregateUsage(workflowUsage, workflowStart),
        ),
      };
      return;
    }
    workflowUsage = addStepUsage(workflowUsage, stepResult);
  }

  yield {
    type: "workflow.completed",
    workflowID: workflow.id,
    result: {
      workflowID: workflow.id,
      status: "completed",
      artifacts: { ...artifacts },
      output: resolveOutput(workflow, artifacts),
      loops,
      ...(failures.length === 0 ? {} : { failures: [...failures] }),
      usage: aggregateUsage(workflowUsage, workflowStart),
    },
  };
}

/** Runs a workflow and resolves the final `WorkflowResult` (throws `WorkflowError` on failure). */
export async function runWorkflow(
  foundry: Foundry,
  workflow: WorkflowDescriptor,
  input: WorkflowInput,
): Promise<WorkflowResult> {
  let last: WorkflowEvent | undefined;
  for await (const event of streamWorkflow(foundry, workflow, input)) {
    last = event;
  }
  if (last?.type === "workflow.completed") return last.result;
  if (last?.type === "workflow.failed") throw last.error;
  throw new WorkflowError({ code: "RUN_FAILED", message: "Workflow produced no terminal event" });
}

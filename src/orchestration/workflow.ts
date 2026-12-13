import path from "node:path";
import { FoundryError } from "../runtime/errors";
import { validateBudget, type Budget } from "../runtime/budget";
import type { CapabilitySet } from "../runtime/capabilities";
import type { Attachment } from "../runtime/events";
import { validateStructuredOutput } from "../runtime/structured";
import {
  validateRunSystem,
  type RunSystemInstruction,
} from "../runtime/system";
import { validateRepoCapture, type RepoCapture } from "../runtime/repoState";
import { MAX_GATE_TIMEOUT_MS } from "../runtime/command";
import { resolveRetryConfig, type RetryConfig } from "../runtime/resilience";
import { modelRefSchema, type ModelRef } from "../descriptors/model";
import type { ArtifactSpec } from "./artifacts";
import type { FindingsResolver, VerifyPromptContext } from "./verify";

/** Input to a workflow run. */
export interface WorkflowInput {
  prompt: string;
  directory?: string;
  files?: Attachment[];
  signal?: AbortSignal;
  /** Narrow every step's capabilities; step capabilities are intersected with this baseline. */
  capabilities?: CapabilitySet;
  /** Limits for the whole workflow; step budgets compose narrow-only with the remaining workflow budget. */
  budget?: Budget;
  /**
   * Values for the workflow's declared `inputs`. Every declared input must be
   * present and no extra names are accepted.
   */
  artifacts?: Record<string, unknown>;
}

/**
 * Default policies for a workflow's atomic nodes. A node's own `retry` and
 * `continueOnError` override them.
 */
export interface WorkflowPolicy {
  /**
   * Retry a failed atomic node. Omitted means no workflow-level retry; the
   * runtime's own retry and model fallback still apply inside each run.
   */
  retry?: Partial<RetryConfig>;
  /** Record a failed atomic node and continue with the next workflow node. */
  continueOnError?: boolean;
}

/** Context passed to step prompts and predicates: the workflow input and latest artifacts. */
export interface WorkflowContext {
  input: WorkflowInput;
  artifacts: Readonly<Record<string, unknown>>;
  /** The current `forEach` item; undefined outside a `forEach` body. */
  item?: unknown;
  /** The zero-based `forEach` item index; undefined outside a `forEach` body. */
  index?: number;
  /** The total `forEach` item count; undefined outside a `forEach` body. */
  total?: number;
}

/** Alias of `WorkflowContext`. */
export type StepPromptContext = WorkflowContext;

/**
 * A single agent step: consumes/produces artifacts, builds a prompt, optionally
 * skipped by `when`. The `type` discriminator may be omitted or set to `"step"`.
 */
export interface StepDescriptor {
  /** The step discriminator: only `"step"` is accepted; any other `type` is rejected. */
  type?: "step";
  id: string;
  agent: string;
  consumes?: string[];
  produces: ArtifactSpec;
  prompt: (ctx: WorkflowContext) => string;
  when?: (ctx: WorkflowContext) => boolean;
  /** Extra system instructions for this step's run; append only. */
  system?: RunSystemInstruction | ((ctx: WorkflowContext) => RunSystemInstruction);
  /** Narrow this step's capabilities; resolved after `when` and intersected with the workflow baseline. */
  capabilities?: CapabilitySet | ((ctx: WorkflowContext) => CapabilitySet);
  /** Limits for this step's run, composed narrow-only with the remaining workflow budget. */
  budget?: Budget;
  /**
   * A model tier or named model set for this step, overriding the agent's model.
   * Use a one-item model set for a one-off explicit model so the isolated
   * manifest and startup model check can see it.
   */
  model?: ModelRef;
  /**
   * Retry this step on failure, on top of the runtime's retry and model
   * fallback. `attempts` counts the first run; `attempts: 1` disables retries.
   * Overrides `workflow.policy.retry`.
   */
  retry?: Partial<RetryConfig>;
  /**
   * Record a failed step and continue with the next workflow node. The step
   * produces no artifact; guard downstream steps with `when`.
   */
  continueOnError?: boolean;
  /**
   * Capture the repository state after this step and store it as the
   * `<step.id>.repo` artifact. Isolated mode captures inside the agent
   * container; embedded and client modes use a one-shot, networkless,
   * read-only capture container. Rejected inside a `parallel` node. In a loop
   * the capture happens after the step each iteration and overwrites the
   * artifact, so place the capturing step last: a skipped final iteration
   * leaves the previous artifact. `"all"` selects every field.
   */
  capture?: RepoCapture[] | "all";
}

/** A harness-run command node: runs in the runtime's trust domain and stores its full result. */
export interface CommandDescriptor {
  type: "command";
  id: string;
  command: string;
  args?: string[];
  /** A path relative to the run directory without `..`; defaults to `"."`. */
  cwd?: string;
  /** The command deadline; defaults to the runtime default and must be an integer within bounds. */
  timeoutMs?: number;
  produces: ArtifactSpec;
  /** When false, a completed non-zero/signal result is stored and the workflow continues. */
  failOnError?: boolean;
  /**
   * Retry this command on failure. `attempts` counts the first run; `attempts:
   * 1` disables retries. Overrides `workflow.policy.retry`.
   */
  retry?: Partial<RetryConfig>;
  /** Record a failed command and continue with the next workflow node. */
  continueOnError?: boolean;
  when?: (ctx: WorkflowContext) => boolean;
}

/** A host-executed brokered-tool node: calls a configured tool and stores its content. */
export interface ToolStepDescriptor {
  type: "tool";
  id: string;
  /** The configured brokered tool name. */
  tool: string;
  /** The tool input; defaults to an empty object. */
  input?: unknown;
  produces: ArtifactSpec;
  /** When false, an error result is stored and the workflow continues. Defaults true. */
  failOnError?: boolean;
  retry?: Partial<RetryConfig>;
  continueOnError?: boolean;
  when?: (ctx: WorkflowContext) => boolean;
}

/** A verify node: runs one read-only verifier per finding and stores the aggregate. */
export interface VerifyDescriptor {
  type: "verify";
  id: string;
  agent: string;
  /**
   * The findings artifact name, or a resolver that computes findings from the
   * current context. The resolver result must be a `string[]` or
   * `{ findings: string[] }`.
   */
  findings: string | FindingsResolver;
  /** The aggregate artifact; `schema` is validation-only. */
  produces: ArtifactSpec;
  /** Builds the scenario for one finding; the framework appends the reply suffix. */
  prompt?: (ctx: VerifyPromptContext) => string;
  /** Extra system instructions for each verifier run; append only. */
  system?: RunSystemInstruction;
  /**
   * Overrides the verifier agent's model for this node's runs. In isolated mode
   * the model must already be configured through the policy or an agent
   * descriptor.
   */
  model?: ModelRef;
  /** Confirm findings (default) or actively try to refute them. */
  mode?: "verify" | "refute";
  /** The verifier pool bound; an integer from 1 to 16, default 4. */
  concurrency?: number;
  /** Narrows the verifier capability set, intersected with the workflow baseline. */
  capabilities?: CapabilitySet;
  /** Limits for each verifier run, composed narrow-only with the workflow budget. */
  budget?: Budget;
  /**
   * Retry a failed verify node. `attempts` counts the first run; `attempts: 1`
   * disables retries. Overrides `workflow.policy.retry`.
   */
  retry?: Partial<RetryConfig>;
  /** Record a failed verify node and continue with the next workflow node. */
  continueOnError?: boolean;
  when?: (ctx: WorkflowContext) => boolean;
}

/** A step inside a loop: an atomic node or a bounded container. */
export type LoopStep =
  | StepDescriptor
  | CommandDescriptor
  | ToolStepDescriptor
  | VerifyDescriptor
  | ParallelDescriptor
  | ForEachDescriptor
  | LoopDescriptor;

/** A branch inside a parallel group: an agent step or a verify node. */
export type ParallelStep = StepDescriptor | VerifyDescriptor;

/** A loop node: repeats its steps until `until` returns true (bounded by `maxIterations`). */
export interface LoopDescriptor {
  type: "loop";
  id: string;
  until: (ctx: WorkflowContext) => boolean;
  maxIterations: number;
  steps: LoopStep[];
}

/** A parallel node: runs its branches concurrently and waits for all to settle. */
export interface ParallelDescriptor {
  type: "parallel";
  id: string;
  /**
   * Branches are agent steps or verify nodes. A verify branch reads only
   * findings available before the group and runs its verifier pool inside the
   * branch. Additive budget dimensions (cost, tokens, turns) are divided across
   * branches; duration is shared wall-clock. Branches stay atomic: a parallel
   * group may sit inside a loop or `forEach` body, but its own branches cannot
   * be containers. Use a `forEach` to fan out per item.
   */
  steps: ParallelStep[];
}

/** A body node inside a `forEach`: an atomic node or a bounded container. */
export type ForEachStep =
  | StepDescriptor
  | CommandDescriptor
  | ToolStepDescriptor
  | VerifyDescriptor
  | LoopDescriptor
  | ParallelDescriptor
  | ForEachDescriptor;

/** One item's collected result from a `forEach` node. */
export interface ForEachItemResult {
  index: number;
  item: unknown;
  artifacts: Record<string, unknown>;
}

/** A `forEach` node: runs its body once per item in a runtime array artifact. */
export interface ForEachDescriptor {
  type: "forEach";
  id: string;
  /** An artifact name or resolver returning the array to iterate. */
  items: string | ((ctx: WorkflowContext) => unknown);
  /** The collected results, in input order. */
  produces: ArtifactSpec;
  /** Body nodes; atomic steps, loops, nested `forEach` and parallel groups. */
  steps: ForEachStep[];
  /** How many items may run at once; an integer from 1 to 16, default 1. */
  concurrency?: number;
  /** Limits for each item, composed narrow-only with the remaining workflow budget. */
  budget?: Budget;
}

/** A workflow node: a step, loop, parallel group, forEach, command, tool or verify node. */
export type WorkflowNode =
  | StepDescriptor
  | LoopDescriptor
  | ParallelDescriptor
  | ForEachDescriptor
  | CommandDescriptor
  | ToolStepDescriptor
  | VerifyDescriptor;

/** A declarative workflow definition. */
export interface WorkflowDescriptor {
  id: string;
  description?: string;
  /**
   * Initial artifact names supplied in `WorkflowInput.artifacts`. They are
   * visible to every step and may not be produced by a node.
   */
  inputs?: string[];
  /** Default retry and continue-on-error policies for atomic nodes. */
  policy?: WorkflowPolicy;
  steps: WorkflowNode[];
  output?: string | string[];
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

const RETRY_FIELDS: ReadonlySet<string> = new Set([
  "attempts",
  "baseDelayMs",
  "maxDelayMs",
]);

function validateRetry(value: unknown, label: string): void {
  if (value === undefined) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(`${label} retry must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!RETRY_FIELDS.has(key)) invalid(`${label} retry cannot define ${key}`);
  }
  try {
    resolveRetryConfig(value as Partial<RetryConfig>);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    invalid(`${label} has invalid retry: ${detail}`);
  }
}

function validateContinueOnError(value: unknown, label: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    invalid(`${label} continueOnError must be a boolean`);
  }
}

function validateNodePolicy(
  node: { retry?: unknown; continueOnError?: unknown },
  label: string,
): void {
  validateRetry(node.retry, label);
  validateContinueOnError(node.continueOnError, label);
}

function validateWorkflowPolicy(workflow: WorkflowDescriptor): void {
  if (workflow.policy === undefined) return;
  if (
    typeof workflow.policy !== "object" ||
    workflow.policy === null ||
    Array.isArray(workflow.policy)
  ) {
    invalid(`Workflow "${workflow.id}" policy must be an object`);
  }
  const record = workflow.policy as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "retry" && key !== "continueOnError") {
      invalid(`Workflow "${workflow.id}" policy cannot define ${key}`);
    }
  }
  validateNodePolicy(workflow.policy, `Workflow "${workflow.id}" policy`);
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

const MAX_VERIFY_CONCURRENCY = 16;
const MAX_FOR_EACH_CONCURRENCY = 16;
const MAX_NESTING_DEPTH = 4;
const MAX_NESTED_CONCURRENCY = 64;

/** Validates and returns a `WorkflowDescriptor`; throws `FoundryError("INVALID_DESCRIPTOR")` on invalid input. */
export function defineWorkflow(workflow: WorkflowDescriptor): WorkflowDescriptor {
  if (typeof workflow.id !== "string" || workflow.id.length === 0) {
    invalid("Workflow id is required");
  }
  validateWorkflowPolicy(workflow);
  if (!Array.isArray(workflow.steps) || workflow.steps.length === 0) {
    invalid(`Workflow "${workflow.id}" must have at least one step`);
  }

  const ids = new Set<string>();
  const known = new Set<string>();
  const reserved = new Set<string>();

  const collectReserved = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const record = node as Record<string, unknown>;
      if (
        record.type !== "loop" &&
        record.type !== "parallel" &&
        typeof record.id === "string" &&
        record.id.length > 0 &&
        record.capture !== undefined
      ) {
        reserved.add(`${record.id}.repo`);
      }
      collectReserved(record.steps);
    }
  };
  collectReserved(workflow.steps);

  const initialArtifacts = new Set<string>();
  if (workflow.inputs !== undefined) {
    if (!Array.isArray(workflow.inputs)) {
      invalid(`Workflow "${workflow.id}" inputs must be an array`);
    }
    for (const name of workflow.inputs) {
      if (typeof name !== "string" || name.length === 0) {
        invalid(`Workflow "${workflow.id}" input names must be non-empty strings`);
      }
      if (initialArtifacts.has(name)) {
        invalid(`Workflow "${workflow.id}" has duplicate input "${name}"`);
      }
      if (reserved.has(name)) {
        invalid(`Workflow "${workflow.id}" input "${name}" is reserved for repository state`);
      }
      initialArtifacts.add(name);
      known.add(name);
    }
  }

  const rejectInitialCollision = (produced: string, owner: string): void => {
    if (initialArtifacts.has(produced)) {
      invalid(`${owner} produces artifact "${produced}" which is a workflow input`);
    }
  };

  const validateStepShape = (step: StepDescriptor): void => {
    if (!step || typeof step !== "object") invalid("Step entry must be an object");
    if (step.type !== undefined && step.type !== "step") {
      invalid(`Step entry has unknown type "${String(step.type)}"`);
    }
    if (typeof step.id !== "string" || step.id.length === 0) invalid("Step id is required");
    if (ids.has(step.id)) invalid(`Duplicate id "${step.id}"`);
    ids.add(step.id);
    if (typeof step.agent !== "string" || step.agent.length === 0) {
      invalid(`Step "${step.id}" requires an agent`);
    }
    if (typeof step.prompt !== "function") invalid(`Step "${step.id}" requires a prompt function`);
    if (step.when !== undefined && typeof step.when !== "function") {
      invalid(`Step "${step.id}" when must be a function`);
    }
    if (
      step.capabilities !== undefined &&
      typeof step.capabilities !== "function" &&
      (typeof step.capabilities !== "object" ||
        step.capabilities === null ||
        Array.isArray(step.capabilities))
    ) {
      invalid(`Step "${step.id}" capabilities must be a capability set or a function`);
    }
    if (step.system !== undefined && typeof step.system !== "function") {
      try {
        validateRunSystem(step.system);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        invalid(`Step "${step.id}" has invalid system instruction: ${detail}`);
      }
    }
    if (step.budget !== undefined) {
      try {
        validateBudget(step.budget);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        invalid(`Step "${step.id}" has invalid budget: ${detail}`);
      }
    }
    if (step.model !== undefined) {
      if (!modelRefSchema.safeParse(step.model).success || "providerID" in step.model) {
        invalid(
          `Step "${step.id}" model must be a tier or a named model set; add a one-item model set for an explicit model`,
        );
      }
    }
    validateNodePolicy(step, `Step "${step.id}"`);
    if (!step.produces || typeof step.produces.name !== "string" || step.produces.name.length === 0) {
      invalid(`Step "${step.id}" requires produces.name`);
    }
    if (step.produces.repair !== undefined) {
      if (step.produces.schema === undefined) {
        invalid(`Step "${step.id}" produces.repair requires produces.schema`);
      }
      try {
        validateStructuredOutput({
          schema: step.produces.schema,
          repair: step.produces.repair,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        invalid(`Step "${step.id}" has invalid produces.repair: ${detail}`);
      }
    }
    if (step.capture !== undefined) {
      try {
        validateRepoCapture(step.capture);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        invalid(`Step "${step.id}" has invalid capture: ${detail}`);
      }
    }
    if (reserved.has(step.produces.name)) {
      invalid(
        `Step "${step.id}" produces artifact "${step.produces.name}" which is reserved for repository state`,
      );
    }
  };

  const checkConsumes = (step: StepDescriptor, available: Set<string>): void => {
    for (const name of step.consumes ?? []) {
      if (!available.has(name)) {
        invalid(`Step "${step.id}" consumes artifact "${name}" which is not available`);
      }
    }
  };

  const validateCommandShape = (command: CommandDescriptor): void => {
    if (typeof command.id !== "string" || command.id.length === 0) {
      invalid("Command id is required");
    }
    if (ids.has(command.id)) invalid(`Duplicate id "${command.id}"`);
    ids.add(command.id);
    if (typeof command.command !== "string" || command.command.length === 0) {
      invalid(`Command "${command.id}" requires a non-empty command`);
    }
    if (command.args !== undefined) {
      if (!Array.isArray(command.args) || command.args.some((arg) => typeof arg !== "string")) {
        invalid(`Command "${command.id}" args must be an array of strings`);
      }
    }
    if (command.cwd !== undefined) {
      if (typeof command.cwd !== "string") {
        invalid(`Command "${command.id}" cwd must be a string`);
      }
      if (path.isAbsolute(command.cwd) || path.win32.isAbsolute(command.cwd)) {
        invalid(`Command "${command.id}" cwd must be a relative path`);
      }
      if (command.cwd.split(/[\\/]/).includes("..")) {
        invalid(`Command "${command.id}" cwd must not contain ..`);
      }
    }
    if (command.timeoutMs !== undefined) {
      if (
        !Number.isInteger(command.timeoutMs) ||
        command.timeoutMs < 1 ||
        command.timeoutMs > MAX_GATE_TIMEOUT_MS
      ) {
        invalid(
          `Command "${command.id}" timeoutMs must be an integer between 1 and ${MAX_GATE_TIMEOUT_MS}`,
        );
      }
    }
    if (
      !command.produces ||
      typeof command.produces.name !== "string" ||
      command.produces.name.length === 0
    ) {
      invalid(`Command "${command.id}" requires produces.name`);
    }
    if (command.produces.repair !== undefined) {
      invalid(`Command "${command.id}" cannot use produces.repair`);
    }
    if (command.failOnError !== undefined && typeof command.failOnError !== "boolean") {
      invalid(`Command "${command.id}" failOnError must be a boolean`);
    }
    validateNodePolicy(command, `Command "${command.id}"`);
    if (command.when !== undefined && typeof command.when !== "function") {
      invalid(`Command "${command.id}" when must be a function`);
    }
    const record = command as unknown as Record<string, unknown>;
    for (const field of ["agent", "prompt", "capabilities", "budget", "capture"]) {
      if (record[field] !== undefined) {
        invalid(`Command "${command.id}" cannot define ${field}`);
      }
    }
    if (reserved.has(command.produces.name)) {
      invalid(
        `Command "${command.id}" produces artifact "${command.produces.name}" which is reserved for repository state`,
      );
    }
  };

  const validateToolShape = (node: ToolStepDescriptor): void => {
    if (typeof node.id !== "string" || node.id.length === 0) {
      invalid("Tool node id is required");
    }
    if (ids.has(node.id)) invalid(`Duplicate id "${node.id}"`);
    ids.add(node.id);
    if (typeof node.tool !== "string" || node.tool.length === 0) {
      invalid(`Tool "${node.id}" requires a non-empty tool name`);
    }
    if (
      !node.produces ||
      typeof node.produces.name !== "string" ||
      node.produces.name.length === 0
    ) {
      invalid(`Tool "${node.id}" requires produces.name`);
    }
    if (node.produces.repair !== undefined) {
      invalid(`Tool "${node.id}" cannot use produces.repair`);
    }
    if (node.failOnError !== undefined && typeof node.failOnError !== "boolean") {
      invalid(`Tool "${node.id}" failOnError must be a boolean`);
    }
    if (node.when !== undefined && typeof node.when !== "function") {
      invalid(`Tool "${node.id}" when must be a function`);
    }
    validateNodePolicy(node, `Tool "${node.id}"`);
    const record = node as unknown as Record<string, unknown>;
    const allowed = new Set([
      "type",
      "id",
      "tool",
      "input",
      "produces",
      "failOnError",
      "retry",
      "continueOnError",
      "when",
    ]);
    const unknown = Object.keys(record).filter((key) => !allowed.has(key));
    if (unknown.length > 0) invalid(`Tool "${node.id}" cannot define ${unknown[0]}`);
    if (reserved.has(node.produces.name)) {
      invalid(
        `Tool "${node.id}" produces artifact "${node.produces.name}" which is reserved for repository state`,
      );
    }
  };

  const validateVerifyShape = (verify: VerifyDescriptor, available: Set<string>): void => {
    if (typeof verify.id !== "string" || verify.id.length === 0) {
      invalid("Verify id is required");
    }
    if (ids.has(verify.id)) invalid(`Duplicate id "${verify.id}"`);
    ids.add(verify.id);
    if (typeof verify.agent !== "string" || verify.agent.length === 0) {
      invalid(`Verify "${verify.id}" requires an agent`);
    }
    if (typeof verify.findings === "string") {
      if (verify.findings.length === 0) {
        invalid(`Verify "${verify.id}" requires a findings artifact name or resolver`);
      }
      if (!available.has(verify.findings)) {
        invalid(
          `Verify "${verify.id}" reads findings artifact "${verify.findings}" which is not available`,
        );
      }
    } else if (typeof verify.findings !== "function") {
      invalid(`Verify "${verify.id}" findings must be an artifact name or a resolver function`);
    }
    if (
      !verify.produces ||
      typeof verify.produces.name !== "string" ||
      verify.produces.name.length === 0
    ) {
      invalid(`Verify "${verify.id}" requires produces.name`);
    }
    if (verify.produces.repair !== undefined) {
      invalid(`Verify "${verify.id}" cannot use produces.repair`);
    }
    if (typeof verify.findings === "string" && verify.produces.name === verify.findings) {
      invalid(
        `Verify "${verify.id}" cannot overwrite its findings artifact "${verify.findings}"`,
      );
    }
    if (verify.prompt !== undefined && typeof verify.prompt !== "function") {
      invalid(`Verify "${verify.id}" prompt must be a function`);
    }
    if (verify.system !== undefined) {
      try {
        validateRunSystem(verify.system);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        invalid(`Verify "${verify.id}" has invalid system instruction: ${detail}`);
      }
    }
    if (verify.model !== undefined && !modelRefSchema.safeParse(verify.model).success) {
      invalid(`Verify "${verify.id}" model must be a tier or an explicit provider/model pair`);
    }
    if (
      verify.mode !== undefined &&
      verify.mode !== "verify" &&
      verify.mode !== "refute"
    ) {
      invalid(`Verify "${verify.id}" mode must be "verify" or "refute"`);
    }
    if (
      verify.concurrency !== undefined &&
      (!Number.isInteger(verify.concurrency) ||
        verify.concurrency < 1 ||
        verify.concurrency > MAX_VERIFY_CONCURRENCY)
    ) {
      invalid(
        `Verify "${verify.id}" concurrency must be an integer between 1 and ${MAX_VERIFY_CONCURRENCY}`,
      );
    }
    if (
      verify.capabilities !== undefined &&
      (typeof verify.capabilities !== "object" ||
        verify.capabilities === null ||
        Array.isArray(verify.capabilities))
    ) {
      invalid(`Verify "${verify.id}" capabilities must be a capability set`);
    }
    if (verify.budget !== undefined) {
      try {
        validateBudget(verify.budget);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        invalid(`Verify "${verify.id}" has invalid budget: ${detail}`);
      }
    }
    validateNodePolicy(verify, `Verify "${verify.id}"`);
    if (verify.when !== undefined && typeof verify.when !== "function") {
      invalid(`Verify "${verify.id}" when must be a function`);
    }
    const record = verify as unknown as Record<string, unknown>;
    const allowed = new Set([
      "type",
      "id",
      "agent",
      "findings",
      "produces",
      "prompt",
      "mode",
      "model",
      "concurrency",
      "capabilities",
      "budget",
      "retry",
      "continueOnError",
      "when",
    ]);
    const unknown = Object.keys(record).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      invalid(`Verify "${verify.id}" cannot define ${unknown[0]}`);
    }
    if (reserved.has(verify.produces.name)) {
      invalid(
        `Verify "${verify.id}" produces artifact "${verify.produces.name}" which is reserved for repository state`,
      );
    }
  };

  interface BodyValidation {
    depth?: number;
    concurrency?: number;
    rejectShadowing?: boolean;
    rejectCapture?: boolean;
    forbidden?: ReadonlySet<string>;
    /** Names that body artifacts may not shadow; defaults to `available` when rejecting. */
    shadowBase?: ReadonlySet<string>;
  }

  const validateBody = (
    nodes: readonly unknown[],
    available: Set<string>,
    options: BodyValidation,
    scope: Set<string>,
  ): void => {
    if (!Array.isArray(nodes) || nodes.length === 0) {
      invalid("A workflow body must have at least one step");
    }
    for (const raw of nodes) {
      if (!raw || typeof raw !== "object") invalid("Workflow entry must be an object");
      const node = raw as WorkflowNode;
      if (isLoop(node)) {
        validateLoopShape(node, available, options, scope);
        continue;
      }
      if (isForEach(node)) {
        validateForEachShape(node, available, options, scope);
        continue;
      }
      if (isParallel(node)) {
        validateParallelShape(node, available, options, scope);
        continue;
      }
      let produced: string;
      if (isTool(node)) {
        validateToolShape(node);
        produced = node.produces.name;
      } else if (isVerify(node)) {
        validateVerifyShape(node, available);
        produced = node.produces.name;
      } else if (isCommand(node)) {
        validateCommandShape(node);
        produced = node.produces.name;
      } else {
        const step = node as StepDescriptor;
        validateStepShape(step);
        checkConsumes(step, available);
        if (step.capture !== undefined) {
          if (options.rejectCapture) {
            invalid(`Step "${step.id}" cannot capture repository state inside a forEach`);
          }
          available.add(`${step.id}.repo`);
        }
        produced = step.produces.name;
      }
      rejectInitialCollision(
        produced,
        `Workflow "${workflow.id}" node "${(node as { id: string }).id}"`,
      );
      if (scope.has(produced)) {
        invalid(`Duplicate artifact "${produced}" in the same scope`);
      }
      if (
        options.rejectShadowing &&
        ((options.shadowBase ?? available).has(produced) ||
          options.forbidden?.has(produced))
      ) {
        invalid(`Artifact "${produced}" shadows an outer artifact or the forEach result`);
      }
      scope.add(produced);
      available.add(produced);
    }
  };

  const validateLoopShape = (
    loop: LoopDescriptor,
    available: Set<string>,
    options: BodyValidation = {},
    scope: Set<string> = new Set<string>(),
  ): void => {
    if ((options.depth ?? 0) >= MAX_NESTING_DEPTH) {
      invalid(`Loop "${String((loop as { id?: unknown }).id)}" exceeds the maximum nesting depth`);
    }
    if (typeof loop.id !== "string" || loop.id.length === 0) invalid("Loop id is required");
    if (ids.has(loop.id)) invalid(`Duplicate id "${loop.id}"`);
    ids.add(loop.id);
    if ((loop as { capture?: unknown }).capture !== undefined) {
      invalid(`Loop "${loop.id}" cannot capture repository state`);
    }
    if (
      (loop as { retry?: unknown }).retry !== undefined ||
      (loop as { continueOnError?: unknown }).continueOnError !== undefined
    ) {
      invalid(`Loop "${loop.id}" cannot define retry or continueOnError; set them on its steps`);
    }
    if (typeof loop.until !== "function") invalid(`Loop "${loop.id}" requires an until function`);
    if (!Number.isInteger(loop.maxIterations) || loop.maxIterations < 1) {
      invalid(`Loop "${loop.id}" requires maxIterations to be a positive integer`);
    }
    const loopScope = new Set<string>();
    validateBody(
      loop.steps,
      available,
      { ...options, depth: (options.depth ?? 0) + 1 },
      loopScope,
    );
    for (const name of loopScope) scope.add(name);
  };

  const validateForEachShape = (
    node: ForEachDescriptor,
    available: Set<string>,
    options: BodyValidation,
    scope: Set<string>,
  ): void => {
    if ((options.depth ?? 0) >= MAX_NESTING_DEPTH) {
      invalid(`ForEach "${String((node as { id?: unknown }).id)}" exceeds the maximum nesting depth`);
    }
    if (typeof node.id !== "string" || node.id.length === 0) {
      invalid("ForEach id is required");
    }
    if (ids.has(node.id)) invalid(`Duplicate id "${node.id}"`);
    ids.add(node.id);
    if (typeof node.items !== "string" && typeof node.items !== "function") {
      invalid(`ForEach "${node.id}" items must be an artifact name or a function`);
    }
    if (typeof node.items === "string") {
      if (node.items.length === 0) {
        invalid(`ForEach "${node.id}" items must not be empty`);
      }
      if (!available.has(node.items)) {
        invalid(
          `ForEach "${node.id}" reads items artifact "${node.items}" which is not available`,
        );
      }
    }
    if (
      !node.produces ||
      typeof node.produces.name !== "string" ||
      node.produces.name.length === 0
    ) {
      invalid(`ForEach "${node.id}" requires produces.name`);
    }
    if (reserved.has(node.produces.name)) {
      invalid(
        `ForEach "${node.id}" produces artifact "${node.produces.name}" which is reserved for repository state`,
      );
    }
    if (node.produces.repair !== undefined) {
      invalid(`ForEach "${node.id}" cannot use produces.repair`);
    }
    rejectInitialCollision(node.produces.name, `ForEach "${node.id}"`);
    if (
      scope.has(node.produces.name) ||
      (options.shadowBase ?? available).has(node.produces.name) ||
      options.forbidden?.has(node.produces.name)
    ) {
      invalid(`Artifact "${node.produces.name}" shadows an outer artifact or the forEach result`);
    }
    if (
      node.concurrency !== undefined &&
      (!Number.isInteger(node.concurrency) ||
        node.concurrency < 1 ||
        node.concurrency > MAX_FOR_EACH_CONCURRENCY)
    ) {
      invalid(
        `ForEach "${node.id}" concurrency must be an integer between 1 and ${MAX_FOR_EACH_CONCURRENCY}`,
      );
    }
    const nestedConcurrency = (options.concurrency ?? 1) * (node.concurrency ?? 1);
    if (nestedConcurrency > MAX_NESTED_CONCURRENCY) {
      invalid(
        `ForEach "${node.id}" exceeds the maximum nested concurrency of ${MAX_NESTED_CONCURRENCY}`,
      );
    }
    if (node.budget !== undefined) {
      try {
        validateBudget(node.budget);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        invalid(`ForEach "${node.id}" has invalid budget: ${detail}`);
      }
    }
    const allowed = new Set([
      "type",
      "id",
      "items",
      "produces",
      "steps",
      "concurrency",
      "budget",
    ]);
    const unknown = Object.keys(node as unknown as Record<string, unknown>).filter(
      (key) => !allowed.has(key),
    );
    if (unknown.length > 0) {
      invalid(`ForEach "${node.id}" cannot define ${unknown[0]}`);
    }
    const bodyKnown = new Set(available);
    validateBody(
      node.steps,
      bodyKnown,
      {
        ...options,
        depth: (options.depth ?? 0) + 1,
        concurrency: nestedConcurrency,
        rejectShadowing: true,
        rejectCapture: true,
        forbidden: new Set([...(options.forbidden ?? []), node.produces.name]),
        shadowBase: new Set(available),
      },
      new Set<string>(),
    );
    scope.add(node.produces.name);
    available.add(node.produces.name);
  };

  const validateParallelShape = (
    node: ParallelDescriptor,
    available: Set<string>,
    options: BodyValidation,
    scope: Set<string>,
  ): void => {
    if ((options.depth ?? 0) >= MAX_NESTING_DEPTH) {
      invalid(`Parallel "${String((node as { id?: unknown }).id)}" exceeds the maximum nesting depth`);
    }
    if (typeof node.id !== "string" || node.id.length === 0) invalid("Parallel id is required");
    if (ids.has(node.id)) invalid(`Duplicate id "${node.id}"`);
    ids.add(node.id);
    if ((node as { capture?: unknown }).capture !== undefined) {
      invalid(`Parallel "${node.id}" cannot capture repository state`);
    }
    if (
      (node as { retry?: unknown }).retry !== undefined ||
      (node as { continueOnError?: unknown }).continueOnError !== undefined
    ) {
      invalid(
        `Parallel "${node.id}" cannot define retry or continueOnError; set them on its branches`,
      );
    }
    if (!Array.isArray(node.steps) || node.steps.length === 0) {
      invalid(`Parallel "${node.id}" must have at least one step`);
    }
    const groupScope = new Set<string>();
    for (const branch of node.steps) {
      if (
        isLoop(branch as unknown as WorkflowNode) ||
        isParallel(branch as unknown as WorkflowNode) ||
        isForEach(branch as unknown as WorkflowNode)
      ) {
        invalid(`Parallel "${node.id}" must not contain nested nodes`);
      }
      if (
        isCommand(branch as unknown as WorkflowNode) ||
        isTool(branch as unknown as WorkflowNode)
      ) {
        invalid(`Parallel "${node.id}" must not contain command or tool nodes`);
      }
      if (isVerify(branch)) {
        validateVerifyShape(branch, available);
      } else {
        validateStepShape(branch);
        if (branch.capture !== undefined) {
          invalid(
            `Parallel "${node.id}" branch "${branch.id}" cannot capture repository state`,
          );
        }
        checkConsumes(branch, available);
      }
      rejectInitialCollision(
        branch.produces.name,
        `Parallel "${node.id}" branch "${branch.id}"`,
      );
      if (
        groupScope.has(branch.produces.name) ||
        (options.shadowBase ?? available).has(branch.produces.name) ||
        options.forbidden?.has(branch.produces.name)
      ) {
        invalid(
          `Parallel "${node.id}" branch "${branch.id}" artifact "${branch.produces.name}" is already produced`,
        );
      }
      groupScope.add(branch.produces.name);
    }
    for (const name of groupScope) {
      scope.add(name);
      available.add(name);
    }
  };

  const topScope = new Set<string>();
  for (const node of workflow.steps) {
    if (!node || typeof node !== "object") invalid("Workflow entry must be an object");

    if (isLoop(node)) {
      validateLoopShape(node, known);
      continue;
    }

    if (isForEach(node)) {
      validateForEachShape(node, known, {}, topScope);
      continue;
    }

    if (isParallel(node)) {
      validateParallelShape(node, known, {}, topScope);
      continue;
    }

    if (isTool(node)) {
      validateToolShape(node);
      rejectInitialCollision(node.produces.name, `Tool "${node.id}"`);
      if (topScope.has(node.produces.name)) {
        invalid(`Duplicate artifact "${node.produces.name}" in the same scope`);
      }
      topScope.add(node.produces.name);
      known.add(node.produces.name);
      continue;
    }

    if (isVerify(node)) {
      validateVerifyShape(node, known);
      rejectInitialCollision(node.produces.name, `Verify "${node.id}"`);
      if (topScope.has(node.produces.name)) {
        invalid(`Duplicate artifact "${node.produces.name}" in the same scope`);
      }
      topScope.add(node.produces.name);
      known.add(node.produces.name);
      continue;
    }

    if (isCommand(node)) {
      validateCommandShape(node);
      rejectInitialCollision(node.produces.name, `Command "${node.id}"`);
      if (topScope.has(node.produces.name)) {
        invalid(`Duplicate artifact "${node.produces.name}" in the same scope`);
      }
      topScope.add(node.produces.name);
      known.add(node.produces.name);
      continue;
    }

    validateStepShape(node);
    rejectInitialCollision(node.produces.name, `Step "${node.id}"`);
    if (topScope.has(node.produces.name)) {
      invalid(`Duplicate artifact "${node.produces.name}" in the same scope`);
    }
    checkConsumes(node, known);
    topScope.add(node.produces.name);
    known.add(node.produces.name);
    if (node.capture !== undefined) known.add(`${node.id}.repo`);
  }

  if (workflow.output !== undefined) {
    const names = Array.isArray(workflow.output) ? workflow.output : [workflow.output];
    for (const name of names) {
      if (!known.has(name)) invalid(`Workflow output "${name}" is not produced by any step`);
    }
  }
  return workflow;
}

import { version } from "./version.json";

/** The library version. */
export const VERSION = version;

export type { Json, JSONSchema } from "./types";

export { defineAgent, type AgentDescriptor } from "./descriptors/agent";
export {
  defineTool,
  type ToolDescriptor,
  type ToolResult,
  type ToolContext,
} from "./descriptors/tool";
export {
  defineModelPolicy,
  defineModelSets,
  modelSetNameSchema,
  modelSetSchema,
  modelSetsSchema,
  resolveModel,
  resolveModels,
  type ModelPolicy,
  type ModelSet,
  type ModelSets,
  type TierModels,
  type ModelRef,
  type ModelTier,
  type ConcreteModel,
} from "./descriptors/model";
export type { PermissionRule } from "./descriptors/permission";

export {
  defineConfig,
  type FoundryConfig,
  type RuntimeOptions,
  type IsolatedRuntimeOptions,
  type IsolatedWorkspaceOptions,
  type HostCaptureOptions,
  type AgentsConfig,
  type BrokerMode,
  type BrokerRuntimeOptions,
  type ResolvedPricingOptions,
  type UnknownCostPolicy,
} from "./config/config";

export {
  PLUGIN_API_VERSION,
  type BrokeredTool,
  type BrokeredToolContext,
  type BrokeredToolSidecarContext,
  type BrokeredToolSidecarHandler,
  type CredentialSource,
  type EventSink,
  type ExecutorEvent,
  type ExecutorStep,
  type FoundryPlugin,
  type ModelCapabilities,
  type ModelMetadata,
  type ModelPricing,
  type ModelVariant,
  type ProviderAuth,
  type ProviderRoute,
  type SidecarBrokeredTool,
  type SinkEvent,
  type SinkScope,
} from "./plugins/contract";
export { definePlugin } from "./plugins/definePlugin";

export { loadAgents } from "./loader/loadAgents";
export {
  DEFAULT_FOUNDRY_CONFIG_FILES,
  loadFoundryConfig,
  type LoadFoundryConfigOptions,
} from "./loader/loadConfig";

export { createFoundry, type Foundry } from "./runtime/foundry";
export {
  DEFAULT_ISOLATED_IMAGE,
  LOCAL_ISOLATED_IMAGE,
} from "./runtime/isolated/config";
export {
  CLEANUP_COMMAND_TIMEOUT_MS,
  removeIsolatedResources,
  type RemoveIsolatedResourcesOptions,
  type RemovedIsolatedResources,
} from "./runtime/isolated/cleanup";
export {
  DEFAULT_GATE_TIMEOUT_MS,
  GATE_OUTPUT_LIMIT_BYTES,
  MAX_GATE_TIMEOUT_MS,
  type CommandInput,
  type CommandResult,
} from "./runtime/command";
export {
  FoundryError,
  isFoundryError,
  type FoundryErrorCode,
  type FoundryErrorKind,
  type FoundryErrorOptions,
} from "./runtime/errors";
export {
  DEFAULT_OUTPUT_REPAIRS,
  MAX_OUTPUT_REPAIRS,
  outputRepairCount,
  parseStructuredOutput,
  repairPrompt,
  validateStructuredOutput,
  type StructuredOutputSpec,
  type StructuredParseResult,
} from "./runtime/structured";
export {
  validateRunSystem,
  type RunSystemInstruction,
} from "./runtime/system";
export {
  DEFAULT_RETRY,
  classifyRunError,
  resolveRetryConfig,
  retryDelayMs,
  type RetryConfig,
} from "./runtime/resilience";
export type {
  CostSource,
  FoundryEvent,
  RawEvent,
  RunInput,
  RunResult,
  RunStatus,
  RunUsage,
  Attachment,
} from "./runtime/events";
export {
  KNOWN_TOOLS,
  intersectCapabilities,
  validateCapabilities,
  type CapabilitySet,
  type ValidateCapabilitiesOptions,
} from "./runtime/capabilities";
export {
  DEFAULT_WRAP_UP_PROMPT,
  approachingDimension,
  composeBudgets,
  divideBudget,
  exceededDimension,
  isBudgetExhausted,
  remainingBudget,
  validateBudget,
  type Budget,
  type BudgetDimension,
  type BudgetWrapUp,
} from "./runtime/budget";
export {
  AttemptUsageTracker,
  addRunUsage,
  createAttemptUsageTracker,
  emptyRunUsage,
  sessionUsageFromInfo,
  addSessionUsage,
  usageToJson,
  type SessionUsage,
  type SessionUsageEntry,
} from "./runtime/usage";
export {
  validateRepoCapture,
  isRepoState,
  type RepoCapture,
  type RepoState,
} from "./runtime/repoState";

export {
  defineWorkflow,
  type WorkflowDescriptor,
  type WorkflowPolicy,
  type WorkflowNode,
  type ForEachDescriptor,
  type ForEachItemResult,
  type ForEachStep,
  type StepDescriptor,
  type CommandDescriptor,
  type ToolStepDescriptor,
  type VerifyDescriptor,
  type LoopStep,
  type LoopDescriptor,
  type ParallelDescriptor,
  type ParallelStep,
  type WorkflowContext,
  type StepPromptContext,
} from "./orchestration/workflow";
export { runWorkflow, streamWorkflow } from "./orchestration/run";
export { WorkflowError } from "./orchestration/errors";
export type {
  WorkflowInput,
  WorkflowResult,
  WorkflowEvent,
  WorkflowNodeFailure,
  WorkflowNodeType,
} from "./orchestration/events";
export type { ArtifactSpec } from "./orchestration/artifacts";
export {
  FindingVerdict,
  type FindingsInput,
  type FindingsResolver,
  type VerifyResult,
  type VerifyPromptContext,
} from "./orchestration/verify";

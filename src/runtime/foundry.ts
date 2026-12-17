import type { FoundryConfig } from "../config/config";
import type { AgentDescriptor } from "../descriptors/agent";
import type { Json } from "../types";
import { modelRefSchema, resolveModels, type ConcreteModel } from "../descriptors/model";
import { buildBridgePlan, validateToolReferences } from "../bridge/plan";
import { createBridgePlugin } from "../bridge/plugin";
import { createSinkDispatcher } from "../plugins/dispatcher";
import type { ExecutorEvent, SinkEvent } from "../plugins/contract";
import { resolvePlugins } from "../plugins/resolve";
import {
  BROKERED_TOOL_LOOKUP,
  BROKERED_TOOL_NAMES,
  BROKER_TOOL_INVOKER,
  SINK_DISPATCH,
  readSinkContext,
  type BrokerToolInvoker,
} from "../plugins/sinkContext";
import { loadAgents } from "../loader/loadAgents";
import { validateCapabilities, type CapabilitySet } from "./capabilities";
import { FoundryError, fromZodError, normalizeError } from "./errors";
import {
  createEventTranslator,
  type FoundryEvent,
  type RawEvent,
  type RunInput,
  type RunResult,
  type RunUsage,
} from "./events";
import {
  approachingDimension,
  DEFAULT_WRAP_UP_PROMPT,
  exceededDimension,
  isBudgetExhausted,
  validateBudget,
  type Budget,
  type BudgetDimension,
  type BudgetWrapUp,
} from "./budget";
import {
  addRunUsage,
  addSessionUsage,
  createAttemptUsageTracker,
  emptyRunUsage,
  usageToJson,
  type AttemptUsageTracker,
  type SessionUsage,
} from "./usage";
import { classifyRunError, resolveRetryConfig, retryDelayMs } from "./resilience";
import {
  outputRepairCount,
  parseStructuredOutput,
  repairPrompt,
  validateStructuredOutput,
  type StructuredOutputSpec,
} from "./structured";
import {
  systemPrompt,
  validateRunSystem,
  type RunSystemInstruction,
} from "./system";
import { adaptClientToHost, createClient, createHost, type Host } from "./runtime";
import {
  createBrokerSessionRegistry,
  type BrokerSessionRegistry,
} from "./isolated/broker";
import {
  createBrokerRuntime,
  type BrokerRuntime,
  type BrokerRuntimeOptions,
} from "./isolated/brokerRuntime";
import { resolveIsolatedConfig, type ResolvedIsolatedConfig } from "./isolated/config";
import {
  declaredFreeModels,
  declaredPriceModels,
  generateOpenCodeConfig,
} from "./isolated/configFile";
import { mapCapabilitySet } from "./isolated/capabilities";
import {
  createContainerRunner,
  createExecutor,
  type ContainerSetOptions,
} from "./isolated/container";
import {
  createControlClient,
  type ControlClient,
  type ControlClientOptions,
} from "./isolated/controlClient";
import type { Executor } from "./isolated/executor";
import { createUnixFetch } from "./isolated/fetch";
import { buildManifest, type AgentManifest } from "./isolated/manifest";
import { reapOrphans } from "./isolated/reaper";
import { mapWorkspacePath } from "./isolated/workspace";
import { newID } from "./ids";
import { validateRepoCapture, type RepoCapture, type RepoState } from "./repoState";
import {
  captureRepoStateInSandbox,
  resolveHostCaptureConfig,
  type ResolvedHostCaptureConfig,
} from "./hostCapture";
import {
  DEFAULT_GATE_TIMEOUT_MS,
  resolveCommandCwd,
  runHostCommand,
  validateCommandInput,
  type CommandInput,
  type CommandResult,
} from "./command";

const HINT_DEADLINE_MS = 250;
const FINAL_DEADLINE_MS = 5000;

type DeadlineStage = "hint" | "final";

type StreamOutcome =
  | { kind: "wait" }
  | { kind: "abort" }
  | { kind: "deadline"; stage: DeadlineStage }
  | { kind: "budget" }
  | { kind: "wrapUp" }
  | { kind: "event"; result: IteratorResult<RawEvent> }
  | { kind: "readError"; error: unknown };

/** The runtime handle: run/stream agents over the configured catalog and model policy. */
export interface Foundry {
  readonly agents: ReadonlyMap<string, AgentDescriptor>;
  /** The configured runtime mode. */
  readonly mode: "embedded" | "client" | "isolated";
  /**
   * The isolated executor instance ID after the first isolated start; undefined
   * in embedded/client mode and before the isolated runtime starts.
   */
  readonly instanceID: string | undefined;
  run(agent: AgentDescriptor | string, input: RunInput): Promise<RunResult>;
  stream(agent: AgentDescriptor | string, input: RunInput): AsyncIterable<FoundryEvent>;
  /** Runs a command in the runtime's trust domain. */
  runCommand(input: CommandInput): Promise<CommandResult>;
  /**
   * Subscribes to isolated executor boot-step events. Returns an unsubscribe
   * function. Listeners are live-only: events emitted before the subscription
   * are not replayed, listener errors are swallowed, and no event is delivered
   * after `close()`.
   */
  subscribeExecutor(listener: (event: ExecutorEvent) => void): () => void;
  close(): Promise<void>;
}

interface FoundryInternals {
  __host?: Host;
  __createExecutor?: (
    resolved: ResolvedIsolatedConfig,
    manifest: AgentManifest,
    configContent: string,
    options?: ContainerSetOptions,
  ) => Executor;
  __reapOrphans?: (resolved: ResolvedIsolatedConfig) => void | Promise<void>;
  __unixFetch?: typeof createUnixFetch;
  __createControlClient?: (options: ControlClientOptions) => ControlClient;
  __createBrokerRuntime?: (options: BrokerRuntimeOptions) => BrokerRuntime;
  __captureRepoState?: typeof captureRepoStateInSandbox;
  __onIsolatedStart?: (info: {
    resolved: ResolvedIsolatedConfig;
    controlSocketPath: string;
    controlToken: string;
  }) => void | Promise<void>;
}

const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const REAP_COMMAND_TIMEOUT_MS = 3_000;

interface BootedExecutor {
  executor: Executor;
  started: Awaited<ReturnType<Executor["start"]>>;
}

interface AttemptState {
  status: "completed" | "aborted" | "failed" | "wrapUp";
  progress: boolean;
  output: string;
  error?: FoundryError;
  repo?: RepoState;
  value?: unknown;
}

type PrepareResult =
  | { ok: true; sessionID: string; created: boolean }
  | { ok: false; error: FoundryError; createdSessionID?: string };

interface RunBudgetState {
  limit: Budget;
  prior: RunUsage;
  attempts: number;
  tripped: boolean;
  tripUsage?: RunUsage;
  wrapUp?: BudgetWrapUp;
  wrapUpSent: boolean;
  wrapUpDimension?: BudgetDimension;
  interrupt(): void;
}

function zeroSessionUsage(): SessionUsage {
  return {
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  };
}

async function descendantSessionUsage(
  runtime: Host,
  sessionID: string,
): Promise<SessionUsage | undefined> {
  if (!runtime.sessions.list) return undefined;
  let total: SessionUsage | undefined;
  const seen = new Set([sessionID]);
  const queue = [sessionID];
  while (queue.length > 0) {
    const parentID = queue.shift()!;
    let children;
    try {
      children = await runtime.sessions.list({ parentID });
    } catch {
      continue;
    }
    for (const child of children) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (child.usage !== undefined) total = addSessionUsage(total, child.usage);
      queue.push(child.id);
    }
  }
  return total;
}

async function familySessionUsage(
  runtime: Host,
  sessionID: string,
): Promise<SessionUsage | undefined> {
  if (runtime.sessions.get === undefined) return undefined;
  let total: SessionUsage | undefined;
  try {
    total = await runtime.sessions.get({ sessionID });
  } catch {
    return undefined;
  }
  const descendants = await descendantSessionUsage(runtime, sessionID);
  if (descendants !== undefined) total = addSessionUsage(total, descendants);
  return total;
}

async function attemptBaseline(
  runtime: Host,
  sessionID: string,
  created: boolean,
): Promise<SessionUsage | undefined> {
  if (runtime.sessions.get) {
    try {
      const usage = await runtime.sessions.get({ sessionID });
      if (usage !== undefined || !created) return usage;
    } catch {
      return created ? zeroSessionUsage() : undefined;
    }
  }
  return created ? zeroSessionUsage() : undefined;
}

async function finalSessionUsage(
  runtime: Host,
  sessionID: string,
): Promise<SessionUsage | undefined> {
  return familySessionUsage(runtime, sessionID);
}

function subtractSessionUsage(total: SessionUsage, baseline: SessionUsage): SessionUsage {
  return {
    cost: Math.max(0, total.cost - baseline.cost),
    tokens: {
      input: Math.max(0, total.tokens.input - baseline.tokens.input),
      output: Math.max(0, total.tokens.output - baseline.tokens.output),
      reasoning: Math.max(0, total.tokens.reasoning - baseline.tokens.reasoning),
      cache: {
        read: Math.max(0, total.tokens.cache.read - baseline.tokens.cache.read),
        write: Math.max(0, total.tokens.cache.write - baseline.tokens.cache.write),
      },
    },
  };
}

function budgetError(budget: Budget, used: RunUsage, output: string): FoundryError {
  const dimension = exceededDimension(budget, used);
  return new FoundryError({
    code: "BUDGET_EXCEEDED",
    kind: "environment",
    retryable: false,
    message:
      dimension === undefined
        ? "Run budget exceeded"
        : `Run exceeded its ${dimension} budget`,
    details: {
      dimension: dimension ?? "unknown",
      limit: dimension === undefined ? 0 : (budget[dimension] ?? 0),
      usage: usageToJson(used),
      output: output.slice(-65536),
    },
  });
}

function mergeableDetails(value: Json | undefined): { [key: string]: Json } {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { details: value };
  }
  return value;
}

function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

function commandAbortError(): DOMException {
  return new DOMException("The command was aborted", "AbortError");
}

interface RunDeadline {
  signal: AbortSignal;
  promise: Promise<void>;
  expired(): boolean;
  clear(): void;
}

function createRunDeadline(limitMs: number, startedAt: number): RunDeadline {
  const controller = new AbortController();
  const remaining = Math.max(0, limitMs - (Date.now() - startedAt));
  const timer = setTimeout(() => controller.abort(), remaining);
  const promise = new Promise<void>((resolve) => {
    if (controller.signal.aborted) {
      resolve();
      return;
    }
    controller.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  return {
    signal: controller.signal,
    promise,
    expired: () => controller.signal.aborted,
    clear: () => clearTimeout(timer),
  };
}

function interruptSession(runtime: Host, sessionID: string): void {
  if (!runtime.sessions.interrupt) return;
  try {
    void runtime.sessions.interrupt({ sessionID }).catch(() => {});
  } catch {
    return;
  }
}

const RUN_DEADLINE = Symbol("run-deadline");
const RUN_ABORTED = Symbol("run-aborted");

async function raceRunDeadline<T>(
  work: Promise<T>,
  deadline: RunDeadline | undefined,
): Promise<T | typeof RUN_DEADLINE> {
  if (deadline === undefined) return work;
  void work.catch(() => {});
  return Promise.race<T | typeof RUN_DEADLINE>([
    work,
    deadline.promise.then((): typeof RUN_DEADLINE => RUN_DEADLINE),
  ]);
}

async function raceRunStop<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  deadline: RunDeadline | undefined,
): Promise<T | typeof RUN_DEADLINE | typeof RUN_ABORTED> {
  const combined = combineAbortSignals(signal, deadline?.signal);
  if (combined === undefined) return work;
  const stop = (): typeof RUN_ABORTED | typeof RUN_DEADLINE =>
    signal?.aborted ? RUN_ABORTED : RUN_DEADLINE;
  if (combined.aborted) return stop();
  void work.catch(() => {});
  let listener: (() => void) | undefined;
  const stopped = new Promise<typeof RUN_ABORTED | typeof RUN_DEADLINE>((resolve) => {
    listener = () => resolve(stop());
    combined.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    if (listener !== undefined) combined.removeEventListener("abort", listener);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function hasCapabilities(
  capabilities: CapabilitySet | undefined,
): capabilities is CapabilitySet {
  return (
    capabilities !== undefined &&
    (capabilities.tools !== undefined ||
      capabilities.paths !== undefined ||
      capabilities.allowShell !== undefined)
  );
}

function capabilityControlFailure(error: unknown): FoundryError {
  return new FoundryError({
    code: "RUN_FAILED",
    message: error instanceof Error ? error.message : String(error),
    kind: "environment",
    cause: error,
  });
}

function repoCaptureFailure(error: unknown): FoundryError {
  return new FoundryError({
    code: "REPO_STATE_FAILED",
    message: error instanceof Error ? error.message : String(error),
    kind: "environment",
    retryable: false,
    cause: error,
  });
}

function withAttemptDetails(
  error: FoundryError,
  attempts: number,
  models: ConcreteModel[],
): FoundryError {
  return new FoundryError({
    code: error.code,
    message: error.message,
    kind: error.kind,
    retryable: error.retryable,
    details: {
      ...mergeableDetails(error.details),
      attempts,
      models: models.map((model) => ({
        providerID: model.providerID,
        modelID: model.modelID,
      })),
    },
    cause: error.cause,
  });
}

/** Boots a `Foundry` from a config (host is started lazily on first run). */
export async function createFoundry(
  config: FoundryConfig,
  internals: FoundryInternals = {},
): Promise<Foundry> {
  const retry = resolveRetryConfig(config.retry);
  const mode = config.runtime?.mode ?? "embedded";
  if (
    mode !== "isolated" &&
    config.runtime !== undefined &&
    Object.hasOwn(config.runtime, "broker")
  ) {
    throw new FoundryError({
      code: "INVALID_DESCRIPTOR",
      message: `"runtime.broker" is supported in isolated mode only, not ${mode} mode`,
    });
  }
  const hostCapture: ResolvedHostCaptureConfig | undefined =
    mode === "isolated"
      ? undefined
      : resolveHostCaptureConfig(
          config.runtime !== undefined && config.runtime.mode !== "isolated"
            ? config.runtime.captureSandbox
            : undefined,
        );

  const agents = Array.isArray(config.agents)
    ? config.agents
    : typeof config.agents === "string"
      ? await loadAgents(config.agents)
      : [];

  const catalog = new Map(agents.map((agent) => [agent.id, agent]));
  const plan = buildBridgePlan(config, agents);
  validateToolReferences(plan);

  const resolvedPlugins = resolvePlugins(config.plugins, {
    mode,
    customToolNames: plan.tools.map((tool) => tool.name),
  });
  const sinkDispatcher = createSinkDispatcher(resolvedPlugins.sinks);
  const brokeredToolNames = resolvedPlugins.brokeredToolNames;
  const brokerSessions: BrokerSessionRegistry = createBrokerSessionRegistry();
  let closed = false;
  let isolatedStarted = false;
  const executorListeners = new Set<(event: ExecutorEvent) => void>();
  const emitExecutorEvent = (event: ExecutorEvent): void => {
    if (closed) return;
    sinkDispatcher.emit({ scope: "executor", event });
    for (const listener of [...executorListeners]) {
      try {
        listener(event);
      } catch {}
    }
  };

  let isolated: ResolvedIsolatedConfig | undefined;
  let isolatedDeps:
    | {
        resolved: ResolvedIsolatedConfig;
        manifest: AgentManifest;
        configContent: string;
      }
    | undefined;
  if (config.runtime?.mode === "isolated") {
    isolated = resolveIsolatedConfig(
      config.runtime,
      plan.policy,
      agents,
      plan.tools,
      resolvedPlugins.providerRoutes,
      resolvedPlugins.brokeredTools,
      plan.modelSets,
    );
    if (internals.__host === undefined) {
      const manifest = buildManifest(
        plan.policy,
        agents,
        resolvedPlugins.brokeredTools,
        plan.modelSets,
        isolated?.extraPlugins?.flatMap((plugin) => plugin.tools) ?? [],
      );
      isolatedDeps = {
        resolved: isolated,
        manifest,
        configContent: generateOpenCodeConfig(isolated, manifest),
      };
    }
  }

  const declaredFree = isolated === undefined ? undefined : declaredFreeModels(isolated);
  const runBrokerEgress = new Map<string, number>();
  let brokerRuntime: BrokerRuntime | undefined;
  if (
    isolated !== undefined &&
    isolated.broker.mode === "sidecar" &&
    resolvedPlugins.brokeredTools.length > 0
  ) {
    const factory = internals.__createBrokerRuntime ?? createBrokerRuntime;
    brokerRuntime = factory({
      resolved: isolated,
      tools: resolvedPlugins.brokeredTools,
      sessions: brokerSessions,
      onEgressBytes: (runID, bytes) => {
        if (!Number.isFinite(bytes) || bytes <= 0) return;
        runBrokerEgress.set(runID, (runBrokerEgress.get(runID) ?? 0) + bytes);
      },
    });
  }
  const invokeSidecarTool: BrokerToolInvoker | undefined =
    brokerRuntime === undefined
      ? undefined
      : async (request) => {
          if (closed) {
            throw new FoundryError({
              code: "RUN_FAILED",
              message: "Foundry is closed",
            });
          }
          if (isolated !== undefined) await ensureReapedOrphans(isolated);
          isolatedStarted = true;
          const outcome = await brokerRuntime.invokeSidecarTool({
            tool: request.tool,
            input: request.input,
            runID: request.context.runID,
            sessionID: request.context.sessionID,
            agentID: request.context.agentID,
            callID: request.context.callID,
            timeoutMs: request.timeoutMs,
            signal: request.context.signal,
            progress: request.context.progress,
            onEgressBytes: request.onEgressBytes,
          });
          return outcome.result;
        };

  const configuredModels = new Set<string>();
  const addConfiguredModel = (model: ConcreteModel): void => {
    configuredModels.add(`${model.providerID}/${model.modelID}`);
  };
  for (const tier of Object.values(plan.policy.tiers)) {
    for (const model of Array.isArray(tier) ? tier : [tier]) addConfiguredModel(model);
  }
  for (const set of Object.values(plan.modelSets)) {
    for (const model of set) addConfiguredModel(model);
  }
  for (const agent of agents) {
    if (agent.model !== undefined) {
      for (const model of resolveModels(agent.model, plan.policy, plan.modelSets)) {
        addConfiguredModel(model);
      }
    }
  }

  const validatedDirectories = new Set<string>();
  let host: Host | undefined = internals.__host;
  let hostPromise: Promise<Host> | undefined;
  let executorState: BootedExecutor | undefined;
  let executorPromise: Promise<BootedExecutor> | undefined;
  let executorGeneration = 0;
  let controlClient: ControlClient | undefined;
  let reapedOrphans = false;

  function isolatedClosed(): FoundryError {
    return new FoundryError({
      code: "RUNTIME_BOOT_FAILED",
      message: "Isolated runtime is closed",
    });
  }

  function createIsolatedExecutor(): Executor {
    if (!isolatedDeps) throw isolatedClosed();
    const { resolved, manifest, configContent } = isolatedDeps;
    const options: ContainerSetOptions = {
      onEvent: emitExecutorEvent,
      brokeredTools: resolvedPlugins.brokeredTools,
      brokerSessions,
      ...(brokerRuntime === undefined ? {} : { brokerRuntime }),
    };
    return internals.__createExecutor
      ? internals.__createExecutor(resolved, manifest, configContent, options)
      : createExecutor(resolved, manifest, configContent, options);
  }

  async function closeExecutor(): Promise<void> {
    const current = executorState;
    executorState = undefined;
    executorPromise = undefined;
    if (current === undefined) return;
    try {
      await current.executor.close();
    } catch {}
  }

  async function resetExecutor(): Promise<void> {
    executorGeneration += 1;
    host = undefined;
    hostPromise = undefined;
    controlClient = undefined;
    await closeExecutor();
  }

  async function ensureReapedOrphans(resolved: ResolvedIsolatedConfig): Promise<void> {
    if (reapedOrphans) return;
    reapedOrphans = true;
    const reapStarted = Date.now();
    emitExecutorEvent({
      type: "executor.step.started",
      executorID: resolved.instanceID,
      step: "reap",
    });
    try {
      const reap =
        internals.__reapOrphans ??
        ((config: ResolvedIsolatedConfig) =>
          reapOrphans(
            createContainerRunner(config.command, REAP_COMMAND_TIMEOUT_MS),
            process.pid,
            ORPHAN_AGE_MS,
            {
              commandTimeoutMs: REAP_COMMAND_TIMEOUT_MS,
              workspace: config.workspace,
            },
          ));
      await reap(resolved);
      emitExecutorEvent({
        type: "executor.step.completed",
        executorID: resolved.instanceID,
        step: "reap",
        durationMs: Date.now() - reapStarted,
      });
    } catch (error) {
      emitExecutorEvent({
        type: "executor.step.failed",
        executorID: resolved.instanceID,
        step: "reap",
        durationMs: Date.now() - reapStarted,
        error: normalizeError(
          error,
          "RUNTIME_BOOT_FAILED",
          "Failed to reap orphaned isolated resources",
        ),
      });
    }
  }

  function ensureExecutor(): Promise<BootedExecutor> {
    if (executorState !== undefined) return Promise.resolve(executorState);
    if (executorPromise === undefined) {
      const generation = executorGeneration;
      const starting = (async (): Promise<BootedExecutor> => {
        let created: Executor | undefined;
        try {
          if (closed) throw isolatedClosed();
          const resolved = isolatedDeps?.resolved;
          if (resolved !== undefined) await ensureReapedOrphans(resolved);
          if (closed || generation !== executorGeneration) throw isolatedClosed();
          created = createIsolatedExecutor();
          const started = await created.start();
          isolatedStarted = true;
          if (closed || generation !== executorGeneration) throw isolatedClosed();
          const booted = { executor: created, started };
          executorState = booted;
          return booted;
        } catch (error) {
          if (created !== undefined) {
            try {
              await created.close();
            } catch {}
          }
          if (
            error instanceof FoundryError &&
            (error.code === "RUNTIME_BOOT_FAILED" || error.code === "MODEL_UNAVAILABLE")
          ) {
            throw error;
          }
          throw new FoundryError({
            code: "RUNTIME_BOOT_FAILED",
            message:
              error instanceof Error ? error.message : "Failed to start the isolated executor",
            cause: error,
          });
        }
      })();
      executorPromise = starting;
      void starting.catch(() => {
        if (executorPromise === starting) executorPromise = undefined;
      });
    }
    return executorPromise;
  }

  async function startIsolatedHost(): Promise<Host> {
    if (!isolatedDeps) throw isolatedClosed();
    const { resolved } = isolatedDeps;
    const generation = executorGeneration;
    try {
      const booted = await ensureExecutor();
      if (closed || generation !== executorGeneration) throw isolatedClosed();
      if (internals.__onIsolatedStart) {
        await internals.__onIsolatedStart({
          resolved,
          controlSocketPath: booted.started.controlSocketPath,
          controlToken: booted.started.controlToken,
        });
      }
      if (closed || generation !== executorGeneration) throw isolatedClosed();
      const createFetch = internals.__unixFetch ?? createUnixFetch;
      const client = await createClient({
        baseURL: booted.started.baseURL,
        headers: booted.started.headers,
        fetch: createFetch({
          socketPath: booted.started.socketPath,
          password: booted.started.serverPassword,
        }),
      }).catch((error: unknown) => {
        throw normalizeError(error, "RUNTIME_BOOT_FAILED", "Failed to start OpenCode runtime");
      });
      if (closed || generation !== executorGeneration) throw isolatedClosed();
      await booted.started.waitReady(client);
      if (closed || generation !== executorGeneration) throw isolatedClosed();
      const createCapabilityClient = internals.__createControlClient ?? createControlClient;
      controlClient = createCapabilityClient({
        controlSocketPath: booted.started.controlSocketPath,
        controlToken: booted.started.controlToken,
      });
      const adapted = adaptClientToHost(client);
      if (closed || generation !== executorGeneration) throw isolatedClosed();
      host = adapted;
      return adapted;
    } catch (error) {
      if (generation === executorGeneration && !closed) {
        await resetExecutor();
      }
      throw error;
    }
  }

  function ensureIsolatedDeps(): { resolved: ResolvedIsolatedConfig; manifest: AgentManifest } {
    const resolved = isolated;
    if (resolved === undefined) throw isolatedClosed();
    if (isolatedDeps === undefined) {
      const manifest = buildManifest(
        plan.policy,
        agents,
        resolvedPlugins.brokeredTools,
        plan.modelSets,
        resolved.extraPlugins?.flatMap((plugin) => plugin.tools) ?? [],
      );
      isolatedDeps = {
        resolved,
        manifest,
        configContent: generateOpenCodeConfig(resolved, manifest),
      };
    }
    return { resolved, manifest: isolatedDeps.manifest };
  }

  async function ensureHost(): Promise<Host> {
    if (host) return host;
    if (isolatedDeps) {
      if (hostPromise === undefined) {
        const starting = startIsolatedHost();
        hostPromise = starting;
        void starting.catch(() => {
          if (hostPromise === starting) hostPromise = undefined;
        });
      }
      return hostPromise;
    }
    host = await createHost(config.runtime, createBridgePlugin(plan));
    return host;
  }

  async function validateModels(
    runtime: Host,
    input: RunInput,
    directory: string,
  ): Promise<void> {
    if (config.validateModels === false) return;
    if (input.sessionID) return;
    if (!runtime.models) return;
    if (validatedDirectories.has(directory)) return;

    let available: Array<{ providerID: string; modelID: string }>;
    try {
      available = await runtime.models.list({
        location: { directory },
        signal: input.signal,
      });
    } catch {
      return;
    }
    if (available.length === 0) return;

    const listed = new Set(available.map((model) => `${model.providerID}/${model.modelID}`));
    const missing = [...configuredModels].filter((model) => !listed.has(model));
    if (missing.length > 0) {
      throw new FoundryError({
        code: "MODEL_UNAVAILABLE",
        kind: "environment",
        message: `Unknown model(s): ${missing.join(", ")}`,
        details: { missing },
      });
    }

    validatedDirectories.add(directory);
  }

  function resolveDescriptor(ref: AgentDescriptor | string): AgentDescriptor {
    if (typeof ref !== "string") return ref;
    const descriptor = catalog.get(ref);
    if (!descriptor) {
      throw new FoundryError({
        code: "UNKNOWN_AGENT",
        message: `Unknown agent "${ref}"`,
      });
    }
    return descriptor;
  }

  async function prepare(
    runtime: Host,
    descriptor: AgentDescriptor,
    model: ConcreteModel,
    input: RunInput,
    directory: string,
  ): Promise<PrepareResult> {
    let createdSessionID: string | undefined;
    try {
      let sessionID: string;
      if (input.sessionID) {
        sessionID = input.sessionID;
      } else {
        sessionID = (await runtime.sessions.create({ location: { directory } })).id;
        createdSessionID = sessionID;
      }
      await runtime.sessions.switchAgent({ sessionID, agent: descriptor.id });
      await runtime.sessions.switchModel({
        sessionID,
        model: {
          providerID: model.providerID,
          id: model.modelID,
          ...(model.variant === undefined ? {} : { variant: model.variant }),
        },
      });
      return { ok: true, sessionID, created: createdSessionID !== undefined };
    } catch (error) {
      return {
        ok: false,
        error: classifyRunError(error),
        createdSessionID,
      };
    }
  }

  async function removeSession(
    runtime: Host,
    sessionID: string | undefined,
    deadline?: RunDeadline,
  ): Promise<void> {
    if (sessionID === undefined || !runtime.sessions.remove) return;
    const removal = (async () => {
      try {
        await runtime.sessions.remove!({ sessionID });
      } catch {}
    })();
    if (deadline === undefined) return removal;
    await raceRunDeadline(removal, deadline);
  }

  async function* runAttempt(
    runtime: Host,
    sessionID: string,
    input: RunInput,
    state: AttemptState,
    tracker: AttemptUsageTracker,
    runStartedAt: number,
    runDeadline: RunDeadline | undefined,
    unpricedModels: Map<string, { providerID: string; modelID: string }>,
    budgetState?: RunBudgetState,
    promptText: string = input.prompt,
  ): AsyncGenerator<FoundryEvent> {
    const deltas: string[] = [];
    let failure: FoundryError | undefined;
    let aborted = false;
    let wrapUpRequested = false;

    const controller = new AbortController();
    const relayAbort = () => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener("abort", relayAbort, { once: true });
    }

    let pendingRead: Promise<IteratorResult<RawEvent>> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let deadline: Promise<StreamOutcome> | undefined;
    let deadlineStage: DeadlineStage | undefined;
    let wrapUpTimer: ReturnType<typeof setTimeout> | undefined;
    let wrapUpDeadline: Promise<StreamOutcome> | undefined;
    let detachAbort: (() => void) | undefined;

    const clearDeadline = () => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      deadline = undefined;
      deadlineStage = undefined;
    };

    const clearWrapUpDeadline = () => {
      if (wrapUpTimer !== undefined) {
        clearTimeout(wrapUpTimer);
        wrapUpTimer = undefined;
      }
      wrapUpDeadline = undefined;
    };

    const installDeadline = (ms: number, stage: DeadlineStage) => {
      clearDeadline();
      deadlineStage = stage;
      deadline = new Promise<StreamOutcome>((resolve) => {
        deadlineTimer = setTimeout(() => resolve({ kind: "deadline", stage }), ms);
      });
    };

    const currentBudgetUsage = (): RunUsage =>
      addRunUsage(budgetState?.prior ?? emptyRunUsage(), tracker.snapshot());

    const durationBudgetUsage = (): RunUsage => {
      const usage = currentBudgetUsage();
      usage.durationMs = Date.now() - runStartedAt;
      return usage;
    };

    const durationTripUsage = (): RunUsage => {
      const usage = durationBudgetUsage();
      if (budgetState?.limit.maxDurationMs !== undefined) {
        usage.durationMs = Math.max(
          usage.durationMs ?? 0,
          budgetState.limit.maxDurationMs,
        );
      }
      return usage;
    };

    const tripBudget = (usage: RunUsage) => {
      if (budgetState === undefined || budgetState.tripped) return;
      budgetState.tripped = true;
      usage.attempts = budgetState.attempts;
      budgetState.tripUsage = usage;
      clearWrapUpDeadline();
      budgetState.interrupt();
    };

    const triggerWrapUp = (dimension: BudgetDimension): boolean => {
      if (
        budgetState?.wrapUp === undefined ||
        budgetState.wrapUpSent ||
        budgetState.tripped
      ) {
        return false;
      }
      budgetState.wrapUpSent = true;
      budgetState.wrapUpDimension = dimension;
      clearWrapUpDeadline();
      budgetState.interrupt();
      return true;
    };

    const checkBudget = (terminal: boolean): "hard" | "soft" | false => {
      if (budgetState === undefined || budgetState.tripped) return false;
      const usage = currentBudgetUsage();
      if (isBudgetExhausted(budgetState.limit, usage)) {
        tripBudget(usage);
        return "hard";
      }
      if (terminal || budgetState.wrapUp === undefined || budgetState.wrapUpSent) {
        return false;
      }
      const dimension = approachingDimension(
        budgetState.limit,
        usage,
        budgetState.wrapUp.at,
      );
      if (dimension === undefined) return false;
      return triggerWrapUp(dimension) ? "soft" : false;
    };

    const budgetDeadline = runDeadline?.promise.then(
      (): StreamOutcome => ({ kind: "budget" }),
    );

    const callerSignal = input.signal;
    const abortResolved = callerSignal
      ? new Promise<StreamOutcome>((resolve) => {
          if (callerSignal.aborted) {
            resolve({ kind: "abort" });
            return;
          }
          const onAbort = () => resolve({ kind: "abort" });
          callerSignal.addEventListener("abort", onAbort, { once: true });
          detachAbort = () => callerSignal.removeEventListener("abort", onAbort);
        })
      : undefined;

    try {
      const iterator = runtime.events.subscribe({ signal: controller.signal })[Symbol.asyncIterator]();
      const translate = createEventTranslator();

      const startRead = (): Promise<StreamOutcome> => {
        const read = iterator.next();
        pendingRead = read;
        return read.then(
          (result): StreamOutcome => ({ kind: "event", result }),
          (error): StreamOutcome => ({ kind: "readError", error }),
        );
      };

      let pending = startRead();

      if (
        budgetState?.wrapUp !== undefined &&
        !budgetState.wrapUpSent &&
        !budgetState.tripped &&
        budgetState.limit.maxDurationMs !== undefined
      ) {
        const softAt =
          runStartedAt +
          Math.floor(budgetState.limit.maxDurationMs * budgetState.wrapUp.at);
        const delay = Math.max(0, softAt - Date.now());
        wrapUpDeadline = new Promise<StreamOutcome>((resolve) => {
          wrapUpTimer = setTimeout(() => resolve({ kind: "wrapUp" }), delay);
        });
      }

      const promptOutcome = await raceRunDeadline(
        runtime.sessions.prompt({
          sessionID,
          text: promptText,
          files: promptText === input.prompt ? input.files : undefined,
        }),
        runDeadline,
      );
      const promptExpired = promptOutcome === RUN_DEADLINE;
      if (promptExpired) tripBudget(durationTripUsage());

      let waitResolved: Promise<StreamOutcome> | undefined;
      if (!promptExpired) {
        waitResolved = runtime.sessions.wait({ sessionID }).then(
          (): StreamOutcome => ({ kind: "wait" }),
          (): StreamOutcome => ({ kind: "wait" }),
        );
      }

      let waitSettled = false;
      let executionSeen = false;
      let interrupted = false;
      let lastEventAt: number | undefined;
      let outcome: "completed" | "aborted" | "failed" | undefined;

      const decideEnd = (): "completed" | "aborted" | "failed" => {
        if ((input.signal?.aborted ?? false) || interrupted) return "aborted";
        if (executionSeen) {
          failure = new FoundryError({
            code: "RUN_FAILED",
            message: "runtime ended without a terminal execution event",
          });
          return "failed";
        }
        return "completed";
      };

      for (;;) {
        if (promptExpired) break;

        const racers: Array<Promise<StreamOutcome>> = [pending];
        if (!waitSettled && waitResolved) racers.push(waitResolved);
        if (deadline) racers.push(deadline);
        if (abortResolved) racers.push(abortResolved);
        if (budgetDeadline && !budgetState?.tripped) racers.push(budgetDeadline);
        if (wrapUpDeadline && !budgetState?.wrapUpSent) racers.push(wrapUpDeadline);

        const winner = await Promise.race(racers);

        if (winner.kind === "abort") {
          outcome = "aborted";
          break;
        }

        if (winner.kind === "budget") {
          tripBudget(durationTripUsage());
          break;
        }

        if (winner.kind === "wrapUp") {
          wrapUpRequested = triggerWrapUp("maxDurationMs");
          break;
        }

        if (winner.kind === "wait") {
          waitSettled = true;
          if (!deadline) installDeadline(HINT_DEADLINE_MS, "hint");
          continue;
        }

        if (winner.kind === "deadline") {
          if (winner.stage === "hint") {
            if (executionSeen) {
              installDeadline(FINAL_DEADLINE_MS, "final");
            } else if (lastEventAt !== undefined && Date.now() - lastEventAt < HINT_DEADLINE_MS) {
              outcome = "completed";
              break;
            } else {
              installDeadline(FINAL_DEADLINE_MS, "final");
            }
            continue;
          }
          outcome = decideEnd();
          break;
        }

        if (winner.kind === "readError") throw winner.error;

        if (winner.result.done) {
          outcome = decideEnd();
          break;
        }

        pending = startRead();
        const raw = winner.result.value;
        const eventSession = raw.data?.sessionID;
        if (typeof eventSession === "string" && eventSession !== sessionID) continue;

        lastEventAt = Date.now();
        if (deadlineStage === "final") installDeadline(FINAL_DEADLINE_MS, "final");

        tracker.observe(raw);
        if (raw.type === "session.step.started") {
          const model = raw.data?.model;
          if (typeof model === "object" && model !== null) {
            const providerID = (model as { providerID?: unknown }).providerID;
            const modelID = (model as { id?: unknown }).id;
            if (
              typeof providerID === "string" &&
              providerID.length > 0 &&
              typeof modelID === "string" &&
              modelID.length > 0
            ) {
              unpricedModels.set(`${providerID}/${modelID}`, { providerID, modelID });
            }
          }
        }
        const terminalEvent = raw.type.startsWith("session.execution.");
        const budgetCheck = checkBudget(terminalEvent);
        if (budgetCheck === "hard") break;
        if (budgetCheck === "soft") {
          wrapUpRequested = true;
          break;
        }

        if (terminalEvent) {
          executionSeen = true;
          if (raw.type === "session.execution.succeeded") {
            outcome = "completed";
            break;
          }
          if (raw.type === "session.execution.interrupted") {
            interrupted = true;
            outcome = "aborted";
            break;
          }
          if (raw.type === "session.execution.failed") {
            const error = raw.data?.error;
            failure =
              error === undefined
                ? new FoundryError({ code: "RUN_FAILED", message: "Execution failed" })
                : classifyRunError(error);
            outcome = "failed";
            break;
          }
        }

        for (const event of translate(raw)) {
          if (event.type === "text.delta") {
            deltas.push(event.text);
            state.progress = true;
          } else if (event.type.startsWith("tool.")) {
            state.progress = true;
          }
          yield event;
        }
      }

      aborted = outcome === "aborted";
    } catch (error) {
      aborted = input.signal?.aborted ?? false;
      if (!aborted) failure = classifyRunError(error);
    } finally {
      pendingRead?.catch(() => {});
      controller.abort();
      clearDeadline();
      clearWrapUpDeadline();
      detachAbort?.();
      input.signal?.removeEventListener("abort", relayAbort);
    }

    aborted = aborted || (input.signal?.aborted ?? false);

    state.output = deltas.join("");
    if (budgetState?.tripped) {
      state.status = aborted ? "aborted" : "failed";
    } else if (wrapUpRequested) {
      state.status = "wrapUp";
    } else if (failure) {
      state.status = "failed";
      state.error = failure;
    } else {
      state.status = aborted ? "aborted" : "completed";
    }
  }

  async function* streamInternal(
    ref: AgentDescriptor | string,
    input: RunInput,
    runID: string,
  ): AsyncIterable<FoundryEvent> {
    const descriptor = resolveDescriptor(ref);
    const runStartedAt = Date.now();
    let runUsage = emptyRunUsage();
    let runAttempts = 0;
    let wrapUpUsed = false;
    let repairsUsed = 0;
    const withBrokerEgress = (usage: RunUsage): RunUsage => {
      const bytes = runBrokerEgress.get(runID);
      return bytes !== undefined && bytes > 0 ? { ...usage, brokerEgressBytes: bytes } : usage;
    };
    const terminalUsage = (): RunUsage =>
      withBrokerEgress({
        ...runUsage,
        attempts: runAttempts,
        durationMs: Date.now() - runStartedAt,
        ...(wrapUpUsed ? { wrapUp: true } : {}),
        ...(repairsUsed > 0 ? { repairs: repairsUsed } : {}),
      });
    const runBudgetUsage = (): RunUsage =>
      withBrokerEgress({
        ...runUsage,
        attempts: runAttempts,
        durationMs: Date.now() - runStartedAt,
      });
    const failRun = (error: FoundryError): FoundryEvent => ({
      type: "run.failed",
      error,
      usage: terminalUsage(),
    });
    const tried: ConcreteModel[] = [];
    const unpricedModels = new Map<string, { providerID: string; modelID: string }>();
    let system: RunSystemInstruction | undefined;
    if (input.system !== undefined) {
      try {
        system = validateRunSystem(input.system);
      } catch (error) {
        yield failRun(normalizeError(error, "INVALID_DESCRIPTOR", "Invalid system instruction"));
        return;
      }
    }
    let outputSpec: StructuredOutputSpec | undefined;
    if (input.output !== undefined) {
      try {
        outputSpec = validateStructuredOutput(input.output);
      } catch (error) {
        yield failRun(normalizeError(error, "INVALID_DESCRIPTOR", "Invalid structured output"));
        return;
      }
    }
    let budget: Budget | undefined;
    if (input.budget !== undefined) {
      try {
        budget = validateBudget(input.budget);
      } catch (error) {
        yield failRun(normalizeError(error, "INVALID_DESCRIPTOR", "Invalid budget"));
        return;
      }
    }
    const budgetTerminal = (output: string, durationTripped = false): FoundryEvent => {
      const used = runBudgetUsage();
      if (durationTripped && budget?.maxDurationMs !== undefined) {
        used.durationMs = Math.max(used.durationMs ?? 0, budget.maxDurationMs);
      }
      return {
        type: "run.failed",
        error: withAttemptDetails(
          budgetError(budget!, used, output),
          runAttempts,
          tried,
        ),
        usage: terminalUsage(),
      };
    };
    if (input.capabilities !== undefined && !isolated) {
      yield {
        type: "run.failed",
        error: new FoundryError({
          code: "INVALID_DESCRIPTOR",
          message: "Capabilities require the isolated runtime mode",
        }),
        usage: terminalUsage(),
      };
      return;
    }
    if (input.capabilities !== undefined) {
      try {
        validateCapabilities(input.capabilities, { knownTools: brokeredToolNames });
      } catch (error) {
        yield failRun(normalizeError(error, "INVALID_DESCRIPTOR", "Invalid capability set"));
        return;
      }
    }
    let capture: RepoCapture[] | "all" | undefined;
    if (input.capture !== undefined) {
      try {
        capture = validateRepoCapture(input.capture);
      } catch (error) {
        yield failRun(normalizeError(error, "INVALID_DESCRIPTOR", "Invalid repository capture"));
        return;
      }
    }
    let modelRef = descriptor.model;
    if (input.model !== undefined) {
      const parsed = modelRefSchema.safeParse(input.model);
      if (!parsed.success) {
        yield failRun(fromZodError(parsed.error, "INVALID_DESCRIPTOR", "Invalid model override"));
        return;
      }
      modelRef = parsed.data;
    }
    let models: ConcreteModel[];
    try {
      models = resolveModels(modelRef, plan.policy, plan.modelSets);
    } catch (error) {
      yield failRun(normalizeError(error, "INVALID_DESCRIPTOR", "Invalid model reference"));
      return;
    }
    if (models.length === 0) {
      yield {
        type: "run.failed",
        error: new FoundryError({
          code: "INVALID_DESCRIPTOR",
          message: `Agent "${descriptor.id}" resolved to no models`,
        }),
        usage: terminalUsage(),
      };
      return;
    }
    const requestedDirectory = input.directory ?? process.cwd();
    if (isolated !== undefined && isolated.pricing.onUnknownCost === "fail") {
      const declared = declaredPriceModels(ensureIsolatedDeps().resolved);
      const selected = models[0]!;
      const selectedID = `${selected.providerID}/${selected.modelID}`;
      const unpriced = declared.has(selectedID) ? [] : [selectedID];
      if (unpriced.length > 0) {
        yield failRun(
          new FoundryError({
            code: "INVALID_DESCRIPTOR",
            message: `Model(s) without a declared price: ${unpriced.join(
              ", ",
            )}; add pricing to the provider route or set runtime.pricing.onUnknownCost to "warn"`,
            details: { unpriced },
          }),
        );
        return;
      }
    }
    let directory = requestedDirectory;
    let capabilities: CapabilitySet | undefined;
    if (isolated) {
      try {
        if (input.files !== undefined && input.files.length > 0) {
          throw new FoundryError({
            code: "INVALID_DESCRIPTOR",
            message: "Host attachments are not supported in isolated mode",
          });
        }
        if (input.sessionID !== undefined) {
          throw new FoundryError({
            code: "INVALID_DESCRIPTOR",
            message: "Caller-supplied sessions are not supported in isolated mode",
          });
        }
        directory = mapWorkspacePath(isolated.workspace, requestedDirectory);
        const mapped = mapCapabilitySet(
          isolated.workspace,
          requestedDirectory,
          input.capabilities,
        );
        capabilities = hasCapabilities(mapped) ? mapped : undefined;
      } catch (error) {
        yield failRun(normalizeError(error, "INVALID_DESCRIPTOR", "Invalid isolated run input"));
        return;
      }
    }

    if (budget !== undefined && isBudgetExhausted(budget, runBudgetUsage())) {
      yield budgetTerminal("");
      return;
    }

    let runDeadline: RunDeadline | undefined;
    if (budget?.maxDurationMs !== undefined) {
      runDeadline = createRunDeadline(budget.maxDurationMs, runStartedAt);
    }

    let runtime: Host;
    try {
      const hosted = await raceRunStop(ensureHost(), input.signal, runDeadline);
      if (hosted === RUN_ABORTED) {
        runDeadline?.clear();
        yield {
          type: "run.completed",
          result: {
            runID,
            sessionID: input.sessionID ?? "",
            output: "",
            status: "aborted",
            usage: terminalUsage(),
          },
        };
        return;
      }
      if (hosted === RUN_DEADLINE) {
        runDeadline?.clear();
        yield budgetTerminal("", true);
        return;
      }
      runtime = hosted;
      const validated = await raceRunStop(
        validateModels(runtime, input, directory),
        input.signal,
        runDeadline,
      );
      if (validated === RUN_ABORTED) {
        runDeadline?.clear();
        yield {
          type: "run.completed",
          result: {
            runID,
            sessionID: input.sessionID ?? "",
            output: "",
            status: "aborted",
            usage: terminalUsage(),
          },
        };
        return;
      }
      if (validated === RUN_DEADLINE) {
        runDeadline?.clear();
        yield budgetTerminal("", true);
        return;
      }
    } catch (error) {
      yield {
        type: "run.failed",
        error: normalizeError(error, "RUN_FAILED", "Failed to prepare run"),
        usage: terminalUsage(),
      };
      return;
    }

    try {
      let started = false;

      for (let index = 0; index < models.length; index += 1) {
        const model = models[index]!;
        if (
          !tried.some(
            (entry) =>
              entry.providerID === model.providerID && entry.modelID === model.modelID,
          )
        ) {
          tried.push(model);
        }

        let attempts = 0;
        for (;;) {
          if (budget !== undefined && isBudgetExhausted(budget, runBudgetUsage())) {
            runDeadline?.clear();
            yield budgetTerminal("");
            return;
          }

          attempts += 1;
          const preparePromise = prepare(runtime, descriptor, model, input, directory);
          let prepared = await raceRunStop(preparePromise, input.signal, runDeadline);
          if (prepared === RUN_ABORTED) {
            const settled = await Promise.race([
              preparePromise,
              new Promise<typeof RUN_DEADLINE>((resolve) =>
                setTimeout(() => resolve(RUN_DEADLINE), 50),
              ),
            ]);
            if (settled === RUN_DEADLINE) {
              void preparePromise
                .then((later) =>
                  removeSession(
                    runtime,
                    later.ok
                      ? later.created
                        ? later.sessionID
                        : undefined
                      : later.createdSessionID,
                  ),
                )
                .catch(() => {});
              runDeadline?.clear();
              yield {
                type: "run.completed",
                result: {
                  runID,
                  sessionID: input.sessionID ?? "",
                  output: "",
                  status: "aborted",
                  usage: terminalUsage(),
                },
              };
              return;
            }
            prepared = settled;
            if (prepared.ok) {
              if (!started) {
                started = true;
                yield {
                  type: "run.started",
                  runID,
                  agentID: descriptor.id,
                  sessionID: prepared.sessionID,
                };
              }
              void removeSession(
                runtime,
                prepared.created ? prepared.sessionID : undefined,
              );
            } else {
              void removeSession(runtime, prepared.createdSessionID);
            }
            runDeadline?.clear();
            yield {
              type: "run.completed",
              result: {
                runID,
                sessionID: prepared.ok ? prepared.sessionID : input.sessionID ?? "",
                output: "",
                status: "aborted",
                usage: terminalUsage(),
              },
            };
            return;
          }
          if (prepared === RUN_DEADLINE) {
            void preparePromise
              .then((later) =>
                removeSession(
                  runtime,
                  later.ok
                    ? later.created
                      ? later.sessionID
                      : undefined
                    : later.createdSessionID,
                ),
              )
              .catch(() => {});
            runDeadline?.clear();
            yield budgetTerminal("", true);
            return;
          }
          if (budget !== undefined && isBudgetExhausted(budget, runBudgetUsage())) {
            if (prepared.ok) {
              interruptSession(runtime, prepared.sessionID);
              await removeSession(runtime, prepared.created ? prepared.sessionID : undefined, runDeadline);
            } else {
              await removeSession(runtime, prepared.createdSessionID, runDeadline);
            }
            runDeadline?.clear();
            yield budgetTerminal("");
            return;
          }
          if (!prepared.ok) {
            await removeSession(runtime, prepared.createdSessionID, runDeadline);
            if (!input.sessionID && prepared.error.kind === "model_unavailable") {
              const next = models[index + 1];
              if (next) {
                yield {
                  type: "run.fallback",
                  runID,
                  from: model,
                  to: next,
                  error: prepared.error,
                };
                break;
              }
            }
            runDeadline?.clear();
            yield {
              type: "run.failed",
              error: withAttemptDetails(prepared.error, attempts, tried),
              usage: terminalUsage(),
            };
            return;
          }

          const sessionID = prepared.sessionID;
          runAttempts += 1;
          const baseline = await raceRunStop(
            attemptBaseline(runtime, sessionID, prepared.created),
            input.signal,
            runDeadline,
          );
          if (baseline === RUN_ABORTED || baseline === RUN_DEADLINE) {
            void removeSession(runtime, prepared.created ? sessionID : undefined);
            runDeadline?.clear();
            if (!started) {
              started = true;
              yield { type: "run.started", runID, agentID: descriptor.id, sessionID };
            }
            if (baseline === RUN_DEADLINE) {
              yield budgetTerminal("", true);
            } else {
              yield {
                type: "run.completed",
                result: {
                  runID,
                  sessionID,
                  output: "",
                  status: "aborted",
                  usage: terminalUsage(),
                },
              };
            }
            return;
          }
          const tracker = createAttemptUsageTracker(baseline, declaredFree);
          const familyBaselineOutcome = prepared.created
            ? baseline
            : await raceRunStop(
                descendantSessionUsage(runtime, sessionID),
                input.signal,
                runDeadline,
              );
          const familyBaseline =
            familyBaselineOutcome === RUN_ABORTED ||
            familyBaselineOutcome === RUN_DEADLINE ||
            familyBaselineOutcome === undefined
              ? baseline
              : addSessionUsage(baseline, familyBaselineOutcome);
          let budgetState: RunBudgetState | undefined;
          if (budget !== undefined) {
            budgetState = {
              limit: budget,
              prior: runUsage,
              attempts: runAttempts,
              tripped: false,
              wrapUp: budget.wrapUp,
              wrapUpSent: false,
              interrupt: () => {
                interruptSession(runtime, sessionID);
              },
            };
          }
          let state: AttemptState | undefined;
          let setupAborted = false;
          let setupFailure: FoundryError | undefined;
          let capabilitiesSet = false;
          let brokerRegistered = false;
          let instructionsSet = false;
          let promptText = input.prompt;
          let previousAttemptUsage: RunUsage | undefined;
          let innerFinalUsage:
            | SessionUsage
            | typeof RUN_ABORTED
            | typeof RUN_DEADLINE
            | undefined;
          let hasInnerFinalUsage = false;
          const finalForTracker = (finalUsage: SessionUsage | undefined) =>
            familyBaseline !== undefined && baseline !== undefined && finalUsage !== undefined
              ? addSessionUsage(subtractSessionUsage(finalUsage, familyBaseline), baseline)
              : finalUsage;

          if (brokeredToolNames.length > 0) {
            const declared = new Set(descriptor.tools ?? []);
            const capped =
              capabilities?.tools === undefined
                ? undefined
                : new Set(capabilities.tools);
            const tools = brokeredToolNames.filter(
              (name) => declared.has(name) && (capped === undefined || capped.has(name)),
            );
            if (tools.length > 0) {
              brokerSessions.register(sessionID, {
                runID,
                agentID: descriptor.id,
                tools,
              });
              brokerRegistered = true;
            }
          }

          try {
            if (capabilities !== undefined) {
              if (!controlClient) {
                setupFailure = capabilityControlFailure(
                  new Error("Capability control channel is unavailable"),
                );
              } else {
                try {
                  await controlClient.setCapabilities(sessionID, capabilities, input.signal);
                  capabilitiesSet = true;
                } catch (error) {
                  if (input.signal?.aborted) setupAborted = true;
                  else setupFailure = capabilityControlFailure(error);
                }
              }
            }

            if (
              system !== undefined &&
              !setupAborted &&
              setupFailure === undefined
            ) {
              const instructions = runtime.sessions.instructions;
              if (instructions === undefined) {
                promptText = systemPrompt(input.prompt, system);
              } else {
                try {
                  await instructions.put({
                    sessionID,
                    key: `foundry-run-${runID}`,
                    value: system.append,
                  });
                  instructionsSet = true;
                } catch {
                  promptText = systemPrompt(input.prompt, system);
                }
              }
            }

            if (!setupAborted && setupFailure === undefined) {
              if (input.signal?.aborted) {
                setupAborted = true;
              } else {
                if (!started) {
                  started = true;
                  yield { type: "run.started", runID, agentID: descriptor.id, sessionID };
                }
                state = { status: "failed", progress: false, output: "" };
                const maxRepairs =
                  outputSpec === undefined ? 0 : outputRepairCount(outputSpec);
                for (;;) {
                  const beforeAttempt = previousAttemptUsage ?? tracker.snapshot();
                  unpricedModels.clear();
                  for await (const event of runAttempt(
                    runtime,
                    sessionID,
                    input,
                    state,
                    tracker,
                    runStartedAt,
                    runDeadline,
                    unpricedModels,
                    budgetState,
                    promptText,
                  )) {
                    yield event;
                  }
                  const finalUsage = await raceRunStop(
                    finalSessionUsage(runtime, sessionID),
                    input.signal,
                    runDeadline,
                  );
                  innerFinalUsage = finalUsage;
                  hasInnerFinalUsage = true;
                  const afterAttempt = tracker.previewReconcile(
                    finalUsage === RUN_ABORTED || finalUsage === RUN_DEADLINE
                      ? undefined
                      : finalForTracker(finalUsage),
                  );
                  previousAttemptUsage = afterAttempt;
                  const attemptTokens =
                    afterAttempt.inputTokens -
                    beforeAttempt.inputTokens +
                    (afterAttempt.outputTokens - beforeAttempt.outputTokens) +
                    ((afterAttempt.reasoningTokens ?? 0) - (beforeAttempt.reasoningTokens ?? 0)) +
                    ((afterAttempt.cacheReadTokens ?? 0) -
                      (beforeAttempt.cacheReadTokens ?? 0)) +
                    ((afterAttempt.cacheWriteTokens ?? 0) -
                      (beforeAttempt.cacheWriteTokens ?? 0));
                  const attemptCost = afterAttempt.cost - beforeAttempt.cost;
                  const unreportedModels = [...unpricedModels.values()].filter(
                    ({ providerID, modelID }) =>
                      !declaredFree?.has(`${providerID}/${modelID}`),
                  );
                  const attemptCostSource =
                    attemptTokens <= 0
                      ? undefined
                      : attemptCost > 0 ||
                          (unpricedModels.size > 0 && unreportedModels.length === 0)
                        ? "estimated"
                        : "unreported";
                  if (attemptCostSource === "unreported" && unreportedModels.length > 0) {
                    yield {
                      type: "run.usage.unpriced",
                      runID,
                      models: unreportedModels,
                    };
                  }
                  if (finalUsage === RUN_ABORTED || finalUsage === RUN_DEADLINE) break;

                  if (
                    state.status === "wrapUp" &&
                    budgetState?.wrapUpDimension !== undefined
                  ) {
                    wrapUpUsed = true;
                    yield {
                      type: "run.wrapUp",
                      runID,
                      dimension: budgetState.wrapUpDimension,
                    };
                    const settled = await raceRunStop(
                      runtime.sessions.wait({ sessionID }).catch(() => undefined),
                      input.signal,
                      runDeadline,
                    );
                    if (settled === RUN_ABORTED) {
                      state.status = "aborted";
                      break;
                    }
                    if (settled === RUN_DEADLINE) {
                      budgetState.tripped = true;
                      budgetState.tripUsage = runBudgetUsage();
                      state.status = "failed";
                      break;
                    }
                    promptText = budgetState.wrapUp?.prompt ?? DEFAULT_WRAP_UP_PROMPT;
                    state.status = "failed";
                    continue;
                  }

                  if (state.status === "completed" && outputSpec !== undefined) {
                    const parsed = parseStructuredOutput(outputSpec, state.output);
                    if (!parsed.ok) {
                      if (repairsUsed < maxRepairs) {
                        repairsUsed += 1;
                        yield {
                          type: "run.repair",
                          runID,
                          attempt: repairsUsed,
                          maxRepairs,
                          message: parsed.message,
                        };
                        promptText = repairPrompt(parsed.message);
                        state.status = "failed";
                        continue;
                      }
                      state.status = "failed";
                      state.error = new FoundryError({
                        code: "ARTIFACT_VALIDATION_FAILED",
                        kind: "environment",
                        retryable: false,
                        message: parsed.message,
                      });
                    } else {
                      state.value = parsed.value;
                    }
                  }
                  break;
                }
              }
            }
          } finally {
            if (instructionsSet && runtime.sessions.instructions) {
              try {
                await runtime.sessions.instructions.remove({
                  sessionID,
                  key: `foundry-run-${runID}`,
                });
              } catch {}
            }
            if (brokerRegistered) brokerSessions.clear(sessionID);
            if (capabilitiesSet && controlClient) {
              try {
                await controlClient.clearCapabilities(sessionID);
              } catch {}
            }
          }

          const finalUsage = hasInnerFinalUsage
            ? innerFinalUsage
            : await raceRunStop(finalSessionUsage(runtime, sessionID), input.signal, runDeadline);
          if (finalUsage === RUN_DEADLINE) {
            runUsage = addRunUsage(runUsage, tracker.reconcile(undefined));
            if (budgetState !== undefined) {
              budgetState.tripped = true;
              const used = runBudgetUsage();
              if (budget?.maxDurationMs !== undefined) {
                used.durationMs = Math.max(used.durationMs ?? 0, budget.maxDurationMs);
              }
              budgetState.tripUsage = used;
            }
          } else if (finalUsage === RUN_ABORTED) {
            runUsage = addRunUsage(runUsage, tracker.reconcile(undefined));
          } else {
            runUsage = addRunUsage(runUsage, tracker.reconcile(finalForTracker(finalUsage)));
          }
          if (
            budgetState !== undefined &&
            !budgetState.tripped &&
            budget !== undefined &&
            isBudgetExhausted(budget, runBudgetUsage())
          ) {
            budgetState.tripped = true;
            budgetState.tripUsage = runBudgetUsage();
          }

          if (setupAborted) {
            await removeSession(runtime, prepared.created ? sessionID : undefined, runDeadline);
            runDeadline?.clear();
            if (!started) {
              started = true;
              yield { type: "run.started", runID, agentID: descriptor.id, sessionID };
            }
            const result: RunResult = {
              runID,
              sessionID,
              output: "",
              status: "aborted",
              usage: terminalUsage(),
            };
            yield { type: "run.completed", result };
            return;
          }

          if (input.signal?.aborted) {
            runDeadline?.clear();
            if (!started) {
              started = true;
              yield { type: "run.started", runID, agentID: descriptor.id, sessionID };
            }
            const result: RunResult = {
              runID,
              sessionID,
              output: state?.output ?? "",
              status: "aborted",
              usage: terminalUsage(),
            };
            yield { type: "run.completed", result };
            return;
          }

          const attemptState: AttemptState = state ?? {
            status: "failed",
            progress: false,
            output: "",
            error: setupFailure,
          };

          if (budgetState?.tripped && !(input.signal?.aborted ?? false)) {
            await removeSession(runtime, prepared.created ? sessionID : undefined, runDeadline);
            runDeadline?.clear();
            const error = budgetError(
              budget!,
              budgetState.tripUsage ?? runBudgetUsage(),
              attemptState.output,
            );
            yield {
              type: "run.failed",
              error: withAttemptDetails(error, runAttempts, tried),
              usage: terminalUsage(),
            };
            return;
          }

          if (attemptState.status === "completed" && capture !== undefined) {
            if (!controlClient && hostCapture === undefined) {
              await removeSession(runtime, prepared.created ? sessionID : undefined, runDeadline);
              runDeadline?.clear();
              yield {
                type: "run.failed",
                error: withAttemptDetails(
                  repoCaptureFailure(
                    new Error("Repository capture control channel is unavailable"),
                  ),
                  attempts,
                  tried,
                ),
                usage: terminalUsage(),
              };
              return;
            }
            try {
              const captureSignal = combineAbortSignals(input.signal, runDeadline?.signal);
              attemptState.repo = controlClient
                ? await controlClient.captureRepoState(directory, capture, captureSignal)
                : await (internals.__captureRepoState ?? captureRepoStateInSandbox)({
                    directory,
                    capture,
                    config: hostCapture!,
                    ...(captureSignal === undefined ? {} : { signal: captureSignal }),
                  });
            } catch (error) {
              if (input.signal?.aborted) {
                runDeadline?.clear();
                const result: RunResult = {
                  runID,
                  sessionID,
                  output: attemptState.output,
                  status: "aborted",
                  usage: terminalUsage(),
                };
                yield { type: "run.completed", result };
                return;
              }
              if (runDeadline?.expired()) {
                yield budgetTerminal(attemptState.output, true);
                return;
              }
              await removeSession(runtime, prepared.created ? sessionID : undefined, runDeadline);
              runDeadline?.clear();
              yield {
                type: "run.failed",
                error: withAttemptDetails(repoCaptureFailure(error), attempts, tried),
                usage: terminalUsage(),
              };
              return;
            }
          }

          if (attemptState.status === "wrapUp") {
            attemptState.status = "failed";
            attemptState.error ??= new FoundryError({
              code: "RUN_FAILED",
              message: "Budget wrap-up did not run",
            });
          }

          if (attemptState.status !== "failed") {
            runDeadline?.clear();
            const result: RunResult = {
              runID,
              sessionID,
              output: attemptState.output,
              status: attemptState.status,
              usage: terminalUsage(),
            };
            if (attemptState.repo !== undefined) result.repo = attemptState.repo;
            if (Object.hasOwn(attemptState, "value")) result.value = attemptState.value;
            yield { type: "run.completed", result };
            return;
          }

          await removeSession(runtime, prepared.created ? sessionID : undefined, runDeadline);
          const error =
            attemptState.error ??
            new FoundryError({ code: "RUN_FAILED", message: "Run failed" });

          if (!input.sessionID && !attemptState.progress) {
            if (error.kind === "model_unavailable") {
              const next = models[index + 1];
              if (next) {
                yield {
                  type: "run.fallback",
                  runID,
                  from: model,
                  to: next,
                  error,
                };
                break;
              }
            } else if (error.kind === "retryable" && attempts < retry.attempts) {
              const delayMs = retryDelayMs(retry, attempts);
              const slept = await raceRunDeadline(
                sleep(delayMs, combineAbortSignals(input.signal, runDeadline?.signal)),
                runDeadline,
              );
              if (slept === RUN_DEADLINE || runDeadline?.expired() === true) {
                runDeadline?.clear();
                if (input.signal?.aborted) {
                  const result: RunResult = {
                    runID,
                    sessionID,
                    output: attemptState.output,
                    status: "aborted",
                    usage: terminalUsage(),
                  };
                  yield { type: "run.completed", result };
                  return;
                }
                yield budgetTerminal(attemptState.output, true);
                return;
              }
              if (slept === false) {
                runDeadline?.clear();
                const result: RunResult = {
                  runID,
                  sessionID,
                  output: attemptState.output,
                  status: "aborted",
                  usage: terminalUsage(),
                };
                yield { type: "run.completed", result };
                return;
              }
              yield {
                type: "run.retrying",
                runID,
                attempt: attempts + 1,
                model,
                delayMs,
                error,
              };
              continue;
            }
          }

          runDeadline?.clear();
          yield {
            type: "run.failed",
            error: withAttemptDetails(error, attempts, tried),
            usage: terminalUsage(),
          };
          return;
        }
      }
    } finally {
      runDeadline?.clear();
    }
  }

  async function* stream(
    ref: AgentDescriptor | string,
    input: RunInput,
  ): AsyncIterable<FoundryEvent> {
    const runID = newID("run");
    const context = readSinkContext(input);
    try {
      for await (const event of streamInternal(ref, input, runID)) {
        sinkDispatcher.emit({
          scope: "run",
          runID,
          ...(context?.workflowID === undefined ? {} : { workflowID: context.workflowID }),
          ...(context?.stepID === undefined ? {} : { stepID: context.stepID }),
          ...(context?.parallelID === undefined ? {} : { parallelID: context.parallelID }),
          event,
        });
        yield event;
      }
    } finally {
      runBrokerEgress.delete(runID);
    }
  }

  async function run(ref: AgentDescriptor | string, input: RunInput): Promise<RunResult> {
    let last: FoundryEvent | undefined;
    for await (const event of stream(ref, input)) {
      last = event;
    }
    if (last?.type === "run.completed") return last.result;
    if (last?.type === "run.failed") throw last.error;
    throw new FoundryError({ code: "RUN_FAILED", message: "Run produced no terminal event" });
  }

  async function runCommand(input: CommandInput): Promise<CommandResult> {
    if (closed) {
      throw new FoundryError({
        code: "RUNTIME_BOOT_FAILED",
        message: "Foundry is closed",
      });
    }
    if (mode === "embedded") return runHostCommand(input);
    if (mode !== "isolated") {
      throw new FoundryError({
        code: "INVALID_DESCRIPTOR",
        message: `Command execution is not supported in ${mode} mode`,
      });
    }

    validateCommandInput(input);
    if (input.signal?.aborted) throw commandAbortError();
    const cwd = input.cwd === undefined || input.cwd === "" ? "." : input.cwd;
    const hostCwd = resolveCommandCwd(input.directory, cwd);
    if (isolated === undefined) {
      throw new FoundryError({
        code: "RUNTIME_BOOT_FAILED",
        message: "Isolated runtime is unavailable",
      });
    }
    const containerCwd = mapWorkspacePath(isolated.workspace, hostCwd);
    const timeoutMs = input.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
    const args = [...(input.args ?? [])];

    const booted = await ensureExecutor();
    const output = await booted.executor.exec({
      command: input.command,
      args,
      cwd: containerCwd,
      timeoutMs,
      signal: input.signal,
    });
    return { ...output, cwd };
  }

  function subscribeExecutor(listener: (event: ExecutorEvent) => void): () => void {
    if (closed) return () => {};
    executorListeners.add(listener);
    return () => {
      executorListeners.delete(listener);
    };
  }

  return {
    agents: catalog,
    mode,
    get instanceID() {
      return isolatedStarted ? isolated?.instanceID : undefined;
    },
    run,
    stream,
    runCommand,
    subscribeExecutor,
    async close() {
      if (closed) return;
      closed = true;
      try {
        if (isolatedDeps) {
          const pendingExecutor = executorPromise;
          if (pendingExecutor) {
            try {
              await pendingExecutor;
            } catch {}
          }
          if (hostPromise) {
            try {
              await hostPromise;
            } catch {
              hostPromise = undefined;
            }
          }
          await closeExecutor();
        } else if (host) {
          await host.close();
        }
        if (brokerRuntime !== undefined) {
          await brokerRuntime.close().catch(() => undefined);
        }
      } finally {
        runBrokerEgress.clear();
        brokerSessions.clearAll();
        executorListeners.clear();
        await sinkDispatcher.close();
      }
    },
    [SINK_DISPATCH]: (event: SinkEvent) => sinkDispatcher.emit(event),
    [BROKERED_TOOL_NAMES]: brokeredToolNames,
    [BROKERED_TOOL_LOOKUP]: (name: string) =>
      resolvedPlugins.brokeredTools.find((tool) => tool.name === name),
    [BROKER_TOOL_INVOKER]: invokeSidecarTool,
  } as Foundry;
}

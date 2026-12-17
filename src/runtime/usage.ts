import type { ConcreteModel } from "../descriptors/model";
import type { Json } from "../types";
import type { CostSource, RawEvent, RunUsage } from "./events";

/** The cumulative cost and token usage for one session. */
/** A session's cumulative usage, as returned by the host. */
export interface SessionUsage {
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
}

/** One session entry returned when listing descendants for usage accounting. */
export interface SessionUsageEntry {
  id: string;
  parentID?: string;
  usage?: SessionUsage;
}

type TokenUsage = SessionUsage["tokens"];
type ToolCounts = NonNullable<RunUsage["tools"]>[string];

interface UsageValues {
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  costSource?: CostSource;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function tokensFromValue(value: unknown): TokenUsage | undefined {
  if (!isPlainObject(value)) return undefined;
  const input = finiteNumber(value.input);
  const output = finiteNumber(value.output);
  const reasoning = finiteNumber(value.reasoning);
  const cache = value.cache;
  if (!isPlainObject(cache)) return undefined;
  const read = finiteNumber(cache.read);
  const write = finiteNumber(cache.write);
  if (
    input === undefined ||
    output === undefined ||
    reasoning === undefined ||
    read === undefined ||
    write === undefined
  ) {
    return undefined;
  }
  return { input, output, reasoning, cache: { read, write } };
}

function copySessionUsage(usage: SessionUsage): SessionUsage {
  return {
    cost: usage.cost,
    tokens: {
      input: usage.tokens.input,
      output: usage.tokens.output,
      reasoning: usage.tokens.reasoning,
      cache: { read: usage.tokens.cache.read, write: usage.tokens.cache.write },
    },
  };
}

function totalTokensOf(usage: {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    (usage.reasoningTokens ?? 0) +
    (usage.cacheReadTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0)
  );
}

function zeroValues(): UsageValues {
  return { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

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

function sessionToValues(usage: SessionUsage): UsageValues {
  return {
    cost: usage.cost,
    input: usage.tokens.input,
    output: usage.tokens.output,
    reasoning: usage.tokens.reasoning,
    cacheRead: usage.tokens.cache.read,
    cacheWrite: usage.tokens.cache.write,
  };
}

function subtractValues(latest: UsageValues, baseline: UsageValues): UsageValues {
  return {
    cost: Math.max(0, latest.cost - baseline.cost),
    input: Math.max(0, latest.input - baseline.input),
    output: Math.max(0, latest.output - baseline.output),
    reasoning: Math.max(0, latest.reasoning - baseline.reasoning),
    cacheRead: Math.max(0, latest.cacheRead - baseline.cacheRead),
    cacheWrite: Math.max(0, latest.cacheWrite - baseline.cacheWrite),
    costSource: latest.costSource,
  };
}

function maxValues(left: UsageValues, right: UsageValues): UsageValues {
  const result: UsageValues = {
    cost: Math.max(left.cost, right.cost),
    input: Math.max(left.input, right.input),
    output: Math.max(left.output, right.output),
    reasoning: Math.max(left.reasoning, right.reasoning),
    cacheRead: Math.max(left.cacheRead, right.cacheRead),
    cacheWrite: Math.max(left.cacheWrite, right.cacheWrite),
  };
  const costSource = foldCostSource(left.costSource, right.costSource);
  if (costSource !== undefined) result.costSource = costSource;
  return result;
}

function addToolCounts(
  left: RunUsage["tools"],
  right: RunUsage["tools"],
): Record<string, ToolCounts> | undefined {
  if (left === undefined && right === undefined) return undefined;
  const result: Record<string, ToolCounts> = {};
  for (const [name, counts] of Object.entries(left ?? {})) {
    result[name] = { ...counts };
  }
  for (const [name, counts] of Object.entries(right ?? {})) {
    const current = result[name] ?? { started: 0, completed: 0, failed: 0 };
    result[name] = {
      started: current.started + counts.started,
      completed: current.completed + counts.completed,
      failed: current.failed + counts.failed,
    };
  }
  return result;
}

/**
 * Validates an OpenCode `SessionInfo` value and returns its cumulative cost and
 * tokens, or `undefined` when the cost or token shape is missing or non-finite.
 */
export function sessionUsageFromInfo(value: unknown): SessionUsage | undefined {
  if (!isPlainObject(value)) return undefined;
  const cost = finiteNumber(value.cost);
  const tokens = tokensFromValue(value.tokens);
  if (cost === undefined || tokens === undefined) return undefined;
  return { cost, tokens };
}

/** Adds two session usage records, preserving every token bucket. */
export function addSessionUsage(
  total: SessionUsage | undefined,
  delta: SessionUsage,
): SessionUsage {
  if (total === undefined) {
    return {
      cost: delta.cost,
      tokens: {
        input: delta.tokens.input,
        output: delta.tokens.output,
        reasoning: delta.tokens.reasoning,
        cache: { read: delta.tokens.cache.read, write: delta.tokens.cache.write },
      },
    };
  }
  return {
    cost: total.cost + delta.cost,
    tokens: {
      input: total.tokens.input + delta.tokens.input,
      output: total.tokens.output + delta.tokens.output,
      reasoning: total.tokens.reasoning + delta.tokens.reasoning,
      cache: {
        read: total.tokens.cache.read + delta.tokens.cache.read,
        write: total.tokens.cache.write + delta.tokens.cache.write,
      },
    },
  };
}

/** Returns zero usage with `reported: false`. */
export function emptyRunUsage(): RunUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cost: 0,
    turns: 0,
    reported: false,
  };
}

/**
 * Adds two usage records.
 *
 * Token, cost, turn, attempt and tool-count fields are summed, `reported` is
 * OR-combined, `costSource` is folded keeping the least trustworthy source, and
 * the later model wins. `durationMs` is ignored so the caller can set it once.
 * `totalTokens` is recomputed from the summed components.
 */
export function addRunUsage(total: RunUsage, delta: RunUsage): RunUsage {
  const result: RunUsage = {
    inputTokens: total.inputTokens + delta.inputTokens,
    outputTokens: total.outputTokens + delta.outputTokens,
    reasoningTokens: (total.reasoningTokens ?? 0) + (delta.reasoningTokens ?? 0),
    cacheReadTokens: (total.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0),
    cacheWriteTokens: (total.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0),
    cost: total.cost + delta.cost,
    turns: (total.turns ?? 0) + (delta.turns ?? 0),
    attempts: (total.attempts ?? 0) + (delta.attempts ?? 0),
    reported: Boolean(total.reported) || Boolean(delta.reported),
  };
  if (total.wrapUp || delta.wrapUp) result.wrapUp = true;
  const costSource = foldCostSource(total.costSource, delta.costSource);
  if (costSource !== undefined) result.costSource = costSource;
  const repairs = (total.repairs ?? 0) + (delta.repairs ?? 0);
  if (repairs > 0) result.repairs = repairs;
  result.totalTokens = totalTokensOf(result);

  const model = delta.model ?? total.model;
  if (model !== undefined) result.model = { ...model };

  const tools = addToolCounts(total.tools, delta.tools);
  if (tools !== undefined) result.tools = tools;

  const brokerEgressBytes =
    (total.brokerEgressBytes ?? 0) + (delta.brokerEgressBytes ?? 0);
  if (brokerEgressBytes > 0) result.brokerEgressBytes = brokerEgressBytes;

  return result;
}

/** Converts usage into a plain JSON object suitable for `FoundryError.details`. */
export function usageToJson(usage: RunUsage): Json {
  const result: Record<string, Json> = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens ?? totalTokensOf(usage),
    cost: usage.cost,
    reported: usage.reported ?? false,
  };
  if (usage.reasoningTokens !== undefined) result.reasoningTokens = usage.reasoningTokens;
  if (usage.cacheReadTokens !== undefined) result.cacheReadTokens = usage.cacheReadTokens;
  if (usage.cacheWriteTokens !== undefined) result.cacheWriteTokens = usage.cacheWriteTokens;
  if (usage.turns !== undefined) result.turns = usage.turns;
  if (usage.costSource !== undefined) result.costSource = usage.costSource;
  if (usage.durationMs !== undefined) result.durationMs = usage.durationMs;
  if (usage.attempts !== undefined) result.attempts = usage.attempts;
  if (usage.brokerEgressBytes !== undefined && usage.brokerEgressBytes > 0) {
    result.brokerEgressBytes = usage.brokerEgressBytes;
  }
  if (usage.wrapUp) result.wrapUp = true;
  if (usage.repairs !== undefined && usage.repairs > 0) result.repairs = usage.repairs;
  if (usage.model !== undefined) {
    result.model = { providerID: usage.model.providerID, modelID: usage.model.modelID };
  }
  if (usage.tools !== undefined) {
    const tools: Record<string, Json> = {};
    for (const [name, counts] of Object.entries(usage.tools)) {
      tools[name] = {
        started: counts.started,
        completed: counts.completed,
        failed: counts.failed,
      };
    }
    result.tools = tools;
  }
  return result;
}

/**
 * Tracks one attempt's usage from raw session events.
 *
 * Cumulative `session.usage.updated` values are deltas against the baseline.
 * When the baseline is unavailable, the first cumulative value becomes the
 * baseline so the initial delta is zero. Step, recorded and failed-step values
 * form a fallback sum. Every field is the monotonic maximum of the sources.
 */
export class AttemptUsageTracker {
  private baseline: SessionUsage | undefined;
  private cumulative: SessionUsage | undefined;
  private cumulativeReported = false;
  private fallback: UsageValues = zeroValues();
  private liveMax: UsageValues = zeroValues();
  private fallbackReported = false;
  private turns = 0;
  private model: ConcreteModel | undefined;
  private readonly declaredFreeModels: ReadonlySet<string> | undefined;
  private readonly toolCounts = new Map<string, ToolCounts>();
  private readonly toolNames = new Map<string, string>();
  private readonly seenToolPhases = new Set<string>();
  private anonymousToolEvents = 0;

  /** Creates a tracker with optional `"providerID/modelID"` keys for declared-free models. */
  constructor(
    baseline: SessionUsage | undefined,
    declaredFreeModels?: ReadonlySet<string>,
  ) {
    this.baseline = baseline === undefined ? undefined : copySessionUsage(baseline);
    this.declaredFreeModels = declaredFreeModels;
  }

  /** Records a raw session event; callers must already have filtered by session. */
  observe(raw: RawEvent): void {
    const data = raw.data ?? {};
    switch (raw.type) {
      case "session.usage.updated": {
        const usage = sessionUsageFromInfo(data);
        if (usage === undefined) return;
        this.cumulativeReported = true;
        this.cumulative = usage;
        if (this.baseline === undefined) this.baseline = usage;
        this.liveMax = maxValues(this.liveMax, this.liveValues());
        return;
      }
      case "session.usage.recorded":
      case "session.step.ended":
      case "session.step.failed":
        this.addFallback(data);
        return;
      case "session.step.started":
        this.observeStepStarted(data);
        return;
      case "session.tool.input.started":
        this.observeTool(data, "started");
        return;
      case "session.tool.success":
        this.observeTool(data, "completed");
        return;
      case "session.tool.failed":
        this.observeTool(data, "failed");
        return;
      default:
        return;
    }
  }

  /** Returns the usage observed so far, with every field at its monotonic maximum. */
  snapshot(): RunUsage {
    return this.toRunUsage(maxValues(this.liveMax, this.fallback));
  }

  /** Returns the final reconciled usage without changing the tracker state. */
  previewReconcile(final: SessionUsage | undefined): RunUsage {
    if (final === undefined) return this.snapshot();
    const usage = this.toRunUsage(this.reconciledValues(final));
    usage.reported = true;
    return usage;
  }

  /**
   * Reconciles the attempt with a final cumulative session value, taking the
   * maximum of the final delta, the live snapshot and the fallback sum.
   */
  reconcile(final: SessionUsage | undefined): RunUsage {
    if (final === undefined) return this.snapshot();

    const reconciled = this.reconciledValues(final);
    this.cumulativeReported = true;
    if (this.baseline === undefined) this.baseline = copySessionUsage(final);
    this.liveMax = maxValues(this.liveMax, reconciled);
    return this.toRunUsage(reconciled);
  }

  private reconciledValues(final: SessionUsage): UsageValues {
    const baseline = this.baseline ?? final;
    const delta = subtractValues(sessionToValues(final), sessionToValues(baseline));
    return maxValues(maxValues(this.liveMax, this.fallback), delta);
  }

  private liveValues(): UsageValues {
    if (this.cumulative === undefined || this.baseline === undefined) return zeroValues();
    return subtractValues(sessionToValues(this.cumulative), sessionToValues(this.baseline));
  }

  private addFallback(data: Record<string, unknown>): void {
    const cost = finiteNumber(data.cost);
    const tokens = tokensFromValue(data.tokens);
    if (cost === undefined && tokens === undefined) return;

    this.fallbackReported = true;
    if (cost !== undefined) this.fallback.cost += cost;
    if (tokens !== undefined) {
      this.fallback.input += tokens.input;
      this.fallback.output += tokens.output;
      this.fallback.reasoning += tokens.reasoning;
      this.fallback.cacheRead += tokens.cache.read;
      this.fallback.cacheWrite += tokens.cache.write;
    }
    this.liveMax = maxValues(this.liveMax, this.fallback);
  }

  private observeStepStarted(data: Record<string, unknown>): void {
    this.turns += 1;
    const model = data.model;
    if (!isPlainObject(model)) return;
    const providerID = typeof model.providerID === "string" ? model.providerID : "";
    const modelID = typeof model.id === "string" ? model.id : "";
    if (providerID.length > 0 && modelID.length > 0) {
      this.model = { providerID, modelID };
    }
  }

  private observeTool(data: Record<string, unknown>, phase: keyof ToolCounts): void {
    const id = typeof data.id === "string" ? data.id : "";
    let name: string;
    if (phase === "started") {
      name = typeof data.name === "string" && data.name.length > 0 ? data.name : "unknown";
      if (id.length > 0) this.toolNames.set(id, name);
    } else {
      name = id.length > 0 ? (this.toolNames.get(id) ?? "unknown") : "unknown";
    }

    const key =
      id.length > 0 ? `${id}:${phase}` : `anonymous:${this.anonymousToolEvents++}:${phase}`;
    if (this.seenToolPhases.has(key)) return;
    this.seenToolPhases.add(key);

    const counts = this.toolCounts.get(name) ?? { started: 0, completed: 0, failed: 0 };
    counts[phase] += 1;
    this.toolCounts.set(name, counts);
  }

  private toRunUsage(values: UsageValues): RunUsage {
    const hasTokens =
      values.input + values.output + values.reasoning + values.cacheRead + values.cacheWrite >
      0;
    const declaredFree =
      this.model !== undefined &&
      this.declaredFreeModels?.has(`${this.model.providerID}/${this.model.modelID}`) === true;
    const costSource: CostSource | undefined = hasTokens
      ? values.cost > 0 || declaredFree
        ? "estimated"
        : "unreported"
      : values.costSource;
    const result: RunUsage = {
      inputTokens: values.input,
      outputTokens: values.output,
      reasoningTokens: values.reasoning,
      cacheReadTokens: values.cacheRead,
      cacheWriteTokens: values.cacheWrite,
      totalTokens:
        values.input + values.output + values.reasoning + values.cacheRead + values.cacheWrite,
      cost: values.cost,
      turns: this.turns,
      reported: this.cumulativeReported || this.fallbackReported,
      ...(costSource === undefined ? {} : { costSource }),
    };
    if (this.model !== undefined) result.model = { ...this.model };
    if (this.toolCounts.size > 0) {
      const tools: Record<string, ToolCounts> = {};
      for (const [name, counts] of this.toolCounts) tools[name] = { ...counts };
      result.tools = tools;
    }
    return result;
  }
}

/**
 * Creates a tracker for one attempt with the given session baseline and optional
 * `"providerID/modelID"` keys for models whose declared rates are all zero.
 */
export function createAttemptUsageTracker(
  baseline: SessionUsage | undefined,
  declaredFreeModels?: ReadonlySet<string>,
): AttemptUsageTracker {
  return new AttemptUsageTracker(baseline, declaredFreeModels);
}

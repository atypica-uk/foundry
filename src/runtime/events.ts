import type { ConcreteModel, ModelRef } from "../descriptors/model";
import type { Json } from "../types";
import type { Budget, BudgetDimension } from "./budget";
import type { CapabilitySet } from "./capabilities";
import { FoundryError } from "./errors";
import type { RepoCapture, RepoState } from "./repoState";
import type { StructuredOutputSpec } from "./structured";
import type { RunSystemInstruction } from "./system";

/** A file attached to a run. */
export interface Attachment {
  uri: string;
  mimeType?: string;
}

/** Input to a single agent run. */
export interface RunInput {
  prompt: string;
  directory?: string;
  files?: Attachment[];
  /** Additional system instructions for this run; appended to the agent's system prompt. */
  system?: RunSystemInstruction;
  sessionID?: string;
  signal?: AbortSignal;
  /**
   * Overrides the agent's model for this run, resolved through the model
   * policy. Shape-validated at run time; availability is checked when the
   * session switches model, and the override is not part of the startup model
   * check. In isolated mode the model must already be configured through the
   * policy or an agent descriptor.
   */
  model?: ModelRef;
  /** Narrow the agent manifest for this run; only supported in isolated mode. */
  capabilities?: CapabilitySet;
  /**
   * Capture repository state after a successful run. Isolated mode captures in
   * the agent container; embedded and client modes use a one-shot read-only
   * sandbox container. `"all"` selects every field.
   */
  capture?: RepoCapture[] | "all";
  /** Limits applied to the whole run, including retries and model fallback. */
  budget?: Budget;
  /** Validate the final output and optionally send bounded repair turns. */
  output?: StructuredOutputSpec;
}

/** Terminal status of a run. */
export type RunStatus = "completed" | "aborted" | "failed";

/** Where a run's cost came from, or why it is unknown. */
export type CostSource = "reported" | "estimated" | "unreported";

/** Token/cost usage for a run. */
export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  cost: number;
  /** `"estimated"` catalog/config-derived, `"unreported"` tokens with no price. */
  costSource?: CostSource;
  turns?: number;
  durationMs?: number;
  model?: ConcreteModel;
  attempts?: number;
  tools?: Record<string, { started: number; completed: number; failed: number }>;
  /** Request plus response body bytes sent through the broker sidecar egress relay. */
  brokerEgressBytes?: number;
  reported?: boolean;
  /** True when the run sent a budget wrap-up prompt. */
  wrapUp?: boolean;
  /** The number of structured-output repair turns sent. */
  repairs?: number;
}

/** The result of a single agent run. */
export interface RunResult {
  runID: string;
  sessionID: string;
  output: string;
  status: RunStatus;
  usage?: RunUsage;
  error?: FoundryError;
  /** The repository state captured for the successful run, when requested. */
  repo?: RepoState;
  /** The validated structured value when `RunInput.output` was provided. */
  value?: unknown;
}

export type ToolResultLike = { content: string; isError?: boolean };

/** The canonical stream of run events (text deltas, tool activity, terminal result). */
export type FoundryEvent =
  | { type: "run.started"; runID: string; agentID: string; sessionID: string }
  /** A transient failure is being retried. */
  | {
      type: "run.retrying";
      runID: string;
      attempt: number;
      model: ConcreteModel;
      delayMs: number;
      error: FoundryError;
    }
  /** The run is moving to the next model in a tier's fallback list. */
  | {
      type: "run.fallback";
      runID: string;
      from: ConcreteModel;
      to: ConcreteModel;
      error: FoundryError;
    }
  /** The run crossed its soft budget and asked the agent to finish. */
  | {
      type: "run.wrapUp";
      runID: string;
      dimension: BudgetDimension;
    }
  /** The run's structured output failed validation and a repair turn was sent. */
  | {
      type: "run.repair";
      runID: string;
      attempt: number;
      maxRepairs: number;
      message: string;
    }
  /** A token-using model had no price; its cost is unknown, not free. */
  | {
      type: "run.usage.unpriced";
      runID: string;
      models: Array<{ providerID: string; modelID: string }>;
    }
  | { type: "text.delta"; text: string }
  | { type: "tool.started"; tool: string; input: Json }
  | { type: "tool.completed"; tool: string; result: ToolResultLike }
  | { type: "tool.failed"; tool: string; error: FoundryError }
  | { type: "run.completed"; result: RunResult }
  | { type: "run.failed"; error: FoundryError; usage?: RunUsage };

/** A raw event from the OpenCode session stream, before translation to `FoundryEvent`. */
export interface RawEvent {
  /** The raw event type, such as `session.usage.updated` or `session.tool.success`. */
  type: string;
  /** The raw event payload. */
  data?: Record<string, unknown>;
}

function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = part as { type?: string; text?: string; uri?: string };
      if (p.type === "text" && typeof p.text === "string") return p.text;
      if (p.type === "file" && typeof p.uri === "string") return p.uri;
      return "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

function translateToolPart(part: Record<string, unknown>): FoundryEvent | undefined {
  const tool = typeof part.name === "string" ? part.name : "unknown";
  const state = (part.state ?? {}) as Record<string, unknown>;
  const status = state.status;
  if (status === "completed") {
    return { type: "tool.completed", tool, result: { content: toolContentText(state.content) } };
  }
  if (status === "error") {
    const error = (state.error ?? {}) as { message?: string };
    return {
      type: "tool.failed",
      tool,
      error: new FoundryError({
        code: "RUN_FAILED",
        message: typeof error.message === "string" ? error.message : `Tool "${tool}" failed`,
      }),
    };
  }
  if (status === "running") {
    return { type: "tool.started", tool, input: (state.input ?? {}) as Json };
  }
  return undefined;
}

export function translateRawEvent(raw: RawEvent): FoundryEvent[] {
  const data = raw.data ?? {};

  if (raw.type === "session.text.delta") {
    const delta = typeof data.delta === "string" ? data.delta : "";
    return delta.length > 0 ? [{ type: "text.delta", text: delta }] : [];
  }

  if (raw.type === "session.message.content.updated") {
    const content = Array.isArray(data.content) ? data.content : [];
    const events: FoundryEvent[] = [];
    for (const part of content) {
      const p = part as Record<string, unknown>;
      if (p.type !== "tool") continue;
      const event = translateToolPart(p);
      if (event) events.push(event);
    }
    return events;
  }

  return [];
}

export function createEventTranslator(): (raw: RawEvent) => FoundryEvent[] {
  const toolNames = new Map<string, string>();

  return (raw) => {
    const data = raw.data ?? {};
    const id = typeof data.id === "string" ? data.id : "";

    if (raw.type === "session.tool.input.started") {
      const name = typeof data.name === "string" ? data.name : "unknown";
      if (id.length > 0) toolNames.set(id, name);
      return [{ type: "tool.started", tool: name, input: {} }];
    }

    if (raw.type === "session.tool.success") {
      const tool = toolNames.get(id) ?? "unknown";
      return [{ type: "tool.completed", tool, result: { content: toolContentText(data.content) } }];
    }

    if (raw.type === "session.tool.failed") {
      const tool = toolNames.get(id) ?? "unknown";
      const error = (data.error ?? {}) as { message?: string };
      return [
        {
          type: "tool.failed",
          tool,
          error: new FoundryError({
            code: "RUN_FAILED",
            message: typeof error.message === "string" ? error.message : `Tool "${tool}" failed`,
          }),
        },
      ];
    }

    return translateRawEvent(raw);
  };
}

import type { ToolResult } from "../descriptors/tool";
import type { WorkflowEvent } from "../orchestration/events";
import type { FoundryError } from "../runtime/errors";
import type { FoundryEvent } from "../runtime/events";
import type { Json, JSONSchema } from "../types";

/** The plugin contract version accepted by this release. */
export const PLUGIN_API_VERSION = 1 as const;

/** The auth scheme the isolated proxy uses for one provider route. */
export type ProviderAuth =
  | { type: "bearer" }
  | { type: "header"; header: string; headers?: Record<string, string> }
  | { type: "query"; parameter: string }
  | { type: "none" };

/** A static API key, or a host-side source that can mint and refresh a token. */
export type CredentialSource =
  | string
  | {
      getToken(context: { signal: AbortSignal }): Promise<{
        token: string;
        expiresAt?: Date;
      }>;
    };

/** Token pricing in US dollars per million tokens. */
export interface ModelPricing {
  /** Input-token price per million tokens. */
  input: number;
  /** Output-token price per million tokens. */
  output: number;
  /** Optional cache read/write prices per million tokens. */
  cache?: {
    read?: number;
    write?: number;
  };
  /**
   * Optional context-size tiers. Each tier applies at or above its
   * `contextWindow` and overrides the base rates.
   */
  tiers?: Array<{
    contextWindow: number;
    input: number;
    output: number;
    cache?: {
      read?: number;
      write?: number;
    };
  }>;
}

/** What one model accepts and supports. */
export interface ModelCapabilities {
  /** Whether the model supports tool calls. */
  tools?: boolean;
  /** Accepted input modalities, such as `text`, `image`, `audio`, `video` or `pdf`. */
  input?: string[];
  /** Produced output modalities, such as `text` or `image`. */
  output?: string[];
  /** Whether the model accepts a temperature setting. */
  temperature?: boolean;
  /** Reasoning, effort and thinking-budget support. */
  reasoning?:
    | { supported: false }
    | {
        supported: true;
        /** Whether reasoning can be toggled on and off. */
        toggle?: boolean;
        /** Named effort levels, such as `low`, `medium` or `high`. */
        effort?: string[];
        /** A token budget range for reasoning. */
        budget?: { min?: number; max?: number };
      };
}

/** One selectable model variant, such as a fast or flex mode. */
export interface ModelVariant {
  /** The variant id used in a model selection. */
  id: string;
  /** Extra or replacement request headers. */
  headers?: Record<string, string>;
  /** Extra or replacement request body fields. */
  body?: Record<string, Json>;
  /** Provider or request settings applied to the variant. */
  settings?: Record<string, Json>;
}

/**
 * Metadata for one model supplied by a provider plugin or an unlisted provider.
 *
 * Metadata is trusted configuration, not a security boundary. It fills the
 * context, output, pricing, capability and variant fields that the agent
 * runtime cannot infer for a custom provider.
 */
export interface ModelMetadata {
  /** The upstream model id. */
  id: string;
  /** A human-readable display name. */
  name?: string;
  /** A model family label. */
  family?: string;
  /** The model type, such as `language`. */
  type?: string;
  /** The release date in `YYYY-MM-DD` form. */
  released?: string;
  /** Additional model ids exposed for the same upstream model. */
  aliases?: string[];
  /** The context window in tokens. */
  contextWindow: number;
  /** The maximum output tokens. */
  maxOutputTokens: number;
  /** The maximum input tokens when smaller than the context window. */
  maxInputTokens?: number;
  /** Token pricing; used for budgets and telemetry when the provider omits cost. */
  pricing?: ModelPricing;
  /** Input/output modalities and feature support. */
  capabilities?: ModelCapabilities;
  /** Named variants offered by the model. */
  variants?: ModelVariant[];
}

/** One provider route contributed by a plugin. */
export interface ProviderRoute {
  /** The providerID used by the model policy and agent descriptors. */
  providerID: string;
  /** The upstream base URL; http(s) only, without credentials, query or fragment. */
  baseURL: string;
  /** The proxy model paths this route allows. */
  modelPaths: string[];
  /** How the proxy authenticates the upstream request. */
  auth: ProviderAuth;
  /** Required when auth is not `none`; a static key or a refreshing source. */
  credential?: CredentialSource;
  /**
   * An OpenCode catalog provider id to inherit models and metadata from, such
   * as `google-vertex`. When set, `models` is optional and the catalog supplies
   * defaults; explicit entries still override individual models.
   */
  canonical?: string;
  /**
   * An OpenCode provider adapter package, such as
   * `@ai-sdk/openai-compatible`. Omitted means the built-in/canonical
   * adapter.
   */
  package?: string;
  /**
   * Provider-level settings emitted after Foundry's `baseURL` and `apiKey`.
   * Trusted host configuration; the reserved `baseURL` and `apiKey` keys are
   * rejected so a route cannot replace the proxy origin or token.
   */
  settings?: Record<string, Json>;
  /**
   * Model metadata for the provider. Required for every model used on a
   * plugin-provided route without a `canonical` catalog source; missing
   * metadata fails as `MODEL_UNAVAILABLE` instead of silently using empty
   * limits or pricing.
   */
  models?: ModelMetadata[];
}

/** Context passed to a brokered tool handler. */
export interface BrokeredToolContext {
  /** Aborts on caller abort, budget stop, deadline, or channel loss. */
  signal: AbortSignal;
  /** The run that invoked the tool. */
  runID: string;
  /** The OpenCode session that invoked the tool. */
  sessionID: string;
  /** The agent descriptor resolved by the host for that session. */
  agentID: string;
  /** The unique id of this tool call. */
  callID: string;
  /** Best-effort progress; frames may be dropped after the call ends. */
  progress(status: string): void;
}

/** A self-contained ESM bundle and metadata for one sidecar brokered tool. */
export interface SidecarBrokeredTool {
  /**
   * Absolute host path to a self-contained ESM bundle for this tool. The
   * runtime copies only this file; no node_modules or host modules are mounted.
   */
  module: string;
  /** Named export (or `"default"`) implementing `BrokeredToolSidecarHandler`. */
  export: string;
  /** JSON-serializable non-secret options, at most 64 KiB. */
  options?: Json;
  /** Named credentials resolved host-side and delivered only to this tool. */
  credentials?: Record<string, string | CredentialSource>;
}

/** Context passed to a brokered tool handler running in a broker sidecar. */
export interface BrokeredToolSidecarContext extends BrokeredToolContext {
  /** The tool's serializable, non-secret options. */
  options: Json | undefined;
  /** Credentials declared for this tool and this call only. */
  credentials: Readonly<Record<string, string>>;
  /** HTTP(S) fetch constrained by the tool's egress policy and call bounds. */
  fetch: typeof fetch;
}

/** A brokered tool handler bundled for the broker sidecar. */
export type BrokeredToolSidecarHandler = (
  input: unknown,
  context: BrokeredToolSidecarContext,
) => Promise<ToolResult>;

/** One tool whose handler runs outside the agent container. */
export interface BrokeredTool {
  /** The model-visible tool name; it must not shadow a built-in or custom tool. */
  name: string;
  /** The model-visible description. */
  description: string;
  /** The JSON Schema for the tool input. */
  input: JSONSchema;
  /**
   * Legacy v1 host handler; honoured only with
   * `runtime.broker.mode: "host"`.
   */
  execute?(input: unknown, context: BrokeredToolContext): Promise<ToolResult>;
  /**
   * Sidecar handler descriptor; required with the default
   * `runtime.broker.mode: "sidecar"`.
   */
  sidecar?: SidecarBrokeredTool;
  /** An optional OpenCode tool namespace. */
  namespace?: string;
  /**
   * Whether a workflow `tool` step may call the handler directly. Defaults to
   * true; set false for a tool that requires an agent/session context.
   */
  workflow?: boolean;
  /**
   * Sidecar HTTP(S) egress policy: exact origins (`https://host[:port]`,
   * `http://host[:port]`) or bare hostnames (default HTTPS). Methods default to
   * `GET` and `HEAD`. In sidecar mode an omitted policy allows no network.
   * Legacy host-mode handlers keep their own policy and are not constrained by
   * this declaration.
   */
  egress?: { hosts: string[]; methods?: string[] };
  /** The call deadline; default 30_000, hard maximum 300_000. */
  timeoutMs?: number;
  /** The input size bound; default 64 KiB, hard maximum 1 MiB. */
  maxInputBytes?: number;
  /** The output size bound; default 256 KiB, hard maximum 4 MiB. */
  maxOutputBytes?: number;
  /**
   * Per-call sidecar request plus response body byte cap; default 1 MiB,
   * allowed 1..16 MiB. Legacy host-mode tools do not enforce it.
   */
  maxEgressBytes?: number;
}

/** A named step in the isolated executor boot timeline. */
export type ExecutorStep =
  | "image"
  | "reap"
  | "network"
  | "proxy"
  | "broker"
  | "agent"
  | "readiness"
  | "control"
  | "models"
  | "version";

/** A lifecycle event emitted by the isolated executor. */
export type ExecutorEvent =
  | { type: "executor.step.started"; executorID: string; step: ExecutorStep }
  | {
      type: "executor.step.completed";
      executorID: string;
      step: ExecutorStep;
      durationMs: number;
    }
  | {
      type: "executor.step.failed";
      executorID: string;
      step: ExecutorStep;
      durationMs: number;
      error: FoundryError;
    }
  | {
      type: "executor.version";
      executorID: string;
      image: string;
      imageDigest: string;
      opencodeVersion: string;
    };

/** The event streams an `EventSink` can subscribe to. */
export type SinkScope = "run" | "workflow" | "executor";

/** One event delivered to a plugin sink. */
export type SinkEvent =
  | {
      scope: "run";
      /** Always present, including a failure before `run.started`. */
      runID: string;
      /** Present when the run is a workflow step or verify run. */
      workflowID?: string;
      stepID?: string;
      parallelID?: string;
      event: FoundryEvent;
    }
  | { scope: "workflow"; event: WorkflowEvent }
  | { scope: "executor"; event: ExecutorEvent };

/** A synchronous, observer-only subscriber to runtime lifecycle events. */
export interface EventSink {
  /** Stable within the plugin; unique across plugins. */
  id: string;
  /** Omitted means every scope. */
  scopes?: readonly SinkScope[];
  /** Exact `event.type` filter; omitted means every type in scope. */
  types?: readonly string[];
  /** Must not block; async work is the sink's responsibility. */
  onEvent(event: SinkEvent): void;
  /** Isolated diagnostics; a throw here is swallowed. */
  onError?(error: unknown, event: SinkEvent): void;
  /** Flush or close at `Foundry.close()`; bounded and error-isolated. */
  close?(): void | Promise<void>;
}

/** One installed plugin. A plugin must declare at least one section. */
export interface FoundryPlugin {
  /** Stable identity, e.g. "atypica.vertex"; unique across the config. */
  id: string;
  /** The contract version accepted by this release. */
  apiVersion: 1;
  /** Provider routes contributed by the plugin. */
  providerRoutes?: ProviderRoute[];
  /** Tools whose handlers run outside the agent container. */
  brokeredTools?: BrokeredTool[];
  /** Lifecycle event subscribers. */
  sinks?: EventSink[];
}

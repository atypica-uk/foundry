import type { AgentDescriptor } from "../descriptors/agent";
import type { ModelPolicy, ModelSets } from "../descriptors/model";
import type { ToolDescriptor } from "../descriptors/tool";
import type {
  CredentialSource,
  FoundryPlugin,
  ModelMetadata,
} from "../plugins/contract";
import type { RetryConfig } from "../runtime/resilience";
import type { BrokerRuntimeOptions } from "./broker";

export type { BrokerMode, BrokerRuntimeOptions } from "./broker";
export {
  DEFAULT_BROKER_CPUS,
  DEFAULT_BROKER_MEMORY_MB,
  DEFAULT_BROKER_MODE,
  DEFAULT_BROKER_PIDS_LIMIT,
  resolveBrokerRuntimeOptions,
} from "./broker";

/** The isolated workspace path, optionally mounted read-only for review/audit runs. */
export interface IsolatedWorkspaceOptions {
  /** The absolute host directory mounted at `/workspace`. */
  path: string;
  /** Mount the workspace read-only. Defaults to `false`. */
  readOnly?: boolean;
}

/** Options for the credential-free container runtime; the agent has no network and uses an executor-owned Unix-socket IPC directory. */
export interface IsolatedRuntimeOptions {
  mode: "isolated";
  image?: string;
  /**
   * Pull the packaged default image by digest when it is absent. Custom
   * `image` values are never pulled. Defaults to true.
   */
  pull?: boolean;
  /**
   * Root directory for the isolated IPC directory. Use a path on a volume
   * shared by the host process and a sibling Docker-in-Docker daemon. Must be
   * an absolute, existing directory outside the workspace.
   */
  ipcRoot?: string;
  containerCommand?: string;
  /** The workspace path, or an object enabling a read-only mount. */
  workspace?: string | IsolatedWorkspaceOptions;
  /** Extra labels applied to the agent/proxy containers and network; keys must not start with `foundry.`. */
  labels?: Record<string, string>;
  proxy?: {
    providerBaseURLs?: Record<string, string>;
    credentials?: Record<string, string | CredentialSource>;
    /**
     * Emit one bounded, redacted JSON diagnostic line per proxy request to
     * the proxy container's stderr. Defaults to `false`.
     */
    logRequests?: boolean;
  };
  /**
   * Model metadata for plugin-provided routes and explicit unlisted providers,
   * keyed by providerID. Entries override plugin route metadata for the same
   * model id. Every model used on a provider without a built-in registry entry
   * must have metadata.
   */
  modelMetadata?: Record<string, ModelMetadata[]>;
  /**
   * Host skill directories mounted read-only into the agent container and
   * exposed to OpenCode. Paths must be absolute, existing directories outside
   * the workspace.
   */
  skills?: string[];
  /**
   * Trusted OpenCode plugins already present in a custom image. Paths must be
   * under `/opt/foundry/plugins/`; `tools` lists the tool names the guard may
   * allow. Opt-in and never pulled.
   */
  extraPlugins?: Array<{ path: string; tools?: string[] }>;
  /**
   * What the isolated runtime does when a run uses a model with no declared
   * price. `"warn"` (default) reports the cost as unknown and continues;
   * `"fail"` refuses with `INVALID_DESCRIPTOR` before a provider call.
   */
  pricing?: { onUnknownCost?: "warn" | "fail" };
  /**
   * Brokered-tool execution mode and sidecar resource limits. `mode` defaults
   * to `"sidecar"`; `"host"` is the explicit legacy v1 compatibility mode.
   */
  broker?: BrokerRuntimeOptions;
}

/** What the isolated runtime does when a run uses a model with no declared price. */
export type UnknownCostPolicy = "warn" | "fail";

/** The resolved unknown-cost policy for the isolated runtime. */
export interface ResolvedPricingOptions {
  onUnknownCost: UnknownCostPolicy;
}

/** Options for the one-shot capture sandbox used by embedded and client modes. */
export interface HostCaptureOptions {
  /** The container CLI executable; defaults to `docker`. */
  containerCommand?: string;
  /** The image running the capture CLI; defaults to the locally built isolated image. */
  image?: string;
  /** The total capture timeout inside the container; defaults to 15 seconds. */
  timeoutMs?: number;
}

/** How the foundation connects to OpenCode: an embedded in-process host, a client to an external server, or an isolated container. */
export type RuntimeOptions =
  | { mode: "embedded"; captureSandbox?: HostCaptureOptions }
  | {
      mode: "client";
      baseURL: string;
      headers?: Record<string, string>;
      captureSandbox?: HostCaptureOptions;
    }
  | IsolatedRuntimeOptions;

/** Agents as inline descriptors or a directory of markdown agents. */
export type AgentsConfig = AgentDescriptor[] | string;

/** The top-level configuration for `createFoundry`. */
export interface FoundryConfig {
  modelPolicy: ModelPolicy;
  /** Named, task-specific ordered fallback lists referenced with `{ set: "name" }`. */
  modelSets?: ModelSets;
  agents?: AgentsConfig;
  tools?: ToolDescriptor[];
  /** Host-side plugin extensions; provider routes and brokered tools are isolated-only. */
  plugins?: FoundryPlugin[];
  runtime?: RuntimeOptions;
  /** Check every configured model against the host before the first run in a directory. Defaults to `true`. */
  validateModels?: boolean;
  /** Retry policy for transient run failures; resolved against the defaults at creation. */
  retry?: Partial<RetryConfig>;
}

/** Returns a typed `FoundryConfig` unchanged. Use it in `foundry.config.ts` with `loadFoundryConfig`. */
export function defineConfig(config: FoundryConfig): FoundryConfig {
  return config;
}

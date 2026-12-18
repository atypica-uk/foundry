import { randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import type {
  IsolatedRuntimeOptions,
  IsolatedWorkspaceOptions,
  ResolvedPricingOptions,
} from "../../config/config";
import {
  resolveBrokerRuntimeOptions,
  type ResolvedBrokerRuntimeOptions,
} from "../../config/broker";
import type { AgentDescriptor } from "../../descriptors/agent";
import {
  resolveModels,
  type ModelPolicy,
  type ModelSets,
} from "../../descriptors/model";
import type { ToolDescriptor } from "../../descriptors/tool";
import type {
  BrokeredTool,
  CredentialSource,
  ModelMetadata,
  ProviderRoute,
} from "../../plugins/contract";
import { parseModelMetadataList } from "../../plugins/modelMetadata";
import { parseEgressOrigin, validateEgressMethods } from "../../plugins/egress";
import type { Json } from "../../types";
import { FoundryError } from "../errors";
import isolatedImageConfig from "../../isolated-image.json";

export type { IsolatedRuntimeOptions };

/** The locally built development image. */
export const LOCAL_ISOLATED_IMAGE = "foundry/isolated:dev";

const packagedImage = isolatedImageConfig as {
  image: string;
  digest?: string | null;
};

/**
 * Resolves the packaged default image reference. A digest pins the public
 * image; without one (a source checkout), the local development image is used.
 */
export function resolveDefaultIsolatedImage(
  image: string,
  digest: string | null | undefined,
): string {
  return typeof digest === "string" && digest !== ""
    ? `${image}@${digest}`
    : LOCAL_ISOLATED_IMAGE;
}

/** The default isolated image: the packaged digest or the local development image. */
export const DEFAULT_ISOLATED_IMAGE = resolveDefaultIsolatedImage(
  packagedImage.image,
  packagedImage.digest,
);

/** The default container command. */
export const DEFAULT_CONTAINER_COMMAND = "docker";

/** How the proxy attaches credentials to an upstream provider request. */
export type ProviderAuth =
  | { type: "bearer" }
  | { type: "header"; header: string; headers?: Record<string, string> }
  | { type: "query"; parameter: string }
  | { type: "none" };

/** One provider's upstream URL, credential source, auth scheme and allowed model paths. */
export interface ProviderRegistryEntry {
  baseURL: string;
  envVar: string;
  auth: ProviderAuth;
  modelPaths: string[];
}

/** The upstream providers the proxy can reach without an explicit override. */
export const PROVIDER_REGISTRY: Record<string, ProviderRegistryEntry> = Object.assign(
  Object.create(null) as Record<string, ProviderRegistryEntry>,
  {
    openai: {
      baseURL: "https://api.openai.com/v1",
      envVar: "OPENAI_API_KEY",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/responses", "/models"],
    },
    anthropic: {
      baseURL: "https://api.anthropic.com/v1",
      envVar: "ANTHROPIC_API_KEY",
      auth: {
        type: "header",
        header: "x-api-key",
        headers: { "anthropic-version": "2023-06-01" },
      },
      modelPaths: ["/messages", "/models"],
    },
    openrouter: {
      baseURL: "https://openrouter.ai/api/v1",
      envVar: "OPENROUTER_API_KEY",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/models"],
    },
    google: {
      baseURL: "https://generativelanguage.googleapis.com/v1beta",
      envVar: "GOOGLE_GENERATIVE_AI_API_KEY",
      auth: { type: "query", parameter: "key" },
      modelPaths: [
        "/models/*:generateContent",
        "/models/*:streamGenerateContent",
        "/models/*:countTokens",
        "/models",
      ],
    },
    mistral: {
      baseURL: "https://api.mistral.ai/v1",
      envVar: "MISTRAL_API_KEY",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/models"],
    },
  } satisfies Record<string, ProviderRegistryEntry>,
);

/** One host skill directory and its read-only container target. */
export interface ResolvedIsolatedSkill {
  source: string;
  target: string;
}

/** One trusted extra OpenCode plugin and the tool names the guard may allow. */
export interface ResolvedIsolatedPlugin {
  path: string;
  tools: string[];
}

const CANONICAL_PROVIDER_ALIASES: Record<string, string> = {
  googleVertex: "google-vertex",
};

/** Normalizes legacy OpenCode catalog provider ids to their current form. */
export function normalizeCanonicalProviderID(providerID: string): string {
  return CANONICAL_PROVIDER_ALIASES[providerID] ?? providerID;
}

/** A resolved provider route used by the proxy and the generated config. */
export interface ResolvedProviderRoute {
  baseURL: string;
  auth: ProviderAuth;
  modelPaths: string[];
  /** An OpenCode catalog provider id to inherit models and metadata from. */
  canonical?: string;
  /** An OpenCode provider adapter package. */
  package?: string;
  /** Provider-level settings, merged before Foundry's baseURL and apiKey. */
  settings?: Record<string, Json>;
  /**
   * Declared model metadata keyed by canonical model id. Present when a plugin
   * route or runtime option supplies it; required for custom providers without
   * a `canonical` catalog source.
   */
  models?: Record<string, ModelMetadata>;
}

/** The fully resolved isolated runtime configuration, with per-instance secrets and names. */
export interface ResolvedIsolatedConfig {
  instanceID: string;
  image: string;
  /** Whether the packaged default image may be pulled when it is absent. */
  pull: boolean;
  /** Whether the image is the packaged default; custom images are never pulled. */
  defaultImage: boolean;
  command: string;
  workspace: string;
  /** Whether the workspace is bind-mounted read-only into the agent container. */
  workspaceReadOnly: boolean;
  /** The configured root for the isolated IPC directory, when set. */
  ipcRoot?: string;
  /** Extra caller-supplied labels applied to containers and the network. */
  labels: Record<string, string>;
  serverPassword: string;
  proxyToken: string;
  controlToken: string;
  /** The broker token; present only when brokered tools are configured. */
  brokerToken?: string;
  /** The broker sidecar token; present only when brokered tools are configured. */
  sidecarToken?: string;
  /** Whether the proxy emits bounded, redacted per-request diagnostics. */
  proxyLogRequests: boolean;
  /** The resolved broker execution mode and sidecar resource limits. */
  broker: ResolvedBrokerRuntimeOptions;
  /** What the runtime does when a selected model declares no price. */
  pricing: ResolvedPricingOptions;
  /** Host skill directories mounted read-only into the agent container. */
  skills?: ResolvedIsolatedSkill[];
  /** Trusted extra OpenCode plugins already present in the image. */
  extraPlugins?: ResolvedIsolatedPlugin[];
  routes: Record<string, ResolvedProviderRoute>;
  credentials: Record<string, string | CredentialSource>;
  containerName: string;
  proxyName: string;
  brokerName: string;
  networkName: string;
}

function invalid(message: string, cause?: unknown): never {
  throw new FoundryError({
    code: "INVALID_DESCRIPTOR",
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function unavailable(message: string): never {
  throw new FoundryError({
    code: "MODEL_UNAVAILABLE",
    message,
    kind: "model_unavailable",
  });
}

function resolveRuntimeModelMetadata(
  value: unknown,
): Record<string, ModelMetadata[]> {
  if (value === undefined) return Object.create(null) as Record<string, ModelMetadata[]>;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid('Isolated runtime option "modelMetadata" must be a record of metadata lists');
  }
  const metadata: Record<string, ModelMetadata[]> = Object.create(null);
  for (const [providerID, list] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-zA-Z0-9._-]+$/.test(providerID)) {
      invalid(
        `Isolated runtime option "modelMetadata" has an invalid provider id "${providerID}"`,
      );
    }
    metadata[providerID] = parseModelMetadataList(
      list,
      `Isolated runtime option "modelMetadata.${providerID}"`,
    );
  }
  return metadata;
}

function mergeModelMetadata(
  providerID: string,
  pluginModels: readonly ModelMetadata[] | undefined,
  runtimeModels: readonly ModelMetadata[] | undefined,
): Map<string, ModelMetadata> {
  const merged = new Map<string, ModelMetadata>();
  for (const model of pluginModels ?? []) merged.set(model.id, model);
  for (const model of runtimeModels ?? []) merged.set(model.id, model);

  const names = new Map<string, string>();
  for (const model of merged.values()) {
    for (const name of [model.id, ...(model.aliases ?? [])]) {
      const existing = names.get(name);
      if (existing !== undefined && existing !== model.id) {
        invalid(
          `Provider "${providerID}" model metadata name "${name}" collides between "${existing}" and "${model.id}"`,
        );
      }
      names.set(name, model.id);
    }
  }
  return merged;
}

const PROVIDER_PACKAGE_PATTERN = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const MAX_PROVIDER_SETTINGS_KEYS = 32;
const MAX_PROVIDER_SETTINGS_BYTES = 16 * 1024;

function resolveProviderPackage(providerID: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !PROVIDER_PACKAGE_PATTERN.test(value)) {
    invalid(`Provider "${providerID}" package must be an npm package name`);
  }
  return value;
}

function resolveProviderSettings(
  providerID: string,
  value: unknown,
): Record<string, Json> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(`Provider "${providerID}" settings must be an object`);
  }
  const settings = value as Record<string, Json>;
  const entries = Object.entries(settings);
  if (entries.length > MAX_PROVIDER_SETTINGS_KEYS) {
    invalid(
      `Provider "${providerID}" settings must have at most ${MAX_PROVIDER_SETTINGS_KEYS} keys`,
    );
  }
  for (const [key] of entries) {
    if (key.toLowerCase() === "baseurl" || key.toLowerCase() === "apikey") {
      invalid(`Provider "${providerID}" settings cannot override reserved key "${key}"`);
    }
  }
  try {
    if (Buffer.byteLength(JSON.stringify(settings), "utf8") > MAX_PROVIDER_SETTINGS_BYTES) {
      invalid(`Provider "${providerID}" settings must be at most ${MAX_PROVIDER_SETTINGS_BYTES} bytes`);
    }
  } catch (error) {
    invalid(`Provider "${providerID}" settings must be JSON-serializable`, error);
  }
  return settings;
}

function isOAuthShaped(value: string): boolean {
  const trimmed = value.trim();
  if (/^oauth2?:/i.test(trimmed)) return true;
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    return ["access_token", "refresh_token", "token_type", "client_id", "oauth"].some(
      (key) => key in record,
    );
  } catch {
    return false;
  }
}

function assertCredential(providerID: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    invalid(`Provider "${providerID}" credential must be a non-empty API key`);
  }
  if (isOAuthShaped(value)) {
    invalid(
      `Provider "${providerID}" uses an OAuth or external credential; use a getToken source`,
    );
  }
  return value;
}

function assertCredentialSource(
  providerID: string,
  value: unknown,
): string | CredentialSource {
  if (typeof value === "string") return assertCredential(providerID, value);
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  ) {
    const keys = Object.keys(value);
    if (
      keys.length === 1 &&
      keys[0] === "getToken" &&
      typeof (value as { getToken?: unknown }).getToken === "function"
    ) {
      return value as CredentialSource;
    }
  }
  invalid(
    `Provider "${providerID}" credential must be a non-empty API key or a getToken source`,
  );
}

function assertBaseURL(providerID: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    invalid(`Provider "${providerID}" base URL is not a valid URL`, error);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    invalid(`Provider "${providerID}" base URL must use http or https`);
  }
  if (url.username !== "" || url.password !== "") {
    invalid(
      `Provider "${providerID}" base URL contains embedded credentials; use proxy.credentials`,
    );
  }
  if (url.search !== "" || url.hash !== "") {
    invalid(`Provider "${providerID}" base URL must not contain a query or fragment`);
  }
  return value;
}

function systemHome(): string | undefined {
  try {
    const home = userInfo().homedir;
    if (home) return home;
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveHome(): string | undefined {
  const configured = process.env.HOME?.trim();
  let home: string | undefined;
  if (configured === undefined || configured === "") {
    home = systemHome();
    if (home === undefined) {
      try {
        home = homedir();
      } catch {
        home = undefined;
      }
    }
  } else {
    home = configured;
  }
  if (!home) return undefined;
  try {
    return realpathSync(home);
  } catch {
    return path.resolve(home);
  }
}

function resolveWorkspace(candidate: string): string {
  if (!path.isAbsolute(candidate)) {
    invalid(`Workspace must be an absolute path: ${candidate}`);
  }
  const resolved = path.resolve(candidate);
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    invalid(`Workspace does not exist: ${candidate}`, error);
  }
  if (stats.isSymbolicLink()) {
    invalid(`Workspace must not be a symlink: ${candidate}`);
  }
  if (!stats.isDirectory()) {
    invalid(`Workspace is not a directory: ${candidate}`);
  }

  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch (error) {
    invalid(`Workspace is not accessible: ${candidate}`, error);
  }
  if (canonical === path.parse(canonical).root) {
    invalid("Workspace must not be the filesystem root");
  }

  const home = resolveHome();
  if (home !== undefined) {
    if (canonical === home) invalid("Workspace must not be the home directory");
    if (home.startsWith(`${canonical}${path.sep}`)) {
      invalid("Workspace must not be an ancestor of the home directory");
    }
  }

  return canonical;
}

function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function resolveIpcRoot(value: unknown, workspace: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    invalid('Isolated runtime option "ipcRoot" must be a non-empty string');
  }
  if (!path.isAbsolute(value)) {
    invalid('Isolated runtime option "ipcRoot" must be an absolute path');
  }
  const resolved = path.resolve(value);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(resolved);
  } catch (error) {
    invalid(`Isolated runtime option "ipcRoot" does not exist: ${resolved}`, error);
  }
  if (!stats.isDirectory()) {
    invalid(`Isolated runtime option "ipcRoot" is not a directory: ${resolved}`);
  }
  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch (error) {
    invalid(`Isolated runtime option "ipcRoot" is not accessible: ${resolved}`, error);
  }
  if (within(workspace, canonical)) {
    invalid('Isolated runtime option "ipcRoot" must be outside the workspace');
  }
  if (within(canonical, workspace)) {
    invalid('Isolated runtime option "ipcRoot" must not contain the workspace');
  }
  try {
    accessSync(canonical, constants.W_OK);
  } catch (error) {
    invalid(`Isolated runtime option "ipcRoot" is not writable: ${canonical}`, error);
  }
  return canonical;
}

const MAX_SKILLS = 16;
const MAX_EXTRA_PLUGINS = 16;
const MAX_EXTRA_PLUGIN_TOOLS = 64;
const EXTRA_PLUGIN_ROOT = "/opt/foundry/plugins/";
const BUILTIN_PLUGIN_PATHS: ReadonlySet<string> = new Set([
  "/opt/foundry/plugins/guard",
  "/opt/foundry/plugins/git-tools",
  "/opt/foundry/plugins/broker",
]);

function resolveSkills(
  value: unknown,
  workspace: string,
): ResolvedIsolatedSkill[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    invalid('Isolated runtime option "skills" must be a non-empty array of paths');
  }
  if (value.length > MAX_SKILLS) {
    invalid(`Isolated runtime option "skills" must have at most ${MAX_SKILLS} entries`);
  }
  const seen = new Set<string>();
  const skills: ResolvedIsolatedSkill[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      invalid('Isolated runtime option "skills" entries must be non-empty strings');
    }
    if (!path.isAbsolute(entry)) {
      invalid(`Isolated runtime skill path must be absolute: ${entry}`);
    }
    const resolved = path.resolve(entry);
    let canonical: string;
    try {
      canonical = realpathSync(resolved);
    } catch (error) {
      invalid(`Isolated runtime skill path does not exist: ${entry}`, error);
    }
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(canonical);
    } catch (error) {
      invalid(`Isolated runtime skill path is not accessible: ${entry}`, error);
    }
    if (!stats.isDirectory()) {
      invalid(`Isolated runtime skill path is not a directory: ${entry}`);
    }
    if (canonical === path.parse(canonical).root) {
      invalid("Isolated runtime skill path must not be the filesystem root");
    }
    if (within(workspace, canonical) || within(canonical, workspace)) {
      invalid("Isolated runtime skill paths must be outside the workspace");
    }
    try {
      accessSync(canonical, constants.R_OK);
    } catch (error) {
      invalid(`Isolated runtime skill path is not readable: ${canonical}`, error);
    }
    if (seen.has(canonical)) {
      invalid(`Isolated runtime skill path is duplicated: ${canonical}`);
    }
    seen.add(canonical);
    skills.push({ source: canonical, target: `/opt/foundry/skills/${skills.length}` });
  }
  return skills;
}

function resolveExtraPlugins(value: unknown): ResolvedIsolatedPlugin[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    invalid('Isolated runtime option "extraPlugins" must be a non-empty array');
  }
  if (value.length > MAX_EXTRA_PLUGINS) {
    invalid(
      `Isolated runtime option "extraPlugins" must have at most ${MAX_EXTRA_PLUGINS} entries`,
    );
  }
  const seen = new Set<string>();
  const plugins: ResolvedIsolatedPlugin[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      invalid('Isolated runtime option "extraPlugins" entries must be objects');
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "path" && key !== "tools") {
        invalid(`Isolated runtime extra plugin has unknown key "${key}"`);
      }
    }
    if (typeof record.path !== "string" || record.path.trim() === "") {
      invalid('Isolated runtime extra plugin path must be a non-empty string');
    }
    if (
      !path.posix.isAbsolute(record.path) ||
      !record.path.startsWith(EXTRA_PLUGIN_ROOT) ||
      record.path.includes("..") ||
      /[\s\u0000-\u001f\u007f\\]/.test(record.path)
    ) {
      invalid(
        `Isolated runtime extra plugin path must be under ${EXTRA_PLUGIN_ROOT}: ${record.path}`,
      );
    }
    const pluginPath = path.posix.normalize(record.path).replace(/\/+$/, "");
    if (pluginPath === EXTRA_PLUGIN_ROOT.slice(0, -1) || BUILTIN_PLUGIN_PATHS.has(pluginPath)) {
      invalid(`Isolated runtime extra plugin path is reserved: ${record.path}`);
    }
    if (seen.has(pluginPath)) {
      invalid(`Isolated runtime extra plugin path is duplicated: ${pluginPath}`);
    }
    seen.add(pluginPath);
    let tools: string[] = [];
    if (record.tools !== undefined) {
      if (!Array.isArray(record.tools) || record.tools.length === 0) {
        invalid(`Isolated runtime extra plugin "${pluginPath}" tools must be a non-empty array`);
      }
      const names = new Set<string>();
      for (const tool of record.tools) {
        if (typeof tool !== "string" || !/^[A-Za-z0-9_-]+$/.test(tool)) {
          invalid(`Isolated runtime extra plugin "${pluginPath}" has an invalid tool name`);
        }
        if (names.has(tool)) {
          invalid(`Isolated runtime extra plugin "${pluginPath}" has duplicate tool "${tool}"`);
        }
        names.add(tool);
      }
      tools = [...names];
    }
    plugins.push({ path: pluginPath, tools });
  }
  const totalTools = plugins.reduce((total, plugin) => total + plugin.tools.length, 0);
  if (totalTools > MAX_EXTRA_PLUGIN_TOOLS) {
    invalid(
      `Isolated runtime extra plugin tools must total at most ${MAX_EXTRA_PLUGIN_TOOLS} names`,
    );
  }
  return plugins;
}

function credentialFor(
  providerID: string,
  explicit: Record<string, unknown>,
  envVar: string | undefined,
): string | CredentialSource {
  if (Object.hasOwn(explicit, providerID)) {
    return assertCredentialSource(providerID, explicit[providerID]);
  }
  const fromEnv = envVar === undefined ? undefined : process.env[envVar];
  if (typeof fromEnv !== "string" || fromEnv.trim() === "") {
    unavailable(`No API key configured for provider "${providerID}"`);
  }
  return assertCredential(providerID, fromEnv);
}

function collectModels(
  policy: ModelPolicy,
  agents: readonly AgentDescriptor[],
  modelSets: ModelSets,
): Record<string, string[]> {
  const models: Record<string, string[]> = Object.create(null);
  const add = (providerID: string, modelID: string) => {
    const list = models[providerID] ?? [];
    if (!list.includes(modelID)) list.push(modelID);
    models[providerID] = list;
  };
  for (const tier of Object.values(policy.tiers)) {
    for (const model of Array.isArray(tier) ? tier : [tier]) add(model.providerID, model.modelID);
  }
  for (const set of Object.values(modelSets)) {
    for (const model of set) add(model.providerID, model.modelID);
  }
  for (const agent of agents) {
    if (agent.model !== undefined) {
      for (const model of resolveModels(agent.model, policy, modelSets)) {
        add(model.providerID, model.modelID);
      }
    }
  }
  return models;
}

function assertOptionsShape(options: IsolatedRuntimeOptions): void {
  const record = options as unknown as Record<string, unknown>;
  if (Object.hasOwn(record, "network")) {
    invalid("Isolated mode always uses a no-network agent and an executor-owned IPC directory");
  }
  if (Object.hasOwn(record, "token")) {
    invalid("Isolated mode generates its own server password and proxy token");
  }
  const proxy = record.proxy as Record<string, unknown> | undefined;
  if (proxy && typeof proxy === "object") {
    if (Object.hasOwn(proxy, "network")) {
      invalid("Isolated mode always uses a no-network agent and an executor-owned IPC directory");
    }
    if (Object.hasOwn(proxy, "token")) {
      invalid("Isolated mode generates its own proxy token");
    }
  }
}

function assertStringOption(name: string, value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim() === "") {
    invalid(`Isolated runtime option "${name}" must be a non-empty string`);
  }
  return value;
}

function assertBooleanOption(
  name: string,
  value: unknown,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    invalid(`Isolated runtime option "${name}" must be a boolean`);
  }
  return value;
}

function resolvePricing(value: unknown): ResolvedPricingOptions {
  if (value === undefined) return { onUnknownCost: "warn" };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid('Isolated runtime option "pricing" must be an object');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "onUnknownCost") {
      invalid(`Isolated runtime option "pricing" has unknown key "${key}"`);
    }
  }
  if (!Object.hasOwn(record, "onUnknownCost")) return { onUnknownCost: "warn" };
  const onUnknownCost = record.onUnknownCost;
  if (onUnknownCost !== "warn" && onUnknownCost !== "fail") {
    invalid('Isolated runtime option "pricing.onUnknownCost" must be "warn" or "fail"');
  }
  return { onUnknownCost };
}

function resolveLabels(value: unknown): Record<string, string> {
  if (value === undefined) return Object.create(null) as Record<string, string>;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid('Isolated runtime option "labels" must be a record of strings');
  }
  const labels: Record<string, string> = Object.create(null);
  for (const [key, label] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) {
      invalid(`Isolated runtime option "labels" has an invalid key "${key}"`);
    }
    if (key.startsWith("foundry.")) {
      invalid('Isolated runtime option "labels" must not use the reserved "foundry." prefix');
    }
    if (typeof label !== "string" || label.trim() === "") {
      invalid(`Isolated runtime option "labels.${key}" must be a non-empty string`);
    }
    labels[key] = label;
  }
  return labels;
}

function resolveWorkspaceOption(value: unknown): {
  path: string;
  readOnly: boolean;
} {
  if (value === undefined) return { path: process.cwd(), readOnly: false };
  if (typeof value === "string") {
    if (value.trim() === "") {
      invalid('Isolated runtime option "workspace" must be a non-empty string');
    }
    return { path: value, readOnly: false };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid('Isolated runtime option "workspace" must be a string or an object');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "path" && key !== "readOnly") {
      invalid(`Isolated runtime option "workspace" has unknown key "${key}"`);
    }
  }
  const candidate = record as unknown as IsolatedWorkspaceOptions;
  if (typeof candidate.path !== "string" || candidate.path.trim() === "") {
    invalid('Isolated runtime option "workspace.path" must be a non-empty string');
  }
  if (candidate.readOnly !== undefined && typeof candidate.readOnly !== "boolean") {
    invalid('Isolated runtime option "workspace.readOnly" must be a boolean');
  }
  return { path: candidate.path, readOnly: candidate.readOnly ?? false };
}

function overrideURL(overrides: Record<string, unknown>, providerID: string): string | undefined {
  if (!Object.hasOwn(overrides, providerID)) return undefined;
  const value = overrides[providerID];
  return typeof value === "string" ? value : undefined;
}

const MAX_SIDECAR_MODULE_BYTES = 4 * 1024 * 1024;

function assertSidecarModuleFile(toolName: string, modulePath: string): void {
  let real: string;
  try {
    real = realpathSync(modulePath);
  } catch (error) {
    invalid(`Brokered tool "${toolName}" sidecar module does not exist: ${modulePath}`, error);
  }
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(real);
  } catch (error) {
    invalid(`Brokered tool "${toolName}" sidecar module is not accessible: ${modulePath}`, error);
  }
  if (!stats.isFile()) {
    invalid(`Brokered tool "${toolName}" sidecar module must be a regular file: ${modulePath}`);
  }
  if (stats.size > MAX_SIDECAR_MODULE_BYTES) {
    invalid(
      `Brokered tool "${toolName}" sidecar module exceeds ${MAX_SIDECAR_MODULE_BYTES} bytes: ${modulePath}`,
    );
  }
  try {
    accessSync(real, constants.R_OK);
  } catch (error) {
    invalid(`Brokered tool "${toolName}" sidecar module is not readable: ${modulePath}`, error);
  }
}

function validateBrokeredTools(
  tools: readonly BrokeredTool[],
  mode: ResolvedBrokerRuntimeOptions["mode"],
): void {
  for (const tool of tools) {
    if (mode === "sidecar") {
      if (tool.sidecar === undefined) {
        invalid(
          `Brokered tool "${tool.name}" requires a sidecar descriptor in sidecar broker mode; add its sidecar bundle or set runtime.broker.mode to "host"`,
        );
      }
      if (tool.egress !== undefined) {
        for (const host of tool.egress.hosts) {
          try {
            parseEgressOrigin(host);
          } catch (error) {
            invalid(
              `Brokered tool "${tool.name}" has an invalid egress host: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        if (tool.egress.methods !== undefined) {
          const issue = validateEgressMethods(tool.egress.methods);
          if (issue !== undefined) {
            invalid(`Brokered tool "${tool.name}" has invalid egress methods: ${issue}`);
          }
        }
      }
      assertSidecarModuleFile(tool.name, tool.sidecar.module);
    } else if (tool.execute === undefined) {
      invalid(
        `Brokered tool "${tool.name}" requires an execute handler in host broker mode; add execute or remove runtime.broker.mode "host"`,
      );
    }
  }
}

/**
 * Resolves and validates isolated runtime options against the model policy and agents.
 *
 * Rejects custom tools, agents whose only mutation tool is `patch`, OAuth-shaped
 * credentials, caller-supplied network or token fields, and unusable
 * workspaces. Missing provider keys and routes fail as `MODEL_UNAVAILABLE`.
 */
export function resolveIsolatedConfig(
  options: IsolatedRuntimeOptions,
  policy: ModelPolicy,
  agents: readonly AgentDescriptor[],
  tools: readonly ToolDescriptor[] = [],
  pluginRoutes: readonly ProviderRoute[] = [],
  brokeredTools: readonly BrokeredTool[] = [],
  modelSets: ModelSets = {},
): ResolvedIsolatedConfig {
  assertOptionsShape(options);
  const pricing = resolvePricing(options.pricing);

  if (tools.length > 0) {
    invalid("Custom tools are not supported in isolated mode");
  }
  for (const agent of agents) {
    const requested = agent.tools;
    if (requested?.includes("*")) {
      invalid(`Agent "${agent.id}" requests a wildcard tool allowlist, which is denied`);
    }
    if (
      requested?.includes("patch") &&
      !requested.includes("write") &&
      !requested.includes("edit")
    ) {
      invalid(
        `Agent "${agent.id}" requests patch without write or edit; patch is denied in isolated mode`,
      );
    }
  }

  const broker = resolveBrokerRuntimeOptions(options.broker);
  validateBrokeredTools(brokeredTools, broker.mode);

  const workspaceOption = resolveWorkspaceOption(options.workspace);
  const workspace = resolveWorkspace(workspaceOption.path);
  const workspaceReadOnly = workspaceOption.readOnly;
  const ipcRoot = resolveIpcRoot(options.ipcRoot, workspace);
  const labels = resolveLabels(options.labels);
  const skills = resolveSkills(options.skills, workspace);
  const extraPlugins = resolveExtraPlugins(options.extraPlugins);
  if (workspaceReadOnly) {
    for (const agent of agents) {
      const requested = agent.tools ?? [];
      if (requested.includes("write") || requested.includes("edit")) {
        invalid(
          `Agent "${agent.id}" requests write/edit tools, which are not supported with a read-only workspace`,
        );
      }
    }
  }
  const image = assertStringOption("image", options.image, DEFAULT_ISOLATED_IMAGE);
  const defaultImage = options.image === undefined;
  const pull = assertBooleanOption("pull", options.pull, true);
  const command = assertStringOption(
    "containerCommand",
    options.containerCommand,
    DEFAULT_CONTAINER_COMMAND,
  );

  const logRequests = assertBooleanOption(
    "proxy.logRequests",
    options.proxy?.logRequests,
    false,
  );
  const explicitCredentials = (options.proxy?.credentials ?? {}) as Record<string, unknown>;
  for (const [providerID, value] of Object.entries(explicitCredentials)) {
    assertCredentialSource(providerID, value);
  }

  const overrides = (options.proxy?.providerBaseURLs ?? {}) as Record<string, unknown>;
  for (const [providerID, value] of Object.entries(overrides)) {
    if (typeof value !== "string" || value.trim() === "") {
      invalid(`Provider "${providerID}" base URL must be a non-empty string`);
    }
    assertBaseURL(providerID, value);
  }

  const pluginRoutesByID: Record<string, ProviderRoute> = Object.create(null);
  const pluginModelsByID: Record<string, ModelMetadata[]> = Object.create(null);
  for (const route of pluginRoutes) {
    if (pluginRoutesByID[route.providerID] !== undefined) {
      invalid(`Duplicate plugin provider route "${route.providerID}"`);
    }
    pluginRoutesByID[route.providerID] = route;
    if (route.models !== undefined) {
      pluginModelsByID[route.providerID] = parseModelMetadataList(
        route.models,
        `Plugin provider route "${route.providerID}" models`,
      );
    }
  }
  const runtimeModelsByID = resolveRuntimeModelMetadata(options.modelMetadata);

  const credentials: Record<string, string | CredentialSource> = Object.create(null);
  const routes: Record<string, ResolvedProviderRoute> = Object.create(null);
  const models = collectModels(policy, agents, modelSets);

  for (const providerID of Object.keys(models)) {
    const registry = Object.hasOwn(PROVIDER_REGISTRY, providerID)
      ? PROVIDER_REGISTRY[providerID]
      : undefined;
    const pluginRoute = pluginRoutesByID[providerID];
    const override = overrideURL(overrides, providerID);
    const modelMetadata = mergeModelMetadata(
      providerID,
      pluginModelsByID[providerID],
      runtimeModelsByID[providerID],
    );
    const modelConfig =
      modelMetadata.size === 0
        ? {}
        : { models: Object.fromEntries(modelMetadata) as Record<string, ModelMetadata> };
    const providerPackage =
      pluginRoute?.package === undefined
        ? undefined
        : resolveProviderPackage(providerID, pluginRoute.package);
    const providerSettings =
      pluginRoute?.settings === undefined
        ? undefined
        : resolveProviderSettings(providerID, pluginRoute.settings);

    if (
      (pluginRoute !== undefined || registry === undefined) &&
      pluginRoute?.canonical === undefined
    ) {
      const declared = new Set<string>();
      for (const model of modelMetadata.values()) {
        declared.add(model.id);
        for (const alias of model.aliases ?? []) declared.add(alias);
      }
      for (const modelID of models[providerID] ?? []) {
        if (!declared.has(modelID)) {
          unavailable(
            `Provider "${providerID}" model "${modelID}" has no metadata; declare it on the provider route or runtime.modelMetadata`,
          );
        }
      }
    }

    if (pluginRoute !== undefined) {
      const baseURL =
        override === undefined
          ? assertBaseURL(providerID, pluginRoute.baseURL)
          : assertBaseURL(providerID, override);
      let credential: string | CredentialSource | undefined;
      if (Object.hasOwn(explicitCredentials, providerID)) {
        credential = assertCredentialSource(providerID, explicitCredentials[providerID]);
      } else if (pluginRoute.credential !== undefined) {
        credential = assertCredentialSource(providerID, pluginRoute.credential);
      } else if (pluginRoute.auth.type !== "none") {
        unavailable(`No credential configured for provider "${providerID}"`);
      }
      if (credential !== undefined) credentials[providerID] = credential;
      routes[providerID] = {
        baseURL,
        auth: pluginRoute.auth,
        modelPaths: [...pluginRoute.modelPaths],
        ...(pluginRoute.canonical === undefined
          ? {}
          : { canonical: normalizeCanonicalProviderID(pluginRoute.canonical) }),
        ...(providerPackage === undefined ? {} : { package: providerPackage }),
        ...(providerSettings === undefined ? {} : { settings: providerSettings }),
        ...modelConfig,
      };
      continue;
    }

    if (registry) {
      const baseURL = override === undefined ? registry.baseURL : assertBaseURL(providerID, override);
      const key = credentialFor(providerID, explicitCredentials, registry.envVar);
      credentials[providerID] = key;
      routes[providerID] = {
        baseURL,
        auth: registry.auth,
        modelPaths: [...registry.modelPaths],
        ...modelConfig,
      };
      continue;
    }

    if (providerID === "ollama") {
      if (override === undefined) {
        unavailable('Provider "ollama" requires an explicit proxy.providerBaseURLs.ollama route');
      }
      routes[providerID] = {
        baseURL: assertBaseURL(providerID, override),
        auth: { type: "none" },
        modelPaths: ["*"],
        ...modelConfig,
      };
      if (Object.hasOwn(explicitCredentials, providerID)) {
        credentials[providerID] = assertCredentialSource(
          providerID,
          explicitCredentials[providerID],
        );
      }
      continue;
    }

    if (override === undefined) {
      unavailable(
        `Provider "${providerID}" is not in the registry and requires proxy.providerBaseURLs`,
      );
    }
    const key = credentialFor(providerID, explicitCredentials, undefined);
    credentials[providerID] = key;
    routes[providerID] = {
      baseURL: assertBaseURL(providerID, override),
      auth: { type: "bearer" },
      modelPaths: ["*"],
      ...modelConfig,
    };
  }

  const instanceID = randomBytes(6).toString("hex");
  return {
    instanceID,
    image,
    pull,
    defaultImage,
    command,
    workspace,
    workspaceReadOnly,
    ...(ipcRoot === undefined ? {} : { ipcRoot }),
    labels,
    serverPassword: randomBytes(32).toString("base64url"),
    proxyToken: randomBytes(32).toString("base64url"),
    controlToken: randomBytes(32).toString("base64url"),
    ...(brokeredTools.length === 0
      ? {}
      : {
          brokerToken: randomBytes(32).toString("base64url"),
          sidecarToken: randomBytes(32).toString("base64url"),
        }),
    ...(skills === undefined ? {} : { skills }),
    ...(extraPlugins === undefined ? {} : { extraPlugins }),
    proxyLogRequests: logRequests,
    routes,
    credentials,
    broker,
    pricing,
    containerName: `foundry-${instanceID}-agent`,
    proxyName: `foundry-${instanceID}-proxy`,
    brokerName: `foundry-${instanceID}-broker`,
    networkName: `foundry-${instanceID}`,
  };
}

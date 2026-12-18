import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { FoundryConfig, HostCaptureOptions, RuntimeOptions } from "../config/config";
import { resolveBrokerRuntimeOptions } from "../config/broker";
import { defineAgent } from "../descriptors/agent";
import {
  defineModelPolicy,
  defineModelSets,
  type ModelPolicy,
} from "../descriptors/model";
import { defineTool, type ToolDescriptor } from "../descriptors/tool";
import type { FoundryPlugin } from "../plugins/contract";
import { resolvePlugins } from "../plugins/resolve";
import { FoundryError, isFoundryError } from "../runtime/errors";
import { MAX_HOST_CAPTURE_TIMEOUT_MS } from "../runtime/hostCapture";
import { resolveRetryConfig, type RetryConfig } from "../runtime/resilience";
import type { Json } from "../types";

/** The config filenames `loadFoundryConfig` looks for, in order, when no path is given. */
export const DEFAULT_FOUNDRY_CONFIG_FILES = Object.freeze([
  "foundry.config.ts",
  "foundry.config.mts",
  "foundry.config.js",
  "foundry.config.mjs",
] as const);

/** Options for {@link loadFoundryConfig}. */
export interface LoadFoundryConfigOptions {
  /** Directory to search for the default config filenames. Defaults to `process.cwd()`. */
  cwd?: string;
  /** An explicit config path, resolved against `cwd`. */
  path?: string;
}

const CONFIG_KEYS = new Set(
  Object.keys({
    modelPolicy: true,
    modelSets: true,
    agents: true,
    tools: true,
    plugins: true,
    runtime: true,
    retry: true,
    validateModels: true,
  } satisfies Record<keyof FoundryConfig, true>),
);

const RETRY_KEYS = new Set(["attempts", "baseDelayMs", "maxDelayMs"]);

const RUNTIME_MODE_KEYS: Record<RuntimeOptions["mode"], ReadonlySet<string>> = {
  embedded: new Set<keyof Extract<RuntimeOptions, { mode: "embedded" }>>([
    "mode",
    "captureSandbox",
  ]),
  client: new Set<keyof Extract<RuntimeOptions, { mode: "client" }>>([
    "mode",
    "baseURL",
    "headers",
    "captureSandbox",
  ]),
  isolated: new Set<keyof Extract<RuntimeOptions, { mode: "isolated" }>>([
    "mode",
    "image",
    "pull",
    "containerCommand",
    "ipcRoot",
    "workspace",
    "labels",
    "proxy",
    "modelMetadata",
    "skills",
    "extraPlugins",
    "broker",
  ]),
};

const CAPTURE_KEYS: ReadonlySet<string> = new Set<keyof HostCaptureOptions>([
  "containerCommand",
  "image",
  "timeoutMs",
]);
const PROXY_KEYS: ReadonlySet<string> = new Set<
  keyof NonNullable<Extract<RuntimeOptions, { mode: "isolated" }>["proxy"]>
>(["providerBaseURLs", "credentials", "logRequests"]);

function invalid(message: string, cause?: unknown, details?: Json): never {
  throw new FoundryError({
    code: "INVALID_DESCRIPTOR",
    message,
    ...(details === undefined ? {} : { details }),
    ...(cause === undefined ? {} : { cause }),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalidValue(path: string, label: string, error: unknown): never {
  if (isFoundryError(error)) {
    invalid(`Foundry config "${path}" has an invalid ${label}: ${error.message}`, error, error.details);
  }
  invalid(
    `Foundry config "${path}" has an invalid ${label}: ${
      error instanceof Error ? error.message : String(error)
    }`,
    error,
  );
}

function stringRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

function credentialRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((entry) => {
    if (typeof entry === "string") return true;
    if (!isPlainObject(entry)) return false;
    const keys = Object.keys(entry);
    return keys.length === 1 && keys[0] === "getToken" && typeof entry.getToken === "function";
  });
}

function validateCaptureSandbox(value: unknown): void {
  if (!isPlainObject(value)) invalid('"captureSandbox" must be an object');
  for (const key of Object.keys(value)) {
    if (!CAPTURE_KEYS.has(key)) {
      invalid(`"captureSandbox" has unknown key "${key}"`);
    }
  }
  for (const key of ["containerCommand", "image"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || value[key].trim() === "")) {
      invalid(`"captureSandbox.${key}" must be a non-empty string`);
    }
  }
  if (value.timeoutMs !== undefined) {
    const timeout = value.timeoutMs;
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout <= 0 ||
      timeout > MAX_HOST_CAPTURE_TIMEOUT_MS
    ) {
      invalid(
        `"captureSandbox.timeoutMs" must be an integer between 1 and ${MAX_HOST_CAPTURE_TIMEOUT_MS}`,
      );
    }
  }
}

function validateRuntime(value: unknown): RuntimeOptions {
  if (!isPlainObject(value)) invalid('"runtime" must be an object');
  const mode = value.mode;
  if (mode !== "embedded" && mode !== "client" && mode !== "isolated") {
    invalid('"runtime.mode" must be "embedded", "client" or "isolated"');
  }
  for (const key of Object.keys(value)) {
    if (!RUNTIME_MODE_KEYS[mode].has(key)) {
      invalid(`"runtime" has unknown key "${key}" for ${mode} mode`);
    }
  }
  if (mode === "client") {
    if (typeof value.baseURL !== "string" || value.baseURL.trim() === "") {
      invalid('"runtime.baseURL" is required in client mode');
    }
    if (value.headers !== undefined && !stringRecord(value.headers)) {
      invalid('"runtime.headers" must be a record of strings');
    }
  }
  if (value.captureSandbox !== undefined) {
    validateCaptureSandbox(value.captureSandbox);
  }
  if (mode === "isolated") {
    for (const key of ["image", "containerCommand"] as const) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || value[key].trim() === "")) {
        invalid(`"runtime.${key}" must be a non-empty string`);
      }
    }
    if (value.workspace !== undefined) {
      if (typeof value.workspace === "string") {
        if (value.workspace.trim() === "") {
          invalid('"runtime.workspace" must be a non-empty string');
        }
      } else if (isPlainObject(value.workspace)) {
        for (const key of Object.keys(value.workspace)) {
          if (key !== "path" && key !== "readOnly") {
            invalid(`"runtime.workspace" has unknown key "${key}"`);
          }
        }
        if (
          typeof value.workspace.path !== "string" ||
          value.workspace.path.trim() === ""
        ) {
          invalid('"runtime.workspace.path" must be a non-empty string');
        }
        if (
          value.workspace.readOnly !== undefined &&
          typeof value.workspace.readOnly !== "boolean"
        ) {
          invalid('"runtime.workspace.readOnly" must be a boolean');
        }
      } else {
        invalid('"runtime.workspace" must be a string or an object');
      }
    }
    if (value.labels !== undefined) {
      const labels = value.labels;
      if (!isPlainObject(labels)) {
        invalid('"runtime.labels" must be a record of strings');
      }
      for (const [key, label] of Object.entries(labels)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) {
          invalid(`"runtime.labels" has an invalid key "${key}"`);
        }
        if (key.startsWith("foundry.")) {
          invalid('"runtime.labels" must not use the reserved "foundry." prefix');
        }
        if (typeof label !== "string" || label.trim() === "") {
          invalid(`"runtime.labels.${key}" must be a non-empty string`);
        }
      }
    }
    if (value.proxy !== undefined) {
      if (!isPlainObject(value.proxy)) invalid('"runtime.proxy" must be an object');
      for (const key of Object.keys(value.proxy)) {
        if (!PROXY_KEYS.has(key)) {
          invalid(`"runtime.proxy" has unknown key "${key}"`);
        }
      }
      if (value.proxy.providerBaseURLs !== undefined && !stringRecord(value.proxy.providerBaseURLs)) {
        invalid('"runtime.proxy.providerBaseURLs" must be a record of strings');
      }
      if (value.proxy.credentials !== undefined && !credentialRecord(value.proxy.credentials)) {
        invalid('"runtime.proxy.credentials" must be a record of strings or getToken sources');
      }
      if (
        value.proxy.logRequests !== undefined &&
        typeof value.proxy.logRequests !== "boolean"
      ) {
        invalid('"runtime.proxy.logRequests" must be a boolean');
      }
    }
    if (value.broker !== undefined) {
      resolveBrokerRuntimeOptions(value.broker);
    }
  }
  return value as RuntimeOptions;
}

function validateRetry(value: unknown): Partial<RetryConfig> {
  if (!isPlainObject(value)) invalid('"retry" must be an object');
  for (const key of Object.keys(value)) {
    if (!RETRY_KEYS.has(key)) invalid(`"retry" has unknown key "${key}"`);
  }
  return resolveRetryConfig(value as Partial<RetryConfig>);
}

async function inspectFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    invalid(
      `Failed to inspect Foundry config candidate "${path}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }
}

async function findConfig(cwd: string): Promise<string> {
  for (const name of DEFAULT_FOUNDRY_CONFIG_FILES) {
    const candidate = join(cwd, name);
    if (await inspectFile(candidate)) return candidate;
  }
  invalid(
    `No Foundry config found in ${cwd} (looked for ${DEFAULT_FOUNDRY_CONFIG_FILES.join(", ")}; parent directories are not searched)`,
    undefined,
    { cwd, candidates: [...DEFAULT_FOUNDRY_CONFIG_FILES] },
  );
}

function validateConfig(value: unknown, path: string): FoundryConfig {
  if (!isPlainObject(value)) {
    invalid(`Foundry config "${path}" must default-export an object`);
  }
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key)) {
      invalid(
        `Foundry config "${path}" has unknown key "${key}" (allowed: ${[...CONFIG_KEYS].join(", ")})`,
      );
    }
  }
  if (value.modelPolicy === undefined) {
    invalid(`Foundry config "${path}" is missing "modelPolicy"`);
  }
  let modelPolicy: ModelPolicy;
  try {
    modelPolicy = defineModelPolicy(value.modelPolicy);
  } catch (error) {
    invalidValue(path, "modelPolicy", error);
  }

  let modelSets: FoundryConfig["modelSets"];
  if (value.modelSets !== undefined) {
    try {
      modelSets = defineModelSets(value.modelSets);
    } catch (error) {
      invalidValue(path, "modelSets", error);
    }
  }

  let agents: FoundryConfig["agents"];
  if (value.agents !== undefined) {
    if (typeof value.agents === "string") {
      agents = isAbsolute(value.agents)
        ? value.agents
        : resolve(dirname(path), value.agents);
    } else if (Array.isArray(value.agents)) {
      try {
        agents = value.agents.map((agent) => defineAgent(agent));
      } catch (error) {
        invalidValue(path, '"agents" entry', error);
      }
    } else {
      invalid(`Foundry config "${path}" has an invalid "agents" value`);
    }
  }

  let tools: FoundryConfig["tools"];
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools)) {
      invalid(`Foundry config "${path}" has an invalid "tools" value`);
    }
    try {
      tools = value.tools.map((tool) => defineTool(tool as ToolDescriptor));
    } catch (error) {
      invalidValue(path, '"tools" entry', error);
    }
  }

  let runtime: FoundryConfig["runtime"];
  if (value.runtime !== undefined) {
    try {
      runtime = validateRuntime(value.runtime);
    } catch (error) {
      invalidValue(path, "runtime", error);
    }
  }

  let plugins: FoundryConfig["plugins"];
  if (value.plugins !== undefined) {
    if (!Array.isArray(value.plugins)) {
      invalid(`Foundry config "${path}" has an invalid "plugins" value`);
    }
    try {
      plugins = resolvePlugins(value.plugins as FoundryPlugin[], {
        mode: runtime?.mode ?? "embedded",
        customToolNames: (tools ?? []).map((tool) => tool.name),
      }).plugins;
    } catch (error) {
      invalidValue(path, '"plugins" entry', error);
    }
  }

  let retry: FoundryConfig["retry"];
  if (value.retry !== undefined) {
    try {
      retry = validateRetry(value.retry);
    } catch (error) {
      invalidValue(path, "retry", error);
    }
  }

  if (value.validateModels !== undefined && typeof value.validateModels !== "boolean") {
    invalid(`Foundry config "${path}" has an invalid "validateModels" value`);
  }

  return {
    modelPolicy,
    ...(modelSets === undefined ? {} : { modelSets }),
    ...(agents === undefined ? {} : { agents }),
    ...(tools === undefined ? {} : { tools }),
    ...(plugins === undefined ? {} : { plugins }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(retry === undefined ? {} : { retry }),
    ...(value.validateModels === undefined
      ? {}
      : { validateModels: value.validateModels }),
  };
}

/**
 * Loads a `foundry.config.ts` (or `.mts`/`.js`/`.mjs`) project config.
 *
 * With no `path`, the default filenames are tried in `cwd` (default
 * `process.cwd()`); parent directories are not searched. The file must
 * default-export a {@link FoundryConfig}, usually via `defineConfig`. A relative
 * `agents` directory is resolved against the config file. The loader validates
 * the model policy, inline agents and tools, plugins, runtime options, retry
 * policy and `validateModels`. The module is imported once per process by
 * Node's module cache.
 *
 * `.ts`/`.mts`/`.mjs` configs are ESM; a `.js` config follows the nearest
 * package's module type. Node's built-in TypeScript stripping loads `.ts`
 * configs, so use plain TypeScript (no enums or namespaces) and explicit
 * extensions for relative imports. The nearest `package.json` must not declare
 * `"type": "commonjs"` for a `.ts` config; use `.mts` there.
 *
 * The config is code and runs with the caller's privileges. A discovered
 * `foundry.config.*` in an untrusted checkout is repository-controlled code;
 * pass an explicit trusted path or do not load one. Throws
 * `FoundryError("INVALID_DESCRIPTOR")` when the file is missing, unreadable,
 * malformed or fails validation.
 */
export async function loadFoundryConfig(
  options: LoadFoundryConfigOptions | string = {},
): Promise<FoundryConfig> {
  const normalized = typeof options === "string" ? { path: options } : options;
  const cwd = resolve(normalized.cwd ?? process.cwd());
  const path =
    normalized.path === undefined ? await findConfig(cwd) : resolve(cwd, normalized.path);
  if (!(await inspectFile(path))) {
    invalid(`Foundry config not found: ${path}`, undefined, { path });
  }

  let exported: unknown;
  try {
    const module = (await import(pathToFileURL(path).href)) as { default?: unknown };
    exported = module.default;
  } catch (error) {
    if (isFoundryError(error)) {
      invalid(`Failed to load Foundry config "${path}": ${error.message}`, error, error.details);
    }
    invalid(
      `Failed to load Foundry config "${path}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }
  if (exported === undefined) {
    invalid(`Foundry config "${path}" must default-export a FoundryConfig`);
  }
  return validateConfig(exported, path);
}

import { readFileSync, statSync } from "node:fs";
import {
  capabilityStatePath,
  isValidSessionID,
  parseCapabilityState,
  type CapabilityState,
} from "../capabilityState.js";
import {
  GUARD_MARKER,
  GUARD_PLUGIN_ID,
  gitEnv,
  isPathPermissionAction,
  isShellDenied,
  isToolDenied,
  requireGlobPattern,
  requireSearchPattern,
  resolveShellWorkdir,
  resolveToolPathRoots,
  scrubEnv,
  WORKSPACE_ROOT,
  GuardViolationError,
} from "./policy.js";

export { GUARD_MARKER, GUARD_PLUGIN_ID } from "./policy.js";

/** The registration handle returned by a plugin hook. */
export interface GuardHookRegistration {
  dispose: () => Promise<void> | void;
}

/** The tool event the guard inspects before execution. */
export interface GuardToolEvent {
  tool: string;
  input: unknown;
  codemode?: boolean;
  sessionID?: string;
  agent?: string;
}

/** The permission evaluation the guard maps to allow or deny. */
export interface GuardPermissionEvent {
  action: string;
  effect: "allow" | "deny" | "ask";
  resources: readonly string[];
  message?: string;
  sessionID?: string;
  agent?: string;
}

/** The shell creation event the guard rewrites. */
export interface GuardShellEvent {
  command: string;
  cwd: string;
  timeout?: number;
  shell?: string;
  env: Record<string, string | undefined>;
}

/** The subset of the real plugin context the guard needs. */
export interface GuardHookContext {
  location: { directory: string };
  tool: {
    hook: (
      name: "execute.before",
      callback: (event: GuardToolEvent) => void | Promise<void>,
    ) => Promise<GuardHookRegistration>;
  };
  permission: {
    hook: (
      name: "evaluate",
      callback: (event: GuardPermissionEvent) => void | Promise<void>,
    ) => Promise<GuardHookRegistration>;
  };
  shell: {
    hook: (
      name: "create.before",
      callback: (event: GuardShellEvent) => void | Promise<void>,
    ) => Promise<GuardHookRegistration>;
  };
}

/** One brokered tool whose aliases the guard must recognize. */
export interface GuardBrokeredTool {
  name?: string;
  namespace?: string;
  aliases?: string[];
}

/** The per-agent allowlist and denials mounted into the agent container. */
export interface GuardManifest {
  agents?: Record<string, { tools?: { allow?: string[]; deny?: string[] } }>;
  brokeredTools?: GuardBrokeredTool[];
  /** Tool names provided by trusted extra OpenCode plugins. */
  extraTools?: string[];
}

/** Options for building a guard instance. */
export interface GuardOptions {
  workspaceRoot?: string;
  manifestPath?: string;
  manifest?: GuardManifest;
  stateDirectory?: string;
}

/** The default read-only manifest mount path inside the agent image. */
export const DEFAULT_MANIFEST_PATH = "/opt/foundry/manifest.json";

/** The default capability state root inside the agent container. */
export const DEFAULT_CAPABILITY_STATE_DIRECTORY = "/run/foundry/state";

interface CachedCapabilityState {
  mtimeMs: number;
  size: number;
  state: CapabilityState;
}

type CapabilityLookup =
  | { kind: "baseline" }
  | { kind: "caps"; state: CapabilityState }
  | { kind: "invalid"; message: string };

function capabilityError(error: unknown): string {
  return error instanceof Error ? error.message : "capability state is not readable";
}

function capabilityLookup(state: CapabilityState): CapabilityLookup {
  return Object.keys(state).length === 0 ? { kind: "baseline" } : { kind: "caps", state };
}

function createCapabilityReader(stateDirectory: string): (sessionID?: string) => CapabilityLookup {
  const cache = new Map<string, CachedCapabilityState>();

  return (sessionID) => {
    if (sessionID === undefined || sessionID === "") {
      return { kind: "invalid", message: "a session id is required" };
    }
    if (!isValidSessionID(sessionID)) {
      return { kind: "invalid", message: `invalid session id: ${JSON.stringify(sessionID)}` };
    }

    let file: string;
    try {
      file = capabilityStatePath(stateDirectory, sessionID);
    } catch (error) {
      return { kind: "invalid", message: capabilityError(error) };
    }

    let info;
    try {
      info = statSync(file);
    } catch (error) {
      cache.delete(sessionID);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "baseline" };
      return {
        kind: "invalid",
        message: `capability state is not readable: ${capabilityError(error)}`,
      };
    }

    const cached = cache.get(sessionID);
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return capabilityLookup(cached.state);
    }

    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      cache.delete(sessionID);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "baseline" };
      return {
        kind: "invalid",
        message: `capability state is not readable: ${capabilityError(error)}`,
      };
    }

    let state: CapabilityState;
    try {
      state = parseCapabilityState(JSON.parse(text));
    } catch (error) {
      cache.delete(sessionID);
      return { kind: "invalid", message: capabilityError(error) };
    }

    cache.set(sessionID, { mtimeMs: info.mtimeMs, size: info.size, state });
    return capabilityLookup(state);
  };
}

/** The cleanup function the plugin API accepts from `setup`. */
export type GuardCleanup = () => Promise<void> | void;

/** The plugin definition the OpenCode loader expects. */
export interface GuardPlugin {
  id: string;
  marker: string;
  setup: (context: GuardHookContext) => Promise<GuardCleanup>;
}

function requireRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GuardViolationError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Loads and validates the per-agent manifest mounted at `path`. */
export function loadGuardManifest(path: string): GuardManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new GuardViolationError(`guard manifest is not readable: ${path}`);
  }
  const record = requireRecord(parsed, "guard manifest");
  if (record.agents !== undefined) requireRecord(record.agents, "guard manifest agents");
  return record as GuardManifest;
}

interface BrokerLookup {
  byAlias: Map<string, string>;
  aliases: Map<string, string[]>;
  namespaces: Set<string>;
}

function brokerLookup(manifest: GuardManifest): BrokerLookup {
  const byAlias = new Map<string, string>();
  const aliases = new Map<string, string[]>();
  const namespaces = new Set<string>();
  for (const tool of manifest.brokeredTools ?? []) {
    if (typeof tool.name !== "string" || tool.name === "") continue;
    const names = [tool.name, ...(tool.aliases ?? [])].filter(
      (name): name is string => typeof name === "string" && name !== "",
    );
    if (names.length === 0) continue;
    const unique = [...new Set(names)];
    aliases.set(tool.name, unique);
    for (const alias of unique) byAlias.set(alias, tool.name);
    if (typeof tool.namespace === "string" && tool.namespace !== "") {
      namespaces.add(tool.namespace);
    }
  }
  return { byAlias, aliases, namespaces };
}

function enforceAgentAllowlist(
  event: GuardToolEvent,
  manifest: GuardManifest,
  brokered?: string,
): void {
  if (typeof event.agent !== "string" || event.agent === "") {
    throw new GuardViolationError("tool call is missing an agent id");
  }
  const agent = manifest.agents?.[event.agent];
  if (agent === undefined) {
    throw new GuardViolationError(`agent is not present in the guard manifest: ${event.agent}`);
  }
  const allow = agent.tools?.allow;
  const allowed =
    Array.isArray(allow) &&
    (allow.includes(event.tool) ||
      (brokered !== undefined && allow.includes(brokered)));
  if (!allowed) {
    throw new GuardViolationError(
      `tool is not allowed for agent "${event.agent}": ${event.tool}`,
    );
  }
}

function enforceTool(
  event: GuardToolEvent,
  sessionDir: string,
  workspaceRoot: string,
  manifest: GuardManifest,
  readCapabilities: (sessionID?: string) => CapabilityLookup,
): void {
  const brokers = brokerLookup(manifest);
  const brokered = brokers.byAlias.get(event.tool);
  const extraTool = manifest.extraTools?.includes(event.tool) === true;
  enforceAgentAllowlist(event, manifest, brokered);
  if (brokered === undefined && !extraTool && isToolDenied(event.tool)) {
    throw new GuardViolationError(`tool is denied: ${event.tool}`);
  }

  const capabilities = readCapabilities(event.sessionID);
  if (capabilities.kind === "invalid") {
    throw new GuardViolationError(
      `session capability state is invalid: ${capabilities.message}`,
    );
  }
  const state = capabilities.kind === "caps" ? capabilities.state : undefined;
  if (state?.tools !== undefined) {
    const permitted =
      brokered === undefined
        ? state.tools.includes(event.tool)
        : (brokers.aliases.get(brokered) ?? [brokered]).some((alias) =>
            state.tools!.includes(alias),
          );
    if (!permitted) {
      throw new GuardViolationError(
        `tool is not allowed by the session capabilities: ${event.tool}`,
      );
    }
  }
  if (state?.allowShell === false && event.tool === "shell") {
    throw new GuardViolationError("shell is denied by the session capabilities");
  }

  if (brokered !== undefined || extraTool) {
    if (event.input === undefined) event.input = {};
    return;
  }

  const input = requireRecord(event.input, "tool input");

  if (event.tool === "glob") requireGlobPattern(input.pattern);
  if (event.tool === "grep") requireSearchPattern(input.pattern);

  if (event.tool === "shell") {
    if (typeof input.command !== "string") {
      throw new GuardViolationError("shell command must be a string");
    }
    const workdir = resolveShellWorkdir(sessionDir, input.workdir, workspaceRoot);
    if (isShellDenied(input.command, 0, { cwd: workdir, sessionDir, workspaceRoot })) {
      throw new GuardViolationError(`shell command is denied: ${input.command}`);
    }
    event.input = {
      ...input,
      workdir,
    };
    return;
  }

  event.input = {
    ...input,
    path: resolveToolPathRoots(sessionDir, input, state?.paths, workspaceRoot),
  };
}

function isPathShapedResource(resource: string): boolean {
  if (resource === "*" || resource.includes("://")) return false;
  return !/[*?[\]{}]/.test(resource);
}

function enforcePermission(
  event: GuardPermissionEvent,
  sessionDir: string,
  workspaceRoot: string,
  manifest: GuardManifest,
  readCapabilities: (sessionID?: string) => CapabilityLookup,
): void {
  if (event.effect === "deny") return;
  const brokers = brokerLookup(manifest);
  const brokered = brokers.byAlias.get(event.action);
  const extraTool = manifest.extraTools?.includes(event.action) === true;
  if (
    brokered === undefined &&
    !extraTool &&
    !brokers.namespaces.has(event.action) &&
    isToolDenied(event.action)
  ) {
    event.effect = "deny";
    event.message = `permission action is denied: ${event.action}`;
    return;
  }

  const capabilities = readCapabilities(event.sessionID);
  if (capabilities.kind === "invalid") {
    event.effect = "deny";
    event.message = `session capability state is invalid: ${capabilities.message}`;
    return;
  }

  if (
    capabilities.kind === "caps" &&
    capabilities.state.paths !== undefined &&
    isPathPermissionAction(event.action)
  ) {
    if (!Array.isArray(event.resources)) {
      event.effect = "deny";
      event.message = `permission resources are malformed: ${event.action}`;
      return;
    }
    for (const resource of event.resources) {
      if (typeof resource !== "string" || resource === "" || resource.includes("\0")) {
        event.effect = "deny";
        event.message = `permission resource is malformed: ${event.action}`;
        return;
      }
      if (!isPathShapedResource(resource)) continue;
      try {
        resolveToolPathRoots(
          sessionDir,
          { path: resource },
          capabilities.state.paths,
          workspaceRoot,
        );
      } catch {
        event.effect = "deny";
        event.message = `permission resource escapes the session capabilities: ${resource}`;
        return;
      }
    }
  }

  if (event.effect === "ask") {
    event.effect = "deny";
    event.message = `permission requires approval and is denied in isolated mode: ${event.action}`;
  }
}

function enforceShell(event: GuardShellEvent, sessionDir: string, workspaceRoot: string): void {
  if (typeof event.command !== "string") {
    throw new GuardViolationError("shell command must be a string");
  }
  const cwd = resolveShellWorkdir(sessionDir, event.cwd, workspaceRoot);
  if (isShellDenied(event.command, 0, { cwd, sessionDir, workspaceRoot })) {
    throw new GuardViolationError(`shell command is denied: ${event.command}`);
  }
  event.cwd = cwd;
  event.env = { ...scrubEnv(event.env ?? {}), ...gitEnv() };
}

/** Builds a guard plugin instance, optionally rooted at a test workspace. */
export function createGuard(options: GuardOptions = {}): GuardPlugin {
  const workspaceRoot =
    options.workspaceRoot ?? process.env.FOUNDRY_WORKSPACE_ROOT ?? WORKSPACE_ROOT;

  return {
    id: GUARD_PLUGIN_ID,
    marker: GUARD_MARKER,
    async setup(context) {
      const sessionDir = context.location.directory;
      const manifest =
        options.manifest ??
        loadGuardManifest(
          options.manifestPath ?? process.env.FOUNDRY_MANIFEST ?? DEFAULT_MANIFEST_PATH,
        );
      const readCapabilities = createCapabilityReader(
        options.stateDirectory ||
          process.env.FOUNDRY_CONTROL_STATE_DIR ||
          DEFAULT_CAPABILITY_STATE_DIRECTORY,
      );
      const registrations = await Promise.all([
        context.tool.hook("execute.before", async (event) =>
          enforceTool(event, sessionDir, workspaceRoot, manifest, readCapabilities),
        ),
        context.permission.hook("evaluate", async (event) =>
          enforcePermission(event, sessionDir, workspaceRoot, manifest, readCapabilities),
        ),
        context.shell.hook("create.before", async (event) =>
          enforceShell(event, sessionDir, workspaceRoot),
        ),
      ]);

      return async () => {
        for (const registration of registrations.reverse()) {
          await registration.dispose();
        }
      };
    },
  };
}

const guard = createGuard();

export default guard;

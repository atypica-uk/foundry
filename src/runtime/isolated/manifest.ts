import type { AgentDescriptor } from "../../descriptors/agent";
import {
  resolveModel,
  resolveModels,
  type ConcreteModel,
  type ModelPolicy,
  type ModelSets,
} from "../../descriptors/model";
import {
  normalizePermissionRules,
  permissionAction,
  type PermissionRule,
} from "../../descriptors/permission";
import type { BrokeredTool } from "../../plugins/contract";
import { FoundryError } from "../errors";

/** Tools that isolated phase 1 always denies, regardless of the agent descriptor. */
export const PHASE1_DENIED_TOOLS: readonly string[] = [
  "patch",
  "cd",
  "question",
  "form",
  "forms",
  "subagent",
  "task",
  "webfetch",
  "websearch",
  "browser",
  "mcp",
  "machine",
  "pty",
];

/** The file, search, shell and read-only Git tools isolated phase 1 permits. */
export const PHASE1_SAFE_TOOLS: readonly string[] = [
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "shell",
  "git_log",
  "git_show",
  "git_diff",
  "git_blame",
];

/** An agent's effective tool allowlist and the phase-1 denials that override it. */
export interface AgentToolAllowlist {
  allow: string[];
  deny: string[];
}

/** Everything the guard and the generated OpenCode config need for one agent. */
export interface AgentManifestEntry {
  id: string;
  system: string;
  description: string;
  mode: "primary" | "subagent";
  model: ConcreteModel;
  tools: AgentToolAllowlist;
  permissions: PermissionRule[];
}

/** One brokered tool and the names the guard may see for it. */
export interface BrokerManifestTool {
  name: string;
  namespace?: string;
  aliases: string[];
}

/** The isolated runtime's per-agent policy and provider model catalog. */
export interface AgentManifest {
  agents: Record<string, AgentManifestEntry>;
  models: Record<string, string[]>;
  deniedTools: string[];
  brokeredTools?: BrokerManifestTool[];
  /** Tool names provided by trusted extra OpenCode plugins. */
  extraTools?: string[];
}

/** The tool names a brokered tool may appear under in guard events. */
export function brokeredToolAliases(tool: BrokeredTool): string[] {
  const aliases = [tool.name];
  if (tool.namespace !== undefined) {
    aliases.push(`${tool.namespace}.${tool.name}`, `${tool.namespace}_${tool.name}`);
  }
  return [...new Set(aliases)];
}

function modelCandidates(
  policy: ModelPolicy,
  agents: readonly AgentDescriptor[],
  modelSets: ModelSets,
): ConcreteModel[] {
  const candidates: ConcreteModel[] = [];
  for (const tier of Object.values(policy.tiers)) {
    for (const model of Array.isArray(tier) ? tier : [tier]) candidates.push(model);
  }
  for (const set of Object.values(modelSets)) {
    candidates.push(...set);
  }
  for (const agent of agents) {
    if (agent.model !== undefined) {
      candidates.push(...resolveModels(agent.model, policy, modelSets));
    }
  }
  return candidates;
}

const DENY_ALL: PermissionRule = { action: "*", resource: "*", effect: "deny" };

function isDenyAll(rule: PermissionRule | undefined): boolean {
  return rule?.action === "*" && rule.resource === "*" && rule.effect === "deny";
}

function expandActions(
  action: string,
  brokered: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  return brokered.get(action) ?? [action];
}

function normalizePermissions(
  agent: AgentDescriptor,
  allow: readonly string[],
  brokered: ReadonlyMap<string, readonly string[]>,
): PermissionRule[] {
  if (agent.permissions && agent.permissions.length > 0) {
    const rules = normalizePermissionRules(agent.permissions)
      .flatMap((rule) =>
        expandActions(rule.action, brokered).map((action) => ({ ...rule, action })),
      )
      .map((rule) => ({
        ...rule,
        effect: rule.effect === "ask" ? "deny" : rule.effect,
      }));
    return isDenyAll(rules[0]) ? rules : [DENY_ALL, ...rules];
  }

  if (allow.length > 0) {
    const actions: string[] = [];
    for (const tool of allow) {
      for (const name of expandActions(tool, brokered)) {
        const action = permissionAction(name);
        if (!actions.includes(action)) actions.push(action);
      }
    }
    return [
      DENY_ALL,
      ...actions.map((action) => ({
        action,
        resource: "*",
        effect: "allow" as const,
      })),
    ];
  }

  return [DENY_ALL];
}

function allowlist(
  agent: AgentDescriptor,
  brokered: ReadonlyMap<string, readonly string[]>,
  extraTools: readonly string[],
): AgentToolAllowlist {
  const denied = new Set(PHASE1_DENIED_TOOLS);
  const safe = new Set([...PHASE1_SAFE_TOOLS, ...extraTools]);
  const requested = agent.tools ?? [];
  if (requested.includes("*")) {
    throw new FoundryError({
      code: "INVALID_DESCRIPTOR",
      message: `Agent "${agent.id}" requests a wildcard tool allowlist, which is denied`,
    });
  }

  const allow: string[] = [];
  const deniedRequests: string[] = [];
  for (const tool of requested) {
    if (denied.has(tool) || tool.startsWith("mcp__")) {
      deniedRequests.push(tool);
      continue;
    }
    if (safe.has(tool) || brokered.has(tool)) {
      allow.push(tool);
      continue;
    }
    deniedRequests.push(tool);
  }

  return {
    allow,
    deny: [...new Set([...PHASE1_DENIED_TOOLS, ...deniedRequests])],
  };
}

/** Builds the guard manifest and model catalog for a set of agents and a model policy. */
export function buildManifest(
  policy: ModelPolicy,
  agents: readonly AgentDescriptor[],
  brokeredTools: readonly BrokeredTool[] = [],
  modelSets: ModelSets = {},
  extraToolNames: readonly string[] = [],
): AgentManifest {
  const extraTools = [...new Set(extraToolNames)];
  const models: Record<string, string[]> = Object.create(null);
  for (const model of modelCandidates(policy, agents, modelSets)) {
    const list = models[model.providerID] ?? [];
    if (!list.includes(model.modelID)) list.push(model.modelID);
    models[model.providerID] = list;
  }

  const brokeredAliases = new Map<string, readonly string[]>(
    brokeredTools.map((tool) => [tool.name, brokeredToolAliases(tool)]),
  );
  const entries: Record<string, AgentManifestEntry> = Object.create(null);
  for (const agent of agents) {
    const tools = allowlist(agent, brokeredAliases, extraTools);
    entries[agent.id] = {
      id: agent.id,
      system: agent.system,
      description: agent.description,
      mode: agent.mode ?? "primary",
      model: resolveModel(agent.model, policy, modelSets),
      tools,
      permissions: normalizePermissions(agent, tools.allow, brokeredAliases),
    };
  }

  return {
    agents: entries,
    models,
    deniedTools: [...PHASE1_DENIED_TOOLS],
    ...(brokeredTools.length === 0
      ? {}
      : {
          brokeredTools: brokeredTools.map((tool) => ({
            name: tool.name,
            ...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
            aliases: brokeredToolAliases(tool),
          })),
        }),
    ...(extraTools.length === 0 ? {} : { extraTools }),
  };
}

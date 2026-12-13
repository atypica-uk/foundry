import type { AgentDescriptor } from "../descriptors/agent";
import { normalizePermissionRules, type PermissionRule } from "../descriptors/permission";
import type { ToolDescriptor } from "../descriptors/tool";
import { resolveModel } from "../descriptors/model";
import type { BridgePlan } from "./plan";

export interface BridgeAgentEditor {
  list(): unknown[];
  default(id: string | undefined): void;
  update(id: string, update: (agent: Record<string, unknown>) => void): void;
}

export interface BridgeToolEditor {
  list(): unknown[];
  namespace(ns: { name: string; description: string }): void;
  add(tool: Record<string, unknown>): void;
}

export interface BridgeModelEditor {
  list(): unknown[];
  default: { set(providerID: string, modelID: string): void };
}

export interface BridgeContextHookEvent {
  readonly agent: string;
  tools: Record<string, unknown>;
}

export interface BridgeSessionHook {
  hook(name: "context", handler: (event: BridgeContextHookEvent) => void): Promise<unknown>;
}

export interface BridgeContext {
  agent: { transform(cb: (editor: BridgeAgentEditor) => void): Promise<unknown> } & BridgeAgentEditor;
  tool: { transform(cb: (editor: BridgeToolEditor) => void): Promise<unknown> } & BridgeToolEditor;
  model: { transform(cb: (editor: BridgeModelEditor) => void): Promise<unknown> } & BridgeModelEditor;
  session: BridgeSessionHook;
}

export interface BridgePlugin {
  id: string;
  setup(ctx: BridgeContext): Promise<void>;
}

function defaultPermissions(): PermissionRule[] {
  return [{ action: "*", resource: "*", effect: "allow" }];
}

function toOpenCodeAgent(agent: AgentDescriptor, plan: BridgePlan): Record<string, unknown> {
  const model = resolveModel(agent.model, plan.policy, plan.modelSets);
  return {
    description: agent.description,
    system: agent.system,
    mode: agent.mode ?? "primary",
    model: { providerID: model.providerID, id: model.modelID },
    permissions:
      agent.permissions && agent.permissions.length > 0
        ? normalizePermissionRules(agent.permissions)
        : defaultPermissions(),
  };
}

function toOpenCodeTool(tool: ToolDescriptor): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    input: tool.input,
    execute: tool.execute,
    options: tool.namespace ? { namespace: tool.namespace } : {},
  };
}

export function createBridgePlugin(plan: BridgePlan): BridgePlugin {
  const allowlists = new Map<string, Set<string>>();
  for (const agent of plan.agents) {
    if (agent.tools) allowlists.set(agent.id, new Set(agent.tools));
  }

  return {
    id: "foundry.bridge",
    async setup(ctx) {
      await ctx.agent.transform((editor) => {
        for (const agent of plan.agents) {
          editor.update(agent.id, (draft) => {
            Object.assign(draft, toOpenCodeAgent(agent, plan));
          });
        }
      });

      if (plan.tools.length > 0) {
        await ctx.tool.transform((editor) => {
          for (const tool of plan.tools) {
            editor.add(toOpenCodeTool(tool));
          }
        });
      }

      await ctx.model.transform((editor) => {
        const fallback = resolveModel(undefined, plan.policy, plan.modelSets);
        editor.default.set(fallback.providerID, fallback.modelID);
      });

      await ctx.session.hook("context", (event) => {
        const allowed = allowlists.get(event.agent);
        if (!allowed) return;
        for (const name of Object.keys(event.tools)) {
          if (!allowed.has(name)) delete event.tools[name];
        }
      });
    },
  };
}

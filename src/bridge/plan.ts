import type { FoundryConfig } from "../config/config";
import type { AgentDescriptor } from "../descriptors/agent";
import type { ModelPolicy, ModelSets } from "../descriptors/model";
import type { ToolDescriptor } from "../descriptors/tool";
import { FoundryError } from "../runtime/errors";

export interface BridgePlan {
  agents: AgentDescriptor[];
  tools: ToolDescriptor[];
  policy: ModelPolicy;
  modelSets: ModelSets;
}

export function buildBridgePlan(
  config: FoundryConfig,
  agents: AgentDescriptor[],
): BridgePlan {
  return {
    agents,
    tools: config.tools ?? [],
    policy: config.modelPolicy,
    modelSets: config.modelSets ?? {},
  };
}

export function validateToolReferences(plan: BridgePlan): void {
  const seen = new Set<string>();
  for (const tool of plan.tools) {
    if (seen.has(tool.name)) {
      throw new FoundryError({
        code: "INVALID_DESCRIPTOR",
        message: `Duplicate custom tool name "${tool.name}"`,
      });
    }
    seen.add(tool.name);
  }
}

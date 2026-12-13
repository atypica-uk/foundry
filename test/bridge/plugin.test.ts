import { describe, expect, it } from "vitest";
import {
  createBridgePlugin,
  type BridgeAgentEditor,
  type BridgeContext,
  type BridgeContextHookEvent,
  type BridgeModelEditor,
  type BridgeToolEditor,
} from "../../src/bridge/plugin";
import { buildBridgePlan } from "../../src/bridge/plan";
import { defineAgent } from "../../src/descriptors/agent";
import { defineTool } from "../../src/descriptors/tool";

const policy = {
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced" as const,
};

function fakeContext() {
  const agents: Record<string, unknown> = {};
  const tools: Array<{ name: string }> = [];
  let defaultModel: { providerID: string; modelID: string } | undefined;
  const contextHooks: Array<(event: BridgeContextHookEvent) => void> = [];

  const agentEditor: BridgeAgentEditor = {
    list: () => Object.values(agents),
    default: () => {},
    update: (id, update) => {
      const agent = (agents[id] ??= {});
      update(agent as never);
    },
  };
  const toolEditor: BridgeToolEditor = {
    list: () => tools,
    namespace: () => {},
    add: (tool) => {
      tools.push(tool as { name: string });
    },
  };
  const modelEditor: BridgeModelEditor = {
    list: () => [],
    default: {
      set: (providerID, modelID) => {
        defaultModel = { providerID, modelID };
      },
    },
  };

  const ctx: BridgeContext = {
    agent: { ...agentEditor, transform: async (cb) => cb(agentEditor) },
    tool: { ...toolEditor, transform: async (cb) => cb(toolEditor) },
    model: { ...modelEditor, transform: async (cb) => cb(modelEditor) },
    session: {
      hook: async (_name, handler) => {
        contextHooks.push(handler);
      },
    },
  };
  return {
    ctx,
    agents,
    tools,
    getDefaultModel: () => defaultModel,
    runContextHook: (event: BridgeContextHookEvent) => {
      for (const handler of contextHooks) handler(event);
    },
  };
}

describe("createBridgePlugin", () => {
  it("registers each agent as an OpenCode agent", async () => {
    const agents = [defineAgent({ id: "architect", description: "d", system: "S", tools: ["read"] })];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    const architect = registered.architect as { description: string; system: string };
    expect(architect.description).toBe("d");
    expect(architect.system).toBe("S");
    expect((registered.architect as { model: unknown }).model).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
    });
  });

  it("resolves an agent model set to its first candidate", async () => {
    const agents = [
      defineAgent({
        id: "architect",
        description: "d",
        system: "S",
        model: { set: "find" },
      }),
    ];
    const plan = buildBridgePlan(
      {
        modelPolicy: policy,
        modelSets: {
          find: [
            { providerID: "kimchi", modelID: "kimi-k3" },
            { providerID: "anthropic", modelID: "claude-sonnet-4" },
          ],
        },
        agents,
      },
      agents,
    );
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    expect((registered.architect as { model: unknown }).model).toEqual({
      providerID: "kimchi",
      id: "kimi-k3",
    });
  });

  it("registers custom tools", async () => {
    const scan = defineTool({
      name: "security_scan",
      description: "scan",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    });
    const plan = buildBridgePlan({ modelPolicy: policy, tools: [scan] }, []);
    const { ctx, tools } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);
    expect(tools.map((t) => t.name)).toEqual(["security_scan"]);
  });

  it("nests a tool namespace under options", async () => {
    const scan = defineTool({
      name: "security_scan",
      description: "scan",
      input: { type: "object" },
      namespace: "acme",
      execute: async () => ({ content: "ok" }),
    });
    const plan = buildBridgePlan({ modelPolicy: policy, tools: [scan] }, []);
    const { ctx, tools } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);
    expect((tools[0] as { options?: { namespace?: string } }).options).toEqual({ namespace: "acme" });
  });

  it("sets the default model from the policy default tier", async () => {
    const plan = buildBridgePlan({ modelPolicy: policy }, []);
    const { ctx, getDefaultModel } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);
    expect(getDefaultModel()).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-4" });
  });

  it("scopes tools per agent via the context hook", async () => {
    const agents = [defineAgent({ id: "architect", description: "d", system: "S", tools: ["read"] })];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, runContextHook } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    const tools: Record<string, unknown> = { read: {}, bash: {} };
    runContextHook({ agent: "architect", tools });
    expect(Object.keys(tools)).toEqual(["read"]);
  });

  it("leaves tools unrestricted for agents without an allowlist", async () => {
    const agents = [defineAgent({ id: "free", description: "d", system: "S" })];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, runContextHook } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    const tools: Record<string, unknown> = { read: {}, bash: {} };
    runContextHook({ agent: "free", tools });
    expect(Object.keys(tools)).toEqual(["read", "bash"]);
  });

  it("defaults permissions to allow-all when the agent omits them", async () => {
    const agents = [
      defineAgent({ id: "architect", description: "d", system: "S", tools: ["read", "grep"] }),
    ];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    expect((registered.architect as { permissions: unknown }).permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
    ]);
  });

  it("defaults permissions to allow-all for agents without an allowlist", async () => {
    const agents = [defineAgent({ id: "free", description: "d", system: "S" })];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    expect((registered.free as { permissions: unknown }).permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
    ]);
  });

  it("defaults permissions to allow-all when the agent sets an empty list", async () => {
    const agents = [defineAgent({ id: "empty", description: "d", system: "S", permissions: [] })];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    expect((registered.empty as { permissions: unknown }).permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
    ]);
  });

  it("normalizes an explicit write permission to edit", async () => {
    const agents = [
      defineAgent({
        id: "writer",
        description: "d",
        system: "S",
        tools: ["write"],
        permissions: [{ action: "write", resource: "*", effect: "allow" }],
      }),
    ];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    expect((registered.writer as { permissions: unknown }).permissions).toEqual([
      { action: "edit", resource: "*", effect: "allow" },
    ]);
  });

  it("preserves an explicit ask effect instead of coercing it to deny", async () => {
    const agents = [
      defineAgent({
        id: "approver",
        description: "d",
        system: "S",
        tools: ["read"],
        permissions: [{ action: "read", resource: "*", effect: "ask" }],
      }),
    ];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    expect((registered.approver as { permissions: unknown }).permissions).toEqual([
      { action: "read", resource: "*", effect: "ask" },
    ]);
  });

  it("preserves explicit permissions over the default", async () => {
    const agents = [
      defineAgent({
        id: "locked",
        description: "d",
        system: "S",
        tools: ["read"],
        permissions: [{ action: "read", resource: "*", effect: "deny" }],
      }),
    ];
    const plan = buildBridgePlan({ modelPolicy: policy, agents }, agents);
    const { ctx, agents: registered } = fakeContext();

    await createBridgePlugin(plan).setup(ctx);

    expect((registered.locked as { permissions: unknown }).permissions).toEqual([
      { action: "read", resource: "*", effect: "deny" },
    ]);
  });
});

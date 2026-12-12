import { describe, expect, it } from "vitest";
import { defineAgent } from "../../../src/descriptors/agent";
import { generateOpenCodeConfig } from "../../../src/runtime/isolated/configFile";
import { buildManifest } from "../../../src/runtime/isolated/manifest";
import type { AgentManifest } from "../../../src/runtime/isolated/manifest";
import type { ResolvedIsolatedConfig } from "../../../src/runtime/isolated/config";

const policy = {
  tiers: {
    fast: { providerID: "openai", modelID: "gpt-4o-mini" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced" as const,
};

const agents = [
  defineAgent({ id: "architect", description: "plans", system: "You plan.", mode: "primary" }),
  defineAgent({
    id: "reviewer",
    description: "reviews",
    system: "You review.",
    mode: "subagent",
    model: { providerID: "openai", modelID: "gpt-4o-mini" },
    permissions: [{ action: "write", resource: "*", effect: "ask" }],
  }),
];

const resolved: ResolvedIsolatedConfig = {
  instanceID: "abc",
  image: "foundry/isolated:dev",
  pull: true,
  defaultImage: false,
  command: "docker",
  workspace: "/tmp/foundry-project",
  workspaceReadOnly: false,
  labels: {},
  serverPassword: "server-password-secret",
  proxyToken: "proxy-token-secret",
  controlToken: "control-token-secret",
  routes: {
    anthropic: {
      baseURL: "https://api.anthropic.com/v1",
      auth: {
        type: "header",
        header: "x-api-key",
        headers: { "anthropic-version": "2023-06-01" },
      },
      modelPaths: ["/messages", "/models"],
    },
    openai: {
      baseURL: "https://api.openai.com/v1",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/responses", "/models"],
    },
    openrouter: {
      baseURL: "https://openrouter.ai/api/v1",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/models"],
    },
  },
  credentials: {
    anthropic: "sk-ant-real-key",
    openai: "sk-openai-real-key",
    openrouter: "sk-or-real-key",
  },
  containerName: "foundry-abc-agent",
  proxyName: "foundry-abc-proxy",
  networkName: "foundry-abc",
};

describe("generateOpenCodeConfig", () => {
  it("emits valid JSON with the provider/agent/mcp/plugin shape", () => {
    const text = generateOpenCodeConfig(resolved, buildManifest(policy, agents));
    const config = JSON.parse(text) as Record<string, any>;

    expect(config.providers.anthropic.settings).toEqual({
      baseURL: "http://127.0.0.1:4097/anthropic",
      apiKey: "proxy-token-secret",
    });
    expect(config.providers.openai.settings).toEqual({
      baseURL: "http://127.0.0.1:4097/openai",
      apiKey: "proxy-token-secret",
    });
    expect(config.providers.openrouter.settings).toEqual({
      baseURL: "http://127.0.0.1:4097/openrouter",
      apiKey: "proxy-token-secret",
    });

    expect(config.providers.anthropic.models).toEqual({ "claude-sonnet-4": {} });
    expect(config.providers.openai.models).toEqual({ "gpt-4o-mini": {} });
    expect(config.providers.openrouter.models).toEqual({ big: {} });

    expect(config.agents.architect).toEqual({
      system: "You plan.",
      description: "plans",
      mode: "primary",
      model: { providerID: "anthropic", model: "claude-sonnet-4" },
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    expect(config.agents.reviewer).toEqual({
      system: "You review.",
      description: "reviews",
      mode: "subagent",
      model: { providerID: "openai", model: "gpt-4o-mini" },
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
    });

    expect(config.agents.architect.tools).toBeUndefined();
    expect(config.agents.reviewer.tools).toBeUndefined();
    expect(config.tools).toBeUndefined();
    expect(config.mcp).toEqual({});
    expect(config.plugins).toEqual([
      "/opt/foundry/plugins/guard",
      "/opt/foundry/plugins/git-tools",
    ]);
    expect(config.models).toBeUndefined();
  });

  it("emits derived permission rules for an agent that declares tools", () => {
    const declared = [
      defineAgent({
        id: "engineer",
        description: "builds",
        system: "You build.",
        tools: ["read", "write", "edit", "shell"],
      }),
    ];
    const config = JSON.parse(
      generateOpenCodeConfig(resolved, buildManifest(policy, declared)),
    ) as Record<string, any>;

    expect(config.agents.engineer.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "allow" },
    ]);
  });

  it("does not duplicate an explicit leading deny-all permission base", () => {
    const declared = [
      defineAgent({
        id: "explicit-deny",
        description: "denies by default",
        system: "You deny by default.",
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "*", effect: "allow" },
        ],
      }),
    ];
    const config = JSON.parse(
      generateOpenCodeConfig(resolved, buildManifest(policy, declared)),
    ) as Record<string, any>;

    expect(config.agents["explicit-deny"].permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ]);
  });

  it("never contains the real provider keys or the server password", () => {
    const text = generateOpenCodeConfig(resolved, buildManifest(policy, agents));

    expect(text).toContain("proxy-token-secret");
    expect(text).not.toContain("sk-ant-real-key");
    expect(text).not.toContain("sk-openai-real-key");
    expect(text).not.toContain("sk-or-real-key");
    expect(text).not.toContain("server-password-secret");
    expect(text).not.toContain("https://api.anthropic.com");
  });

  it("omits providers that are not routed", () => {
    const text = generateOpenCodeConfig(
      {
        ...resolved,
        routes: { anthropic: resolved.routes.anthropic! },
        credentials: { anthropic: resolved.credentials.anthropic! },
      },
      buildManifest(
        {
          tiers: {
            fast: { providerID: "anthropic", modelID: "claude-haiku" },
            balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
            powerful: { providerID: "anthropic", modelID: "claude-opus" },
          },
          defaultTier: "balanced",
        },
        agents,
      ),
    );
    const config = JSON.parse(text) as Record<string, any>;

    expect(Object.keys(config.providers)).toEqual(["anthropic"]);
    expect(config.providers.anthropic.models).toEqual({
      "claude-haiku": {},
      "claude-sonnet-4": {},
      "claude-opus": {},
    });
  });

  it("loads the broker plugin only when brokered tools exist", () => {
    const worker = defineAgent({
      id: "worker",
      description: "works",
      system: "You work.",
      tools: ["read", "lookup"],
    });
    const plain = JSON.parse(
      generateOpenCodeConfig(resolved, buildManifest(policy, [worker])),
    ) as Record<string, any>;
    expect(plain.plugins).toEqual([
      "/opt/foundry/plugins/guard",
      "/opt/foundry/plugins/git-tools",
    ]);

    const brokered = JSON.parse(
      generateOpenCodeConfig(
        resolved,
        buildManifest(policy, [worker], [
          {
            name: "lookup",
            description: "Look up documentation.",
            input: { type: "object" },
            execute: async () => ({ content: "ok" }),
          },
        ]),
      ),
    ) as Record<string, any>;
    expect(brokered.plugins).toEqual([
      "/opt/foundry/plugins/guard",
      "/opt/foundry/plugins/git-tools",
      "/opt/foundry/plugins/broker",
    ]);
  });

  it("emits own provider entries for prototype-looking IDs", () => {
    const routes = Object.create(null) as ResolvedIsolatedConfig["routes"];
    const models: Record<string, string[]> = Object.create(null);
    const protoID = "__proto__";
    const constructorID = "constructor";
    routes[protoID] = {
      baseURL: "https://custom.test/v1",
      auth: { type: "bearer" },
      modelPaths: ["*"],
    };
    routes[constructorID] = {
      baseURL: "https://constructor.test/v1",
      auth: { type: "bearer" },
      modelPaths: ["*"],
    };
    models[protoID] = ["model"];
    models[constructorID] = ["other"];
    const manifest: AgentManifest = { agents: {}, models, deniedTools: [] };

    const config = JSON.parse(
      generateOpenCodeConfig({ ...resolved, routes }, manifest),
    ) as Record<string, any>;

    expect(Object.hasOwn(config.providers, "__proto__")).toBe(true);
    expect(config.providers.__proto__.models).toEqual({ model: {} });
    expect(Object.hasOwn(config.providers, "constructor")).toBe(true);
    expect(config.providers.constructor.models).toEqual({ other: {} });
  });
});

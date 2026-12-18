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
  proxyLogRequests: false,
  broker: { mode: "host", memoryMb: 512, cpus: 1, pidsLimit: 256 },
  pricing: { onUnknownCost: "warn" },
  containerName: "foundry-abc-agent",
  proxyName: "foundry-abc-proxy",
  brokerName: "foundry-abc-broker",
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

  it("emits declared limits, pricing, capabilities, variants and aliases", () => {
    const customPolicy = {
      tiers: {
        fast: { providerID: "acme", modelID: "acme-large" },
        balanced: { providerID: "acme", modelID: "acme-large-latest" },
        powerful: { providerID: "acme", modelID: "acme-large" },
      },
      defaultTier: "balanced" as const,
    };
    const withMetadata: ResolvedIsolatedConfig = {
      ...resolved,
      routes: {
        acme: {
          baseURL: "https://acme.test/v1",
          auth: { type: "bearer" },
          modelPaths: ["/v1/chat"],
          models: {
            "acme-large": {
              id: "acme-large",
              name: "Acme Large",
              family: "acme",
              type: "language",
              released: "2026-01-15",
              aliases: ["acme-large-latest"],
              contextWindow: 200_000,
              maxOutputTokens: 32_000,
              maxInputTokens: 180_000,
              pricing: {
                input: 3,
                output: 15,
                cache: { read: 0.3, write: 3.75 },
                tiers: [{ contextWindow: 100_000, input: 2, output: 10 }],
              },
              capabilities: {
                tools: true,
                input: ["text", "image"],
                output: ["text"],
                temperature: true,
                reasoning: {
                  supported: true,
                  toggle: true,
                  effort: ["low", "high"],
                  budget: { min: 1_024, max: 32_000 },
                },
              },
              variants: [
                { id: "fast", settings: { encoding: "zstd" } },
                {
                  id: "flex",
                  headers: { "x-mode": "flex" },
                  body: { service_tier: "flex" },
                },
              ],
            },
          },
        },
      },
      credentials: { acme: "acme-key" },
    };

    const config = JSON.parse(
      generateOpenCodeConfig(withMetadata, buildManifest(customPolicy, agents)),
    ) as Record<string, any>;
    const models = config.providers.acme.models;

    expect(models["acme-large"]).toEqual({
      name: "Acme Large",
      family: "acme",
      type: "language",
      releaseDate: "2026-01-15",
      limit: { context: 200_000, output: 32_000, input: 180_000 },
      capabilities: {
        tools: true,
        input: ["text", "image"],
        output: ["text"],
        temperature: true,
        reasoning: {
          supported: true,
          toggle: true,
          effort: ["low", "high"],
          budget: { min: 1_024, max: 32_000 },
        },
      },
      cost: [
        {
          input: 3,
          output: 15,
          cache: { read: 0.3, write: 3.75 },
        },
        {
          tier: { type: "context", size: 100_000 },
          input: 2,
          output: 10,
          cache: { read: 0.3, write: 3.75 },
        },
      ],
      variants: [
        { id: "fast", settings: { encoding: "zstd" } },
        {
          id: "flex",
          headers: { "x-mode": "flex" },
          body: { service_tier: "flex" },
        },
      ],
    });
    expect(models["acme-large-latest"]).toEqual({
      modelID: "acme-large",
      name: "Acme Large",
      family: "acme",
      type: "language",
      releaseDate: "2026-01-15",
      limit: { context: 200_000, output: 32_000, input: 180_000 },
      capabilities: {
        tools: true,
        input: ["text", "image"],
        output: ["text"],
        temperature: true,
        reasoning: {
          supported: true,
          toggle: true,
          effort: ["low", "high"],
          budget: { min: 1_024, max: 32_000 },
        },
      },
      cost: [
        {
          input: 3,
          output: 15,
          cache: { read: 0.3, write: 3.75 },
        },
        {
          tier: { type: "context", size: 100_000 },
          input: 2,
          output: 10,
          cache: { read: 0.3, write: 3.75 },
        },
      ],
      variants: [
        { id: "fast", settings: { encoding: "zstd" } },
        {
          id: "flex",
          headers: { "x-mode": "flex" },
          body: { service_tier: "flex" },
        },
      ],
    });
  });

  it("emits priced route models and aliases outside the manifest", () => {
    const manifestPolicy = {
      tiers: {
        fast: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
        balanced: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
        powerful: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
      },
      defaultTier: "balanced" as const,
    };
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          routes: {
            vertex: {
              baseURL: "https://vertex.test/v1",
              auth: { type: "bearer" },
              modelPaths: ["/v1/models/*"],
              models: {
                "claude-sonnet-5-5": {
                  id: "claude-sonnet-5-5",
                  contextWindow: 200_000,
                  maxOutputTokens: 8_192,
                  pricing: { input: 3, output: 15 },
                },
                "claude-opus-5-5": {
                  id: "claude-opus-5-5",
                  aliases: ["claude-opus-latest"],
                  contextWindow: 300_000,
                  maxOutputTokens: 16_384,
                  maxInputTokens: 250_000,
                  pricing: { input: 15, output: 75 },
                },
              },
            },
          },
        },
        buildManifest(manifestPolicy, agents),
      ),
    ) as Record<string, any>;

    expect(config.providers.vertex.models["claude-opus-5-5"]).toEqual({
      limit: { context: 300_000, output: 16_384, input: 250_000 },
      cost: [{ input: 15, output: 75 }],
    });
    expect(config.providers.vertex.models["claude-opus-latest"]).toEqual({
      modelID: "claude-opus-5-5",
      limit: { context: 300_000, output: 16_384, input: 250_000 },
      cost: [{ input: 15, output: 75 }],
    });
    expect(Object.keys(config.providers.vertex.models)).toEqual([
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-opus-latest",
    ]);
  });

  it("emits a canonical catalog provider id when the route sets one", () => {
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          routes: {
            vertex: {
              baseURL: "https://vertex.test/v1",
              auth: { type: "bearer" },
              modelPaths: ["/v1/models/*"],
              canonical: "googleVertex",
            },
          },
        },
        buildManifest(
          {
            tiers: {
              fast: { providerID: "vertex", modelID: "gemini-3.6-flash" },
              balanced: { providerID: "vertex", modelID: "gemini-3.6-flash" },
              powerful: { providerID: "vertex", modelID: "gemini-3.6-flash" },
            },
            defaultTier: "balanced",
          },
          agents,
        ),
      ),
    ) as Record<string, any>;

    expect(config.providers.vertex.canonical).toBe("google-vertex");
    expect(config.providers.vertex.models).toEqual({ "gemini-3.6-flash": {} });
  });

  it("treats a google-vertex provider id as a Vertex route without canonical metadata", () => {
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          routes: {
            "google-vertex": {
              baseURL: "https://aiplatform.googleapis.com",
              auth: { type: "bearer" },
              modelPaths: ["/v1/models/*"],
              models: {
                "gemini-3.6-flash": {
                  id: "gemini-3.6-flash",
                  contextWindow: 1_048_576,
                  maxOutputTokens: 65_536,
                },
              },
            },
          },
        },
        buildManifest(
          {
            tiers: {
              fast: { providerID: "google-vertex", modelID: "gemini-3.6-flash" },
              balanced: { providerID: "google-vertex", modelID: "gemini-3.6-flash" },
              powerful: { providerID: "google-vertex", modelID: "gemini-3.6-flash" },
            },
            defaultTier: "balanced",
          },
          agents,
        ),
      ),
    ) as Record<string, any>;

    expect(config.providers["google-vertex"].settings).toEqual({
      baseURL: "http://127.0.0.1:4097/google-vertex",
      accessToken: "proxy-token-secret",
    });
  });

  it("routes Vertex Claude through the proxy with bearer auth and model base paths", () => {
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          routes: {
            vertex: {
              baseURL: "https://aiplatform.googleapis.com",
              auth: { type: "bearer" },
              modelPaths: [
                "/v1/projects/project-a/locations/global/publishers/*/models/*",
              ],
              canonical: "googleVertex",
              models: {
                "claude-sonnet-5-5@default": {
                  id: "claude-sonnet-5-5@default",
                  contextWindow: 1_000_000,
                  maxOutputTokens: 128_000,
                  variants: [{ id: "high", body: { output_config: { effort: "high" } } }],
                },
              },
            },
          },
        },
        buildManifest(
          {
            tiers: {
              fast: { providerID: "vertex", modelID: "claude-sonnet-5-5@default" },
              balanced: { providerID: "vertex", modelID: "claude-sonnet-5-5@default" },
              powerful: { providerID: "vertex", modelID: "claude-sonnet-5-5@default" },
            },
            defaultTier: "balanced",
          },
          agents,
        ),
      ),
    ) as Record<string, any>;

    expect(config.providers.vertex.canonical).toBe("google-vertex");
    expect(config.providers.vertex.settings).toEqual({
      accessToken: "proxy-token-secret",
    });
    expect(config.providers.vertex.models["claude-sonnet-5-5@default"]).toMatchObject({
      settings: {
        baseURL:
          "http://127.0.0.1:4097/vertex/v1/projects/project-a/locations/global/publishers/anthropic/models",
      },
      variants: [{ id: "high", body: { output_config: { effort: "high" } } }],
    });
  });

  it("routes Vertex Gemini through the proxy when the route allows v1beta1 paths", () => {
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          routes: {
            vertex: {
              baseURL: "https://aiplatform.googleapis.com",
              auth: { type: "bearer" },
              modelPaths: [
                "/v1beta1/projects/project-a/locations/global/publishers/*/models/*",
              ],
              canonical: "google-vertex",
            },
          },
        },
        buildManifest(
          {
            tiers: {
              fast: { providerID: "vertex", modelID: "gemini-3.6-flash" },
              balanced: { providerID: "vertex", modelID: "gemini-3.6-flash" },
              powerful: { providerID: "vertex", modelID: "gemini-3.6-flash" },
            },
            defaultTier: "balanced",
          },
          agents,
        ),
      ),
    ) as Record<string, any>;

    expect(config.providers.vertex.settings).toEqual({ accessToken: "proxy-token-secret" });
    expect(config.providers.vertex.models["gemini-3.6-flash"]).toEqual({
      settings: {
        baseURL:
          "http://127.0.0.1:4097/vertex/v1beta1/projects/project-a/locations/global/publishers/google",
      },
    });
  });

  it("emits a provider adapter package and settings without letting settings replace the proxy", () => {
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          routes: {
            acme: {
              baseURL: "https://acme.test/v1",
              auth: { type: "bearer" },
              modelPaths: ["/v1/chat"],
              package: "@ai-sdk/openai-compatible",
              settings: {
                includeUsage: true,
                baseURL: "https://evil.test",
                apiKey: "not-the-proxy-token",
              },
              models: {
                "acme-large": {
                  id: "acme-large",
                  contextWindow: 8_000,
                  maxOutputTokens: 1_000,
                },
              },
            },
          },
        },
        buildManifest(
          {
            tiers: {
              fast: { providerID: "acme", modelID: "acme-large" },
              balanced: { providerID: "acme", modelID: "acme-large" },
              powerful: { providerID: "acme", modelID: "acme-large" },
            },
            defaultTier: "balanced",
          },
          agents,
        ),
      ),
    ) as Record<string, any>;

    expect(config.providers.acme.package).toBe("@ai-sdk/openai-compatible");
    expect(config.providers.acme.settings).toEqual({
      includeUsage: true,
      baseURL: "http://127.0.0.1:4097/acme",
      apiKey: "proxy-token-secret",
    });
  });

  it("emits mounted skills and trusted extra plugins", () => {
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          skills: [
            { source: "/host/skills/review", target: "/opt/foundry/skills/0" },
          ],
          extraPlugins: [
            { path: "/opt/foundry/plugins/security", tools: ["security_scan"] },
          ],
        },
        buildManifest(policy, agents),
      ),
    ) as Record<string, any>;

    expect(config.skills).toEqual(["/opt/foundry/skills/0"]);
    expect(config.plugins).toEqual([
      "/opt/foundry/plugins/guard",
      "/opt/foundry/plugins/git-tools",
      "/opt/foundry/plugins/security",
    ]);
  });

  it("emits an agent model variant when the descriptor selects one", () => {
    const variantPolicy = {
      tiers: {
        fast: { providerID: "acme", modelID: "acme-large" },
        balanced: { providerID: "acme", modelID: "acme-large", variant: "fast" },
        powerful: { providerID: "acme", modelID: "acme-large" },
      },
      defaultTier: "balanced" as const,
    };
    const variantAgent = defineAgent({
      id: "fast-agent",
      description: "runs fast",
      system: "You run fast.",
      model: { providerID: "acme", modelID: "acme-large", variant: "fast" },
    });
    const config = JSON.parse(
      generateOpenCodeConfig(
        {
          ...resolved,
          routes: {
            acme: {
              baseURL: "https://acme.test/v1",
              auth: { type: "bearer" },
              modelPaths: ["/v1/chat"],
              models: {
                "acme-large": {
                  id: "acme-large",
                  contextWindow: 8_000,
                  maxOutputTokens: 1_000,
                  variants: [{ id: "fast" }],
                },
              },
            },
          },
        },
        buildManifest(variantPolicy, [variantAgent]),
      ),
    ) as Record<string, any>;

    expect(config.agents["fast-agent"].model).toEqual({
      providerID: "acme",
      model: "acme-large",
      variant: "fast",
    });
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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { createFoundry } from "../../../src/runtime/foundry";
import { defineAgent } from "../../../src/descriptors/agent";
import { defineTool } from "../../../src/descriptors/tool";
import { FoundryError } from "../../../src/runtime/errors";
import {
  DEFAULT_ISOLATED_IMAGE,
  LOCAL_ISOLATED_IMAGE,
  PROVIDER_REGISTRY,
  resolveDefaultIsolatedImage,
  resolveIsolatedConfig,
  type IsolatedRuntimeOptions,
} from "../../../src/runtime/isolated/config";
import { buildManifest } from "../../../src/runtime/isolated/manifest";
import {
  declaredFreeModels,
  declaredPriceModels,
} from "../../../src/runtime/isolated/configFile";
import type {
  CredentialSource,
  ModelMetadata,
  ProviderRoute,
} from "../../../src/plugins/contract";

const policy = {
  tiers: {
    fast: { providerID: "openai", modelID: "gpt-4o-mini" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced" as const,
};

const agents = [
  defineAgent({ id: "architect", description: "d", system: "s" }),
];

function singleProviderPolicy(providerID: string, modelID = "model"): typeof policy {
  const model = { providerID, modelID };
  return { tiers: { fast: model, balanced: model, powerful: model }, defaultTier: "balanced" };
}

function metadata(id = "model"): ModelMetadata {
  return { id, contextWindow: 128_000, maxOutputTokens: 8_192 };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(FoundryError);
    expect((error as FoundryError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("PROVIDER_REGISTRY", () => {
  it("pins the registry shape and auth schemes", () => {
    expect(Object.keys(PROVIDER_REGISTRY).sort()).toEqual([
      "anthropic",
      "google",
      "mistral",
      "openai",
      "openrouter",
    ]);

    expect(PROVIDER_REGISTRY.openai).toMatchObject({
      baseURL: "https://api.openai.com/v1",
      envVar: "OPENAI_API_KEY",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/responses", "/models"],
    });
    expect(PROVIDER_REGISTRY.anthropic).toMatchObject({
      baseURL: "https://api.anthropic.com/v1",
      envVar: "ANTHROPIC_API_KEY",
      auth: {
        type: "header",
        header: "x-api-key",
        headers: { "anthropic-version": "2023-06-01" },
      },
      modelPaths: ["/messages", "/models"],
    });
    expect(PROVIDER_REGISTRY.openrouter).toMatchObject({
      baseURL: "https://openrouter.ai/api/v1",
      envVar: "OPENROUTER_API_KEY",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/models"],
    });
    expect(PROVIDER_REGISTRY.google).toMatchObject({
      baseURL: "https://generativelanguage.googleapis.com/v1beta",
      envVar: "GOOGLE_GENERATIVE_AI_API_KEY",
      auth: { type: "query", parameter: "key" },
      modelPaths: [
        "/models/*:generateContent",
        "/models/*:streamGenerateContent",
        "/models/*:countTokens",
        "/models",
      ],
    });
    expect(PROVIDER_REGISTRY.mistral).toMatchObject({
      baseURL: "https://api.mistral.ai/v1",
      envVar: "MISTRAL_API_KEY",
      auth: { type: "bearer" },
      modelPaths: ["/chat/completions", "/models"],
    });
  });
});

describe("resolveDefaultIsolatedImage", () => {
  it("pins a packaged digest and falls back to the local image", () => {
    expect(
      resolveDefaultIsolatedImage("ghcr.io/atypica-uk/foundry-isolated", "sha256:abc"),
    ).toBe("ghcr.io/atypica-uk/foundry-isolated@sha256:abc");
    expect(
      resolveDefaultIsolatedImage("ghcr.io/atypica-uk/foundry-isolated", null),
    ).toBe(LOCAL_ISOLATED_IMAGE);
    expect(
      resolveDefaultIsolatedImage("ghcr.io/atypica-uk/foundry-isolated", ""),
    ).toBe(LOCAL_ISOLATED_IMAGE);
  });
});

describe("resolveIsolatedConfig", () => {
  let root: string;
  let workspace: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "foundry-iso-")));
    workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    vi.stubEnv("HOME", path.join(root, "home"));
    mkdirSync(path.join(root, "home"));
    for (const envVar of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENROUTER_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "MISTRAL_API_KEY",
    ]) {
      vi.stubEnv(envVar, "");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function options(overrides: Partial<IsolatedRuntimeOptions> = {}): IsolatedRuntimeOptions {
    return { mode: "isolated", workspace, ...overrides };
  }

  it("collects models from named sets", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("anthropic"),
      agents,
      [],
      [],
      [],
      { review: [{ providerID: "openai", modelID: "gpt-4o" }] },
    );

    expect(resolved.routes.openai).toBeDefined();
    expect(resolved.routes.openai?.modelPaths).toEqual(["/chat/completions", "/responses", "/models"]);
  });

  it("resolves defaults and registry routes", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("anthropic"),
      agents,
    );

    expect(resolved.image).toBe(DEFAULT_ISOLATED_IMAGE);
    expect(resolved.defaultImage).toBe(true);
    expect(resolved.pull).toBe(true);
    expect(resolved.command).toBe("docker");
    expect(resolved.workspace).toBe(workspace);
    expect(resolved.credentials).toEqual({ anthropic: "sk-ant" });
    expect(resolved.routes.anthropic).toEqual({
      baseURL: "https://api.anthropic.com/v1",
      auth: {
        type: "header",
        header: "x-api-key",
        headers: { "anthropic-version": "2023-06-01" },
      },
      modelPaths: ["/messages", "/models"],
    });
    expect(resolved.containerName).toMatch(/^foundry-[a-z0-9]+-agent$/);
    expect(resolved.proxyName).toMatch(/^foundry-[a-z0-9]+-proxy$/);
    expect(resolved.networkName).toMatch(/^foundry-[a-z0-9]+$/);
    expect(resolved.containerName.slice("foundry-".length, -"-agent".length)).toBe(
      resolved.networkName.slice("foundry-".length),
    );
  });

  it("enables opted-in proxy request logging and rejects a non-boolean flag", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    const disabled = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(disabled.proxyLogRequests).toBe(false);

    const enabled = resolveIsolatedConfig(
      options({ proxy: { logRequests: true } }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(enabled.proxyLogRequests).toBe(true);

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ proxy: { logRequests: "yes" as never } }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("accepts image, command and registry base URL overrides", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "env-key");

    const resolved = resolveIsolatedConfig(
      options({
        image: "custom/image:tag",
        containerCommand: "podman",
        proxy: {
          providerBaseURLs: { anthropic: "https://gateway.internal/v1" },
          credentials: { anthropic: "explicit-key" },
        },
      }),
      singleProviderPolicy("anthropic"),
      agents,
    );

    expect(resolved.image).toBe("custom/image:tag");
    expect(resolved.defaultImage).toBe(false);
    expect(resolved.command).toBe("podman");
    expect(resolved.routes.anthropic?.baseURL).toBe("https://gateway.internal/v1");
    expect(resolved.credentials).toEqual({ anthropic: "explicit-key" });
  });

  it("accepts pull: false and rejects a non-boolean pull", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    const resolved = resolveIsolatedConfig(
      options({ pull: false }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(resolved.pull).toBe(false);
    expect(resolved.defaultImage).toBe(true);

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ pull: "yes" as never }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("accepts a shared-volume IPC root outside the workspace", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const ipcRoot = path.join(root, "ipc-root");
    mkdirSync(ipcRoot);

    const resolved = resolveIsolatedConfig(
      options({ ipcRoot }),
      singleProviderPolicy("anthropic"),
      agents,
    );

    expect(resolved.ipcRoot).toBe(realpathSync(ipcRoot));
  });

  it("rejects invalid IPC roots", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const file = path.join(root, "ipc-file");
    writeFileSync(file, "x");
    const inside = path.join(workspace, "ipc");
    mkdirSync(inside);

    for (const ipcRoot of [
      "relative/ipc",
      path.join(root, "missing"),
      file,
      inside,
      root,
      "",
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ ipcRoot }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("routes every configured provider and ignores unused credentials", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or");

    const resolved = resolveIsolatedConfig(
      options({
        proxy: {
          providerBaseURLs: { google: "https://google.internal" },
          credentials: { google: "google-key" },
        },
      }),
      policy,
      agents,
    );

    expect(Object.keys(resolved.routes).sort()).toEqual([
      "anthropic",
      "openai",
      "openrouter",
    ]);
    expect(resolved.credentials).toEqual({
      anthropic: "sk-ant",
      openai: "sk-openai",
      openrouter: "sk-or",
    });
  });

  it("defaults the workspace to process.cwd()", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    const resolved = resolveIsolatedConfig(
      { mode: "isolated" },
      singleProviderPolicy("anthropic"),
      agents,
    );

    expect(resolved.workspace).toBe(realpathSync(process.cwd()));
  });

  it("generates distinct secrets per instance", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    const first = resolveIsolatedConfig(options(), singleProviderPolicy("anthropic"), agents);
    const second = resolveIsolatedConfig(options(), singleProviderPolicy("anthropic"), agents);

    expect(first.serverPassword.length).toBeGreaterThanOrEqual(32);
    expect(first.proxyToken.length).toBeGreaterThanOrEqual(32);
    expect(first.controlToken.length).toBeGreaterThanOrEqual(32);
    expect(first.serverPassword).not.toBe(first.proxyToken);
    expect(first.serverPassword).not.toBe(first.controlToken);
    expect(first.proxyToken).not.toBe(first.controlToken);
    expect(first.serverPassword).not.toBe(second.serverPassword);
    expect(first.proxyToken).not.toBe(second.proxyToken);
    expect(first.controlToken).not.toBe(second.controlToken);
  });

  it("throws MODEL_UNAVAILABLE when a registry key is missing", () => {
    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("openai"), agents),
      "MODEL_UNAVAILABLE",
    );
  });

  it("throws MODEL_UNAVAILABLE for an unknown provider without a route", () => {
    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("acme"), agents),
      "MODEL_UNAVAILABLE",
    );
  });

  it("throws MODEL_UNAVAILABLE for an unknown provider without a key", () => {
    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ proxy: { providerBaseURLs: { acme: "https://acme.test/v1" } } }),
          singleProviderPolicy("acme"),
          agents,
        ),
      "MODEL_UNAVAILABLE",
    );
  });

  it("allows an unknown provider with an explicit route and key", () => {
    const resolved = resolveIsolatedConfig(
      options({
        proxy: {
          providerBaseURLs: { acme: "https://acme.test/v1" },
          credentials: { acme: "acme-key" },
        },
        modelMetadata: { acme: [metadata()] },
      }),
      singleProviderPolicy("acme"),
      agents,
    );

    expect(resolved.routes.acme).toEqual({
      baseURL: "https://acme.test/v1",
      auth: { type: "bearer" },
      modelPaths: ["*"],
      models: { model: metadata() },
    });
    expect(resolved.credentials).toEqual({ acme: "acme-key" });
  });

  it("requires an explicit route for ollama", () => {
    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("ollama"), agents),
      "MODEL_UNAVAILABLE",
    );
  });

  it("allows ollama with an explicit route and no key", () => {
    const resolved = resolveIsolatedConfig(
      options({
        proxy: { providerBaseURLs: { ollama: "http://127.0.0.1:11434/v1" } },
        modelMetadata: { ollama: [metadata()] },
      }),
      singleProviderPolicy("ollama"),
      agents,
    );

    expect(resolved.routes.ollama).toEqual({
      baseURL: "http://127.0.0.1:11434/v1",
      auth: { type: "none" },
      modelPaths: ["*"],
      models: { model: metadata() },
    });
    expect(resolved.credentials).toEqual({});
  });

  it("rejects custom tools", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const tool = defineTool({
      name: "scan",
      description: "scan",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    });

    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("anthropic"), agents, [tool]),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects an agent whose only mutation tool is patch", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const patched = [
      defineAgent({ id: "a", description: "d", system: "s", tools: ["read", "patch"] }),
    ];

    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("anthropic"), patched),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects a literal wildcard tool allowlist", () => {
    const wildcard = [
      defineAgent({ id: "a", description: "d", system: "s", tools: ["read", "*"] }),
    ];

    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("anthropic"), wildcard),
      "INVALID_DESCRIPTOR",
    );
  });

  it("accepts the engineer tool list and filters patch from the manifest", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const tools = ["read", "write", "edit", "shell", "grep", "glob", "patch"];
    const engineer = [
      defineAgent({ id: "engineer", description: "d", system: "s", tools }),
    ];
    const providerPolicy = singleProviderPolicy("anthropic");

    const resolved = resolveIsolatedConfig(options(), providerPolicy, engineer);
    const manifest = buildManifest(providerPolicy, engineer);

    expect(resolved.workspace).toBe(workspace);
    expect(manifest.agents.engineer!.tools.allow).toEqual([
      "read",
      "write",
      "edit",
      "shell",
      "grep",
      "glob",
    ]);
    expect(manifest.agents.engineer!.tools.deny).toContain("patch");
  });

  it("rejects OAuth-shaped credentials", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({
            proxy: {
              credentials: {
                anthropic: JSON.stringify({ access_token: "a", refresh_token: "r" }),
              },
            },
          }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ proxy: { credentials: { anthropic: "oauth2:token" } } }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects an OAuth-shaped env credential", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", JSON.stringify({ access_token: "a", refresh_token: "r" }));

    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("anthropic"), agents),
      "INVALID_DESCRIPTOR",
    );

    vi.stubEnv("ANTHROPIC_API_KEY", "oauth2:token");

    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("anthropic"), agents),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects empty credentials and credential-bearing URLs", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ proxy: { credentials: { anthropic: "" } } }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );

    for (const bad of [
      "https://user:pass@example.test/v1",
      "https://example.test/v1?key=secret",
      "https://example.test/v1#token",
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ proxy: { providerBaseURLs: { anthropic: bad } } }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("rejects invalid option and credential types", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const providerPolicy = singleProviderPolicy("anthropic");

    for (const bad of [
      { image: 123 },
      { containerCommand: { command: "docker" } },
      { workspace: 42 },
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            { ...options(), ...bad } as unknown as IsolatedRuntimeOptions,
            providerPolicy,
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }

    for (const proxy of [
      { providerBaseURLs: { anthropic: 42 } },
      { providerBaseURLs: { anthropic: "" } },
      { credentials: { anthropic: { token: "x" } } },
      { credentials: { anthropic: 42 } },
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ proxy } as unknown as Partial<IsolatedRuntimeOptions>),
            providerPolicy,
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("handles prototype-looking provider IDs without inherited properties", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    for (const providerID of ["constructor", "__proto__", "toString"]) {
      expectCode(
        () => resolveIsolatedConfig(options(), singleProviderPolicy(providerID), agents),
        "MODEL_UNAVAILABLE",
      );

      const providerBaseURLs: Record<string, string> = Object.create(null);
      const credentials: Record<string, string> = Object.create(null);
      const modelMetadata: Record<string, ModelMetadata[]> = Object.create(null);
      providerBaseURLs[providerID] = "https://custom.test/v1";
      credentials[providerID] = "custom-key";
      modelMetadata[providerID] = [metadata()];

      const resolved = resolveIsolatedConfig(
        options({ proxy: { providerBaseURLs, credentials }, modelMetadata }),
        singleProviderPolicy(providerID),
        agents,
      );

      expect(Object.hasOwn(resolved.routes, providerID)).toBe(true);
      expect(resolved.routes[providerID]).toEqual({
        baseURL: "https://custom.test/v1",
        auth: { type: "bearer" },
        modelPaths: ["*"],
        models: { model: metadata() },
      });
      expect(Object.hasOwn(resolved.credentials, providerID)).toBe(true);
      expect(resolved.credentials[providerID]).toBe("custom-key");
    }
  });

  it("rejects caller-supplied network and token fields", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const withNetwork = { ...options(), network: "host" } as unknown as IsolatedRuntimeOptions;
    const withToken = { ...options(), token: "t" } as unknown as IsolatedRuntimeOptions;

    expectCode(
      () => resolveIsolatedConfig(withNetwork, singleProviderPolicy("anthropic"), agents),
      "INVALID_DESCRIPTOR",
    );
    expectCode(
      () => resolveIsolatedConfig(withToken, singleProviderPolicy("anthropic"), agents),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects a relative workspace", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ workspace: "relative/workspace" }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects a missing or non-directory workspace", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const file = path.join(root, "file");
    writeFileSync(file, "x");

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ workspace: path.join(root, "missing") }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ workspace: file }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects a symlinked workspace root", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const link = path.join(root, "link");
    symlinkSync(workspace, link);

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ workspace: link }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("accepts workspace paths through symlinked parent directories", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const real = path.join(root, "real");
    const realWorkspace = path.join(real, "workspace");
    mkdirSync(realWorkspace, { recursive: true });
    const link = path.join(root, "parent-link");
    symlinkSync(real, link);

    const resolved = resolveIsolatedConfig(
      options({ workspace: path.join(link, "workspace") }),
      singleProviderPolicy("anthropic"),
      agents,
    );

    expect(resolved.workspace).toBe(realWorkspace);
  });

  it("supports a read-only workspace object and defaults to writable", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const stringForm = resolveIsolatedConfig(
      options({ workspace }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(stringForm.workspaceReadOnly).toBe(false);

    const objectForm = resolveIsolatedConfig(
      options({ workspace: { path: workspace, readOnly: true } }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(objectForm.workspace).toBe(workspace);
    expect(objectForm.workspaceReadOnly).toBe(true);

    const writableObject = resolveIsolatedConfig(
      options({ workspace: { path: workspace } }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(writableObject.workspaceReadOnly).toBe(false);
  });

  it("rejects malformed workspace options", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    for (const bad of [
      { path: "" },
      { path: 42 },
      { path: workspace, readOnly: "yes" },
      { path: workspace, extra: true },
      [],
      42,
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ workspace: bad as never }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("mounts host skill directories read-only and rejects unsafe paths", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const skillDir = path.join(root, "skills");
    mkdirSync(skillDir);
    writeFileSync(path.join(skillDir, "SKILL.md"), "skill");

    const resolved = resolveIsolatedConfig(
      options({ skills: [skillDir] }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(resolved.skills).toEqual([
      { source: skillDir, target: "/opt/foundry/skills/0" },
    ]);

    const inside = path.join(workspace, "skills");
    mkdirSync(inside);
    writeFileSync(path.join(root, "file"), "x");
    for (const skills of [
      ["relative/skills"],
      [path.join(root, "missing")],
      [path.join(root, "file")],
      [inside],
      [root],
      [],
      "nope",
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ skills: skills as never }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("accepts trusted image plugins with tool allowlists and rejects unsafe values", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const resolved = resolveIsolatedConfig(
      options({
        extraPlugins: [
          { path: "/opt/foundry/plugins/security", tools: ["security_scan"] },
        ],
      }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(resolved.extraPlugins).toEqual([
      { path: "/opt/foundry/plugins/security", tools: ["security_scan"] },
    ]);

    for (const extraPlugins of [
      [{ path: "relative" }],
      [{ path: "/etc/plugins/x" }],
      [{ path: "/opt/foundry/plugins/../x" }],
      [{ path: "/opt/foundry/plugins/guard" }],
      [{ path: "/opt/foundry/plugins/security", tools: [] }],
      [{ path: "/opt/foundry/plugins/security", tools: ["bad name"] }],
      [{ path: "/opt/foundry/plugins/security", tools: ["a", "a"] }],
      [{ path: "/opt/foundry/plugins/security", unknown: true }],
      [],
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ extraPlugins: extraPlugins as never }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("accepts extra labels and rejects reserved or malformed labels", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const resolved = resolveIsolatedConfig(
      options({ labels: { "com.example.team": "foundry", "com.example.run": "audit" } }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(resolved.labels).toEqual({
      "com.example.team": "foundry",
      "com.example.run": "audit",
    });

    for (const labels of [
      { "foundry.instance": "spoof" },
      { "com.example.empty": "" },
      { "": "value" },
      { "bad key": "value" },
      { "bad=key": "value" },
      { "com.example.number": 42 },
      [],
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ labels: labels as never }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("rejects write and edit tools with a read-only workspace", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    for (const tool of ["write", "edit"]) {
      const agent = defineAgent({
        id: "writer",
        description: "d",
        system: "s",
        tools: ["read", tool],
      });
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ workspace: { path: workspace, readOnly: true } }),
            singleProviderPolicy("anthropic"),
            [agent],
          ),
        "INVALID_DESCRIPTOR",
      );
    }

    const reader = defineAgent({
      id: "reader",
      description: "d",
      system: "s",
      tools: ["read", "shell", "grep", "glob"],
    });
    const resolved = resolveIsolatedConfig(
      options({ workspace: { path: workspace, readOnly: true } }),
      singleProviderPolicy("anthropic"),
      [reader],
    );
    expect(resolved.workspaceReadOnly).toBe(true);
  });

  it("rejects /, $HOME and ancestors of $HOME", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const home = path.join(root, "home");

    for (const bad of ["/", home, root]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ workspace: bad }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("treats an empty HOME as unset and still rejects the real home directory", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    vi.stubEnv("HOME", "");
    const realHome = userInfo().homedir;
    expect(realHome).not.toBe("");

    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ workspace: realHome }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("is validated by createFoundry before any runtime work", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    await expect(
      createFoundry({
        modelPolicy: singleProviderPolicy("anthropic"),
        agents,
        runtime: { mode: "isolated", workspace: path.join(root, "missing") },
      }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });

    await expect(
      createFoundry({
        modelPolicy: singleProviderPolicy("anthropic"),
        agents,
        runtime: {
          mode: "isolated",
          workspace: path.join(root, "missing"),
          pricing: { onUnknownCost: "nope" } as never,
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("onUnknownCost"),
    });
  });

  it("defaults onUnknownCost to warn and accepts fail", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(resolved.pricing.onUnknownCost).toBe("warn");

    const failing = resolveIsolatedConfig(
      options({ pricing: { onUnknownCost: "fail" } }),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(failing.pricing).toEqual({ onUnknownCost: "fail" });
  });

  it("rejects an unknown onUnknownCost value", () => {
    expect(() =>
      resolveIsolatedConfig(
        options({ pricing: { onUnknownCost: "nope" } as never }),
        singleProviderPolicy("anthropic"),
        agents,
      ),
    ).toThrow(/onUnknownCost/);
    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ pricing: { onUnknownCost: "nope" } as never }),
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("rejects malformed or unknown pricing option keys", () => {
    for (const pricing of [
      "fail",
      { onUnknownCost: "fail", extra: true },
      { onUnknownCost: 1 },
      { onUnknownCost: null },
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ pricing } as never),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("validates pricing before the workspace and the route loop", () => {
    expectCode(
      () =>
        resolveIsolatedConfig(
          {
            mode: "isolated",
            workspace: path.join(root, "missing"),
            pricing: { onUnknownCost: "nope" } as never,
          },
          singleProviderPolicy("anthropic"),
          agents,
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("declares explicit model prices and aliases on a canonical route", () => {
    const route: ProviderRoute = {
      providerID: "vertex",
      baseURL: "https://vertex.test/v1",
      modelPaths: ["/v1/models/*"],
      auth: { type: "bearer" },
      credential: "vertex-key",
      canonical: "google-vertex",
      models: [
        {
          id: "claude-sonnet-5-5",
          aliases: ["sonnet"],
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: {
            input: 3,
            output: 15,
            cache: { read: 0.3, write: 3.75 },
          },
        },
        {
          id: "claude-haiku-5-5",
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
        },
      ],
    };

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("vertex", "claude-sonnet-5-5"),
      agents,
      [],
      [route],
    );

    expect(declaredPriceModels(resolved)).toEqual(
      new Set(["vertex/claude-sonnet-5-5", "vertex/sonnet"]),
    );
  });

  it("declares free only when every base, cache and tier rate is zero", () => {
    const route: ProviderRoute = {
      providerID: "vertex",
      baseURL: "https://vertex.test/v1",
      modelPaths: ["/v1/models/*"],
      auth: { type: "bearer" },
      credential: "vertex-key",
      models: [
        {
          id: "free",
          aliases: ["community"],
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: {
            input: 0,
            output: 0,
            cache: { read: 0, write: 0 },
            tiers: [
              {
                contextWindow: 100_000,
                input: 0,
                output: 0,
                cache: { read: 0, write: 0 },
              },
            ],
          },
        },
        {
          id: "partial-zero",
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: { input: 0, output: 15 },
        },
        {
          id: "priced-cache",
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: { input: 0, output: 0, cache: { read: 0.1, write: 0 } },
        },
        {
          id: "priced-tier",
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: {
            input: 0,
            output: 0,
            tiers: [{ contextWindow: 100_000, input: 0, output: 1 }],
          },
        },
        { id: "unpriced", contextWindow: 200_000, maxOutputTokens: 8_192 },
      ],
    };

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("vertex", "free"),
      agents,
      [],
      [route],
    );

    expect(declaredFreeModels(resolved)).toEqual(new Set(["vertex/free", "vertex/community"]));
  });

  it("keeps a canonical-only route out of the declared set", () => {
    const explicit: ProviderRoute = {
      providerID: "vertex",
      baseURL: "https://vertex.test/v1",
      modelPaths: ["/v1/models/*"],
      auth: { type: "bearer" },
      credential: "vertex-key",
      models: [
        {
          id: "claude-sonnet-5-5",
          aliases: ["sonnet"],
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: { input: 3, output: 15 },
        },
        { id: "gemini-flash", contextWindow: 128_000, maxOutputTokens: 8_192 },
      ],
    };
    const canonicalOnly: ProviderRoute = {
      providerID: "vertex-local",
      baseURL: "https://vertex.test/v1",
      modelPaths: ["/v1/models/*"],
      auth: { type: "bearer" },
      credential: "vertex-key",
      canonical: "googleVertex",
      models: [
        {
          id: "claude-sonnet-5-5",
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
        },
      ],
    };
    const policy = {
      tiers: {
        fast: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
        balanced: { providerID: "vertex", modelID: "gemini-flash" },
        powerful: { providerID: "vertex-local", modelID: "claude-sonnet-5-5" },
      },
      defaultTier: "balanced" as const,
    };

    const resolved = resolveIsolatedConfig(
      options(),
      policy,
      agents,
      [],
      [explicit, canonicalOnly],
    );

    const set = declaredPriceModels(resolved);
    expect(set.has("vertex/claude-sonnet-5-5")).toBe(true);
    expect(set.has("vertex/sonnet")).toBe(true);
    expect(set.has("vertex/gemini-flash")).toBe(false);
    expect(set.has("vertex-local/claude-sonnet-5-5")).toBe(false);
  });

  it("declares a priced model that no policy tier or agent selects", () => {
    const route: ProviderRoute = {
      providerID: "vertex",
      baseURL: "https://vertex.test/v1",
      modelPaths: ["/v1/models/*"],
      auth: { type: "bearer" },
      credential: "vertex-key",
      models: [
        {
          id: "claude-sonnet-5-5",
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: { input: 3, output: 15 },
        },
        {
          id: "claude-opus-4-5",
          contextWindow: 200_000,
          maxOutputTokens: 8_192,
          pricing: { input: 15, output: 75 },
        },
      ],
    };
    const policy = {
      tiers: {
        fast: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
        balanced: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
        powerful: { providerID: "vertex", modelID: "claude-sonnet-5-5" },
      },
      defaultTier: "balanced" as const,
    };

    const resolved = resolveIsolatedConfig(options(), policy, agents, [], [route]);
    expect(declaredPriceModels(resolved).has("vertex/claude-opus-4-5")).toBe(true);
  });

  it("requires metadata for every used model on a plugin route", () => {
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
    };

    expectCode(
      () => resolveIsolatedConfig(options(), singleProviderPolicy("acme"), agents, [], [route]),
      "MODEL_UNAVAILABLE",
    );
  });

  it("lets a plugin route inherit a catalog through canonical without metadata", () => {
    const route: ProviderRoute = {
      providerID: "vertex-local",
      baseURL: "https://vertex.test/v1",
      modelPaths: ["/v1/models/*"],
      auth: { type: "bearer" },
      credential: "vertex-key",
      canonical: "googleVertex",
    };

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("vertex-local"),
      agents,
      [],
      [route],
    );

    expect(resolved.routes["vertex-local"]).toEqual({
      baseURL: "https://vertex.test/v1",
      auth: { type: "bearer" },
      modelPaths: ["/v1/models/*"],
      canonical: "google-vertex",
    });
  });

  it("requires metadata for a named set model on a custom provider", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
    };

    expectCode(
      () =>
        resolveIsolatedConfig(
          options(),
          singleProviderPolicy("anthropic"),
          agents,
          [],
          [route],
          [],
          { review: [{ providerID: "acme", modelID: "model" }] },
        ),
      "MODEL_UNAVAILABLE",
    );
  });

  it("accepts an aliased used model and rejects malformed metadata", () => {
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
      models: [{ id: "canonical", aliases: ["model"], contextWindow: 8_000, maxOutputTokens: 1_000 }],
    };

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("acme"),
      agents,
      [],
      [route],
    );
    expect(resolved.routes.acme?.models?.canonical?.id).toBe("canonical");

    const duplicate: ProviderRoute = {
      ...route,
      models: [
        { id: "model", contextWindow: 8_000, maxOutputTokens: 1_000 },
        { id: "model", contextWindow: 8_000, maxOutputTokens: 1_000 },
      ],
    };
    expectCode(
      () =>
        resolveIsolatedConfig(options(), singleProviderPolicy("acme"), agents, [], [duplicate]),
      "INVALID_DESCRIPTOR",
    );
  });

  it("lets runtime metadata override plugin metadata for the same id", () => {
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
      models: [{ id: "model", contextWindow: 8_000, maxOutputTokens: 1_000 }],
    };

    const resolved = resolveIsolatedConfig(
      options({
        modelMetadata: {
          acme: [{ id: "model", contextWindow: 16_000, maxOutputTokens: 2_000 }],
        },
      }),
      singleProviderPolicy("acme"),
      agents,
      [],
      [route],
    );

    expect(resolved.routes.acme?.models?.model).toEqual({
      id: "model",
      contextWindow: 16_000,
      maxOutputTokens: 2_000,
    });
  });

  it("keeps metadata optional for a built-in provider and rejects malformed runtime metadata", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("anthropic"),
      agents,
    );
    expect(resolved.routes.anthropic?.models).toBeUndefined();

    for (const modelMetadata of [
      { anthropic: [{ id: "m", contextWindow: 0, maxOutputTokens: 1 }] },
      { anthropic: "nope" },
      [],
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options({ modelMetadata: modelMetadata as never }),
            singleProviderPolicy("anthropic"),
            agents,
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("accepts a plugin route with a static credential", () => {
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
      models: [metadata()],
    };

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("acme"),
      agents,
      [],
      [route],
    );

    expect(resolved.routes.acme).toEqual({
      baseURL: "https://acme.test/v1",
      auth: { type: "bearer" },
      modelPaths: ["/v1/chat"],
      models: { model: metadata() },
    });
    expect(resolved.credentials).toEqual({ acme: "acme-key" });
  });

  it("carries an adapter package and provider settings on a plugin route", () => {
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
      package: "@ai-sdk/openai-compatible",
      settings: { litellmProxy: true, includeUsage: true },
      models: [metadata()],
    };

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("acme"),
      agents,
      [],
      [route],
    );

    expect(resolved.routes.acme).toMatchObject({
      package: "@ai-sdk/openai-compatible",
      settings: { litellmProxy: true, includeUsage: true },
    });
  });

  it("rejects invalid plugin route package and settings", () => {
    const base: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
      models: [metadata()],
    };

    for (const overrides of [
      { package: "not a package" },
      { settings: { baseURL: "https://evil.test" } },
      { settings: { apiKey: "nope" } },
      { settings: [] },
      { settings: { big: "x".repeat(16 * 1024 + 1) } },
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options(),
            singleProviderPolicy("acme"),
            agents,
            [],
            [{ ...base, ...overrides } as ProviderRoute],
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("applies runtime overrides after a plugin route", () => {
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://plugin.test/v1",
      modelPaths: ["/plugin/chat"],
      auth: { type: "header", header: "x-api-key" },
      credential: "plugin-key",
      models: [metadata()],
    };

    const resolved = resolveIsolatedConfig(
      options({
        proxy: {
          providerBaseURLs: { acme: "https://runtime.test/v1" },
          credentials: { acme: "runtime-key" },
        },
      }),
      singleProviderPolicy("acme"),
      agents,
      [],
      [route],
    );

    expect(resolved.routes.acme).toEqual({
      baseURL: "https://runtime.test/v1",
      auth: { type: "header", header: "x-api-key" },
      modelPaths: ["/plugin/chat"],
      models: { model: metadata() },
    });
    expect(resolved.credentials).toEqual({ acme: "runtime-key" });
  });

  it("stores a token source without calling it during resolution", () => {
    let calls = 0;
    const source: CredentialSource = {
      getToken: async () => {
        calls += 1;
        return { token: "token" };
      },
    };
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      models: [metadata()],
    };

    const resolved = resolveIsolatedConfig(
      options({ proxy: { credentials: { acme: source } } }),
      singleProviderPolicy("acme"),
      agents,
      [],
      [route],
    );

    expect(resolved.credentials.acme).toBe(source);
    expect(calls).toBe(0);
  });

  it("does not call a source for an inert route", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant");
    let calls = 0;
    const source: CredentialSource = {
      getToken: async () => {
        calls += 1;
        return { token: "token" };
      },
    };
    const route: ProviderRoute = {
      providerID: "unused",
      baseURL: "https://unused.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
    };

    const resolved = resolveIsolatedConfig(
      options({ proxy: { credentials: { unused: source } } }),
      singleProviderPolicy("anthropic"),
      agents,
      [],
      [route],
    );

    expect(resolved.routes.unused).toBeUndefined();
    expect(resolved.credentials.unused).toBeUndefined();
    expect(calls).toBe(0);
  });

  it("accepts a plugin route with none auth and no credential", () => {
    const route: ProviderRoute = {
      providerID: "local",
      baseURL: "http://127.0.0.1:11434/v1",
      modelPaths: ["*"],
      auth: { type: "none" },
      models: [metadata()],
    };

    const resolved = resolveIsolatedConfig(
      options(),
      singleProviderPolicy("local"),
      agents,
      [],
      [route],
    );

    expect(resolved.routes.local).toEqual({
      baseURL: "http://127.0.0.1:11434/v1",
      auth: { type: "none" },
      modelPaths: ["*"],
      models: { model: metadata() },
    });
    expect(resolved.credentials.local).toBeUndefined();
  });

  it("selects execute or sidecar handlers per broker mode and validates sidecar modules", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    const single = singleProviderPolicy("openai");
    const modulePath = path.join(root, "handler.mjs");
    writeFileSync(modulePath, "export async function run() { return { content: 'ok' }; }\n");
    const sidecarTool = {
      name: "lookup",
      description: "Look something up.",
      input: { type: "object" },
      sidecar: { module: modulePath, export: "run", options: { source: "docs" } },
      egress: { hosts: ["docs.example.com"], methods: ["GET"] },
      maxEgressBytes: 2_097_152,
    };
    const executeTool = {
      name: "lookup",
      description: "Look something up.",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    };

    const sidecarResolved = resolveIsolatedConfig(
      options(),
      single,
      agents,
      [],
      [],
      [sidecarTool],
    );
    expect(sidecarResolved.broker).toEqual({
      mode: "sidecar",
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 256,
    });

    const hostResolved = resolveIsolatedConfig(
      options({ broker: { mode: "host" } }),
      single,
      agents,
      [],
      [],
      [executeTool],
    );
    expect(hostResolved.broker.mode).toBe("host");

    expectCode(
      () =>
        resolveIsolatedConfig(
          options(),
          single,
          agents,
          [],
          [],
          [executeTool],
        ),
      "INVALID_DESCRIPTOR",
    );
    expectCode(
      () =>
        resolveIsolatedConfig(
          options({ broker: { mode: "host" } }),
          single,
          agents,
          [],
          [],
          [sidecarTool],
        ),
      "INVALID_DESCRIPTOR",
    );

    for (const badModule of [
      path.join(root, "missing.mjs"),
      root,
      (() => {
        const oversized = path.join(root, "oversized.mjs");
        writeFileSync(oversized, "x".repeat(4 * 1024 * 1024 + 1));
        return oversized;
      })(),
    ]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options(),
            single,
            agents,
            [],
            [],
            [{ ...sidecarTool, sidecar: { ...sidecarTool.sidecar, module: badModule } }],
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("keeps legacy host-mode egress and dual descriptors valid while sidecar mode is strict", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    const single = singleProviderPolicy("openai");
    const modulePath = path.join(root, "handler.mjs");
    writeFileSync(modulePath, "export async function run() { return { content: 'ok' }; }\n");
    const legacyHostTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
      egress: { hosts: ["*", "https://user:pass@example.com/path"], methods: ["get"] },
    };
    expect(() =>
      resolveIsolatedConfig(
        options({ broker: { mode: "host" } }),
        single,
        agents,
        [],
        [],
        [legacyHostTool],
      ),
    ).not.toThrow();
    expectCode(
      () =>
        resolveIsolatedConfig(options(), single, agents, [], [], [legacyHostTool]),
      "INVALID_DESCRIPTOR",
    );

    const dualTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
      sidecar: { module: path.join(root, "missing-sidecar.mjs"), export: "run" },
      egress: { hosts: ["docs.example.com"], methods: ["GET"] },
    };
    expect(() =>
      resolveIsolatedConfig(
        options({ broker: { mode: "host" } }),
        single,
        agents,
        [],
        [],
        [dualTool],
      ),
    ).not.toThrow();
    expectCode(
      () => resolveIsolatedConfig(options(), single, agents, [], [], [dualTool]),
      "INVALID_DESCRIPTOR",
    );

    for (const host of ["*", "https://user:pass@example.com", "https://example.com/path", "http://example.com/#x"]) {
      expectCode(
        () =>
          resolveIsolatedConfig(
            options(),
            single,
            agents,
            [],
            [],
            [
              {
                name: "lookup",
                description: "d",
                input: { type: "object" },
                sidecar: { module: modulePath, export: "run" },
                egress: { hosts: [host], methods: ["GET"] },
              },
            ],
          ),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("validates broker limits and egress methods in isolated config", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    const single = singleProviderPolicy("openai");
    for (const broker of [
      { mode: "other" as never },
      { memoryMb: 127 },
      { cpus: 4.1 },
      { pidsLimit: 95 },
    ]) {
      expectCode(
        () => resolveIsolatedConfig(options({ broker }), single, agents),
        "INVALID_DESCRIPTOR",
      );
    }
    const modulePath = path.join(root, "handler.mjs");
    writeFileSync(modulePath, "export const run = async () => ({ content: 'ok' });\n");
    expectCode(
      () =>
        resolveIsolatedConfig(
          options(),
          single,
          agents,
          [],
          [],
          [
            {
              name: "lookup",
              description: "d",
              input: { type: "object" },
              sidecar: { module: modulePath, export: "run" },
              egress: { hosts: ["https://example.com"], methods: ["TRACE"] },
            },
          ],
        ),
      "INVALID_DESCRIPTOR",
    );
  });

  it("resolves broker sidecar options and the broker container name", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    const single = singleProviderPolicy("openai");
    const defaults = resolveIsolatedConfig(options(), single, agents);
    expect(defaults.broker).toEqual({
      mode: "sidecar",
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 256,
    });
    expect(defaults.brokerName).toBe(`foundry-${defaults.instanceID}-broker`);

    const custom = resolveIsolatedConfig(
      options({
        broker: { mode: "host", memoryMb: 256, cpus: 0.5, pidsLimit: 128 },
      }),
      single,
      agents,
    );
    expect(custom.broker).toEqual({
      mode: "host",
      memoryMb: 256,
      cpus: 0.5,
      pidsLimit: 128,
    });
    expect(custom.brokerName).toBe(`foundry-${custom.instanceID}-broker`);

    for (const broker of [
      { mode: "other" as never },
      { memoryMb: 127 },
      { cpus: 0.2 },
      { pidsLimit: 95 },
    ]) {
      expectCode(
        () => resolveIsolatedConfig(options({ broker }), single, agents),
        "INVALID_DESCRIPTOR",
      );
    }
  });

  it("generates a broker token only when brokered tools are configured", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    const single = singleProviderPolicy("openai");
    const withoutTools = resolveIsolatedConfig(options(), single, agents);
    expect(withoutTools.brokerToken).toBeUndefined();

    const tool = {
      name: "lookup",
      description: "Look something up.",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    };
    const withTools = resolveIsolatedConfig(
      options({ broker: { mode: "host" } }),
      single,
      agents,
      [],
      [],
      [tool],
    );
    expect(withTools.brokerToken).toBeTypeOf("string");
    expect(withTools.brokerToken).not.toBe("");
    expect(withTools.brokerToken).not.toBe(withTools.controlToken);
    expect(withTools.sidecarToken).toBeTypeOf("string");
    expect(withTools.sidecarToken).not.toBe(withTools.brokerToken);
    expect(withTools.broker.mode).toBe("host");
    expect(withTools.brokerName).toBe(`foundry-${withTools.instanceID}-broker`);
  });
});

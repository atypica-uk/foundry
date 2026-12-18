import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FOUNDRY_CONFIG_FILES,
  loadFoundryConfig,
} from "../../src/loader/loadConfig";

const policy = `{
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced",
}`;

const directories: string[] = [];

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "foundry-config-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadFoundryConfig", () => {
  it("loads a TypeScript config and resolves a relative agents directory", async () => {
    const directory = tempDir();
    mkdirSync(join(directory, "agents"));
    writeFileSync(
      join(directory, "foundry.config.ts"),
      `export default { modelPolicy: ${policy}, agents: "./agents" };\n`,
    );

    const config = await loadFoundryConfig({ cwd: directory });

    expect(config.modelPolicy.defaultTier).toBe("balanced");
    expect(config.agents).toBe(join(directory, "agents"));
  });

  it("loads an explicit path relative to cwd", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "custom.mjs"),
      `export default { modelPolicy: ${policy}, validateModels: false };\n`,
    );

    const config = await loadFoundryConfig({ cwd: directory, path: "custom.mjs" });

    expect(config.validateModels).toBe(false);
    expect(config.agents).toBeUndefined();
  });

  it("prefers the documented discovery order", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.ts"),
      `export default { modelPolicy: ${policy}, validateModels: true };\n`,
    );
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, validateModels: false };\n`,
    );

    const config = await loadFoundryConfig({ cwd: directory });

    expect(config.validateModels).toBe(true);
    expect(DEFAULT_FOUNDRY_CONFIG_FILES[0]).toBe("foundry.config.ts");
  });

  it("loads a .mts config", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mts"),
      `export default { modelPolicy: ${policy} };\n`,
    );

    const config = await loadFoundryConfig({ cwd: directory });

    expect(config.modelPolicy.defaultTier).toBe("balanced");
  });

  it("accepts the string path shorthand and an absolute path", async () => {
    const directory = tempDir();
    const file = join(directory, "config.mjs");
    writeFileSync(file, `export default { modelPolicy: ${policy} };\n`);

    const relative = await loadFoundryConfig({ cwd: directory, path: "config.mjs" });
    const absolute = await loadFoundryConfig(file);

    expect(relative.modelPolicy.defaultTier).toBe("balanced");
    expect(absolute.modelPolicy.defaultTier).toBe("balanced");
  });

  it("loads a CommonJS .js config", async () => {
    const directory = tempDir();
    writeFileSync(join(directory, "package.json"), '{"type":"commonjs"}\n');
    writeFileSync(
      join(directory, "foundry.config.js"),
      `module.exports = { modelPolicy: ${policy} };\n`,
    );

    const config = await loadFoundryConfig({ cwd: directory });

    expect(config.modelPolicy.defaultTier).toBe("balanced");
  });

  it("preserves a valid inline config", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  agents: [{ id: "a", description: "d", system: "s" }],
  tools: [{ name: "t", description: "d", input: {}, execute: () => "ok" }],
  runtime: { mode: "embedded" },
  retry: { attempts: 2 },
  validateModels: false,
};
`,
    );

    const config = await loadFoundryConfig({ cwd: directory });

    const agents = config.agents;
    if (!Array.isArray(agents)) throw new Error("expected inline agents");
    expect(agents[0]?.id).toBe("a");
    expect(config.tools?.[0]?.name).toBe("t");
    expect(typeof config.tools?.[0]?.execute).toBe("function");
    expect(config.runtime).toEqual({ mode: "embedded" });
    expect(config.retry).toEqual({ attempts: 2, baseDelayMs: 250, maxDelayMs: 5000 });
    expect(config.validateModels).toBe(false);
  });

  it("fails when no config exists", async () => {
    const directory = tempDir();

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("No Foundry config found"),
      details: { cwd: directory, candidates: expect.any(Array) },
    });
  });

  it("fails when an explicit path is missing", async () => {
    const directory = tempDir();

    await expect(
      loadFoundryConfig({ cwd: directory, path: "missing.ts" }),
    ).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("Foundry config not found"),
    });
  });

  it("rejects unknown keys", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, extra: true };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining('unknown key "extra"'),
    });
  });

  it("rejects an invalid inline agent", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, agents: [{ id: "a" }] };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining('"agents" entry'),
    });
  });

  it("rejects an invalid inline tool", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, tools: [{ name: "x" }] };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining('"tools" entry'),
    });
  });

  it("rejects a client runtime without a baseURL", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, runtime: { mode: "client" } };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("runtime.baseURL"),
    });
  });

  it("rejects an unknown runtime key for the mode", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, runtime: { mode: "embedded", baseURL: "x" } };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("unknown key \"baseURL\""),
    });
  });

  it("rejects an invalid retry policy", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, retry: { attempts: 0 } };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("retry"),
    });
  });

  it("rejects a non-boolean validateModels", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, validateModels: "yes" };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("validateModels"),
    });
  });

  it("requires a model policy", async () => {
    const directory = tempDir();
    writeFileSync(join(directory, "foundry.config.mjs"), "export default {};\n");

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining('missing "modelPolicy"'),
    });
  });

  it("wraps an invalid model policy with the config path", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      "export default { modelPolicy: { tiers: {}, defaultTier: 'nope' } };\n",
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("invalid modelPolicy"),
      details: { issues: expect.any(Array) },
    });
  });

  it("loads named model sets", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
        modelPolicy: ${policy},
        modelSets: {
          find: [
            { providerID: "anthropic", modelID: "claude-opus", variant: "default" },
            { providerID: "openrouter", modelID: "big" },
          ],
          verify: [{ providerID: "anthropic", modelID: "claude-sonnet" }],
        },
      };\n`,
    );

    const config = await loadFoundryConfig({ cwd: directory });

    expect(config.modelSets).toEqual({
      find: [
        { providerID: "anthropic", modelID: "claude-opus", variant: "default" },
        { providerID: "openrouter", modelID: "big" },
      ],
      verify: [{ providerID: "anthropic", modelID: "claude-sonnet" }],
    });
  });

  it("wraps invalid model sets with the config path", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, modelSets: { find: [] } };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("invalid modelSets"),
      details: { issues: expect.any(Array) },
    });
  });

  it("requires a default export", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export const config = { modelPolicy: ${policy} };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("must default-export"),
    });
  });

  it("wraps an import failure", async () => {
    const directory = tempDir();
    writeFileSync(join(directory, "foundry.config.mjs"), "export default {;\n");

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("Failed to load Foundry config"),
    });
  });

  it("loads a sinks-only plugin", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  plugins: [{ id: "atypica.test", apiVersion: 1, sinks: [{ id: "s", onEvent() {} }] }],
};
`,
    );

    const config = await loadFoundryConfig({ cwd: directory });

    expect(config.plugins?.[0]?.id).toBe("atypica.test");
    expect(config.plugins?.[0]?.sinks?.[0]?.id).toBe("s");
  });

  it("rejects a non-array plugins value", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default { modelPolicy: ${policy}, plugins: {} };\n`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining('"plugins"'),
    });
  });

  it("rejects plugin provider routes in embedded mode", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  plugins: [{
    id: "atypica.route",
    apiVersion: 1,
    providerRoutes: [{
      providerID: "custom",
      baseURL: "https://api.example.com/v1",
      modelPaths: ["/chat/completions"],
      auth: { type: "bearer" },
      credential: "key",
    }],
  }],
};
`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining('"plugins" entry'),
    });
  });

  it("accepts a proxy credential source and an isolated provider route", async () => {
    const directory = tempDir();
    const workspace = join(directory, "workspace");
    mkdirSync(workspace);
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    workspace: ${JSON.stringify(workspace)},
    proxy: {
      credentials: {
        anthropic: { getToken: async () => ({ token: "token", expiresAt: new Date() }) },
      },
    },
  },
  plugins: [{
    id: "atypica.route",
    apiVersion: 1,
    providerRoutes: [{
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["/v1/chat"],
      auth: { type: "bearer" },
      credential: "acme-key",
    }],
  }],
};
`,
    );

    const config = await loadFoundryConfig({ cwd: directory });
    const runtime = config.runtime;
    if (runtime?.mode !== "isolated") throw new Error("expected isolated runtime");
    expect(runtime.proxy?.credentials?.anthropic).toMatchObject({
      getToken: expect.any(Function),
    });
    expect(config.plugins?.[0]?.providerRoutes?.[0]?.providerID).toBe("acme");
  });

  it("accepts runtime.proxy.logRequests and rejects a non-boolean value", async () => {
    const directory = tempDir();
    const workspace = join(directory, "workspace");
    mkdirSync(workspace);
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    workspace: ${JSON.stringify(workspace)},
    proxy: { logRequests: true },
  },
};
`,
    );
    const config = await loadFoundryConfig({ cwd: directory });
    const runtime = config.runtime;
    if (runtime?.mode !== "isolated") throw new Error("expected isolated runtime");
    expect(runtime.proxy?.logRequests).toBe(true);

    const invalidDirectory = tempDir();
    const invalidWorkspace = join(invalidDirectory, "workspace");
    mkdirSync(invalidWorkspace);
    writeFileSync(
      join(invalidDirectory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    workspace: ${JSON.stringify(invalidWorkspace)},
    proxy: { logRequests: "yes" },
  },
};
`,
    );
    await expect(loadFoundryConfig({ cwd: invalidDirectory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining('"runtime.proxy.logRequests"'),
    });
  });

  it("accepts a read-only workspace object and rejects malformed workspace options", async () => {
    const directory = tempDir();
    const workspace = join(directory, "workspace");
    mkdirSync(workspace);
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    workspace: { path: ${JSON.stringify(workspace)}, readOnly: true },
  },
};
`,
    );

    const config = await loadFoundryConfig({ cwd: directory });
    expect(config.runtime).toMatchObject({
      mode: "isolated",
      workspace: { path: workspace, readOnly: true },
    });

    for (const workspaceValue of [
      `{ path: ${JSON.stringify(workspace)}, readOnly: "yes" }`,
      `{ path: "", readOnly: true }`,
      `{ path: ${JSON.stringify(workspace)}, extra: true }`,
      "42",
    ]) {
      const caseDirectory = tempDir();
      writeFileSync(
        join(caseDirectory, "foundry.config.mjs"),
        `export default {
  modelPolicy: ${policy},
  runtime: { mode: "isolated", workspace: ${workspaceValue} },
};
`,
      );
      await expect(loadFoundryConfig({ cwd: caseDirectory })).rejects.toMatchObject({
        code: "INVALID_DESCRIPTOR",
        message: expect.stringContaining("workspace"),
      });
    }
  });

  it("accepts extra isolated labels and rejects reserved labels", async () => {
    const directory = tempDir();
    const workspace = join(directory, "workspace");
    mkdirSync(workspace);
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    workspace: ${JSON.stringify(workspace)},
    labels: { "com.example.team": "foundry" },
  },
};
`,
    );

    const config = await loadFoundryConfig({ cwd: directory });
    expect(config.runtime).toMatchObject({
      labels: { "com.example.team": "foundry" },
    });

    for (const labels of [
      `{ "foundry.instance": "spoof" }`,
      `{ "com.example.team": "" }`,
      `{ "com.example.team": 42 }`,
    ]) {
      const caseDirectory = tempDir();
      writeFileSync(
        join(caseDirectory, "foundry.config.mjs"),
        `export default {
  modelPolicy: ${policy},
  runtime: { mode: "isolated", workspace: ${JSON.stringify(workspace)}, labels: ${labels} },
};
`,
      );
      await expect(loadFoundryConfig({ cwd: caseDirectory })).rejects.toMatchObject({
        code: "INVALID_DESCRIPTOR",
        message: expect.stringContaining("labels"),
      });
    }
  });

  it("rejects an invalid proxy credential source", async () => {
    const directory = tempDir();
    writeFileSync(
      join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    proxy: { credentials: { anthropic: { getToken: "nope" } } },
  },
};
`,
    );

    await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("credentials"),
    });
  });
});

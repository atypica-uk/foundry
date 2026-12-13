import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as api from "../src/index";

function readJson(path: URL): { version: string } {
  return JSON.parse(readFileSync(path, "utf8")) as { version: string };
}

describe("public API", () => {
  it("exposes a version string", () => {
    expect(api.VERSION).toBeTypeOf("string");
  });

  it("keeps the version sources in sync", () => {
    const pkg = readJson(new URL("../package.json", import.meta.url));
    const version = readJson(new URL("../src/version.json", import.meta.url));
    expect(api.VERSION).toBe(pkg.version);
    expect(version.version).toBe(pkg.version);
  });

  it("exposes the plugin contract", () => {
    expect(api.PLUGIN_API_VERSION).toBe(1);
    const plugin = {
      id: "atypica.test",
      apiVersion: 1 as const,
      sinks: [{ id: "s", onEvent() {} }],
    };
    expect(api.definePlugin(plugin)).toBe(plugin);
  });

  it("exposes the core functions", () => {    for (const name of [
      "createFoundry",
      "defineAgent",
      "defineConfig",
      "defineModelPolicy",
      "defineModelSets",
      "resolveModels",
      "defineTool",
      "loadAgents",
      "defineWorkflow",
      "runWorkflow",
      "streamWorkflow",
      "validateRepoCapture",
      "isRepoState",
      "validateBudget",
      "composeBudgets",
      "exceededDimension",
      "remainingBudget",
      "isBudgetExhausted",
    ] as const) {
      expect(api[name]).toBeTypeOf("function");
    }
  });

  it("does not expose internal helpers", () => {
    for (const name of [
      "createHost",
      "adaptClientToHost",
      "translateRawEvent",
      "normalizeError",
      "fromZodError",
      "parseFrontmatter",
      "parseAgentFile",
      "buildBridgePlan",
      "validateToolReferences",
      "createBridgePlugin",
      "parseArtifact",
    ]) {
      expect((api as Record<string, unknown>)[name]).toBeUndefined();
    }
  });
});

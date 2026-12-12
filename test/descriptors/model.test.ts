import { describe, expect, it } from "vitest";
import {
  defineModelPolicy,
  resolveModel,
  resolveModels,
  type ModelPolicy,
} from "../../src/descriptors/model";
import { FoundryError } from "../../src/runtime/errors";

const policy: ModelPolicy = {
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced",
};

const ordered = [
  { providerID: "ollama", modelID: "llama3.2" },
  { providerID: "anthropic", modelID: "claude-haiku-4" },
];

const listPolicy: ModelPolicy = {
  tiers: {
    fast: ordered,
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "fast",
};

describe("resolveModel", () => {
  it("returns the default tier when ref is undefined", () => {
    expect(resolveModel(undefined, policy)).toEqual(policy.tiers.balanced);
  });

  it("resolves a tier ref", () => {
    expect(resolveModel({ tier: "fast" }, policy)).toEqual(policy.tiers.fast);
  });

  it("passes through an explicit ref", () => {
    expect(resolveModel({ providerID: "openai", modelID: "gpt-4o" }, policy)).toEqual({
      providerID: "openai",
      modelID: "gpt-4o",
    });
  });

  it("returns a copy so callers cannot mutate the policy", () => {
    const resolved = resolveModel({ tier: "fast" }, policy);
    resolved.modelID = "mutated";
    expect(policy.tiers.fast).toEqual({ providerID: "ollama", modelID: "llama3.2" });
  });
});

describe("resolveModels", () => {
  it("preserves list order and resolves the first candidate via resolveModel", () => {
    const models = resolveModels({ tier: "fast" }, listPolicy);
    expect(models).toEqual(ordered);
    expect(resolveModel({ tier: "fast" }, listPolicy)).toEqual(ordered[0]);
  });

  it("returns the default tier list in order when ref is undefined", () => {
    expect(resolveModels(undefined, listPolicy)).toEqual([
      { providerID: "ollama", modelID: "llama3.2" },
      { providerID: "anthropic", modelID: "claude-haiku-4" },
    ]);
  });

  it("resolves an explicit ref to a single candidate", () => {
    expect(resolveModels({ providerID: "openai", modelID: "gpt-4o" }, policy)).toEqual([
      { providerID: "openai", modelID: "gpt-4o" },
    ]);
  });

  it("preserves a selected variant", () => {
    expect(
      resolveModels({ providerID: "openai", modelID: "gpt-4o", variant: "fast" }, policy),
    ).toEqual([{ providerID: "openai", modelID: "gpt-4o", variant: "fast" }]);
  });

  it("returns copies so callers cannot mutate the policy", () => {
    const models = resolveModels({ tier: "fast" }, listPolicy);
    models[0]!.modelID = "mutated";
    expect(listPolicy.tiers.fast).toEqual([
      { providerID: "ollama", modelID: "llama3.2" },
      { providerID: "anthropic", modelID: "claude-haiku-4" },
    ]);
    expect(ordered[0]!.modelID).toBe("llama3.2");
  });
});

describe("defineModelPolicy", () => {
  it("accepts a valid policy", () => {
    expect(defineModelPolicy(policy)).toEqual(policy);
  });

  it("accepts an ordered list per tier", () => {
    expect(defineModelPolicy(listPolicy)).toEqual(listPolicy);
  });

  it("rejects an empty tier list", () => {
    try {
      defineModelPolicy({
        tiers: {
          fast: [],
          balanced: { providerID: "a", modelID: "b" },
          powerful: { providerID: "c", modelID: "d" },
        },
        defaultTier: "fast",
      });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FoundryError);
      expect((error as FoundryError).code).toBe("INVALID_DESCRIPTOR");
    }
  });

  it("rejects an invalid model entry within a tier list", () => {
    expect(() =>
      defineModelPolicy({
        tiers: {
          fast: [{ providerID: "p", modelID: "" }],
          balanced: { providerID: "a", modelID: "b" },
          powerful: { providerID: "c", modelID: "d" },
        },
        defaultTier: "fast",
      }),
    ).toThrow(/Invalid model policy/);
  });

  it("throws INVALID_DESCRIPTOR when a tier is missing", () => {
    try {
      defineModelPolicy({ tiers: { fast: { providerID: "a", modelID: "b" } }, defaultTier: "fast" });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FoundryError);
      expect((error as FoundryError).code).toBe("INVALID_DESCRIPTOR");
    }
  });
});

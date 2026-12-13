import { describe, expect, it } from "vitest";
import { defineAgent } from "../../../src/descriptors/agent";
import { FoundryError } from "../../../src/runtime/errors";
import {
  buildManifest,
  PHASE1_DENIED_TOOLS,
  PHASE1_SAFE_TOOLS,
} from "../../../src/runtime/isolated/manifest";

const policy = {
  tiers: {
    fast: [
      { providerID: "openai", modelID: "gpt-4o-mini" },
      { providerID: "openai", modelID: "gpt-4o-mini" },
    ],
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced" as const,
};

describe("PHASE1_DENIED_TOOLS", () => {
  it("marks every phase-1 denial", () => {
    for (const tool of [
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
    ]) {
      expect(PHASE1_DENIED_TOOLS).toContain(tool);
    }
  });
});

describe("buildManifest", () => {
  it("includes named set models and resolves an agent set to its first candidate", () => {
    const agent = defineAgent({
      id: "reviewer",
      description: "d",
      system: "s",
      model: { set: "verify" },
    });
    const manifest = buildManifest(policy, [agent], [], {
      verify: [
        { providerID: "kimchi", modelID: "kimi-k3" },
        { providerID: "anthropic", modelID: "claude-sonnet-4" },
      ],
    });

    expect(manifest.agents.reviewer?.model).toEqual({
      providerID: "kimchi",
      modelID: "kimi-k3",
    });
    expect(manifest.models.kimchi).toEqual(["kimi-k3"]);
    expect(manifest.models.anthropic).toContain("claude-sonnet-4");
  });

  it("allows tools from trusted extra plugins and records them in the manifest", () => {
    const agent = defineAgent({
      id: "worker",
      description: "d",
      system: "s",
      tools: ["read", "security_scan"],
    });
    const manifest = buildManifest(
      policy,
      [agent],
      [],
      {},
      ["security_scan", "security_scan"],
    );

    expect(manifest.agents.worker?.tools.allow).toEqual(["read", "security_scan"]);
    expect(manifest.extraTools).toEqual(["security_scan"]);
  });

  it("builds a per-agent entry that denies every tool when none are declared", () => {
    const agent = defineAgent({ id: "architect", description: "d", system: "s" });
    const manifest = buildManifest(policy, [agent]);
    const entry = manifest.agents.architect!;

    expect(entry.id).toBe("architect");
    expect(entry.system).toBe("s");
    expect(entry.description).toBe("d");
    expect(entry.mode).toBe("primary");
    expect(entry.model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-4" });
    expect(entry.tools.allow).toEqual([]);
    expect(entry.tools.deny).toEqual(expect.arrayContaining(["patch", "cd", "question", "task"]));
    expect(entry.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    expect(manifest.deniedTools).toEqual(PHASE1_DENIED_TOOLS);
  });

  it("derives permission rules from the effective tool allowlist", () => {
    const agent = defineAgent({
      id: "engineer",
      description: "d",
      system: "s",
      tools: ["read", "write", "edit", "shell"],
    });
    const entry = buildManifest(policy, [agent]).agents.engineer!;

    expect(entry.tools.allow).toEqual(["read", "write", "edit", "shell"]);
    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "allow" },
    ]);
  });

  it("derives an edit allow rule for a write-only tool allowlist", () => {
    const agent = defineAgent({
      id: "writer",
      description: "d",
      system: "s",
      tools: ["write"],
    });
    const entry = buildManifest(policy, [agent]).agents.writer!;

    expect(entry.tools.allow).toEqual(["write"]);
    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "allow" },
    ]);
  });

  it("deduplicates derived permission actions after normalizing write to edit", () => {
    const agent = defineAgent({
      id: "writer",
      description: "d",
      system: "s",
      tools: ["write", "edit"],
    });
    const entry = buildManifest(policy, [agent]).agents.writer!;

    expect(entry.tools.allow).toEqual(["write", "edit"]);
    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "allow" },
    ]);
  });

  it("does not grant a permission for a tool the phase-1 denials reject", () => {
    const agent = defineAgent({
      id: "writer",
      description: "d",
      system: "s",
      tools: ["read", "patch"],
    });
    const entry = buildManifest(policy, [agent]).agents.writer!;

    expect(entry.tools.allow).toEqual(["read"]);
    expect(entry.tools.deny).toContain("patch");
    expect(entry.tools.allow).not.toContain("patch");
    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ]);
  });

  it("treats an empty permissions list as omitted and derives from tools", () => {
    const agent = defineAgent({
      id: "reader",
      description: "d",
      system: "s",
      tools: ["read", "glob"],
      permissions: [],
    });
    const entry = buildManifest(policy, [agent]).agents.reader!;

    expect(entry.tools.allow).toEqual(["read", "glob"]);
    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
    ]);
  });

  it("denies all permissions for an empty permissions list without tools", () => {
    const agent = defineAgent({
      id: "bare",
      description: "d",
      system: "s",
      permissions: [],
    });
    const entry = buildManifest(policy, [agent]).agents.bare!;

    expect(entry.tools.allow).toEqual([]);
    expect(entry.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
  });

  it("filters explicit agent tool allowlists through phase-1 denials", () => {
    const agent = defineAgent({
      id: "writer",
      description: "d",
      system: "s",
      tools: ["read", "edit", "patch", "webfetch", "browser", "glob"],
    });
    const entry = buildManifest(policy, [agent]).agents.writer!;

    expect(entry.tools.allow).toEqual(["read", "edit", "glob"]);
    expect(entry.tools.deny).toEqual(expect.arrayContaining(["patch", "webfetch", "browser"]));
  });

  it("default-denies unknown tools and every mcp__ tool", () => {
    const agent = defineAgent({
      id: "writer",
      description: "d",
      system: "s",
      tools: ["read", "write", "unknown_tool", "mcp__server__search", "mcp__*"],
    });
    const entry = buildManifest(policy, [agent]).agents.writer!;

    expect(PHASE1_SAFE_TOOLS).toEqual([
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
    ]);
    expect(entry.tools.allow).toEqual(["read", "write"]);
    expect(entry.tools.deny).toEqual(
      expect.arrayContaining(["unknown_tool", "mcp__server__search", "mcp__*"]),
    );
    expect(entry.tools.allow).not.toContain("unknown_tool");
    expect(entry.tools.allow).not.toContain("mcp__server__search");
  });

  it("rejects a literal wildcard tool allowlist", () => {
    const agent = defineAgent({
      id: "writer",
      description: "d",
      system: "s",
      tools: ["read", "*"],
    });

    expect(() => buildManifest(policy, [agent])).toThrow(FoundryError);
    expect(() => buildManifest(policy, [agent])).toThrow(/"writer".*wildcard/);
  });

  it("keeps agent mode and normalizes explicit permissions (write to edit, ask to deny)", () => {
    const agent = defineAgent({
      id: "sub",
      description: "d",
      system: "s",
      mode: "subagent",
      model: { providerID: "mistral", modelID: "large" },
      permissions: [
        { action: "read", resource: "*", effect: "allow" },
        { action: "write", resource: "*", effect: "ask" },
      ],
    });
    const entry = buildManifest(policy, [agent]).agents.sub!;

    expect(entry.mode).toBe("subagent");
    expect(entry.model).toEqual({ providerID: "mistral", modelID: "large" });
    expect(entry.tools.allow).toEqual([]);
    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "deny" },
    ]);
  });

  it("prepends a deny-all base so an explicit partial list denies unmatched actions", () => {
    const agent = defineAgent({
      id: "partial",
      description: "d",
      system: "s",
      tools: ["read", "write"],
      permissions: [{ action: "read", resource: "*", effect: "allow" }],
    });
    const entry = buildManifest(policy, [agent]).agents.partial!;

    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ]);
  });

  it("does not duplicate an explicit leading deny-all base", () => {
    const agent = defineAgent({
      id: "explicit-deny",
      description: "d",
      system: "s",
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
      ],
    });
    const entry = buildManifest(policy, [agent]).agents["explicit-deny"]!;

    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ]);
  });

  it("normalizes an explicit write allow rule to edit", () => {
    const agent = defineAgent({
      id: "writer",
      description: "d",
      system: "s",
      permissions: [{ action: "write", resource: "*", effect: "allow" }],
    });
    const entry = buildManifest(policy, [agent]).agents.writer!;

    expect(entry.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "allow" },
    ]);
  });

  it("collects configured models per provider without duplicates", () => {
    const agent = defineAgent({
      id: "a",
      description: "d",
      system: "s",
      model: { providerID: "mistral", modelID: "large" },
    });
    const manifest = buildManifest(policy, [agent]);

    expect(manifest.models.openai).toEqual(["gpt-4o-mini"]);
    expect(manifest.models.anthropic).toEqual(["claude-sonnet-4"]);
    expect(manifest.models.openrouter).toEqual(["big"]);
    expect(manifest.models.mistral).toEqual(["large"]);
  });

  it("supports multiple fallback models in a tier", () => {
    const fallbackPolicy = {
      tiers: {
        fast: [
          { providerID: "openai", modelID: "small" },
          { providerID: "mistral", modelID: "tiny" },
        ],
        balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
        powerful: { providerID: "openrouter", modelID: "big" },
      },
      defaultTier: "balanced" as const,
    };
    const manifest = buildManifest(fallbackPolicy, [
      defineAgent({ id: "a", description: "d", system: "s" }),
    ]);

    expect(manifest.models.openai).toEqual(["small"]);
    expect(manifest.models.mistral).toEqual(["tiny"]);
  });

  it("records prototype-looking provider IDs as own properties", () => {
    const prototypePolicy = {
      tiers: {
        fast: { providerID: "__proto__", modelID: "model" },
        balanced: { providerID: "constructor", modelID: "other" },
        powerful: { providerID: "toString", modelID: "third" },
      },
      defaultTier: "balanced" as const,
    };
    const manifest = buildManifest(prototypePolicy, [
      defineAgent({ id: "a", description: "d", system: "s" }),
    ]);

    expect(Object.hasOwn(manifest.models, "__proto__")).toBe(true);
    expect(manifest.models.__proto__).toEqual(["model"]);
    expect(Object.hasOwn(manifest.models, "constructor")).toBe(true);
    expect(manifest.models.constructor).toEqual(["other"]);
    expect(Object.hasOwn(manifest.models, "toString")).toBe(true);
    expect(manifest.models.toString).toEqual(["third"]);
  });

  it("allows declared brokered tools and records their aliases", () => {
    const agent = defineAgent({
      id: "worker",
      description: "d",
      system: "s",
      tools: ["read", "lookup", "search"],
    });
    const manifest = buildManifest(policy, [agent], [
      {
        name: "lookup",
        description: "Look up documentation.",
        input: { type: "object" },
        namespace: "docs",
        execute: async () => ({ content: "ok" }),
      },
      {
        name: "search",
        description: "Search the web.",
        input: { type: "object" },
        execute: async () => ({ content: "ok" }),
      },
      {
        name: "undeclared",
        description: "Not requested.",
        input: { type: "object" },
        execute: async () => ({ content: "ok" }),
      },
    ]);

    expect(manifest.agents.worker!.tools.allow).toEqual(["read", "lookup", "search"]);
    expect(manifest.agents.worker!.tools.deny).not.toContain("lookup");
    expect(manifest.agents.worker!.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "lookup", resource: "*", effect: "allow" },
      { action: "docs.lookup", resource: "*", effect: "allow" },
      { action: "docs_lookup", resource: "*", effect: "allow" },
      { action: "search", resource: "*", effect: "allow" },
    ]);
    expect(manifest.brokeredTools).toEqual([
      {
        name: "lookup",
        namespace: "docs",
        aliases: ["lookup", "docs.lookup", "docs_lookup"],
      },
      { name: "search", aliases: ["search"] },
      { name: "undeclared", aliases: ["undeclared"] },
    ]);
  });
});

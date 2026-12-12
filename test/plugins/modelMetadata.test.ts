import { describe, expect, it } from "vitest";
import { definePlugin } from "../../src/plugins/definePlugin";
import type { FoundryPlugin, ModelMetadata, ProviderRoute } from "../../src/plugins/contract";
import { FoundryError } from "../../src/runtime/errors";

function route(models?: ModelMetadata[]): ProviderRoute {
  return {
    providerID: "acme",
    baseURL: "https://acme.test/v1",
    modelPaths: ["/v1/chat"],
    auth: { type: "bearer" },
    credential: "acme-key",
    ...(models === undefined ? {} : { models }),
  };
}

function plugin(models: ModelMetadata[]): FoundryPlugin {
  return { id: "atypica.route", apiVersion: 1, providerRoutes: [route(models)] };
}

function metadata(overrides: Partial<ModelMetadata> = {}): ModelMetadata {
  return {
    id: "acme-large",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    ...overrides,
  };
}

function expectInvalid(run: () => unknown, pattern: RegExp): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FoundryError);
    expect((error as FoundryError).code).toBe("INVALID_DESCRIPTOR");
    expect((error as FoundryError).message).toMatch(pattern);
    return;
  }
  throw new Error("expected INVALID_DESCRIPTOR");
}

describe("model metadata validation", () => {
  it("accepts limits, pricing, capabilities, variants and aliases", () => {
    expect(() =>
      definePlugin(
        plugin([
          metadata({
            name: "Acme Large",
            family: "acme",
            type: "language",
            released: "2026-01-15",
            aliases: ["acme-large-latest", "acme/large"],
            maxInputTokens: 180_000,
            pricing: {
              input: 3,
              output: 15,
              cache: { read: 0.3, write: 3.75 },
              tiers: [
                { contextWindow: 100_000, input: 2, output: 10 },
                { contextWindow: 180_000, input: 4, output: 20 },
              ],
            },
            capabilities: {
              tools: true,
              input: ["text", "image"],
              output: ["text"],
              temperature: true,
              reasoning: {
                supported: true,
                toggle: true,
                effort: ["low", "medium", "high"],
                budget: { min: 1_024, max: 32_000 },
              },
            },
            variants: [
              { id: "fast", settings: { encoding: "zstd" } },
              { id: "flex", headers: { "x-mode": "flex" }, body: { service_tier: "flex" } },
            ],
          }),
        ]),
      ),
    ).not.toThrow();
  });

  it("accepts a canonical catalog source and rejects a malformed one", () => {
    expect(() =>
      definePlugin({
        id: "atypica.route",
        apiVersion: 1,
        providerRoutes: [{ ...route(), canonical: "googleVertex", models: undefined }],
      }),
    ).not.toThrow();
    expectInvalid(
      () =>
        definePlugin({
          id: "atypica.route",
          apiVersion: 1,
          providerRoutes: [{ ...route(), canonical: "bad id" }],
        }),
      /canonical/,
    );
  });

  it("rejects unknown fields and missing limits", () => {
    expectInvalid(
      () =>
        definePlugin(
          plugin([
            {
              ...metadata(),
              context: 1,
            } as unknown as ModelMetadata,
          ]),
        ),
      /context/,
    );
    expectInvalid(
      () =>
        definePlugin(
          plugin([
            { id: "acme-large", maxOutputTokens: 10 } as unknown as ModelMetadata,
          ]),
        ),
      /contextWindow/,
    );
  });

  it("rejects incompatible limits and pricing tiers", () => {
    expectInvalid(
      () =>
        definePlugin(
          plugin([metadata({ maxInputTokens: 300_000 })]),
        ),
      /maxInputTokens/,
    );
    expectInvalid(
      () =>
        definePlugin(
          plugin([
            metadata({
              pricing: {
                input: 1,
                output: 2,
                tiers: [
                  { contextWindow: 100_000, input: 1, output: 2 },
                  { contextWindow: 50_000, input: 1, output: 2 },
                ],
              },
            }),
          ]),
        ),
      /ascending/,
    );
  });

  it("rejects duplicate ids, duplicate aliases and alias collisions", () => {
    expectInvalid(
      () => definePlugin(plugin([metadata(), metadata()])),
      /duplicate model id/,
    );
    expectInvalid(
      () => definePlugin(plugin([metadata({ aliases: ["x", "x"] })])),
      /aliases must be unique/,
    );
    expectInvalid(
      () =>
        definePlugin(
          plugin([metadata({ id: "one", aliases: ["two"] }), metadata({ id: "two" })]),
        ),
      /collides/,
    );
    expectInvalid(
      () => definePlugin(plugin([metadata({ aliases: ["acme-large"] })])),
      /must differ/,
    );
  });

  it("rejects duplicate variants and an inverted reasoning budget", () => {
    expectInvalid(
      () =>
        definePlugin(
          plugin([metadata({ variants: [{ id: "fast" }, { id: "fast" }] })]),
        ),
      /variant ids must be unique/,
    );
    expectInvalid(
      () =>
        definePlugin(
          plugin([
            metadata({
              capabilities: {
                reasoning: { supported: true, budget: { min: 2_000, max: 1_000 } },
              },
            }),
          ]),
        ),
      /greater than or equal/,
    );
  });
});

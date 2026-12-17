import type { ModelMetadata, ModelPricing } from "../../plugins/contract";
import {
  normalizeCanonicalProviderID,
  type ResolvedIsolatedConfig,
  type ResolvedProviderRoute,
} from "./config";
import type { AgentManifest } from "./manifest";

const GUARD_PLUGIN_PATH = "/opt/foundry/plugins/guard";
const GIT_TOOLS_PLUGIN_PATH = "/opt/foundry/plugins/git-tools";
const BROKER_PLUGIN_PATH = "/opt/foundry/plugins/broker";
const PROXY_BASE_URL = "http://127.0.0.1:4097";

function isVertexRoute(providerID: string, route: ResolvedProviderRoute): boolean {
  const canonical =
    route.canonical === undefined ? undefined : normalizeCanonicalProviderID(route.canonical);
  const packageName = route.package ?? "";
  return (
    providerID === "google-vertex" ||
    canonical === "google-vertex" ||
    packageName.startsWith("@opencode/ai/providers/google-vertex") ||
    packageName.startsWith("@ai-sdk/google-vertex")
  );
}

function vertexLocation(
  route: ResolvedProviderRoute,
): { project: string; location: string } | undefined {
  for (const pattern of route.modelPaths) {
    const match = /^\/v1(?:beta1)?\/projects\/([^/]+)\/locations\/([^/]+)\//.exec(pattern);
    if (match !== null) return { project: match[1]!, location: match[2]! };
  }
  return undefined;
}

function vertexModelPrefix(
  route: ResolvedProviderRoute,
  modelID: string,
  location: { project: string; location: string },
): string | undefined {
  const lowered = modelID.toLowerCase();
  if (lowered.includes("claude")) {
    return `/v1/projects/${location.project}/locations/${location.location}/publishers/anthropic/models`;
  }
  if (lowered.includes("mistral")) {
    return `/v1/projects/${location.project}/locations/${location.location}/publishers/mistralai/models`;
  }
  if (
    lowered.includes("gemini") &&
    route.modelPaths.some((path) =>
      path.startsWith(`/v1beta1/projects/${location.project}/locations/${location.location}/`),
    )
  ) {
    return `/v1beta1/projects/${location.project}/locations/${location.location}/publishers/google`;
  }
  return undefined;
}

/** The stable id the guard plugin exposes to readiness. */
export const GUARD_PLUGIN_ID = "foundry.guard";

/** The stable id the broker client plugin exposes to readiness. */
export const BROKER_PLUGIN_ID = "foundry.broker";

type PricingTier = NonNullable<ModelPricing["tiers"]>[number];

function pricingEntry(
  pricing: ModelPricing,
  tier?: PricingTier,
): Record<string, unknown> {
  const cache = {
    ...(pricing.cache?.read === undefined ? {} : { read: pricing.cache.read }),
    ...(pricing.cache?.write === undefined ? {} : { write: pricing.cache.write }),
    ...(tier?.cache?.read === undefined ? {} : { read: tier.cache.read }),
    ...(tier?.cache?.write === undefined ? {} : { write: tier.cache.write }),
  };
  return {
    ...(tier === undefined ? {} : { tier: { type: "context", size: tier.contextWindow } }),
    input: tier?.input ?? pricing.input,
    output: tier?.output ?? pricing.output,
    ...(Object.keys(cache).length === 0 ? {} : { cache }),
  };
}

function costEntries(pricing: ModelPricing): Record<string, unknown>[] {
  return [
    pricingEntry(pricing),
    ...(pricing.tiers ?? []).map((tier) => pricingEntry(pricing, tier)),
  ];
}

function modelConfig(
  metadata: ModelMetadata,
  upstreamModelID?: string,
): Record<string, unknown> {
  const capabilities: Record<string, unknown> = {};
  const declared = metadata.capabilities;
  if (declared?.tools !== undefined) capabilities.tools = declared.tools;
  if (declared?.input !== undefined) capabilities.input = [...declared.input];
  if (declared?.output !== undefined) capabilities.output = [...declared.output];
  if (declared?.temperature !== undefined) capabilities.temperature = declared.temperature;
  if (declared?.reasoning !== undefined) {
    capabilities.reasoning = {
      supported: declared.reasoning.supported,
      ...(declared.reasoning.supported
        ? {
            ...(declared.reasoning.toggle === undefined
              ? {}
              : { toggle: declared.reasoning.toggle }),
            ...(declared.reasoning.effort === undefined
              ? {}
              : { effort: [...declared.reasoning.effort] }),
            ...(declared.reasoning.budget === undefined
              ? {}
              : { budget: { ...declared.reasoning.budget } }),
          }
        : {}),
    };
  }

  return {
    ...(upstreamModelID === undefined ? {} : { modelID: upstreamModelID }),
    ...(metadata.name === undefined ? {} : { name: metadata.name }),
    ...(metadata.family === undefined ? {} : { family: metadata.family }),
    ...(metadata.type === undefined ? {} : { type: metadata.type }),
    ...(metadata.released === undefined ? {} : { releaseDate: metadata.released }),
    limit: {
      context: metadata.contextWindow,
      output: metadata.maxOutputTokens,
      ...(metadata.maxInputTokens === undefined ? {} : { input: metadata.maxInputTokens }),
    },
    ...(Object.keys(capabilities).length === 0 ? {} : { capabilities }),
    ...(metadata.pricing === undefined ? {} : { cost: costEntries(metadata.pricing) }),
    ...(metadata.variants === undefined
      ? {}
      : {
          variants: metadata.variants.map((variant) => ({
            id: variant.id,
            ...(variant.headers === undefined ? {} : { headers: { ...variant.headers } }),
            ...(variant.body === undefined ? {} : { body: { ...variant.body } }),
            ...(variant.settings === undefined ? {} : { settings: { ...variant.settings } }),
          })),
        }),
  };
}

function metadataLookup(
  models: Record<string, ModelMetadata> | undefined,
): Map<string, ModelMetadata> {
  const lookup = new Map<string, ModelMetadata>();
  for (const model of Object.values(models ?? {})) {
    lookup.set(model.id, model);
    for (const alias of model.aliases ?? []) lookup.set(alias, model);
  }
  return lookup;
}

/**
 * The models whose route declares explicit pricing, keyed `"providerID/modelID"`.
 *
 * A route's declared pricing is authoritative whether or not a manifest selects
 * the model: per-run overrides never reach the manifest, so a priced model is
 * declared even when no policy tier or agent references it. A `canonical`
 * route contributes only the models it prices explicitly; catalog-inherited
 * prices are invisible to the host and count as undeclared.
 */
export function declaredPriceModels(resolved: ResolvedIsolatedConfig): Set<string> {
  const declared = new Set<string>();
  for (const [providerID, route] of Object.entries(resolved.routes)) {
    for (const metadata of Object.values(route.models ?? {})) {
      if (metadata.pricing === undefined) continue;
      for (const modelID of [metadata.id, ...(metadata.aliases ?? [])]) {
        declared.add(`${providerID}/${modelID}`);
      }
    }
  }
  return declared;
}

function hasOnlyZeroRates(pricing: ModelPricing): boolean {
  const zeroCache = (cache: ModelPricing["cache"]): boolean =>
    (cache?.read ?? 0) === 0 && (cache?.write ?? 0) === 0;
  return (
    pricing.input === 0 &&
    pricing.output === 0 &&
    zeroCache(pricing.cache) &&
    (pricing.tiers ?? []).every(
      (tier) => tier.input === 0 && tier.output === 0 && zeroCache(tier.cache),
    )
  );
}

/**
 * The models whose declared base, cache and tier rates are all zero, keyed
 * `"providerID/modelID"` and including aliases.
 */
export function declaredFreeModels(resolved: ResolvedIsolatedConfig): Set<string> {
  const declared = new Set<string>();
  for (const [providerID, route] of Object.entries(resolved.routes)) {
    for (const metadata of Object.values(route.models ?? {})) {
      if (metadata.pricing === undefined || !hasOnlyZeroRates(metadata.pricing)) continue;
      for (const modelID of [metadata.id, ...(metadata.aliases ?? [])]) {
        declared.add(`${providerID}/${modelID}`);
      }
    }
  }
  return declared;
}

/**
 * Generates the OpenCode configuration content mounted into the agent container.
 *
 * Providers point at the proxy and carry only the proxy token. Real provider
 * keys, the server password and per-agent tool lists never appear here. Model
 * metadata supplies context/output limits, pricing, capabilities and variants
 * for plugin-provided and unlisted providers.
 */
export function generateOpenCodeConfig(
  resolved: ResolvedIsolatedConfig,
  manifest: AgentManifest,
): string {
  const providers: Record<string, unknown> = Object.create(null);
  for (const providerID of Object.keys(resolved.routes)) {
    const route = resolved.routes[providerID]!;
    const lookup = metadataLookup(route.models);
    const proxyBaseURL = `${PROXY_BASE_URL}/${providerID}`;
    const canonical =
      route.canonical === undefined ? undefined : normalizeCanonicalProviderID(route.canonical);
    const vertex = isVertexRoute(providerID, route) ? vertexLocation(route) : undefined;
    const modelBaseURLs = new Map<string, string>();
    const providerModels = [...(manifest.models[providerID] ?? [])];
    for (const metadata of Object.values(route.models ?? {})) {
      if (metadata.pricing === undefined) continue;
      for (const modelID of [metadata.id, ...(metadata.aliases ?? [])]) {
        if (!providerModels.includes(modelID)) providerModels.push(modelID);
      }
    }
    if (vertex !== undefined) {
      for (const modelID of providerModels) {
        const prefix = vertexModelPrefix(route, modelID, vertex);
        modelBaseURLs.set(modelID, prefix === undefined ? proxyBaseURL : `${proxyBaseURL}${prefix}`);
      }
    }
    const perModelBaseURL = modelBaseURLs.size > 0;
    const models: Record<string, Record<string, unknown>> = Object.create(null);
    for (const modelID of providerModels) {
      const metadata = lookup.get(modelID);
      const configured =
        metadata === undefined
          ? {}
          : modelConfig(metadata, modelID === metadata.id ? undefined : metadata.id);
      const baseURL = modelBaseURLs.get(modelID);
      models[modelID] =
        baseURL === undefined ? configured : { ...configured, settings: { baseURL } };
    }
    providers[providerID] = {
      ...(canonical === undefined ? {} : { canonical }),
      ...(route.package === undefined ? {} : { package: route.package }),
      settings: {
        ...(route.settings ?? {}),
        ...(perModelBaseURL ? {} : { baseURL: proxyBaseURL }),
        ...(isVertexRoute(providerID, route)
          ? { accessToken: resolved.proxyToken }
          : { apiKey: resolved.proxyToken }),
      },
      models,
    };
  }

  const agents: Record<string, unknown> = Object.create(null);
  for (const [id, entry] of Object.entries(manifest.agents)) {
    agents[id] = {
      system: entry.system,
      description: entry.description,
      mode: entry.mode,
      model: {
        providerID: entry.model.providerID,
        model: entry.model.modelID,
        ...(entry.model.variant === undefined ? {} : { variant: entry.model.variant }),
      },
      permissions: entry.permissions,
    };
  }

  const plugins = [GUARD_PLUGIN_PATH, GIT_TOOLS_PLUGIN_PATH];
  if ((manifest.brokeredTools?.length ?? 0) > 0) plugins.push(BROKER_PLUGIN_PATH);
  for (const plugin of resolved.extraPlugins ?? []) plugins.push(plugin.path);
  const skills = (resolved.skills ?? []).map((skill) => skill.target);

  return JSON.stringify(
    {
      providers,
      agents,
      mcp: {},
      plugins,
      ...(skills.length === 0 ? {} : { skills }),
    },
    null,
    2,
  );
}

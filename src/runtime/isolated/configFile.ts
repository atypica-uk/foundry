import type { ResolvedIsolatedConfig } from "./config";
import type { AgentManifest } from "./manifest";

const GUARD_PLUGIN_PATH = "/opt/foundry/plugins/guard";
const GIT_TOOLS_PLUGIN_PATH = "/opt/foundry/plugins/git-tools";
const BROKER_PLUGIN_PATH = "/opt/foundry/plugins/broker";

/** The stable id the guard plugin exposes to readiness. */
export const GUARD_PLUGIN_ID = "foundry.guard";

/** The stable id the broker client plugin exposes to readiness. */
export const BROKER_PLUGIN_ID = "foundry.broker";

/**
 * Generates the OpenCode configuration content mounted into the agent container.
 *
 * Providers point at the proxy and carry only the proxy token. Real provider
 * keys, the server password and per-agent tool lists never appear here.
 */
export function generateOpenCodeConfig(
  resolved: ResolvedIsolatedConfig,
  manifest: AgentManifest,
): string {
  const providers: Record<string, unknown> = Object.create(null);
  for (const providerID of Object.keys(resolved.routes)) {
    const models: Record<string, Record<string, never>> = Object.create(null);
    for (const modelID of manifest.models[providerID] ?? []) models[modelID] = {};
    providers[providerID] = {
      settings: {
        baseURL: `http://127.0.0.1:4097/${providerID}`,
        apiKey: resolved.proxyToken,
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
      model: { providerID: entry.model.providerID, model: entry.model.modelID },
      permissions: entry.permissions,
    };
  }

  const plugins = [GUARD_PLUGIN_PATH, GIT_TOOLS_PLUGIN_PATH];
  if ((manifest.brokeredTools?.length ?? 0) > 0) plugins.push(BROKER_PLUGIN_PATH);

  return JSON.stringify(
    {
      providers,
      agents,
      mcp: {},
      plugins,
    },
    null,
    2,
  );
}

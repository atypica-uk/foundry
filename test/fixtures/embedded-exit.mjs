import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// Runs the TypeScript source directly so the process-exit regression test does
// not need a prior build.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        for (const suffix of [".ts", ".mts", ".js", ".mjs", "/index.ts"]) {
          try {
            return nextResolve(specifier + suffix, context);
          } catch {}
        }
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (!url.endsWith("/src/version.json") && !url.endsWith("/isolated-image.json")) {
      return nextLoad(url, context);
    }
    const data = JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
    const named = Object.keys(data)
      .filter((key) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key))
      .map((key) => `export const ${key} = data[${JSON.stringify(key)}];`)
      .join("\n");
    return {
      format: "module",
      shortCircuit: true,
      source: `const data = ${JSON.stringify(data)};\nexport default data;\n${named}`,
    };
  },
});

const workspace = process.env.FOUNDRY_TEST_WORKSPACE;
const port = process.env.FOUNDRY_TEST_PORT;
if (workspace === undefined || port === undefined) {
  throw new Error("Missing FOUNDRY_TEST_WORKSPACE or FOUNDRY_TEST_PORT");
}
const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return Promise.reject(new TypeError(`Unexpected request in test: ${url}`));
  }
  if (!allowedOrigins.has(origin)) {
    return Promise.reject(new TypeError(`Unexpected external request in test: ${url}`));
  }
  return realFetch(input, init);
};

const { createFoundry, defineAgent, defineModelPolicy } = await import("../../src/index.ts");
const model = { providerID: "mock", modelID: "test-model" };
const policy = defineModelPolicy({
  tiers: { fast: model, balanced: model, powerful: model },
  defaultTier: "balanced",
});
const agent = defineAgent({
  id: "echo",
  description: "Echo test agent",
  system: "Reply with OK",
  permissions: [{ action: "*", resource: "*", effect: "allow" }],
});
const foundry = await createFoundry({
  modelPolicy: policy,
  agents: [agent],
  runtime: { mode: "embedded" },
});
let status = "none";
try {
  const result = await foundry.run("echo", { prompt: "hello", directory: workspace });
  status = result.status;
} finally {
  await foundry.close();
}
process.stdout.write(`CLOSED ${status}\n`);

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const fixture = join(root, "scripts/pack-smoke/fixture");
const pluginFixture = join(root, "scripts/pack-smoke/plugin");
const fixturePkg = JSON.parse(readFileSync(join(fixture, "package.json"), "utf8"));
const pluginPkg = JSON.parse(readFileSync(join(pluginFixture, "package.json"), "utf8"));
const fixtureLock = JSON.parse(
  readFileSync(join(fixture, "package-lock.json"), "utf8"),
);
const consumer = mkdtempSync(join(tmpdir(), "foundry-pack-smoke-"));
const packDir = join(consumer, "pack");

const REGENERATE_FIXTURE = "regenerate it with: mise run pack-smoke-fixture";

const REQUIRED_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "dist/index.js",
  "dist/index.d.ts",
];
const FORBIDDEN_PREFIXES = ["src/", "test/", "scripts/", "examples/", "isolated/", "docs/"];

const CONSUMER_SOURCE = `import {
  VERSION,
  createFoundry,
  defineAgent,
  defineModelPolicy,
  defineWorkflow,
  loadFoundryConfig,
  runWorkflow,
  type FoundryEvent,
  type ModelRef,
  type WorkflowDescriptor,
} from "@atypica/foundry";

const model: ModelRef = { providerID: "openai", modelID: "gpt-4o-mini" };
const policy = defineModelPolicy({
  tiers: { fast: model, balanced: model, powerful: model },
  defaultTier: "balanced",
});
const agent = defineAgent({ id: "smoke", description: "smoke", system: "smoke" });
const workflow: WorkflowDescriptor = defineWorkflow({
  id: "smoke",
  steps: [{ id: "run", agent: "smoke", produces: { name: "out" }, prompt: () => "x" }],
});
const event: FoundryEvent = { type: "text.delta", text: VERSION };
void event;
void policy;
void agent;
void workflow;
void createFoundry;
void loadFoundryConfig;
void runWorkflow;
`;

function run(command, args, cwd = consumer) {
  execFileSync(command, args, { cwd, stdio: "inherit", env: process.env });
}

function tscPath() {
  try {
    return fileURLToPath(import.meta.resolve("typescript/lib/tsc.js"));
  } catch {
    return join(root, "node_modules/typescript/lib/tsc.js");
  }
}

function writeConsumerFiles(directory) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "index.ts"), CONSUMER_SOURCE);
  writeFileSync(
    join(directory, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: ["node"],
        },
        include: ["index.ts"],
      },
      null,
      2,
    )}\n`,
  );
}

function writeSoloConsumer(directory, dependencies) {
  writeConsumerFiles(directory);
  writeFileSync(
    join(directory, "package.json"),
    `${JSON.stringify(
      {
        name: "foundry-pack-smoke-solo",
        private: true,
        type: "module",
        dependencies,
        devDependencies: {
          "@types/node": pkg.devDependencies["@types/node"],
        },
      },
      null,
      2,
    )}\n`,
  );
}

function writePluginFixture(directory) {
  mkdirSync(directory, { recursive: true });
  for (const file of ["package.json", "index.ts", "tsconfig.json"]) {
    copyFileSync(join(pluginFixture, file), join(directory, file));
  }
}

function writePinnedConsumer(directory) {
  writeConsumerFiles(directory);
  copyFileSync(join(fixture, "package.json"), join(directory, "package.json"));
  copyFileSync(join(fixture, "package-lock.json"), join(directory, "package-lock.json"));
}

function assertFixtureMatchesRoot() {
  const expected = { ...pkg.dependencies, ...pkg.peerDependencies };
  const actual = fixturePkg.dependencies ?? {};
  for (const [name, range] of Object.entries(expected)) {
    if (actual[name] !== range) {
      throw new Error(
        `pack-smoke fixture has ${name}@${actual[name] ?? "missing"}, expected ${range}; ${REGENERATE_FIXTURE}`,
      );
    }
  }
  for (const name of Object.keys(actual)) {
    if (!(name in expected)) {
      throw new Error(
        `pack-smoke fixture has unexpected dependency ${name}; ${REGENERATE_FIXTURE}`,
      );
    }
  }
  const expectedTypes = pkg.devDependencies?.["@types/node"];
  const actualTypes = fixturePkg.devDependencies?.["@types/node"];
  if (actualTypes !== expectedTypes) {
    throw new Error(
      `pack-smoke fixture has @types/node@${actualTypes ?? "missing"}, expected ${expectedTypes}; ${REGENERATE_FIXTURE}`,
    );
  }
  const pluginTypes = pluginPkg.devDependencies?.["@types/node"];
  if (pluginTypes !== expectedTypes) {
    throw new Error(
      `pack-smoke plugin fixture has @types/node@${pluginTypes ?? "missing"}, expected ${expectedTypes}; ${REGENERATE_FIXTURE}`,
    );
  }
}

function assertPinnedTree(directory) {
  for (const name of Object.keys(fixturePkg.dependencies ?? {})) {
    const expected = fixtureLock.packages[`node_modules/${name}`]?.version;
    const installed = JSON.parse(
      readFileSync(join(directory, "node_modules", name, "package.json"), "utf8"),
    ).version;
    if (expected !== undefined && installed !== expected) {
      throw new Error(
        `pack-smoke installed ${name}@${installed}, expected ${expected} from the fixture lock`,
      );
    }
  }
}

function typecheck(directory) {
  run(process.execPath, [tscPath(), "-p", join(directory, "tsconfig.json")], root);
}

function importRuntime(directory) {
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const [m, p] = await Promise.all([
  import("@atypica/foundry"),
  import("@atypica/foundry/package.json", { with: { type: "json" } }),
]);
if (m.VERSION !== p.default.version) {
  throw new Error(\`VERSION \${m.VERSION} does not match package version \${p.default.version}\`);
}`,
    ],
    directory,
  );
}

function importPlugin(directory) {
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const [foundry, plugin] = await Promise.all([
  import("@atypica/foundry"),
  import("foundry-plugin-smoke"),
]);
if (typeof foundry.definePlugin !== "function") {
  throw new Error("definePlugin is not exported");
}
if (plugin.plugin.id !== "atypica.pack-smoke") {
  throw new Error(\`unexpected plugin id: \${plugin.plugin.id}\`);
}
if (plugin.plugin.sinks?.[0]?.id !== "sink") {
  throw new Error("plugin sink was not defined");
}`,
    ],
    directory,
  );
}

const MODEL_POLICY = `{
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced",
}`;

function loadProjectConfig(directory, filename) {
  mkdirSync(join(directory, "agents"), { recursive: true });
  writeFileSync(
    join(directory, filename),
    `import { defineConfig } from "@atypica/foundry";\nexport default defineConfig({ modelPolicy: ${MODEL_POLICY}, agents: "./agents" });\n`,
  );
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { loadFoundryConfig } = await import("@atypica/foundry");
const config = await loadFoundryConfig({ cwd: process.cwd() });
if (config.modelPolicy.defaultTier !== "balanced") {
  throw new Error("config model policy was not loaded");
}
if (!String(config.agents).endsWith("/agents")) {
  throw new Error(\`relative agents path was not resolved: \${config.agents}\`);
}`,
    ],
    directory,
  );
}

try {
  assertFixtureMatchesRoot();
  mkdirSync(packDir);
  run("npm", ["run", "prepack"], root);
  const packed = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir],
      { cwd: root, encoding: "utf8" },
    ),
  );
  // npm 11 returns an array; npm 12 returns an object keyed by package name.
  const packedEntries = Array.isArray(packed)
    ? packed
    : packed !== null && typeof packed === "object"
      ? Object.values(packed)
      : [];
  const packResult = packedEntries.find(
    (entry) => typeof entry?.filename === "string" && Array.isArray(entry.files),
  );
  if (packResult === undefined) throw new Error("npm pack produced no tarball");

  const tarball = packResult.filename;
  const shipped = new Set(packResult.files.map((entry) => entry.path));
  for (const required of REQUIRED_FILES) {
    if (!shipped.has(required)) throw new Error(`tarball is missing ${required}`);
  }
  for (const path of shipped) {
    if (FORBIDDEN_PREFIXES.some((prefix) => path.startsWith(prefix))) {
      throw new Error(`tarball unexpectedly ships ${path}`);
    }
  }

  const tarballPath = join(packDir, tarball);

  const soloDir = join(consumer, "solo");
  writePluginFixture(join(soloDir, "plugin"));
  writeSoloConsumer(soloDir, {
    "@atypica/foundry": `file:${tarballPath}`,
    "foundry-plugin-smoke": "file:./plugin",
  });
  run("npm", ["install", "--omit=peer", "--no-audit", "--no-fund"], soloDir);
  typecheck(soloDir);
  typecheck(join(soloDir, "plugin"));
  importRuntime(soloDir);
  importPlugin(soloDir);
  loadProjectConfig(soloDir, "foundry.config.ts");

  const peerDir = join(consumer, "peers");
  writePinnedConsumer(peerDir);
  run("npm", ["ci", "--no-audit", "--no-fund"], peerDir);
  run(
    "npm",
    [
      "install",
      `file:${tarballPath}`,
      "--no-save",
      "--no-audit",
      "--no-fund",
    ],
    peerDir,
  );
  assertPinnedTree(peerDir);
  typecheck(peerDir);
  importRuntime(peerDir);
  loadProjectConfig(peerDir, "foundry.config.mjs");

  console.log("pack smoke passed");
} finally {
  rmSync(consumer, { recursive: true, force: true });
}

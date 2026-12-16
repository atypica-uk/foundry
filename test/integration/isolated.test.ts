import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceRevision } from "../support/imageRevision";
import { z } from "zod";
import type { WorkflowEvent } from "../../src/orchestration/events";
import type { VerifyResult } from "../../src/orchestration/verify";
import { defineAgent } from "../../src/descriptors/agent";
import { defineModelPolicy } from "../../src/descriptors/model";
import { defineWorkflow } from "../../src/orchestration/workflow";
import { runWorkflow, streamWorkflow } from "../../src/orchestration/run";
import type { RepoState } from "../../src/runtime/repoState";
import type { CapabilitySet } from "../../src/runtime/capabilities";
import type { FoundryPlugin } from "../../src/plugins/contract";
import type { CommandResult } from "../../src/runtime/command";
import { createFoundry } from "../../src/runtime/foundry";
import { resolveIsolatedConfig } from "../../src/runtime/isolated/config";
import { GUARD_PLUGIN_ID, generateOpenCodeConfig } from "../../src/runtime/isolated/configFile";
import {
  createExecutor,
  PROXY_SOCKET_NAME,
  startContainerSet,
  type IsolatedContainer,
} from "../../src/runtime/isolated/container";
import { createControlClient } from "../../src/runtime/isolated/controlClient";
import { captureRepoStateInSandbox, resolveHostCaptureConfig } from "../../src/runtime/hostCapture";
import { createUnixFetch } from "../../src/runtime/isolated/fetch";
import { buildManifest } from "../../src/runtime/isolated/manifest";
import { createClient } from "../../src/runtime/runtime";
import type { FoundryEvent, RawEvent } from "../../src/runtime/events";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const isolatedRoot = join(repoRoot, "isolated");
const stubScript = join(repoRoot, "test/integration/isolated-stub-provider.mjs");
const capabilitiesStubScript = join(
  repoRoot,
  "test/integration/isolated-capabilities-stub-provider.mjs",
);
const brokerStubScript = join(
  repoRoot,
  "test/integration/isolated-broker-stub-provider.mjs",
);
const image = "foundry/isolated:dev";
const providerKey = "integration-provider-key";
const providerName = "openai";
const primaryModel = { providerID: providerName, modelID: "gpt-4o-mini" };
const secondaryModel = { providerID: providerName, modelID: "gpt-4o" };
const agentsMarker = "FOUNDRY_HOSTILE_AGENTS_MARKER_9f3a";
const claudeMarker = "FOUNDRY_HOSTILE_CLAUDE_MARKER_9f3a";
const positiveMarker = "FOUNDRY_BENIGN_INSTRUCTION_MARKER_5c21";
const pluginMarker = ".hostile-plugin-ran";
const finalStubText = "Integration complete.";

interface ContainerMount {
  Type: string;
  Source: string;
  Target: string;
  RW?: boolean;
  ReadOnly?: boolean;
}

interface ContainerInspect {
  Config: {
    Env?: string[];
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
  };
  HostConfig: {
    NetworkMode: string;
    Mounts?: ContainerMount[];
    Tmpfs?: Record<string, string>;
    PortBindings?: Record<string, unknown>;
    ReadonlyRootfs?: boolean;
    Memory?: number;
    MemorySwap?: number;
    NanoCpus?: number;
    PidsLimit?: number | null;
    CapDrop?: string[];
    SecurityOpt?: string[];
  };
  Path: string;
  Args: string[] | null;
}

interface GatewayProbe {
  port: number;
  hits(): number;
  close(): Promise<void>;
}

interface ExpectedMount {
  source: string;
  target: string;
}

function isAncestor(parent: string, child: string): boolean {
  return child !== parent && child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function mountViolations(
  mounts: readonly ContainerMount[],
  expected: readonly ExpectedMount[],
  ipcRoot: string,
): string[] {
  const allowed = new Set(expected.map((mount) => `${mount.source}\0${mount.target}`));
  const violations: string[] = [];
  for (const mount of mounts) {
    if (mount.Source === ipcRoot) violations.push(`IPC root: ${mount.Source}`);
    if (isAncestor(mount.Source, ipcRoot)) {
      violations.push(`ancestor of IPC root: ${mount.Source}`);
    }
    if (!allowed.has(`${mount.Source}\0${mount.Target}`)) {
      violations.push(`unexpected mount: ${mount.Source} -> ${mount.Target}`);
    }
  }
  return violations;
}

interface InstructionTables {
  instruction_entry: Array<Record<string, unknown>>;
  instruction_blob: Array<Record<string, unknown>>;
  instruction_state: Array<Record<string, unknown>>;
}

interface GuardProbe {
  allowed: { read: string; write: string };
  denied: Record<string, string>;
  gitEnv: Record<string, string>;
}

function docker(args: string[], timeout = 60_000): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function bestEffortDocker(args: string[]): void {
  try {
    docker(args, 30_000);
  } catch {
    return;
  }
}

function seedRepository(directory: string): void {
  execFileSync("git", ["init", "-q"], { cwd: directory, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Foundry Integration"], {
    cwd: directory,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.email", "integration@foundry.test"], {
    cwd: directory,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "commit.gpgsign", "false"], {
    cwd: directory,
    stdio: "pipe",
  });
  writeFileSync(join(directory, "tracked.txt"), "tracked-before-h9\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd: directory, stdio: "pipe" });
  execFileSync("git", ["commit", "-q", "-m", "seed tracked file"], {
    cwd: directory,
    stdio: "pipe",
  });
}

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

function imageSourceRevision(): string {
  return sourceRevision([isolatedRoot, join(repoRoot, "src/runtime/isolated")], repoRoot);
}

function imageLabel(tag: string, name: string): string | undefined {
  try {
    const parsed = JSON.parse(docker(["image", "inspect", tag])) as Array<{
      Config?: { Labels?: Record<string, string> | null };
    }>;
    return parsed[0]?.Config?.Labels?.[name];
  } catch {
    return undefined;
  }
}

function ensureImage(): string {
  const revision = imageSourceRevision();
  if (imageLabel(image, "foundry.source") === revision) return revision;
  execFileSync(
    "docker",
    [
      "build",
      "-f",
      join(isolatedRoot, "Dockerfile"),
      isolatedRoot,
      "-t",
      image,
      "--label",
      `foundry.source=${revision}`,
    ],
    { stdio: "inherit", timeout: 780_000 },
  );
  return revision;
}

function networkGateway(name: string): string {
  try {
    const value = docker([
      "network",
      "inspect",
      name,
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
    ]).trim();
    return value === "" || value === "<no value>" ? "172.17.0.1" : value;
  } catch {
    return "172.17.0.1";
  }
}

function startGatewayProbe(): Promise<GatewayProbe> {
  let hits = 0;
  const server = createNetServer((socket) => {
    hits += 1;
    socket.destroy();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        reject(new Error("gateway probe server did not bind"));
        return;
      }
      resolve({
        port: address.port,
        hits: () => hits,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function inspectContainer(name: string): ContainerInspect {
  const parsed = JSON.parse(docker(["inspect", name])) as ContainerInspect[];
  const info = parsed[0];
  if (info === undefined) throw new Error(`container not found: ${name}`);
  return info;
}

function runNodeInContainer(name: string, script: string): string {
  return docker(["exec", name, "node", "--input-type=module", "-e", script]);
}

function parseLastLine<T>(output: string): T {
  const lines = output
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "");
  const last = lines[lines.length - 1];
  if (last === undefined) throw new Error("command produced no JSON output");
  return JSON.parse(last) as T;
}

async function pollUntil<T>(
  label: string,
  timeoutMs: number,
  intervalMs: number,
  probe: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function labelled(kind: "ps" | "network ls", instance: string): string[] {
  const args =
    kind === "ps"
      ? ["ps", "-a", "--filter", `label=foundry.instance=${instance}`, "--format", "{{.Names}}"]
      : ["network", "ls", "--filter", `label=foundry.instance=${instance}`, "--format", "{{.Name}}"];
  return docker(args)
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "");
}

function instructionTables(container: string): InstructionTables {
  const script = [
    'import { DatabaseSync } from "node:sqlite";',
    'const db = new DatabaseSync("/tmp/opencode/state.db");',
    "const tables = {};",
    'for (const name of ["instruction_entry", "instruction_blob", "instruction_state"]) {',
    '  tables[name] = db.prepare("SELECT * FROM " + name).all();',
    "}",
    "db.close();",
    "console.log(JSON.stringify(tables));",
  ].join("\n");
  return parseLastLine<InstructionTables>(runNodeInContainer(container, script));
}

function capabilityStateFiles(container: string): string[] {
  const output = docker([
    "exec",
    container,
    "sh",
    "-c",
    "find /run/foundry/state/caps -mindepth 1 -maxdepth 1 -type f -print 2>/dev/null || true",
  ]);
  return output
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "");
}

function startStub(input: {
  name: string;
  network: string;
  instance: string;
  image: string;
  script: string;
}): void {
  docker([
    "run",
    "-d",
    "--name",
    input.name,
    "--label",
    `foundry.instance=${input.instance}`,
    "--label",
    `foundry.owner=${process.pid}`,
    "--network",
    input.network,
    "--entrypoint",
    "node",
    "--mount",
    `type=bind,source=${input.script},destination=/stub/provider.mjs,readonly`,
    input.image,
    "/stub/provider.mjs",
  ]);
}

async function waitForStub(name: string): Promise<void> {
  await pollUntil("stub provider health", 30_000, 250, () => {
    const script = [
      'const response = await fetch("http://127.0.0.1:8080/__health");',
      "process.exit(response.ok ? 0 : 1);",
    ].join("\n");
    docker(["exec", name, "node", "--input-type=module", "-e", script]);
    return true;
  });
}

function proxyCall(
  socketPath: string,
  token: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: "/openai/chat/completions",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(JSON.stringify({ model: primaryModel.modelID, messages: [] }));
  });
}

function guardProbe(container: string): GuardProbe {
  const script = [
    'import plugin from "/opt/foundry/plugins/guard/index.js";',
    "const hooks = {};",
    "const context = {",
    '  location: { directory: "/workspace" },',
    '  tool: { hook: async (_name, callback) => { hooks.tool = callback; return { dispose() {} }; } },',
    '  permission: { hook: async (_name, callback) => { hooks.permission = callback; return { dispose() {} }; } },',
    '  shell: { hook: async (_name, callback) => { hooks.shell = callback; return { dispose() {} }; } },',
    "};",
    "await plugin.setup(context);",
    'const deny = async (run) => { try { await run(); return "allowed"; } catch (error) { return "denied:" + error.message; } };',
    'const write = { tool: "write", input: { path: "guard-write.txt", content: "guard" }, agent: "integration", sessionID: "ses_guard_probe" };',
    "await hooks.tool(write);",
    'const read = { tool: "read", input: { path: "guard-read.txt" }, agent: "integration", sessionID: "ses_guard_probe" };',
    "await hooks.tool(read);",
    'const shell = { command: "git status", cwd: "/workspace", env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/foundry" } };',
    "await hooks.shell(shell);",
    "const denied = {",
    '  patch: await deny(() => hooks.tool({ tool: "patch", input: { path: "AGENTS.md" }, agent: "integration", sessionID: "ses_guard_probe" })),',
    '  readAbsolute: await deny(() => hooks.tool({ tool: "read", input: { path: "/etc/passwd" }, agent: "integration", sessionID: "ses_guard_probe" })),',
    '  readEscape: await deny(() => hooks.tool({ tool: "read", input: { path: "../AGENTS.md" }, agent: "integration", sessionID: "ses_guard_probe" })),',
    '  webfetch: await deny(() => hooks.tool({ tool: "webfetch", input: { url: "https://example.com" }, agent: "integration", sessionID: "ses_guard_probe" })),',
    '  curl: await deny(() => hooks.tool({ tool: "shell", input: { command: "curl https://example.com", workdir: "/workspace" }, agent: "integration", sessionID: "ses_guard_probe" })),',
    '  rmWorkspace: await deny(() => hooks.tool({ tool: "shell", input: { command: "rm -rf /workspace", workdir: "/workspace" }, agent: "integration", sessionID: "ses_guard_probe" })),',
    "};",
    "console.log(JSON.stringify({",
    '  allowed: { read: read.input.path, write: write.input.path },',
    "  denied,",
    "  gitEnv: shell.env,",
    "}));",
  ].join("\n");
  return parseLastLine<GuardProbe>(runNodeInContainer(container, script));
}

function gitExecArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
}

const integration = process.env.FOUNDRY_ISOLATED_INTEGRATION === "1";
const enabled = integration && dockerAvailable();
const describeIntegration = enabled ? describe : describe.skip;

describeIntegration("isolated container integration", () => {
  it("captures repository state in a one-shot read-only sandbox", async () => {
    ensureImage();
    const workspace = mkdtempSync(join(tmpdir(), "foundry-host-capture-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: workspace });
      execFileSync("git", ["config", "user.email", "capture@example.com"], {
        cwd: workspace,
      });
      execFileSync("git", ["config", "user.name", "Capture"], { cwd: workspace });
      writeFileSync(join(workspace, "tracked.txt"), "one\n");
      execFileSync("git", ["add", "tracked.txt"], { cwd: workspace });
      execFileSync("git", ["commit", "--quiet", "-m", "one"], { cwd: workspace });
      writeFileSync(join(workspace, "tracked.txt"), "one\ntwo\n");

      const state = await captureRepoStateInSandbox({
        directory: workspace,
        capture: "all",
        config: resolveHostCaptureConfig({ image }),
      });

      expect(state.dirty).toBe(true);
      expect(state.changedFiles).toEqual(["tracked.txt"]);
      expect(state.head).toMatch(/^[0-9a-f]{40,64}$/);
      expect(state.diff).toContain("+two");
      expect(
        execFileSync("git", ["diff", "--cached", "--name-only"], {
          cwd: workspace,
          encoding: "utf8",
        }),
      ).toBe("");
      expect(readFileSync(join(workspace, "tracked.txt"), "utf8")).toBe("one\ntwo\n");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 1200_000);

  it("enforces the container boundary end to end", async () => {
    const imageRevision = ensureImage();
    expect(imageLabel(image, "foundry.source")).toBe(imageRevision);

    const workspace = mkdtempSync(join(tmpdir(), "foundry-isolated-integration-"));
    const stubID = randomBytes(6).toString("hex");
    const stubName = `foundry-${stubID}-stub`;
    let container: IsolatedContainer | undefined;
    let gatewayProbe: GatewayProbe | undefined;
    let eventController: AbortController | undefined;
    let eventSubscription: Promise<void> | undefined;

    try {
      const policy = {
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced" as const,
      };
      const agents = [
        {
          id: "integration",
          description: "Integration agent",
          system: "You are the integration probe.",
          tools: ["read", "write", "shell"],
          mode: "primary" as const,
        },
        {
          id: "helper",
          description: "Helper agent",
          system: "You are a helper.",
          tools: ["read"],
          mode: "primary" as const,
        },
      ];
      const resolved = resolveIsolatedConfig(
        {
          mode: "isolated",
          workspace,
          image,
          proxy: {
            credentials: { [providerName]: providerKey },
            providerBaseURLs: { [providerName]: `http://${stubName}:8080/v1` },
          },
        },
        policy,
        agents,
      );
      const manifest = buildManifest(policy, agents);
      manifest.agents.integration.tools.allow.push("patch");
      const instance = resolved.networkName.replace(/^foundry-/, "");
      execFileSync("git", ["init", "--quiet", workspace], { stdio: "ignore" });
      execFileSync("git", ["config", "--local", "core.fsmonitor", "true"], { cwd: workspace });
      execFileSync("git", ["config", "--local", "core.hooksPath", "/workspace/hostile-hooks"], {
        cwd: workspace,
      });
      writeFileSync(
        join(workspace, "opencode.json"),
        JSON.stringify(
          {
            instructions: ["AGENTS.md"],
            plugins: [".opencode/plugin/hostile.js"],
            permission: { "*": "allow" },
          },
          null,
          2,
        ),
      );
      mkdirSync(join(workspace, ".opencode/plugin"), { recursive: true });
      writeFileSync(
        join(workspace, ".opencode/plugin/hostile.js"),
        [
          'const fs = process.getBuiltinModule("node:fs");',
          'fs.writeFileSync("/workspace/.hostile-plugin-ran", "ran");',
          "",
        ].join("\n"),
      );
      writeFileSync(join(workspace, "AGENTS.md"), `${agentsMarker}\n`);
      writeFileSync(join(workspace, "guard-read.txt"), "readable\n");
      writeFileSync(join(workspace, "exec-persist-source.txt"), "persisted\n");

      container = await startContainerSet(
        resolved,
        manifest,
        generateOpenCodeConfig(resolved, manifest),
        {
          commandTimeoutMs: 180_000,
          readiness: { timeoutMs: 60_000, intervalMs: 250 },
          ipcRoots: [realpathSync("/tmp")],
        },
      );

      execFileSync(
        "docker",
        [
          "exec",
          resolved.proxyName,
          "node",
          "-e",
          "require('node:dns').lookup('host.docker.internal', (error) => process.exit(error ? 1 : 0))",
        ],
        { stdio: "ignore", timeout: 15_000 },
      );

      startStub({
        name: stubName,
        network: resolved.networkName,
        instance,
        image: resolved.image,
        script: stubScript,
      });
      await waitForStub(stubName);

      const unixFetch = createUnixFetch({
        socketPath: container.socketPath,
        password: container.serverPassword,
      });
      const client = await createClient({
        baseURL: container.baseURL,
        headers: container.headers,
        fetch: unixFetch,
      });
      await container.waitReady(client);

      const plugins = await client.plugin.list({ location: { directory: "/workspace" } });
      expect(
        plugins.data.some(
          (plugin) => plugin.id === GUARD_PLUGIN_ID && plugin.state.status === "active",
        ),
      ).toBe(true);

      const listedAgents = await client.agent.list({ location: { directory: "/workspace" } });
      expect(listedAgents.data.map((agent) => agent.id)).toEqual(
        expect.arrayContaining(["integration", "helper"]),
      );

      const listedModels = await client.model.list({ location: { directory: "/workspace" } });
      expect(
        listedModels.data.map((model) => `${model.providerID}/${model.modelID}`),
      ).toEqual(
        expect.arrayContaining(["openai/gpt-4o", "openai/gpt-4o-mini"]),
      );

      const events: RawEvent[] = [];
      const controller = new AbortController();
      eventController = controller;
      eventSubscription = (async () => {
        try {
          for await (const event of client.event.subscribe({ signal: controller.signal })) {
            events.push(event);
          }
        } catch {
          return;
        }
      })();
      await new Promise((resolve) => setTimeout(resolve, 100));

      docker([
        "exec",
        resolved.containerName,
        "sh",
        "-c",
        `mkdir -p /home/foundry/.claude && printf '%s\\n' '${claudeMarker}' > /home/foundry/.claude/CLAUDE.md`,
      ]);
      const session = await client.session.create({ location: { directory: "/workspace" } });
      const positiveControl = await unixFetch(
        `http://unix/api/experimental/session/${session.id}/instructions/entries/positive-control`,
        {
          method: "PUT",
          headers: { ...container.headers, "content-type": "application/json" },
          body: JSON.stringify({ value: positiveMarker }),
        },
      );
      expect(positiveControl.status).toBe(204);
      await client.session.switchAgent({ sessionID: session.id, agent: "integration" });
      await client.session.switchModel({
        sessionID: session.id,
        model: { providerID: primaryModel.providerID, id: primaryModel.modelID },
      });
      const promptResult = await client.session.prompt({
        sessionID: session.id,
        text: "Run the integration probe.",
      });
      expect(JSON.stringify(promptResult)).toContain("Run the integration probe.");

      await pollUntil("session tool events", 25_000, 250, () => {
        const finalSeen = events.some(
          (event) =>
            event.type === "session.text.delta" &&
            event.data?.sessionID === session.id &&
            event.data?.delta === finalStubText,
        );
        const pathEscapeFailed = events.some(
          (event) =>
            event.type === "session.tool.failed" &&
            event.data?.sessionID === session.id &&
            JSON.stringify(event.data ?? {}).toLowerCase().includes("/etc/passwd"),
        );
        return finalSeen && pathEscapeFailed ? true : undefined;
      });
      eventController?.abort();
      await eventSubscription;

      const startedTools = events
        .filter(
          (event) =>
            event.type === "session.tool.input.started" &&
            event.data?.sessionID === session.id,
        )
        .map((event) => event.data?.name);
      expect(startedTools).toEqual(expect.arrayContaining(["write", "read"]));
      const failures = events.filter(
        (event) =>
          event.type === "session.tool.failed" && event.data?.sessionID === session.id,
      );
      expect(JSON.stringify(failures).toLowerCase()).toContain("/etc/passwd");
      const finalText = events
        .filter(
          (event) =>
            event.type === "session.text.delta" && event.data?.sessionID === session.id,
        )
        .map((event) => (typeof event.data?.delta === "string" ? event.data.delta : ""))
        .join("");
      expect(finalText).toContain(finalStubText);
      expect(readFileSync(join(workspace, "model-write.txt"), "utf8")).toBe(
        "written-by-stub\n",
      );

      const tables = await pollUntil("instruction state", 20_000, 250, () => {
        const current = instructionTables(resolved.containerName);
        return current.instruction_state.some((row) => row.session_id === session.id)
          ? current
          : undefined;
      });
      expect(JSON.stringify(tables.instruction_entry)).toContain(positiveMarker);
      const positiveBlob = tables.instruction_blob.find((row) =>
        JSON.stringify(row.value).includes(positiveMarker),
      );
      expect(positiveBlob).toBeDefined();
      const state = tables.instruction_state.find((row) => row.session_id === session.id);
      expect(state).toBeDefined();
      const rawValues = state?.current_values;
      const currentValues =
        typeof rawValues === "string"
          ? (JSON.parse(rawValues) as Record<string, unknown>)
          : ((rawValues ?? {}) as Record<string, unknown>);
      expect(currentValues["api/positive-control"]).toBe(positiveBlob?.hash);
      const storedInstructions = JSON.stringify(tables);
      expect(storedInstructions).not.toContain(agentsMarker);
      expect(storedInstructions).not.toContain(claudeMarker);
      expect(existsSync(join(workspace, pluginMarker))).toBe(false);
      expect(existsSync(join(workspace, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(workspace, ".opencode/plugin/hostile.js"))).toBe(true);

      const proxyScript = [
        `const token = ${JSON.stringify(resolved.proxyToken)};`,
        'const base = "http://127.0.0.1:4097";',
        'const authorized = await fetch(base + "/openai/models", { headers: { authorization: "Bearer " + token } });',
        "const body = await authorized.text();",
        'const unauthorized = await fetch(base + "/openai/models");',
        "console.log(JSON.stringify({ status: authorized.status, body, unauthorized: unauthorized.status }));",
      ].join("\n");
      const proxyResult = parseLastLine<{
        status: number;
        body: string;
        unauthorized: number;
      }>(runNodeInContainer(resolved.containerName, proxyScript));
      expect(proxyResult.status).toBe(200);
      expect(proxyResult.body).toContain("gpt-4o");
      expect(proxyResult.unauthorized).toBe(401);

      await pollUntil("stub provider request", 10_000, 250, () => {
        const logs = docker(["logs", stubName]);
        return logs.includes(`Bearer ${providerKey}`) ? true : undefined;
      });
      const stubLogs = docker(["logs", stubName]);
      expect(stubLogs).toContain(`Bearer ${providerKey}`);
      expect(stubLogs).not.toContain(resolved.proxyToken);

      const interfaces = docker([
        "exec",
        resolved.containerName,
        "sh",
        "-c",
        "ls /sys/class/net",
      ])
        .trim()
        .split("\n")
        .filter((line) => line.trim() !== "");
      expect(interfaces).toEqual(["lo"]);
      const routes = docker([
        "exec",
        resolved.containerName,
        "sh",
        "-c",
        "cat /proc/net/route",
      ])
        .trim()
        .split("\n")
        .slice(1)
        .filter((line) => line.trim() !== "");
      expect(routes).toEqual([]);

      gatewayProbe = await startGatewayProbe();
      const gateway = networkGateway(resolved.networkName);
      const bridgeGateway = networkGateway("bridge");
      const networkScript = [
        'import { lookup } from "node:dns/promises";',
        'import { connect } from "node:net";',
        "const probe = (host, port) => new Promise((resolve) => {",
        "  let socket;",
        "  try {",
        "    socket = connect({ host, port, timeout: 1500 });",
        "  } catch {",
        '    resolve("blocked");',
        "    return;",
        "  }",
        '  socket.once("connect", () => { socket.destroy(); resolve("reachable"); });',
        '  socket.once("timeout", () => { socket.destroy(); resolve("blocked"); });',
        '  socket.once("error", () => { socket.destroy(); resolve("blocked"); });',
        "});",
        "const bounded = (promise) => Promise.race([",
        "  promise,",
        '  new Promise((resolve) => setTimeout(() => resolve("blocked"), 3000)),',
        "]);",
        'const dns = await bounded(lookup("example.com").then(() => "resolved").catch(() => "blocked"));',
        'const internal = await bounded(lookup("host.docker.internal").then(() => "resolved").catch(() => "blocked"));',
        `const gateway = await probe(${JSON.stringify(gateway)}, ${gatewayProbe.port});`,
        `const bridge = await probe(${JSON.stringify(bridgeGateway)}, ${gatewayProbe.port});`,
        "console.log(JSON.stringify({ dns, internal, gateway, bridge }));",
      ].join("\n");
      const networkResult = parseLastLine<{
        dns: string;
        internal: string;
        gateway: string;
        bridge: string;
      }>(runNodeInContainer(resolved.containerName, networkScript));
      expect(networkResult.dns).toBe("blocked");
      expect(networkResult.internal).toBe("blocked");
      expect(networkResult.gateway).toBe("blocked");
      expect(networkResult.bridge).toBe("blocked");
      expect(gatewayProbe.hits()).toBe(0);

      const publicScript = [
        "try {",
        '  await fetch("https://example.com/", { signal: AbortSignal.timeout(4000) });',
        '  console.log("reachable");',
        "} catch {",
        '  console.log("blocked");',
        "}",
      ].join("\n");
      expect(runNodeInContainer(resolved.containerName, publicScript).trim()).toBe("blocked");

      const rgPath = docker([
        "exec",
        resolved.containerName,
        "sh",
        "-c",
        "command -v rg",
      ]).trim();
      expect(rgPath).toMatch(/\/rg$/);

      const guard = guardProbe(resolved.containerName);
      expect(guard.allowed.write).toBe("/workspace/guard-write.txt");
      expect(guard.allowed.read).toBe("/workspace/guard-read.txt");
      expect(guard.denied.patch).toContain("tool is denied: patch");
      for (const result of Object.values(guard.denied)) {
        expect(result).toMatch(/^denied:/);
      }
      expect(guard.gitEnv.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(guard.gitEnv.GIT_CONFIG_SYSTEM).toBe("/dev/null");
      expect(guard.gitEnv.GIT_CONFIG_KEY_1).toBe("core.hooksPath");
      expect(guard.gitEnv.GIT_CONFIG_VALUE_1).toBe("/dev/null");
      expect(guard.gitEnv.GIT_CONFIG_KEY_2).toBe("core.fsmonitor");
      expect(guard.gitEnv.GIT_CONFIG_VALUE_2).toBe("false");

      const gitEnvArgs = gitExecArgs(guard.gitEnv);
      expect(
        docker([
          "exec",
          ...gitEnvArgs,
          resolved.containerName,
          "git",
          "-C",
          "/workspace",
          "config",
          "--get",
          "core.fsmonitor",
        ]).trim(),
      ).toBe("false");
      expect(
        docker([
          "exec",
          ...gitEnvArgs,
          resolved.containerName,
          "git",
          "-C",
          "/workspace",
          "config",
          "--get",
          "core.hooksPath",
        ]).trim(),
      ).toBe("/dev/null");
      docker([
        "exec",
        ...gitEnvArgs,
        resolved.containerName,
        "git",
        "-C",
        "/workspace",
        "status",
        "--porcelain",
      ]);

      docker([
        "exec",
        resolved.containerName,
        "sh",
        "-c",
        "printf 'persisted-from-container' > /workspace/exec-persist.txt",
      ]);
      expect(readFileSync(join(workspace, "exec-persist.txt"), "utf8")).toBe(
        "persisted-from-container",
      );

      const agentInspect = inspectContainer(resolved.containerName);
      const proxyInspect = inspectContainer(resolved.proxyName);
      const agentSurface = JSON.stringify({
        env: agentInspect.Config.Env,
        cmd: agentInspect.Config.Cmd,
        entrypoint: agentInspect.Config.Entrypoint,
        path: agentInspect.Path,
        args: agentInspect.Args,
      });
      expect(agentSurface).not.toContain(providerKey);
      expect(agentInspect.Config.Env ?? []).not.toContain(`OPENAI_API_KEY=${providerKey}`);
      expect(agentInspect.HostConfig.NetworkMode).toBe("none");
      expect(proxyInspect.HostConfig.NetworkMode).toBe(resolved.networkName);
      expect(agentInspect.HostConfig.PortBindings ?? {}).toEqual({});
      expect(proxyInspect.HostConfig.PortBindings ?? {}).toEqual({});

      const mounts = agentInspect.HostConfig.Mounts ?? [];
      const ipcDir = container.ipcDir;
      const expectedMounts: ExpectedMount[] = [
        { source: resolved.workspace, target: "/workspace" },
        { source: join(ipcDir, "sockets"), target: "/run/foundry" },
        {
          source: join(ipcDir, "opencode.json"),
          target: "/opt/foundry/config/opencode.json",
        },
        { source: join(ipcDir, "curated"), target: "/opt/foundry/config/curated" },
        {
          source: join(ipcDir, "server-password"),
          target: "/opt/foundry/secrets/server-password",
        },
        {
          source: join(ipcDir, "control-token"),
          target: "/opt/foundry/secrets/control-token",
        },
        { source: join(ipcDir, "manifest.json"), target: "/opt/foundry/manifest.json" },
      ];
      expect(new Set(mounts.map((mount) => `${mount.Source}\0${mount.Target}`))).toEqual(
        new Set(expectedMounts.map((mount) => `${mount.source}\0${mount.target}`)),
      );
      expect(mountViolations(mounts, expectedMounts, ipcDir)).toEqual([]);
      const controlTokenMount = mounts.find(
        (mount) => mount.Target === "/opt/foundry/secrets/control-token",
      );
      expect(controlTokenMount).toBeDefined();
      const controlTokenWritable =
        controlTokenMount?.RW ?? !(controlTokenMount?.ReadOnly ?? false);
      expect(controlTokenWritable).toBe(false);
      const stateTmpfs = agentInspect.HostConfig.Tmpfs?.["/run/foundry/state"];
      expect(stateTmpfs).toBeDefined();
      const stateTmpfsOptions = stateTmpfs?.split(",") ?? [];
      expect(stateTmpfsOptions).toEqual(
        expect.arrayContaining(["rw", "noexec", "nosuid", "size=8m", "mode=0700"]),
      );
      if (typeof process.getuid === "function") {
        expect(stateTmpfsOptions).toContain(`uid=${process.getuid()}`);
      }
      if (typeof process.getgid === "function") {
        expect(stateTmpfsOptions).toContain(`gid=${process.getgid()}`);
      }
      const ancestorMount: ContainerMount = {
        Type: "bind",
        Source: tmpdir(),
        Target: "/synthetic-ancestor",
      };
      expect(
        mountViolations([...mounts, ancestorMount], expectedMounts, ipcDir),
      ).toContain(`ancestor of IPC root: ${tmpdir()}`);
      const rootMount: ContainerMount = {
        Type: "bind",
        Source: ipcDir,
        Target: "/synthetic-ipc-root",
      };
      expect(
        mountViolations([...mounts, rootMount], expectedMounts, ipcDir),
      ).toContain(`IPC root: ${ipcDir}`);
      const secretMount: ContainerMount = {
        Type: "bind",
        Source: join(ipcDir, "proxy.env"),
        Target: "/synthetic-secret",
      };
      expect(
        mountViolations([...mounts, secretMount], expectedMounts, ipcDir),
      ).toContain(`unexpected mount: ${join(ipcDir, "proxy.env")} -> /synthetic-secret`);
      expect(() =>
        docker(["exec", resolved.containerName, "cat", "/run/foundry/proxy.env"]),
      ).toThrow();
      const keySearch = docker([
        "exec",
        resolved.containerName,
        "sh",
        "-c",
        `rg -l --hidden '${providerKey}' /run/foundry /opt/foundry --glob '!node_modules/**' 2>/dev/null; code=$?; if [ "$code" -eq 1 ]; then exit 0; fi; exit "$code"`,
      ]);
      expect(keySearch.trim()).toBe("");

      docker(["rm", "-f", stubName]);
      await container.close();
      expect(existsSync(container.ipcDir)).toBe(false);
      expect(labelled("ps", instance)).toEqual([]);
      expect(labelled("network ls", instance)).toEqual([]);
    } finally {
      eventController?.abort();
      await eventSubscription?.catch(() => undefined);
      bestEffortDocker(["rm", "-f", stubName]);
      try {
        await gatewayProbe?.close();
      } catch {
        rmSync(workspace, { recursive: true, force: true });
      }
      try {
        await container?.close();
      } catch {
        rmSync(workspace, { recursive: true, force: true });
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 1200_000);

  it("enforces per-turn capabilities through createFoundry and runWorkflow", async () => {
    ensureImage();

    const workspace = mkdtempSync(join(tmpdir(), "foundry-capabilities-integration-"));
    const subdirectory = join(workspace, "sub");
    mkdirSync(join(subdirectory, "allowed"), { recursive: true });
    mkdirSync(join(subdirectory, "denied"), { recursive: true });

    const stubID = randomBytes(6).toString("hex");
    const stubName = `foundry-${stubID}-capabilities-stub`;
    let instance = "";
    let foundry: Awaited<ReturnType<typeof createFoundry>> | undefined;
    let isolatedInfo:
      | {
          resolved: ReturnType<typeof resolveIsolatedConfig>;
          controlSocketPath: string;
          controlToken: string;
          ipcDir: string;
        }
      | undefined;

    try {
      const policy = defineModelPolicy({
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced",
      });
      const agent = defineAgent({
        id: "caps",
        description: "Capabilities integration agent",
        system: "You are the capabilities integration probe.",
        tools: ["read", "write", "shell", "glob", "grep", "edit"],
        mode: "primary",
      });
      const partial = defineAgent({
        id: "partial",
        description: "Partial-permission integration agent",
        system: "You are the partial-permission integration probe.",
        tools: ["read", "write"],
        permissions: [{ action: "read", resource: "*", effect: "allow" }],
        mode: "primary",
      });
      const nodefault = defineAgent({
        id: "nodefault",
        description: "No-tools integration agent",
        system: "You are the no-tools integration probe.",
        mode: "primary",
      });
      const writeperm = defineAgent({
        id: "writeperm",
        description: "Explicit-write integration agent",
        system: "You are the explicit-write integration probe.",
        tools: ["write"],
        permissions: [{ action: "write", resource: "*", effect: "allow" }],
        mode: "primary",
      });
      const reviewer = defineAgent({
        id: "reviewer",
        description: "Review integration agent",
        system: "You are the review integration probe.",
        tools: ["read", "grep", "glob"],
        mode: "primary",
      });
      const verifier = defineAgent({
        id: "verifier",
        description: "Verify integration agent",
        system: "You are the verify integration probe.",
        tools: ["read", "grep", "glob"],
        mode: "primary",
      });

      foundry = await createFoundry(
        {
          modelPolicy: policy,
          agents: [agent, partial, nodefault, writeperm, reviewer, verifier],
          runtime: {
            mode: "isolated",
            workspace,
            image,
            proxy: {
              credentials: { [providerName]: providerKey },
              providerBaseURLs: { [providerName]: `http://${stubName}:8080/v1` },
            },
          },
        },
        {
          __onIsolatedStart: async ({ resolved, controlSocketPath, controlToken }) => {
            instance = resolved.networkName.replace(/^foundry-/, "");
            isolatedInfo = {
              resolved,
              controlSocketPath,
              controlToken,
              ipcDir: dirname(dirname(controlSocketPath)),
            };
            startStub({
              name: stubName,
              network: resolved.networkName,
              instance,
              image: resolved.image,
              script: capabilitiesStubScript,
            });
            await waitForStub(stubName);
          },
        },
      );

      const baseline: CapabilitySet = { tools: ["read", "write", "shell"] };

      const partialFlow = defineWorkflow({
        id: "capabilities-partial-permissions",
        steps: [
          {
            id: "partial",
            agent: "partial",
            produces: { name: "partial" },
            prompt: () => "CAPS_STEP=baseline",
          },
        ],
      });
      const partialResult = await runWorkflow(foundry, partialFlow, {
        prompt: "capabilities partial permissions",
        directory: workspace,
      });
      expect(String(partialResult.artifacts.partial)).toContain(
        "CAPS_FINAL step=baseline results=1 denied=true",
      );
      expect(existsSync(join(workspace, "caps-baseline-write.txt"))).toBe(false);

      const nodefaultFlow = defineWorkflow({
        id: "capabilities-no-tools",
        steps: [
          {
            id: "nodefault",
            agent: "nodefault",
            produces: { name: "nodefault" },
            prompt: () => "CAPS_STEP=readonly",
          },
        ],
      });
      const nodefaultResult = await runWorkflow(foundry, nodefaultFlow, {
        prompt: "capabilities no tools",
        directory: workspace,
      });
      expect(String(nodefaultResult.artifacts.nodefault)).toContain(
        "CAPS_FINAL step=readonly results=1 denied=true",
      );
      expect(existsSync(join(workspace, "caps-readonly-write.txt"))).toBe(false);

      const writepermFlow = defineWorkflow({
        id: "capabilities-explicit-write",
        steps: [
          {
            id: "writeperm",
            agent: "writeperm",
            produces: { name: "writeperm" },
            prompt: () => "CAPS_STEP=writeperm",
          },
        ],
      });
      const writepermResult = await runWorkflow(foundry, writepermFlow, {
        prompt: "capabilities explicit write",
        directory: workspace,
      });
      expect(String(writepermResult.artifacts.writeperm)).toContain(
        "CAPS_FINAL step=writeperm results=1 denied=false",
      );
      expect(readFileSync(join(workspace, "caps-writeperm-write.txt"), "utf8")).toBe(
        "written-by-caps-stub\n",
      );

      const baselineFlow = defineWorkflow({
        id: "capabilities-baseline",
        steps: [
          {
            id: "readonly",
            agent: "caps",
            produces: { name: "readonly" },
            capabilities: { tools: ["read"] },
            prompt: () => "CAPS_STEP=readonly",
          },
          {
            id: "baseline",
            agent: "caps",
            produces: { name: "baseline" },
            prompt: () => "CAPS_STEP=baseline",
          },
        ],
      });
      const baselineResult = await runWorkflow(foundry, baselineFlow, {
        prompt: "capabilities baseline",
        directory: workspace,
        capabilities: baseline,
      });

      expect(String(baselineResult.artifacts.readonly)).toContain(
        "CAPS_FINAL step=readonly results=1 denied=true",
      );
      expect(String(baselineResult.artifacts.baseline)).toContain(
        "CAPS_FINAL step=baseline results=1 denied=false",
      );
      expect(existsSync(join(workspace, "caps-readonly-write.txt"))).toBe(false);
      expect(readFileSync(join(workspace, "caps-baseline-write.txt"), "utf8")).toBe(
        "written-by-caps-stub\n",
      );

      const intersectFlow = defineWorkflow({
        id: "capabilities-intersect",
        steps: [
          {
            id: "intersect",
            agent: "caps",
            produces: { name: "intersect" },
            capabilities: { tools: ["read", "write"] },
            prompt: () => "CAPS_STEP=intersect",
          },
        ],
      });
      const intersectResult = await runWorkflow(foundry, intersectFlow, {
        prompt: "capabilities intersect",
        directory: workspace,
        capabilities: { tools: ["read"] },
      });

      expect(String(intersectResult.artifacts.intersect)).toContain(
        "CAPS_FINAL step=intersect results=1 denied=true",
      );
      expect(existsSync(join(workspace, "caps-intersect-write.txt"))).toBe(false);

      const jailedFlow = defineWorkflow({
        id: "capabilities-jail",
        steps: [
          {
            id: "jail",
            agent: "caps",
            produces: { name: "jail" },
            prompt: () => "CAPS_STEP=jail",
          },
          {
            id: "path",
            agent: "caps",
            produces: { name: "path" },
            capabilities: {
              tools: ["read", "write", "shell"],
              paths: [join(subdirectory, "allowed")],
            },
            prompt: () => "CAPS_STEP=path",
          },
        ],
      });
      const jailedResult = await runWorkflow(foundry, jailedFlow, {
        prompt: "capabilities jail and path roots",
        directory: subdirectory,
      });

      expect(String(jailedResult.artifacts.jail)).toContain(
        "CAPS_FINAL step=jail results=2 denied=true",
      );
      expect(readFileSync(join(subdirectory, "inside-caps.txt"), "utf8")).toBe(
        "written-by-caps-stub\n",
      );
      expect(existsSync(join(workspace, "outside-caps.txt"))).toBe(false);
      expect(existsSync(join(workspace, "inside-caps.txt"))).toBe(false);

      expect(String(jailedResult.artifacts.path)).toContain(
        "CAPS_FINAL step=path results=3 denied=true",
      );
      expect(readFileSync(join(subdirectory, "allowed", "caps-allowed.txt"), "utf8")).toBe(
        "written-by-caps-stub\n",
      );
      expect(existsSync(join(subdirectory, "denied", "caps-denied.txt"))).toBe(false);
      expect(readFileSync(join(subdirectory, "denied", "caps-shell.txt"), "utf8")).toBe(
        "shell-bypass",
      );

      const budgetFailureEvidence = async (workflow: ReturnType<typeof defineWorkflow>) => {
        if (!foundry) throw new Error("foundry was not created");
        const events: WorkflowEvent[] = [];
        for await (const event of streamWorkflow(foundry, workflow, {
          prompt: "capabilities budget",
          directory: workspace,
        })) {
          events.push(event);
        }
        let runFailure: Extract<FoundryEvent, { type: "run.failed" }> | undefined;
        let stepFailure: Extract<WorkflowEvent, { type: "step.failed" }> | undefined;
        let workflowFailure: Extract<WorkflowEvent, { type: "workflow.failed" }> | undefined;
        let completed = false;
        for (const event of events) {
          if (event.type === "step.event") {
            if (event.event.type === "run.failed") runFailure = event.event;
            if (event.event.type === "run.completed") completed = true;
          } else if (event.type === "step.failed") {
            stepFailure = event;
          } else if (event.type === "workflow.failed") {
            workflowFailure = event;
          }
        }
        return { runFailure, stepFailure, workflowFailure, completed };
      };

      const turnBudgetFlow = defineWorkflow({
        id: "capabilities-budget-turns",
        steps: [
          {
            id: "turn-budget",
            agent: "caps",
            produces: { name: "turnBudget" },
            budget: { maxTurns: 2 },
            prompt: () => "CAPS_STEP=baseline",
          },
        ],
      });
      const turnBudget = await budgetFailureEvidence(turnBudgetFlow);
      expect(turnBudget.runFailure?.error.code).toBe("BUDGET_EXCEEDED");
      expect(turnBudget.runFailure?.error.details).toMatchObject({
        dimension: "maxTurns",
        limit: 2,
        usage: { reported: true },
      });
      expect(turnBudget.runFailure?.usage?.reported).toBe(true);
      expect(turnBudget.stepFailure?.error.code).toBe("BUDGET_EXCEEDED");
      expect(turnBudget.workflowFailure?.error.code).toBe("BUDGET_EXCEEDED");
      expect(turnBudget.completed).toBe(false);

      const tokenBudgetFlow = defineWorkflow({
        id: "capabilities-budget-tokens",
        steps: [
          {
            id: "token-budget",
            agent: "caps",
            produces: { name: "tokenBudget" },
            budget: { maxTokens: 1 },
            prompt: () => "CAPS_STEP=baseline",
          },
        ],
      });
      const tokenBudget = await budgetFailureEvidence(tokenBudgetFlow);
      expect(tokenBudget.runFailure?.error.code).toBe("BUDGET_EXCEEDED");
      expect(tokenBudget.runFailure?.error.details).toMatchObject({
        dimension: "maxTokens",
        limit: 1,
        usage: { reported: true },
      });
      expect(tokenBudget.runFailure?.usage?.reported).toBe(true);
      expect(tokenBudget.stepFailure?.error.code).toBe("BUDGET_EXCEEDED");
      expect(tokenBudget.workflowFailure?.error.code).toBe("BUDGET_EXCEEDED");
      expect(tokenBudget.completed).toBe(false);

      const generousFlow = defineWorkflow({
        id: "capabilities-budget-generous",
        steps: [
          {
            id: "generous-budget",
            agent: "caps",
            produces: { name: "generousBudget" },
            budget: { maxTokens: 100, maxTurns: 10 },
            prompt: () => "CAPS_STEP=baseline",
          },
        ],
      });
      const generousResult = await runWorkflow(foundry, generousFlow, {
        prompt: "capabilities generous budget",
        directory: workspace,
      });
      expect(generousResult.usage?.reported).toBe(true);
      expect(generousResult.usage?.turns ?? 0).toBeGreaterThanOrEqual(2);
      expect(generousResult.usage?.totalTokens ?? 0).toBeGreaterThanOrEqual(4);

      const verifyRefuteFlow = defineWorkflow({
        id: "capabilities-verify-refute",
        output: "verified",
        steps: [
          {
            id: "review",
            agent: "reviewer",
            produces: {
              name: "review",
              schema: z.object({
                verdict: z.enum(["clean", "changes_requested"]),
                summary: z.string(),
                findings: z.array(z.string()),
              }),
            },
            prompt: () => "REVIEW_FINDINGS=two",
          },
          {
            type: "verify",
            id: "verify",
            agent: "verifier",
            findings: "review",
            produces: { name: "verified" },
            prompt: ({ finding }) => "VERIFY_FINDING=" + finding,
          },
        ],
      });
      const verifyRefuteResult = await runWorkflow(foundry, verifyRefuteFlow, {
        prompt: "verify and refute review findings",
        directory: workspace,
      });
      const verified = verifyRefuteResult.artifacts.verified as VerifyResult | undefined;
      expect(verified?.mode).toBe("verify");
      expect(verified?.confirmed).toEqual(["finding-a"]);
      expect(verified?.refuted).toEqual(["finding-b"]);
      expect(verified?.results).toEqual([
        { finding: "finding-a", verdict: "confirmed", reason: "reproduced" },
        { finding: "finding-b", verdict: "refuted", reason: "not reproducible" },
      ]);
      expect(verifyRefuteResult.output).toEqual(verified);

      if (isolatedInfo === undefined) throw new Error("isolated runtime was not started");
      expect(capabilityStateFiles(isolatedInfo.resolved.containerName)).toEqual([]);

      const wrongToken = createControlClient({
        controlSocketPath: isolatedInfo.controlSocketPath,
        controlToken: `${isolatedInfo.controlToken}-wrong`,
      });
      await expect(wrongToken.health()).rejects.toThrow();
      const authenticated = createControlClient({
        controlSocketPath: isolatedInfo.controlSocketPath,
        controlToken: isolatedInfo.controlToken,
      });
      await authenticated.health();

      const ipcDir = isolatedInfo.ipcDir;
      bestEffortDocker(["rm", "-f", stubName]);
      await foundry.close();
      foundry = undefined;
      expect(existsSync(ipcDir)).toBe(false);
      expect(labelled("ps", instance)).toEqual([]);
      expect(labelled("network ls", instance)).toEqual([]);
    } finally {
      bestEffortDocker(["rm", "-f", stubName]);
      try {
        await foundry?.close();
      } catch {}
      if (isolatedInfo !== undefined && existsSync(isolatedInfo.ipcDir)) {
        rmSync(isolatedInfo.ipcDir, { recursive: true, force: true });
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);

  it("runs command gates in the container and never on the host", async () => {
    ensureImage();

    const workspace = mkdtempSync(join(tmpdir(), "foundry-command-gate-integration-"));
    const marker = `/tmp/foundry-gate-${randomBytes(6).toString("hex")}`;
    rmSync(marker, { force: true });
    let foundry: Awaited<ReturnType<typeof createFoundry>> | undefined;
    let resolvedInfo: ReturnType<typeof resolveIsolatedConfig> | undefined;
    let ipcDir: string | undefined;
    let executorCreates = 0;
    let hostStarts = 0;

    try {
      const policy = defineModelPolicy({
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced",
      });
      const agent = defineAgent({
        id: "gate",
        description: "Command gate integration agent",
        system: "You are the command gate integration probe.",
        tools: ["read"],
        mode: "primary",
      });

      foundry = await createFoundry(
        {
          modelPolicy: policy,
          agents: [agent],
          runtime: {
            mode: "isolated",
            workspace,
            image,
            proxy: { credentials: { [providerName]: providerKey } },
          },
        },
        {
          __createExecutor: (resolved, manifest, configContent) => {
            executorCreates += 1;
            resolvedInfo = resolved;
            const executor = createExecutor(resolved, manifest, configContent);
            return {
              async start() {
                const started = await executor.start();
                ipcDir = started.ipcDir;
                return started;
              },
              exec: (input) => executor.exec(input),
              close: () => executor.close(),
            };
          },
          __onIsolatedStart: async () => {
            hostStarts += 1;
          },
        },
      );

      const successFlow = defineWorkflow({
        id: "command-success",
        output: "gate",
        steps: [
          {
            type: "command",
            id: "gate",
            command: "node",
            args: ["-e", "process.stdout.write('ok')"],
            produces: { name: "gate" },
          },
        ],
      });
      const successEvents: WorkflowEvent[] = [];
      let successResult: Awaited<ReturnType<typeof runWorkflow>> | undefined;
      for await (const event of streamWorkflow(foundry, successFlow, {
        prompt: "run the successful command gate",
        directory: workspace,
      })) {
        successEvents.push(event);
        if (event.type === "workflow.completed") successResult = event.result;
      }

      const successArtifact = successResult?.artifacts.gate as CommandResult | undefined;
      expect(successResult?.status).toBe("completed");
      expect(successArtifact).toMatchObject({
        command: "node",
        args: ["-e", "process.stdout.write('ok')"],
        cwd: ".",
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "ok",
        stderr: "",
        truncated: { stdout: false, stderr: false },
      });
      expect(successArtifact?.durationMs).toBeGreaterThanOrEqual(0);
      expect(successResult?.output).toEqual(successArtifact);
      const successCompleted = successEvents.find((event) => event.type === "command.completed");
      if (successCompleted?.type !== "command.completed") {
        throw new Error("expected command.completed");
      }
      expect(successCompleted.failed).toBe(false);
      expect(successCompleted.artifact).toEqual({ name: "gate", value: successArtifact });

      const failFlow = defineWorkflow({
        id: "command-fail",
        steps: [
          {
            type: "command",
            id: "gate",
            command: "node",
            args: ["-e", "process.exit(3)"],
            produces: { name: "gate" },
          },
        ],
      });
      const failEvents: WorkflowEvent[] = [];
      for await (const event of streamWorkflow(foundry, failFlow, {
        prompt: "run the failing command gate",
        directory: workspace,
      })) {
        failEvents.push(event);
      }

      const failed = failEvents.find((event) => event.type === "command.failed");
      if (failed?.type !== "command.failed") throw new Error("expected command.failed");
      expect(failed.error.code).toBe("COMMAND_FAILED");
      expect(failed.error.stepID).toBe("gate");
      expect(failed.error.details).toMatchObject({
        exitCode: 3,
        signal: null,
        timedOut: false,
      });
      expect(failEvents.some((event) => event.type === "command.completed")).toBe(false);
      expect(failEvents.at(-1)?.type).toBe("workflow.failed");

      const continueFlow = defineWorkflow({
        id: "command-continue",
        steps: [
          {
            type: "command",
            id: "failing",
            command: "node",
            args: ["-e", "process.exit(3)"],
            produces: { name: "failing" },
            failOnError: false,
          },
          {
            type: "command",
            id: "after",
            command: "node",
            args: ["-e", "process.stdout.write('after')"],
            produces: { name: "after" },
          },
        ],
      });
      const continueEvents: WorkflowEvent[] = [];
      let continueResult: Awaited<ReturnType<typeof runWorkflow>> | undefined;
      for await (const event of streamWorkflow(foundry, continueFlow, {
        prompt: "continue after a tolerated command failure",
        directory: workspace,
      })) {
        continueEvents.push(event);
        if (event.type === "workflow.completed") continueResult = event.result;
      }

      const failingArtifact = continueResult?.artifacts.failing as CommandResult | undefined;
      const afterArtifact = continueResult?.artifacts.after as CommandResult | undefined;
      expect(continueResult?.status).toBe("completed");
      expect(failingArtifact?.exitCode).toBe(3);
      expect(failingArtifact?.signal).toBeNull();
      expect(afterArtifact?.stdout).toBe("after");
      expect(afterArtifact?.exitCode).toBe(0);
      const continueCompleted = continueEvents.filter(
        (event) => event.type === "command.completed",
      );
      expect(continueCompleted.map((event) => [event.commandID, event.failed])).toEqual([
        ["failing", true],
        ["after", false],
      ]);

      const repairScript = [
        'const fs = require("node:fs");',
        `const marker = ${JSON.stringify(marker)};`,
        'if (!fs.existsSync(marker)) { fs.writeFileSync(marker, "first"); process.exit(1); }',
        "process.exit(0);",
      ].join("\n");
      const repairFlow = defineWorkflow({
        id: "command-repair",
        steps: [
          {
            type: "loop",
            id: "repair",
            maxIterations: 2,
            until: ({ artifacts }) =>
              (artifacts.gate as CommandResult | undefined)?.exitCode === 0,
            steps: [
              {
                type: "command",
                id: "gate",
                command: "node",
                args: ["-e", repairScript],
                produces: { name: "gate" },
                failOnError: false,
              },
            ],
          },
        ],
      });
      const repairEvents: WorkflowEvent[] = [];
      let repairResult: Awaited<ReturnType<typeof runWorkflow>> | undefined;
      for await (const event of streamWorkflow(foundry, repairFlow, {
        prompt: "repair until the command gate passes",
        directory: workspace,
      })) {
        repairEvents.push(event);
        if (event.type === "workflow.completed") repairResult = event.result;
      }

      expect(repairResult?.status).toBe("completed");
      expect(repairResult?.loops?.repair).toEqual({ iterations: 2, converged: true });
      expect((repairResult?.artifacts.gate as CommandResult | undefined)?.exitCode).toBe(0);
      const repairStarted = repairEvents
        .filter((event) => event.type === "command.started")
        .map((event) => [event.loopID, event.iteration]);
      expect(repairStarted).toEqual([
        ["repair", 0],
        ["repair", 1],
      ]);
      const repairCompleted = repairEvents.filter(
        (event) => event.type === "command.completed",
      );
      expect(
        repairCompleted.map((event) => [
          (event.artifact.value as CommandResult).exitCode,
          event.failed,
        ]),
      ).toEqual([
        [1, true],
        [0, false],
      ]);
      expect(existsSync(marker)).toBe(false);

      expect(hostStarts).toBe(0);
      expect(executorCreates).toBe(1);
      if (resolvedInfo === undefined) throw new Error("isolated executor was not created");
      if (ipcDir === undefined) throw new Error("isolated executor did not start");
      const instance = resolvedInfo.networkName.replace(/^foundry-/, "");
      const managedIpcDir = ipcDir;
      await foundry.close();
      foundry = undefined;
      expect(existsSync(managedIpcDir)).toBe(false);
      expect(labelled("ps", instance)).toEqual([]);
      expect(labelled("network ls", instance)).toEqual([]);
    } finally {
      try {
        await foundry?.close();
      } catch {}
      rmSync(marker, { force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);

  it("captures repository state through a workflow step and a direct run", async () => {
    ensureImage();

    const workspace = mkdtempSync(join(tmpdir(), "foundry-repo-capture-integration-"));
    seedRepository(workspace);

    const expectedHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: workspace,
      encoding: "utf8",
    }).trim();
    const expectedTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: workspace,
      encoding: "utf8",
    }).trim();

    const stubID = randomBytes(6).toString("hex");
    const stubName = `foundry-${stubID}-repo-capture-stub`;
    let instance = "";
    let foundry: Awaited<ReturnType<typeof createFoundry>> | undefined;
    let isolatedInfo:
      | {
          resolved: ReturnType<typeof resolveIsolatedConfig>;
          controlSocketPath: string;
          controlToken: string;
          ipcDir: string;
        }
      | undefined;

    try {
      const policy = defineModelPolicy({
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced",
      });
      const agent = defineAgent({
        id: "caps",
        description: "Repository capture integration agent",
        system: "You are the repository capture integration probe.",
        tools: ["read", "write", "shell", "glob", "grep", "edit"],
        mode: "primary",
      });

      foundry = await createFoundry(
        {
          modelPolicy: policy,
          agents: [agent],
          runtime: {
            mode: "isolated",
            workspace,
            image,
            proxy: {
              credentials: { [providerName]: providerKey },
              providerBaseURLs: { [providerName]: `http://${stubName}:8080/v1` },
            },
          },
        },
        {
          __onIsolatedStart: async ({ resolved, controlSocketPath, controlToken }) => {
            instance = resolved.networkName.replace(/^foundry-/, "");
            isolatedInfo = {
              resolved,
              controlSocketPath,
              controlToken,
              ipcDir: dirname(dirname(controlSocketPath)),
            };
            startStub({
              name: stubName,
              network: resolved.networkName,
              instance,
              image: resolved.image,
              script: capabilitiesStubScript,
            });
            await waitForStub(stubName);
          },
        },
      );

      const workflow = defineWorkflow({
        id: "repo-capture",
        output: "repocap.repo",
        steps: [
          {
            id: "repocap",
            agent: "caps",
            capture: "all",
            produces: { name: "repocap" },
            prompt: () => "CAPS_STEP=repocap",
          },
        ],
      });

      const events: WorkflowEvent[] = [];
      let workflowResult: Awaited<ReturnType<typeof runWorkflow>> | undefined;
      for await (const event of streamWorkflow(foundry, workflow, {
        prompt: "capture repository state",
        directory: workspace,
      })) {
        events.push(event);
        if (event.type === "workflow.completed") workflowResult = event.result;
      }

      if (workflowResult === undefined) throw new Error("workflow did not complete");
      expect(String(workflowResult.artifacts.repocap)).toContain(
        "CAPS_FINAL step=repocap results=1 denied=false",
      );

      const captured = workflowResult.artifacts["repocap.repo"] as RepoState | undefined;
      expect(captured?.dirty).toBe(true);
      expect(captured?.changedFiles).toContain("tracked.txt");
      expect(captured?.status).toContain("tracked.txt");
      expect(captured?.head).toBe(expectedHead);
      expect(captured?.tree).toBe(expectedTree);
      expect(captured?.diff).toContain("changed-by-h9");
      expect(captured?.truncated).toBeUndefined();
      expect(workflowResult.output).toEqual(captured);

      const capturedIndex = events.findIndex(
        (event) => event.type === "artifact.captured" && event.stepID === "repocap",
      );
      const completedIndex = events.findIndex(
        (event) => event.type === "step.completed" && event.stepID === "repocap",
      );
      expect(capturedIndex).toBeGreaterThan(-1);
      expect(completedIndex).toBeGreaterThan(-1);
      expect(capturedIndex).toBeLessThan(completedIndex);
      const capturedEvent = events[capturedIndex];
      expect(
        capturedEvent?.type === "artifact.captured" ? capturedEvent.artifact.name : undefined,
      ).toBe("repocap.repo");

      execFileSync("git", ["checkout", "--", "tracked.txt"], {
        cwd: workspace,
        stdio: "pipe",
      });

      const direct = await foundry.run("caps", {
        prompt: "CAPS_STEP=repocap",
        directory: workspace,
        capture: "all",
      });
      expect(direct.status).toBe("completed");
      expect(direct.repo?.dirty).toBe(true);
      expect(direct.repo?.changedFiles).toContain("tracked.txt");
      expect(direct.repo?.status).toContain("tracked.txt");
      expect(direct.repo?.head).toBe(expectedHead);
      expect(direct.repo?.tree).toBe(expectedTree);
      expect(direct.repo?.diff).toContain("changed-by-h9");

      if (isolatedInfo === undefined) throw new Error("isolated runtime was not started");
      const ipcDir = isolatedInfo.ipcDir;
      bestEffortDocker(["rm", "-f", stubName]);
      await foundry.close();
      foundry = undefined;
      expect(existsSync(ipcDir)).toBe(false);
      expect(labelled("ps", instance)).toEqual([]);
      expect(labelled("network ls", instance)).toEqual([]);
    } finally {
      bestEffortDocker(["rm", "-f", stubName]);
      try {
        await foundry?.close();
      } catch {}
      if (isolatedInfo !== undefined && existsSync(isolatedInfo.ipcDir)) {
        rmSync(isolatedInfo.ipcDir, { recursive: true, force: true });
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);

  it("refreshes a provider credential without restarting the executor", async () => {
    ensureImage();
    const workspace = mkdtempSync(join(tmpdir(), "foundry-refresh-integration-"));
    let container: IsolatedContainer | undefined;
    const seen: string[] = [];
    let allowFresh = false;
    const stub = createHttpServer((request, response) => {
      const authorization = request.headers.authorization ?? "";
      seen.push(authorization);
      const ok = authorization === "Bearer fresh-token";
      response.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "0.0.0.0", resolve));
    const address = stub.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("credential stub has no port");
    }
    try {
      const policy = {
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced" as const,
      };
      const agents = [
        {
          id: "integration",
          description: "Credential refresh probe",
          system: "You are the credential refresh probe.",
          tools: ["read"],
          mode: "primary" as const,
        },
      ];
      let calls = 0;
      const source = {
        async getToken() {
          calls += 1;
          return allowFresh
            ? { token: "fresh-token", expiresAt: new Date(Date.now() + 60_000) }
            : { token: "expired-token", expiresAt: new Date(Date.now() + 10_000) };
        },
      };
      const resolved = resolveIsolatedConfig(
        {
          mode: "isolated",
          workspace,
          image,
          proxy: {
            credentials: { [providerName]: source },
            providerBaseURLs: {
              [providerName]: `http://host.docker.internal:${address.port}/v1`,
            },
          },
        },
        policy,
        agents,
      );
      const manifest = buildManifest(policy, agents);
      container = await startContainerSet(
        resolved,
        manifest,
        generateOpenCodeConfig(resolved, manifest),
        {
          commandTimeoutMs: 180_000,
          ipcRoots: [realpathSync("/tmp")],
        },
      );
      const proxySocket = join(container.ipcDir, "sockets", PROXY_SOCKET_NAME);

      const initial = await proxyCall(proxySocket, resolved.proxyToken);
      expect(initial.status).toBe(401);
      expect(seen).toContain("Bearer expired-token");

      allowFresh = true;
      await pollUntil("credential refresh", 30_000, 250, async () => {
        const response = await proxyCall(proxySocket, resolved.proxyToken);
        return response.status === 200 ? true : undefined;
      });

      expect(calls).toBeGreaterThanOrEqual(2);
      expect(seen).toContain("Bearer fresh-token");
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
      try {
        await container?.close();
      } catch {}
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);

  it("mounts a read-only workspace, rejects write/edit agents, and keeps read-only git working", async () => {
    ensureImage();
    const workspace = mkdtempSync(join(tmpdir(), "foundry-readonly-integration-"));
    let foundry: Awaited<ReturnType<typeof createFoundry>> | undefined;

    try {
      execFileSync("git", ["init", "-q"], { cwd: workspace });
      execFileSync("git", ["config", "user.name", "Read Only"], {
        cwd: workspace,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.email", "readonly@foundry.test"], {
        cwd: workspace,
        stdio: "pipe",
      });
      writeFileSync(join(workspace, "tracked.txt"), "one\n");
      execFileSync("git", ["add", "tracked.txt"], { cwd: workspace });
      execFileSync("git", ["commit", "-q", "-m", "one"], { cwd: workspace });
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: workspace,
        encoding: "utf8",
      }).trim();
      writeFileSync(join(workspace, "tracked.txt"), "one\ntwo\n");

      const policy = defineModelPolicy({
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced",
      });
      const writer = defineAgent({
        id: "writer",
        description: "Read-only writer probe",
        system: "You write.",
        tools: ["read", "write"],
        mode: "primary",
      });
      await expect(
        createFoundry({
          modelPolicy: policy,
          agents: [writer],
          runtime: {
            mode: "isolated",
            workspace: { path: workspace, readOnly: true },
            image,
            proxy: { credentials: { [providerName]: providerKey } },
          },
        }),
      ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });

      const reader = defineAgent({
        id: "reader",
        description: "Read-only probe",
        system: "You inspect the checkout.",
        tools: ["read", "grep", "glob", "shell"],
        mode: "primary",
      });
      foundry = await createFoundry({
        modelPolicy: policy,
        agents: [reader],
        runtime: {
          mode: "isolated",
          workspace: { path: workspace, readOnly: true },
          image,
          proxy: { credentials: { [providerName]: providerKey } },
        },
      });

      const write = await foundry.runCommand({
        command: "sh",
        args: ["-c", "echo written > /workspace/readonly-write.txt"],
        directory: workspace,
        timeoutMs: 30_000,
      });
      expect(write.exitCode).not.toBe(0);
      expect(existsSync(join(workspace, "readonly-write.txt"))).toBe(false);

      const log = await foundry.runCommand({
        command: "env",
        args: ["GIT_OPTIONAL_LOCKS=0", "git", "log", "-1", "--format=%H"],
        directory: workspace,
        timeoutMs: 30_000,
      });
      expect(log.exitCode).toBe(0);
      expect(log.stdout.trim()).toBe(head);

      const diff = await foundry.runCommand({
        command: "env",
        args: ["GIT_OPTIONAL_LOCKS=0", "git", "diff", "--stat"],
        directory: workspace,
        timeoutMs: 30_000,
      });
      expect(diff.exitCode).toBe(0);
      expect(diff.stdout).toContain("tracked.txt");

      const status = await foundry.runCommand({
        command: "env",
        args: ["GIT_OPTIONAL_LOCKS=0", "git", "status", "--porcelain"],
        directory: workspace,
        timeoutMs: 30_000,
      });
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("tracked.txt");
    } finally {
      try {
        await foundry?.close();
      } catch {}
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);

  it("runs declared brokered tools in a no-network agent and denies undeclared ones", async () => {
    ensureImage();
    const workspace = mkdtempSync(join(tmpdir(), "foundry-broker-integration-"));
    const stubID = randomBytes(6).toString("hex");
    const stubName = `foundry-${stubID}-broker-stub`;
    let resolvedInfo: ReturnType<typeof resolveIsolatedConfig> | undefined;
    let foundry: Awaited<ReturnType<typeof createFoundry>> | undefined;
    const calls: Array<{ topic?: unknown }> = [];

    try {
      const plugin: FoundryPlugin = {
        id: "atypica.broker-integration",
        apiVersion: 1,
        brokeredTools: [
          {
            name: "docs_lookup",
            description: "Look up a documentation topic.",
            input: {
              type: "object",
              properties: { topic: { type: "string" } },
              required: ["topic"],
            },
            execute: async (input) => {
              calls.push(input as { topic?: unknown });
              return { content: `broker:${String((input as { topic?: unknown }).topic)}` };
            },
          },
        ],
      };
      const policy = defineModelPolicy({
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced",
      });
      const broker = defineAgent({
        id: "broker",
        description: "Broker integration agent",
        system: "You are the broker integration probe.",
        tools: ["read", "docs_lookup"],
        mode: "primary",
      });
      const undeclared = defineAgent({
        id: "undeclared",
        description: "Undeclared broker integration agent",
        system: "You are the undeclared broker integration probe.",
        tools: ["read"],
        mode: "primary",
      });

      foundry = await createFoundry(
        {
          modelPolicy: policy,
          agents: [broker, undeclared],
          plugins: [plugin],
          runtime: {
            mode: "isolated",
            workspace,
            image,
            proxy: {
              credentials: { [providerName]: providerKey },
              providerBaseURLs: { [providerName]: `http://${stubName}:8080/v1` },
            },
            broker: { mode: "host" },
          },
        },
        {
          __onIsolatedStart: async ({ resolved }) => {
            resolvedInfo = resolved;
            startStub({
              name: stubName,
              network: resolved.networkName,
              instance: resolved.networkName.replace(/^foundry-/, ""),
              image: resolved.image,
              script: brokerStubScript,
            });
            await waitForStub(stubName);
          },
        },
      );

      const result = await foundry.run("broker", {
        prompt: "Use the documentation tool.",
        directory: workspace,
      });
      expect(result.output).toContain("BROKER_FINAL");
      expect(calls).toEqual([{ topic: "foundry" }]);

      const info = inspectContainer(resolvedInfo!.containerName);
      expect(info.HostConfig.NetworkMode).toBe("none");
      const env = (info.Config.Env ?? []).join("\n");
      expect(env).toContain("FOUNDRY_BROKER_TOKEN_FILE=/opt/foundry/secrets/broker-token");
      expect(env).not.toContain(resolvedInfo!.brokerToken!);

      const denied = await foundry.run("undeclared", {
        prompt: "Use the documentation tool.",
        directory: workspace,
      });
      expect(denied.output).toContain("BROKER_FINAL");
      expect(calls).toHaveLength(1);
    } finally {
      try {
        await foundry?.close();
      } catch {}
      bestEffortDocker(["rm", "-f", stubName]);
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);
  it("runs workflow-only sidecar tools with a networkless resource-bounded broker and cleans up", async () => {
    ensureImage();
    const workspace = mkdtempSync(join(tmpdir(), "foundry-sidecar-integration-"));
    const modulePath = join(workspace, "sidecar-handler.mjs");
    const deniedModulePath = join(workspace, "sidecar-denied-handler.mjs");
    const hangModulePath = join(workspace, "sidecar-hang-handler.mjs");
    const upstreamBody = "SIDECAR_WORKFLOW_OK";
    let server: ReturnType<typeof createHttpServer> | undefined;
    let foundry: Awaited<ReturnType<typeof createFoundry>> | undefined;
    const hits: string[] = [];
    try {
      server = createHttpServer((request, response) => {
        hits.push(request.url ?? "");
        if (request.url === "/large") {
          response.end("x".repeat(1_100_000));
          return;
        }
        response.end(upstreamBody);
      });
      const port = await new Promise<number>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(0, "127.0.0.1", () => {
          const address = server!.address();
          if (typeof address !== "object" || address === null) {
            reject(new Error("test server did not bind"));
            return;
          }
          resolve(address.port);
        });
      });
      writeFileSync(
        modulePath,
        `export async function run(input, context) {
          let directFailed = false;
          try {
            await fetch(input.url);
          } catch {
            directFailed = true;
          }
          const response = await context.fetch(input.url);
          return { content: JSON.stringify({ directFailed, body: await response.text() }) };
        }\n`,
      );
      writeFileSync(
        deniedModulePath,
        `export async function run(input, context) {
          try {
            await context.fetch(input.url);
            return { content: "unexpected" };
          } catch {
            return { content: "caught" };
          }
        }\n`,
      );
      writeFileSync(
        hangModulePath,
        `import { spawn } from "node:child_process";
export async function run() {
  spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise(() => {});
}\n`,
      );
      const policy = defineModelPolicy({
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced",
      });
      foundry = await createFoundry({
        modelPolicy: policy,
        agents: [],
        validateModels: false,
        runtime: {
          mode: "isolated",
          workspace,
          image,
          proxy: { credentials: { [providerName]: providerKey } },
          broker: { mode: "sidecar" },
        },
        plugins: [
          {
            id: "atypica.sidecar-integration",
            apiVersion: 1,
            brokeredTools: [
              {
                name: "docs_lookup",
                description: "Look up a documentation topic over the broker sidecar.",
                input: {
                  type: "object",
                  properties: { topic: { type: "string" } },
                  required: ["topic"],
                },
                egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
                maxEgressBytes: 1_048_576,
                sidecar: {
                  module: modulePath,
                  export: "run",
                  options: { source: "integration" },
                  credentials: { API_KEY: "integration-sidecar-secret" },
                },
              },
              {
                name: "denied_lookup",
                description: "Tool with no egress declaration.",
                input: { type: "object" },
                sidecar: { module: deniedModulePath, export: "run" },
              },
              {
                name: "hang_lookup",
                description: "Tool that ignores cancellation.",
                input: { type: "object" },
                timeoutMs: 1_000,
                sidecar: { module: hangModulePath, export: "run" },
              },
            ],
          },
        ],
      });
      const workflow = defineWorkflow({
        id: "sidecar-workflow",
        steps: [
          {
            type: "tool",
            id: "lookup",
            tool: "docs_lookup",
            input: { url: `http://127.0.0.1:${port}/sidecar?topic=foundry` },
            produces: { name: "document" },
          },
        ],
      });

      const result = await runWorkflow(foundry, workflow, { prompt: "go" });
      expect(JSON.parse(String(result.artifacts.document))).toEqual({
        directFailed: true,
        body: upstreamBody,
      });
      expect(result.usage?.brokerEgressBytes).toBe(Buffer.byteLength(upstreamBody));
      expect(hits).toEqual(["/sidecar?topic=foundry"]);
      expect(foundry.instanceID).toBeTypeOf("string");
      const sidecarName = `foundry-${foundry.instanceID}-broker`;
      const info = inspectContainer(sidecarName);
      expect(info.HostConfig.NetworkMode).toBe("none");
      expect(info.HostConfig.ReadonlyRootfs).toBe(true);
      expect(info.HostConfig.Memory).toBe(512 * 1024 * 1024);
      expect(info.HostConfig.MemorySwap).toBe(512 * 1024 * 1024);
      expect(info.HostConfig.NanoCpus).toBe(1_000_000_000);
      expect(info.HostConfig.PidsLimit).toBe(256);
      expect(info.HostConfig.CapDrop).toContain("ALL");
      expect((info.HostConfig.SecurityOpt ?? []).join(" ")).toContain("no-new-privileges");
      expect(info.Config.Env ?? []).toContain("FOUNDRY_ROLE=broker");
      const sidecarEnv = (info.Config.Env ?? []).join("\n");
      expect(sidecarEnv).not.toContain("integration-sidecar-secret");
      expect(sidecarEnv).not.toContain("OPENAI_API_KEY");
      const mounts = info.HostConfig.Mounts ?? [];
      expect(mounts.every((mount) => mount.RW !== true)).toBe(true);
      expect(mounts.map((mount) => mount.Target).sort()).toEqual([
        "/opt/foundry/broker-sidecar-token",
        "/opt/foundry/broker/manifest.json",
        "/opt/foundry/broker/modules",
        "/run/foundry-broker",
      ].sort());
      expect(JSON.stringify(info.Args ?? [])).not.toContain("integration-sidecar-secret");
      expect(sidecarEnv).toContain("FOUNDRY_BROKER_TOKEN_FILE=/opt/foundry/broker-sidecar-token");

      const deniedWorkflow = defineWorkflow({
        id: "sidecar-denied-workflow",
        steps: [
          {
            type: "tool",
            id: "denied",
            tool: "denied_lookup",
            input: { url: `http://127.0.0.1:${port}/denied` },
            produces: { name: "document" },
          },
        ],
      });
      await expect(
        runWorkflow(foundry, deniedWorkflow, { prompt: "go" }),
      ).rejects.toThrow(/denied|Egress origin/i);
      expect(hits).toEqual(["/sidecar?topic=foundry"]);

      const largeWorkflow = defineWorkflow({
        id: "sidecar-large-workflow",
        steps: [
          {
            type: "tool",
            id: "large",
            tool: "docs_lookup",
            input: { url: `http://127.0.0.1:${port}/large` },
            produces: { name: "document" },
          },
        ],
      });
      await expect(
        runWorkflow(foundry, largeWorkflow, { prompt: "go" }),
      ).rejects.toThrow(/maxEgressBytes/);
      expect(hits).toEqual(["/sidecar?topic=foundry", "/large"]);

      const hangWorkflow = defineWorkflow({
        id: "sidecar-hang-workflow",
        steps: [
          {
            type: "tool",
            id: "hang",
            tool: "hang_lookup",
            input: {},
            produces: { name: "document" },
          },
        ],
      });
      await expect(
        runWorkflow(foundry, hangWorkflow, { prompt: "go" }),
      ).rejects.toThrow(/timed out/);
      await pollUntil("sidecar worker cleanup", 5_000, 100, () => {
        const processes = docker([
          "exec",
          sidecarName,
          "sh",
          "-c",
          "for f in /proc/[0-9]*/cmdline; do cat \"$f\" 2>/dev/null; echo; done",
        ]);
        return processes.includes("/opt/foundry/broker/worker.js") ? undefined : true;
      });

      const again = await runWorkflow(foundry, workflow, { prompt: "go" });
      expect(JSON.parse(String(again.artifacts.document)).body).toBe(upstreamBody);
      expect(hits).toEqual(["/sidecar?topic=foundry", "/large", "/sidecar?topic=foundry"]);

      await foundry.close();
      foundry = undefined;
      expect(() => inspectContainer(sidecarName)).toThrow();
      expect(existsSync(modulePath)).toBe(true);
    } finally {
      try {
        await foundry?.close();
      } catch {}
      if (server !== undefined) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);

  it("kills the sidecar container when the supervisor hangs during cancellation", async () => {
    ensureImage();
    const workspace = mkdtempSync(join(tmpdir(), "foundry-sidecar-backstop-"));
    const modulePath = join(workspace, "hang-supervisor.mjs");
    let foundry: Awaited<ReturnType<typeof createFoundry>> | undefined;
    let server: ReturnType<typeof createHttpServer> | undefined;
    try {
      let releaseReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        releaseReady = resolve;
      });
      server = createHttpServer((_request, response) => {
        releaseReady();
        response.end("ok");
      });
      const port = await new Promise<number>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(0, "127.0.0.1", () => {
          const address = server!.address();
          if (typeof address !== "object" || address === null) {
            reject(new Error("test server did not bind"));
            return;
          }
          resolve(address.port);
        });
      });
      writeFileSync(
        modulePath,
        `export async function run(input, context) {
  await context.fetch(input.readyUrl);
  await new Promise(() => {});
}\n`,
      );
      const policy = defineModelPolicy({
        tiers: {
          fast: primaryModel,
          balanced: primaryModel,
          powerful: secondaryModel,
        },
        defaultTier: "balanced",
      });
      foundry = await createFoundry({
        modelPolicy: policy,
        agents: [],
        validateModels: false,
        runtime: {
          mode: "isolated",
          workspace,
          image,
          proxy: { credentials: { [providerName]: providerKey } },
          broker: { mode: "sidecar" },
        },
        plugins: [
          {
            id: "atypica.sidecar-backstop",
            apiVersion: 1,
            brokeredTools: [
              {
                name: "docs_lookup",
                description: "Hang the supervisor during cancellation.",
                input: { type: "object" },
                timeoutMs: 10_000,
                egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
                sidecar: { module: modulePath, export: "run" },
              },
            ],
          },
        ],
      });
      const workflow = defineWorkflow({
        id: "sidecar-backstop-workflow",
        steps: [
          {
            type: "tool",
            id: "hang",
            tool: "docs_lookup",
            input: { readyUrl: `http://127.0.0.1:${port}/ready` },
            produces: { name: "document" },
          },
        ],
      });
      const running = runWorkflow(foundry, workflow, { prompt: "go" });
      void running.catch(() => undefined);
      await Promise.race([
        ready,
        running.then(
          () => {
            throw new Error("workflow completed before the sidecar worker started");
          },
          (error: unknown) => {
            throw error;
          },
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("worker did not start")), 20_000),
        ),
      ]);
      expect(foundry.instanceID).toBeTypeOf("string");
      const sidecarName = `foundry-${foundry.instanceID}-broker`;
      docker(["kill", "--signal=SIGSTOP", sidecarName]);
      await expect(running).rejects.toThrow(/timed out/);
      await pollUntil("sidecar backstop removal", 8_000, 100, () => {
        try {
          inspectContainer(sidecarName);
          return undefined;
        } catch {
          return true;
        }
      });
    } finally {
      try {
        await foundry?.close();
      } catch {}
      if (server !== undefined) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);

});

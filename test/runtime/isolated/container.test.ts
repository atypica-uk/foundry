import { afterEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GATE_OUTPUT_LIMIT_BYTES } from "../../../src/runtime/command";
import type { ResolvedIsolatedConfig } from "../../../src/runtime/isolated/config";
import {
  READINESS_INTERVAL_MS,
  READINESS_TIMEOUT_MS,
  buildExecArgs,
  createExecutor,
  generateProxyEnvironment,
  startContainerSet,
  type ContainerRunOptions,
  type ContainerRunResult,
  type ContainerRunner,
  type ContainerSetOptions,
  type SignalSource,
} from "../../../src/runtime/isolated/container";
import type {
  AgentManifest,
  AgentManifestEntry,
} from "../../../src/runtime/isolated/manifest";
import { generateOpenCodeConfig } from "../../../src/runtime/isolated/configFile";
import type {
  ExecInput,
  ExecOutput,
  ReadinessClient,
  ReadinessPlugin,
} from "../../../src/runtime/isolated/executor";
import { FoundryError } from "../../../src/runtime/errors";
import type { ExecutorEvent } from "../../../src/plugins/contract";
import type { BrokerRuntime } from "../../../src/runtime/isolated/brokerRuntime";

const OWNER_PID = 4242;
const UID = 1234;
const GID = 5678;
const READY_AGENT = "architect";
const READY_MODEL = { providerID: "openai", modelID: "gpt-4o-mini" };

const workspaces: string[] = [];
const SHORT_TMP = realpathSync("/tmp");

function makeWorkspace(): string {
  const dir = mkdtempSync(path.join(SHORT_TMP, "foundry-ws-"));
  workspaces.push(dir);
  return dir;
}

const proxyServers: net.Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of proxyServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeResolved(overrides: Partial<ResolvedIsolatedConfig> = {}): ResolvedIsolatedConfig {
  return {
    instanceID: "abc123",
    image: "foundry/isolated:dev",
    pull: true,
    defaultImage: false,
    command: "docker",
    workspace: makeWorkspace(),
    workspaceReadOnly: false,
    labels: {},
    serverPassword: "server-password-secret",
    proxyToken: "proxy-token-secret",
    controlToken: "control-token-secret",
    routes: {
      openai: {
        baseURL: "https://api.openai.com/v1",
        auth: { type: "bearer" },
        modelPaths: ["/chat/completions", "/models"],
      },
    },
    credentials: { openai: "sk-provider-secret" },
    proxyLogRequests: false,
    broker: { mode: "host", memoryMb: 512, cpus: 1, pidsLimit: 256 },
    pricing: { onUnknownCost: "warn" },
    containerName: "foundry-abc123-agent",
    proxyName: "foundry-abc123-proxy",
    brokerName: "foundry-abc123-broker",
    networkName: "foundry-abc123",
    ...overrides,
  };
}

function makeManifest(
  agents: Record<string, Partial<AgentManifestEntry>> = {},
  models: Record<string, string[]> = { openai: [READY_MODEL.modelID] },
): AgentManifest {
  const entries: Record<string, AgentManifestEntry> = Object.create(null);
  for (const [id, overrides] of Object.entries({ [READY_AGENT]: {}, ...agents })) {
    entries[id] = {
      id,
      system: "system",
      description: "description",
      mode: "primary",
      model: { providerID: "openai", modelID: READY_MODEL.modelID },
      tools: { allow: [], deny: [] },
      permissions: [],
      ...overrides,
    };
  }
  return { agents: entries, models, deniedTools: [] };
}

function ok(overrides: Partial<ContainerRunResult> = {}): ContainerRunResult {
  return { stdout: "", stderr: "", code: 0, ...overrides };
}

async function defaultResponse(args: readonly string[]): Promise<ContainerRunResult> {
  if (args[0] === "run" && args.includes("--env-file")) {
    const socketsDir = mountSource(args, "/run/foundry");
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path.join(socketsDir, "proxy.sock"), () => resolve());
    });
    proxyServers.push(server);
    return ok({ stdout: "container-id\n" });
  }
  if (args[0] === "run") return ok({ stdout: "container-id\n" });
  if (args[0] === "inspect") return ok({ stdout: "true\n" });
  return ok();
}

type Responder = (
  args: readonly string[],
) => ContainerRunResult | undefined | Promise<ContainerRunResult | undefined>;

class RecordingRunner {
  readonly calls: Array<{ args: string[]; options?: ContainerRunOptions }> = [];

  constructor(private readonly respond: Responder = () => undefined) {}

  readonly run: ContainerRunner = async (args, options) => {
    this.calls.push({
      args: [...args],
      ...(options === undefined ? {} : { options }),
    });
    return (await this.respond(args)) ?? defaultResponse(args);
  };

  runCall(name: string): { args: string[]; options?: ContainerRunOptions } {
    const call = this.calls.find((entry) => entry.args[0] === "run" && entry.args.includes(name));
    if (!call) throw new Error(`missing docker run for ${name}`);
    return call;
  }

  count(predicate: (args: readonly string[]) => boolean): number {
    return this.calls.filter((entry) => predicate(entry.args)).length;
  }
}

/**
 * Any `docker image inspect` invocation, digest query included.
 *
 * Boot uses a single image inspect: its exit code proves presence and its
 * stdout carries the digest.
 */
function isImageInspect(args: readonly string[]): boolean {
  return args[0] === "image" && args[1] === "inspect";
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === flag) values.push(args[index + 1]!);
  }
  return values;
}

function valueAfter(args: readonly string[], flag: string): string {
  const value = valuesAfter(args, flag)[0];
  if (value === undefined) throw new Error(`missing ${flag}`);
  return value;
}

function mountSource(args: readonly string[], destination: string): string {
  const mount = valuesAfter(args, "--mount").find((value) =>
    value.split(",").includes(`destination=${destination}`),
  );
  if (!mount) throw new Error(`missing mount ${destination}`);
  const source = mount.split(",").find((part) => part.startsWith("source="));
  if (!source) throw new Error(`missing mount source ${destination}`);
  return source.slice("source=".length);
}

const inertSignals: SignalSource = {
  on: () => () => undefined,
};

class FakeSignals implements SignalSource {
  private readonly listeners = new Map<NodeJS.Signals, Set<() => void | Promise<void>>>();

  on(signal: NodeJS.Signals, listener: () => void | Promise<void>): () => void {
    const set = this.listeners.get(signal) ?? new Set();
    set.add(listener);
    this.listeners.set(signal, set);
    return () => {
      set.delete(listener);
    };
  }

  async emit(signal: NodeJS.Signals): Promise<void> {
    for (const listener of [...(this.listeners.get(signal) ?? [])]) await listener();
  }

  count(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

function options(
  runner: ContainerRunner,
  overrides: Partial<ContainerSetOptions> = {},
): ContainerSetOptions {
  return {
    runner,
    ownerPID: OWNER_PID,
    uid: UID,
    gid: GID,
    signals: inertSignals,
    controlProbe: async () => undefined,
    ...overrides,
  };
}

function makeClient(
  overrides: {
    agents?: ReadinessClient["agent"]["list"];
    plugins?: ReadinessClient["plugin"]["list"];
    models?: ReadinessClient["model"]["list"];
  } = {},
): ReadinessClient {
  return {
    agent: {
      list: overrides.agents ?? (async () => [{ id: READY_AGENT }]),
    },
    plugin: {
      list:
        overrides.plugins ??
        (async () => [{ id: "foundry.guard", state: { status: "active" } }]),
    },
    model: {
      list: overrides.models ?? (async () => [READY_MODEL]),
    },
  };
}

function fastReadiness(clock: { value: number }) {
  return {
    intervalMs: 1,
    timeoutMs: 4,
    now: () => clock.value,
    sleep: async (milliseconds: number) => {
      clock.value += milliseconds;
    },
  };
}

describe("startContainerSet", () => {
  it("creates the proxy and no-network agent over the IPC socket dir with exact arguments", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    const manifest = makeManifest();
    const configContent = '{"providers":{}}';

    const container = await startContainerSet(
      resolved,
      manifest,
      configContent,
      options(runner.run),
    );

    expect(runner.calls[0]!.args).toEqual([
      "image",
      "inspect",
      "--format",
      "{{json .RepoDigests}}",
      resolved.image,
    ]);
    expect(runner.count(isImageInspect)).toBe(1);
    expect(runner.calls[1]!.args).toEqual([
      "network",
      "create",
      "--label",
      "foundry.instance=abc123",
      "--label",
      `foundry.owner=${OWNER_PID}`,
      resolved.networkName,
    ]);

    const proxy = runner.runCall(resolved.proxyName);
    const envFile = valueAfter(proxy.args, "--env-file");
    const socketsDir = mountSource(proxy.args, "/run/foundry");
    expect(path.dirname(socketsDir)).toBe(container.ipcDir);
    expect(path.basename(socketsDir)).toBe("sockets");
    expect(proxy.args).toEqual([
      "run",
      "-d",
      "--name",
      resolved.proxyName,
      "--label",
      "foundry.instance=abc123",
      "--label",
      `foundry.owner=${OWNER_PID}`,
      "--network",
      resolved.networkName,
      "--add-host",
      "host.docker.internal:host-gateway",
      "--user",
      `${UID}:${GID}`,
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "--tmpfs",
      "/home/foundry:rw,noexec,nosuid,size=64m,mode=1777",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=bind,source=${socketsDir},destination=/run/foundry`,
      "--mount",
      `type=bind,source=${path.join(container.ipcDir, "secrets")},destination=/run/foundry-secrets,readonly`,
      "--env-file",
      envFile,
      "-e",
      "HOME=/home/foundry",
      resolved.image,
    ]);

    expect(runner.calls[3]!.args).toEqual([
      "inspect",
      "--format",
      "{{.State.Running}}",
      resolved.proxyName,
    ]);

    const agent = runner.runCall(resolved.containerName);
    const agentSockets = mountSource(agent.args, "/run/foundry");
    const configFile = mountSource(agent.args, "/opt/foundry/config/opencode.json");
    const curatedDir = mountSource(agent.args, "/opt/foundry/config/curated");
    const manifestFile = mountSource(agent.args, "/opt/foundry/manifest.json");
    const passwordFile = mountSource(agent.args, "/opt/foundry/secrets/server-password");
    const controlTokenFile = mountSource(agent.args, "/opt/foundry/secrets/control-token");
    expect(agentSockets).toBe(socketsDir);
    expect(agent.args).toEqual([
      "run",
      "-d",
      "--name",
      resolved.containerName,
      "--label",
      "foundry.instance=abc123",
      "--label",
      `foundry.owner=${OWNER_PID}`,
      "--network",
      "none",
      "--user",
      `${UID}:${GID}`,
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=256m",
      "--tmpfs",
      "/home/foundry:rw,noexec,nosuid,size=64m,mode=1777",
      "--tmpfs",
      "/home/foundry/.cache:rw,noexec,nosuid,size=64m,mode=1777",
      "--tmpfs",
      "/home/foundry/.config:rw,noexec,nosuid,size=16m,mode=1777",
      "--tmpfs",
      "/home/foundry/.local/share:rw,noexec,nosuid,size=64m,mode=1777",
      "--tmpfs",
      "/home/foundry/.local/state:rw,noexec,nosuid,size=16m,mode=1777",
      "--tmpfs",
      `/run/foundry/state:rw,noexec,nosuid,size=8m,mode=0700,uid=${UID},gid=${GID}`,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=bind,source=${socketsDir},destination=/run/foundry`,
      "--mount",
      `type=bind,source=${resolved.workspace},destination=/workspace`,
      "--mount",
      `type=bind,source=${configFile},destination=/opt/foundry/config/opencode.json,readonly`,
      "--mount",
      `type=bind,source=${curatedDir},destination=/opt/foundry/config/curated,readonly`,
      "--mount",
      `type=bind,source=${manifestFile},destination=/opt/foundry/manifest.json,readonly`,
      "--mount",
      `type=bind,source=${passwordFile},destination=/opt/foundry/secrets/server-password,readonly`,
      "--mount",
      `type=bind,source=${controlTokenFile},destination=/opt/foundry/secrets/control-token,readonly`,
      "-e",
      "FOUNDRY_ROLE=agent",
      "-e",
      "FOUNDRY_CONFIG=/opt/foundry/config/opencode.json",
      "-e",
      "FOUNDRY_CONFIG_DIR=/opt/foundry/config/curated",
      "-e",
      "FOUNDRY_MANIFEST=/opt/foundry/manifest.json",
      "-e",
      "FOUNDRY_PASSWORD_FILE=/opt/foundry/secrets/server-password",
      "-e",
      "FOUNDRY_CONTROL_TOKEN_FILE=/opt/foundry/secrets/control-token",
      "-e",
      "HOME=/home/foundry",
      "-e",
      "XDG_CONFIG_HOME=/home/foundry/.config",
      "-e",
      "XDG_DATA_HOME=/home/foundry/.local/share",
      "-e",
      "XDG_CACHE_HOME=/home/foundry/.cache",
      "-e",
      "XDG_STATE_HOME=/home/foundry/.local/state",
      resolved.image,
    ]);

    expect(agent.args).not.toContain("-p");
    expect(agent.args).not.toContain("--add-host");
    expect(agent.args).not.toContain("--dns");
    expect(runner.count((args) => args[0] === "network")).toBe(1);
    expect(runner.count((args) => args[0] === "port")).toBe(0);
    expect(container.baseURL).toBe("http://unix");
    expect(container.socketPath).toBe(path.join(socketsDir, "server.sock"));
    expect(container.controlSocketPath).toBe(path.join(socketsDir, "control.sock"));
    expect(container.serverPassword).toBe(resolved.serverPassword);
    expect(container.controlToken).toBe(resolved.controlToken);
    expect(container.networkName).toBe(resolved.networkName);
    expect(container.headers).toEqual({
      Authorization: `Basic ${Buffer.from(`opencode:${resolved.serverPassword}`).toString("base64")}`,
    });

    await container.close();
  });

  it("applies caller-supplied labels to the network and containers", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved({
      labels: { "com.example.team": "foundry", "com.example.run": "audit" },
    });
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    const network = runner.calls.find((call) => call.args[0] === "network")!.args;
    expect(valuesAfter(network, "--label")).toEqual(
      expect.arrayContaining([
        "foundry.instance=abc123",
        `foundry.owner=${OWNER_PID}`,
        "com.example.team=foundry",
        "com.example.run=audit",
      ]),
    );
    const agent = runner.runCall(resolved.containerName);
    expect(valuesAfter(agent.args, "--label")).toEqual(
      expect.arrayContaining([
        "com.example.team=foundry",
        "com.example.run=audit",
      ]),
    );

    await container.close();
  });

  it("mounts the workspace read-only when configured", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved({ workspaceReadOnly: true });
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    const agent = runner.runCall(resolved.containerName);
    expect(mountSource(agent.args, "/workspace")).toBe(resolved.workspace);
    const mount = valuesAfter(agent.args, "--mount").find((value) =>
      value.split(",").includes("destination=/workspace"),
    );
    expect(mount).toContain(",readonly");

    await container.close();
  });

  it("mounts skill directories read-only", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved({
      skills: [{ source: "/host/skills/review", target: "/opt/foundry/skills/0" }],
    });
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    const agent = runner.runCall(resolved.containerName);
    expect(mountSource(agent.args, "/opt/foundry/skills/0")).toBe(
      "/host/skills/review",
    );
    const mount = valuesAfter(agent.args, "--mount").find((value) =>
      value.split(",").includes("destination=/opt/foundry/skills/0"),
    );
    expect(mount).toContain(",readonly");

    await container.close();
  });

  it("starts the broker and mounts only the token and tool manifest", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved({ brokerToken: "broker-token-secret" });
    const tool = {
      name: "lookup",
      description: "Look up documentation.",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    };
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, { brokeredTools: [tool] }),
    );

    const agent = runner.runCall(resolved.containerName);
    const socketsDir = mountSource(agent.args, "/run/foundry");
    const tokenFile = mountSource(agent.args, "/opt/foundry/secrets/broker-token");
    const manifestFile = mountSource(agent.args, "/opt/foundry/broker-tools.json");
    expect(readFileSync(tokenFile, "utf8")).toBe("broker-token-secret");
    expect(JSON.parse(readFileSync(manifestFile, "utf8"))).toEqual({
      tools: [
        {
          name: "lookup",
          description: "Look up documentation.",
          input: { type: "object" },
          timeoutMs: 30_000,
        },
      ],
    });
    expect(agent.args).toContain("FOUNDRY_BROKER_TOKEN_FILE=/opt/foundry/secrets/broker-token");
    expect(agent.args).toContain("FOUNDRY_BROKER_MANIFEST=/opt/foundry/broker-tools.json");
    expect(agent.args).not.toContain("broker-token-secret");
    expect(existsSync(path.join(socketsDir, "broker.sock"))).toBe(true);
    expect(
      runner.calls.some(
        (call) => call.args[0] === "run" && call.args.includes(resolved.containerName),
      ),
    ).toBe(true);

    await container.close();
    expect(existsSync(path.join(socketsDir, "broker.sock"))).toBe(false);
  });

  it("attaches the agent broker frontend through a provided sidecar runtime without closing it", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved({
      brokerToken: "broker-token-secret",
      sidecarToken: "sidecar-token-secret",
      broker: { mode: "sidecar", memoryMb: 512, cpus: 1, pidsLimit: 256 },
    });
    const tool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      sidecar: { module: "/tmp/unused-sidecar.mjs", export: "run" },
    };
    let attachedPath: string | undefined;
    let frontendClosed = 0;
    let runtimeClosed = 0;
    let frontendServer: net.Server | undefined;
    const fakeRuntime: BrokerRuntime = {
      async start() {},
      async attachAgentFrontend(socketPath) {
        attachedPath = socketPath;
        frontendServer = net.createServer();
        await new Promise<void>((resolve, reject) => {
          frontendServer!.once("error", reject);
          frontendServer!.listen(socketPath, () => resolve());
        });
        return {
          socketPath,
          close: async () => {
            frontendClosed += 1;
            await new Promise<void>((resolve) => frontendServer!.close(() => resolve()));
          },
        };
      },
      async invokeSidecarTool() {
        throw new Error("not used");
      },
      async close() {
        runtimeClosed += 1;
      },
    };
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, { brokeredTools: [tool], brokerRuntime: fakeRuntime }),
    );
    expect(attachedPath).toBe(path.join(container.ipcDir, "sockets", "broker.sock"));
    expect(
      runner.calls.some(
        (call) => call.args[0] === "run" && call.args.includes(resolved.brokerName),
      ),
    ).toBe(false);
    expect(readFileSync(path.join(container.ipcDir, "broker-token"), "utf8")).toBe(
      "broker-token-secret",
    );
    await container.close();
    expect(frontendClosed).toBe(1);
    expect(runtimeClosed).toBe(0);
  });

  it("writes a proxy-only credentials file and no secrets in argv or agent env", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    const configContent = '{"generated":true}';

    const container = await startContainerSet(
      resolved,
      makeManifest(),
      configContent,
      options(runner.run),
    );

    const proxy = runner.runCall(resolved.proxyName);
    const envFile = valueAfter(proxy.args, "--env-file");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    const envLines = Object.fromEntries(
      readFileSync(envFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
    expect(envLines.FOUNDRY_ROLE).toBe("proxy");
    expect(envLines.FOUNDRY_PROXY_TOKEN).toBe(resolved.proxyToken);
    expect(JSON.parse(envLines.FOUNDRY_ROUTES!)).toEqual(resolved.routes);
    expect(envLines.FOUNDRY_CREDENTIALS).toBeUndefined();
    expect(envLines.FOUNDRY_CREDENTIALS_FILE).toBe(
      "/run/foundry-secrets/credentials.json",
    );
    const secretsDir = path.join(container.ipcDir, "secrets");
    const credentialsFile = path.join(secretsDir, "credentials.json");
    expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
    expect(statSync(credentialsFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(credentialsFile, "utf8"))).toEqual(
      resolved.credentials,
    );

    const agent = runner.runCall(resolved.containerName);
    const agentSockets = mountSource(agent.args, "/run/foundry");
    const configFile = mountSource(agent.args, "/opt/foundry/config/opencode.json");
    const passwordFile = mountSource(agent.args, "/opt/foundry/secrets/server-password");
    const controlTokenFile = mountSource(agent.args, "/opt/foundry/secrets/control-token");
    const curatedDir = mountSource(agent.args, "/opt/foundry/config/curated");
    const manifestFile = mountSource(agent.args, "/opt/foundry/manifest.json");

    expect(path.dirname(envFile)).toBe(container.ipcDir);
    expect(envFile.startsWith(`${agentSockets}${path.sep}`)).toBe(false);
    expect(path.join(agentSockets, "proxy.env")).not.toBe(envFile);
    expect(agent.args.join(" ")).not.toContain("secrets/credentials.json");
    expect(readFileSync(configFile, "utf8")).toBe(configContent);
    expect(statSync(configFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(manifestFile, "utf8"))).toEqual(makeManifest());
    expect(statSync(manifestFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(passwordFile, "utf8")).toBe(resolved.serverPassword);
    expect(statSync(passwordFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(controlTokenFile, "utf8")).toBe(resolved.controlToken);
    expect(statSync(controlTokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(curatedDir).isDirectory()).toBe(true);

    const agentArgs = agent.args.join(" ");
    const proxyArgs = proxy.args.join(" ");
    expect(agentArgs).not.toContain("sk-provider-secret");
    expect(agentArgs).not.toContain("server-password-secret");
    expect(agentArgs).not.toContain("control-token-secret");
    expect(agentArgs).not.toContain("--env-file");
    expect(agentArgs).not.toContain("OPENAI_API_KEY");
    expect(proxyArgs).not.toContain("sk-provider-secret");
    expect(proxyArgs).not.toContain("FOUNDRY_PROXY_TOKEN=");

    expect(valuesAfter(agent.args, "-e")).toEqual([
      "FOUNDRY_ROLE=agent",
      "FOUNDRY_CONFIG=/opt/foundry/config/opencode.json",
      "FOUNDRY_CONFIG_DIR=/opt/foundry/config/curated",
      "FOUNDRY_MANIFEST=/opt/foundry/manifest.json",
      "FOUNDRY_PASSWORD_FILE=/opt/foundry/secrets/server-password",
      "FOUNDRY_CONTROL_TOKEN_FILE=/opt/foundry/secrets/control-token",
      "HOME=/home/foundry",
      "XDG_CONFIG_HOME=/home/foundry/.config",
      "XDG_DATA_HOME=/home/foundry/.local/share",
      "XDG_CACHE_HOME=/home/foundry/.cache",
      "XDG_STATE_HOME=/home/foundry/.local/state",
    ]);

    for (const call of runner.calls) {
      expect(call.options).toBeUndefined();
    }

    await container.close();
  });

  it("uses one proxy token for generated config and the proxy env-file", () => {
    const resolved = makeResolved();
    const manifest = makeManifest();
    const config = JSON.parse(generateOpenCodeConfig(resolved, manifest)) as {
      providers: Record<string, { settings: { apiKey: string; baseURL: string } }>;
    };
    const env = Object.fromEntries(
      generateProxyEnvironment(resolved)
        .trim()
        .split("\n")
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );

    expect(config.providers.openai!.settings.apiKey).toBe(env.FOUNDRY_PROXY_TOKEN);
    expect(config.providers.openai!.settings.apiKey).toBe(resolved.proxyToken);
    expect(config.providers.openai!.settings.baseURL).toBe(
      "http://127.0.0.1:4097/openai",
    );
    expect(env.FOUNDRY_CREDENTIALS).toBeUndefined();
    expect(env.FOUNDRY_CREDENTIALS_FILE).toBe(
      "/run/foundry-secrets/credentials.json",
    );
    expect(env.FOUNDRY_PROXY_LOG_REQUESTS).toBeUndefined();
  });

  it("writes the proxy request logging flag only when opted in", () => {
    expect(generateProxyEnvironment(makeResolved({ proxyLogRequests: false }))).not.toContain(
      "FOUNDRY_PROXY_LOG_REQUESTS",
    );
    expect(generateProxyEnvironment(makeResolved({ proxyLogRequests: true }))).toContain(
      "FOUNDRY_PROXY_LOG_REQUESTS=1\n",
    );
  });

  it("replaces the host port with a placeholder and a Unix socket path", async () => {
    const runner = new RecordingRunner();
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run),
    );

    expect(container.baseURL).toBe("http://unix");
    expect(container.socketPath).toBe(path.join(container.ipcDir, "sockets", "server.sock"));
    expect(runner.count((args) => args[0] === "port")).toBe(0);

    await container.close();
  });

  it("fails with build instructions when the image is not local, with teardown", async () => {
    const runner = new RecordingRunner((args) =>
      isImageInspect(args)
        ? ok({ code: 1, stderr: "No such image" })
        : undefined,
    );
    const resolved = makeResolved();

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", options(runner.run)),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("mise run isolated-image"),
    });

    expect(runner.count((args) => args[0] === "pull")).toBe(0);
    expect(runner.count((args) => args[0] === "run")).toBe(0);
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(0);
  });

  it("pulls the packaged default image when it is missing", async () => {
    const runner = new RecordingRunner((args) => {
      if (isImageInspect(args)) return ok({ code: 1 });
      if (args[0] === "pull") return ok({ stdout: "pulled\n" });
      return undefined;
    });
    const resolved = makeResolved({
      image: "ghcr.io/atypica-uk/foundry-isolated@sha256:abc",
      defaultImage: true,
    });

    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    expect(runner.count((args) => args[0] === "pull")).toBe(1);
    await container.close();
  });

  it("does not pull the default image when pull is disabled", async () => {
    const runner = new RecordingRunner((args) =>
      isImageInspect(args) ? ok({ code: 1 }) : undefined,
    );
    const resolved = makeResolved({ defaultImage: true, pull: false });

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", options(runner.run)),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("pull is disabled"),
    });

    expect(runner.count((args) => args[0] === "pull")).toBe(0);
  });

  it("fails boot when pulling the default image fails", async () => {
    const runner = new RecordingRunner((args) => {
      if (isImageInspect(args)) return ok({ code: 1 });
      if (args[0] === "pull") return ok({ code: 1, stderr: "denied" });
      return undefined;
    });
    const resolved = makeResolved({ defaultImage: true });

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", options(runner.run)),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("Failed to pull"),
    });

    expect(runner.count((args) => args[0] === "pull")).toBe(1);
  });

  it("creates the IPC directory under the configured root", async () => {
    const ipcRoot = realpathSync(
      mkdtempSync(path.join("/tmp", "foundry-ipc-root-")),
    );
    const runner = new RecordingRunner();
    const resolved = makeResolved({ ipcRoot });

    let container: Awaited<ReturnType<typeof startContainerSet>> | undefined;
    try {
      container = await startContainerSet(
        resolved,
        makeManifest(),
        "{}",
        options(runner.run),
      );
      const relative = path.relative(ipcRoot, container.ipcDir);
      expect(
        relative === "" ||
          (!relative.startsWith("..") && !path.isAbsolute(relative)),
      ).toBe(true);
    } finally {
      await container?.close();
      rmSync(ipcRoot, { recursive: true, force: true });
    }
  });

  it("tears down partial startup when the proxy fails to start", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "run" && args.includes("foundry-abc123-proxy")
        ? ok({ code: 1, stderr: "proxy boom" })
        : undefined,
    );
    const resolved = makeResolved();

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", options(runner.run)),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });

    expect(runner.count((args) => args[0] === "run")).toBe(1);
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
  });

  it("fails boot and tears down when the proxy has exited", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "inspect"
        ? ok({ stdout: "false\n" })
        : undefined,
    );
    const resolved = makeResolved();

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", options(runner.run)),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("not running"),
    });

    expect(runner.count((args) => args[0] === "run")).toBe(1);
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
  });

  it("fails boot and tears down when the proxy runs but its socket never appears", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "run" && args.includes("--env-file") ? ok() : undefined,
    );
    const resolved = makeResolved();

    await expect(
      startContainerSet(
        resolved,
        makeManifest(),
        "{}",
        options(runner.run, { proxySocketTimeoutMs: 20, proxySocketIntervalMs: 2 }),
      ),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("Proxy socket did not appear"),
    });

    expect(runner.count((args) => args[0] === "run")).toBe(1);
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
  });

  it("does not accept a regular file as the proxy socket", async () => {
    const runner = new RecordingRunner((args) => {
      if (args[0] === "run" && args.includes("--env-file")) {
        const socketsDir = mountSource(args, "/run/foundry");
        writeFileSync(path.join(socketsDir, "proxy.sock"), "");
        return ok();
      }
      return undefined;
    });

    await expect(
      startContainerSet(
        makeResolved(),
        makeManifest(),
        "{}",
        options(runner.run, { proxySocketTimeoutMs: 20, proxySocketIntervalMs: 2 }),
      ),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("Proxy socket did not appear"),
    });
  });

  it("rejects an IPC root whose socket path would be too long", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "foundry-long-ipc-"));
    const deep = path.join(root, "x".repeat(120));
    mkdirSync(deep);

    try {
      await expect(
        startContainerSet(
          makeResolved(),
          makeManifest(),
          "{}",
          options(new RecordingRunner().run, { ipcRoots: [deep] }),
        ),
      ).rejects.toMatchObject({
        code: "INVALID_DESCRIPTOR",
        message: expect.stringContaining("short enough socket path"),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to a short IPC root and removes the rejected directory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "foundry-long-ipc-"));
    const deep = path.join(root, "x".repeat(120));
    mkdirSync(deep);
    const short = mkdtempSync(path.join(realpathSync("/tmp"), "foundry-short-ipc-"));

    try {
      const container = await startContainerSet(
        makeResolved(),
        makeManifest(),
        "{}",
        options(new RecordingRunner().run, { ipcRoots: [deep, short] }),
      );

      expect(container.ipcDir.startsWith(`${short}${path.sep}`)).toBe(true);
      expect(readdirSync(deep)).toEqual([]);
      await container.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(short, { recursive: true, force: true });
    }
  });

  it("removes the IPC dir when signal installation throws", async () => {
    const runner = new RecordingRunner();
    const ipcRoot = makeWorkspace();
    const signals: SignalSource = {
      on: () => {
        throw new Error("signal boom");
      },
    };

    await expect(
      startContainerSet(
        makeResolved(),
        makeManifest(),
        "{}",
        options(runner.run, { signals, ipcRoots: [ipcRoot] }),
      ),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("signal boom"),
    });

    expect(readdirSync(ipcRoot)).toEqual([]);
    expect(runner.count(() => true)).toBe(0);
  });

  it("tears down when the agent fails to start", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "run" && args.includes("foundry-abc123-agent")
        ? ok({ code: 1, stderr: "agent boom" })
        : undefined,
    );
    const resolved = makeResolved();

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", options(runner.run)),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });

    expect(runner.count((args) => args[0] === "run")).toBe(2);
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
  });

  it("times out a wedged CLI call with RUNTIME_BOOT_FAILED", async () => {
    const runner: ContainerRunner = () => new Promise(() => undefined);
    const started = Date.now();

    await expect(
      startContainerSet(
        makeResolved(),
        makeManifest(),
        "{}",
        options(runner, { commandTimeoutMs: 20 }),
      ),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("timed out after 20ms"),
    });

    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("wraps runner rejections as RUNTIME_BOOT_FAILED", async () => {
    const runner: ContainerRunner = async () => {
      throw new Error("spawn failed");
    };

    await expect(
      startContainerSet(makeResolved(), makeManifest(), "{}", options(runner)),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("spawn failed"),
    });
  });

  it("close removes the agent, proxy and IPC directory", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );
    const agent = runner.runCall(resolved.containerName);
    const proxy = runner.runCall(resolved.proxyName);
    const configFile = mountSource(agent.args, "/opt/foundry/config/opencode.json");
    const envFile = valueAfter(proxy.args, "--env-file");

    await container.close();

    const tail = runner.calls.slice(-3).map((call) => call.args);
    expect(tail).toEqual([
      ["rm", "-f", resolved.containerName],
      ["rm", "-f", resolved.proxyName],
      ["network", "rm", resolved.networkName],
    ]);
    expect(existsSync(configFile)).toBe(false);
    expect(existsSync(envFile)).toBe(false);
    expect(existsSync(container.ipcDir)).toBe(false);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
  });

  it("close removes runtime files even when container removal fails", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "rm" ? ok({ code: 1, stderr: "already gone" }) : undefined,
    );
    const resolved = makeResolved();
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );
    const agent = runner.runCall(resolved.containerName);
    const configFile = mountSource(agent.args, "/opt/foundry/config/opencode.json");

    await expect(container.close()).resolves.toBeUndefined();
    expect(existsSync(configFile)).toBe(false);
    expect(existsSync(container.ipcDir)).toBe(false);
  });

  it("close is idempotent and shares one teardown", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    const first = container.close();
    const second = container.close();
    expect(first).toBe(second);
    await Promise.all([first, second]);
    await container.close();

    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
  });

  it("tears down when a signal arrives during startup", async () => {
    const signals = new FakeSignals();
    let signalPromise: Promise<void> | undefined;
    const runner = new RecordingRunner((args) => {
      if (args[0] === "run" && args.includes("foundry-abc123-proxy")) {
        signalPromise = signals.emit("SIGTERM");
      }
      return undefined;
    });
    const resolved = makeResolved();

    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, { signals }),
    );
    await signalPromise;

    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
    await container.close();
  });

  it("tears down when a signal arrives after startup", async () => {
    const runner = new RecordingRunner();
    const signals = new FakeSignals();
    const resolved = makeResolved();
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, { signals }),
    );

    expect(signals.count()).toBe(2);
    await signals.emit("SIGTERM");

    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
    expect(signals.count()).toBe(0);

    await container.close();
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
  });

  it("keeps signal handlers installed until close resolves", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = new RecordingRunner((args) => {
      if (args[0] === "rm" && args.includes("foundry-abc123-agent")) {
        return gate.then(() => ok());
      }
      return undefined;
    });
    const signals = new FakeSignals();
    const resolved = makeResolved();
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, { signals }),
    );

    const closePromise = container.close();
    const firstSignal = signals.emit("SIGTERM");
    const secondSignal = signals.emit("SIGINT");
    expect(signals.count()).toBe(2);
    release();
    await Promise.all([closePromise, firstSignal, secondSignal]);
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(signals.count()).toBe(0);
  });

  it("creates a mode-0700 IPC dir outside the workspace", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    expect(statSync(container.ipcDir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(container.ipcDir, "sockets")).mode & 0o777).toBe(0o700);
    expect(container.ipcDir.startsWith(`${resolved.workspace}${path.sep}`)).toBe(false);
    expect(container.ipcDir).not.toBe(resolved.workspace);
    expect(existsSync(path.join(container.ipcDir, "proxy.env"))).toBe(true);
    expect(readFileSync(path.join(container.ipcDir, "owner"), "utf8").trim()).toBe(
      String(OWNER_PID),
    );
    expect(statSync(path.join(container.ipcDir, "owner")).mode & 0o777).toBe(0o600);

    await container.close();
  });

  it("keeps the IPC dir outside a workspace that is the system temp dir", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved({ workspace: realpathSync(tmpdir()) });
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    expect(container.ipcDir.startsWith(`${resolved.workspace}${path.sep}`)).toBe(false);
    expect(container.ipcDir).not.toBe(resolved.workspace);

    await container.close();
  });

  it("ignores TMPDIR and XDG_RUNTIME_DIR when they are inside the workspace", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    vi.stubEnv("TMPDIR", resolved.workspace);
    vi.stubEnv("XDG_RUNTIME_DIR", resolved.workspace);
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    expect(container.ipcDir.startsWith(`${resolved.workspace}${path.sep}`)).toBe(false);

    await container.close();
  });

  it("fails closed when every IPC root is inside the workspace", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", {
        ...options(runner.run),
        ipcRoots: [resolved.workspace],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("outside the workspace"),
    });

    expect(runner.count(() => true)).toBe(0);
  });
});

describe("waitForReadiness", () => {
  it("resolves when the guard is active, agents exist and every model is listed", async () => {
    const runner = new RecordingRunner();
    const calls: string[] = [];
    const client = makeClient({
      agents: async (input) => {
        calls.push(input.location.directory);
        return [{ id: READY_AGENT }];
      },
    });
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run),
    );

    await container.waitReady(client);
    expect(calls).toEqual(["/workspace"]);
    await container.close();
  });

  it("probes the control health endpoint with its socket and token", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    const probed: Array<{ socketPath: string; token: string }> = [];
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, {
        controlProbe: async (socketPath, controlToken) => {
          probed.push({ socketPath, token: controlToken });
        },
      }),
    );

    await container.waitReady(makeClient());
    expect(probed).toEqual([
      {
        socketPath: path.join(container.ipcDir, "sockets", "control.sock"),
        token: resolved.controlToken,
      },
    ]);
    await container.close();
  });

  it("fails readiness and tears down when control health never passes", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, {
        readiness: fastReadiness(clock),
        controlProbe: async () => {
          throw new Error("control is not up");
        },
      }),
    );

    await expect(container.waitReady(makeClient())).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("control health failed"),
    });
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(existsSync(container.ipcDir)).toBe(false);
  });

  it("retries control health until the socket answers", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    let attempts = 0;
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, {
        readiness: fastReadiness(clock),
        controlProbe: async () => {
          attempts += 1;
          if (attempts < 3) throw new Error("not yet");
        },
      }),
    );

    await expect(container.waitReady(makeClient())).resolves.toBeUndefined();
    expect(attempts).toBe(3);
    await container.close();
  });

  it("accepts a data envelope and retries until every check passes", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    let probes = 0;
    const client = makeClient({
      agents: async () => ({ data: [{ id: READY_AGENT }] }),
      plugins: async () => ({ data: [{ id: "foundry.guard", state: { status: "active" } }] }),
      models: async () => {
        probes += 1;
        return { data: probes >= 3 ? [READY_MODEL] : [] };
      },
    });
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(container.waitReady(client)).resolves.toBeUndefined();
    expect(probes).toBe(3);
    await container.close();
  });

  it("retries through request errors until the server answers", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    let attempts = 0;
    const client = makeClient({
      models: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("connection refused");
        return [READY_MODEL];
      },
    });
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(container.waitReady(client)).resolves.toBeUndefined();
    expect(attempts).toBe(3);
    await container.close();
  });

  it("reports malformed agent and model payloads as RUNTIME_BOOT_FAILED", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const agentsContainer = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );
    const agentsClient = makeClient({
      agents: (async () => ({ data: null })) as unknown as ReadinessClient["agent"]["list"],
    });

    await expect(agentsContainer.waitReady(agentsClient)).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("readiness request failed:"),
    });

    const modelsClock = { value: 0 };
    const modelsContainer = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(modelsClock) }),
    );
    const modelsClient = makeClient({
      models: (async () => ({ data: null })) as unknown as ReadinessClient["model"]["list"],
    });

    await expect(modelsContainer.waitReady(modelsClient)).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("readiness request failed:"),
    });
  });

  it("reports a guard plugin without state as RUNTIME_BOOT_FAILED", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );
    const client = makeClient({
      plugins: (async () =>
        [{ id: "foundry.guard" }]) as unknown as ReadinessClient["plugin"]["list"],
    });

    await expect(container.waitReady(client)).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("readiness request failed:"),
    });
  });

  it("keeps the last real failure when later requests time out", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    let probes = 0;
    const client = makeClient({
      models: () => {
        probes += 1;
        if (probes === 1) return Promise.resolve([]);
        return new Promise<never>(() => undefined);
      },
    });
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(container.waitReady(client)).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringMatching(/model openai\/gpt-4o-mini.*readiness request timed out/),
    });
  });

  it("times out when a readiness request never resolves and tears down", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );
    const client = makeClient({
      models: () => new Promise<never>(() => undefined),
    });

    await expect(container.waitReady(client)).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("timed out"),
    });
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
  });

  it("fails with RUNTIME_BOOT_FAILED and tears down when the guard is not active", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const resolved = makeResolved();
    const client = makeClient({
      plugins: async () => [{ id: "foundry.guard", state: { status: "failed" } }],
    });
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(container.waitReady(client)).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
    });
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(existsSync(container.ipcDir)).toBe(false);
  });

  it("fails when a configured agent is missing", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest({ reviewer: {} }),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(
      container.waitReady(makeClient({ agents: async () => [{ id: READY_AGENT }] })),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });

  it("fails when a configured model is missing", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(
      container.waitReady(makeClient({ models: async () => [] })),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });

  it("fails when no guard plugin is listed", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(
      container.waitReady(makeClient({ plugins: async () => [] })),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });

  it("never treats an id-less active plugin as guard readiness", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(
      container.waitReady(
        makeClient({ plugins: async () => [{ state: { status: "active" } }] }),
      ),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });

  it("never treats a non-guard active plugin as guard readiness", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const plugins: ReadinessPlugin[] = [
      { id: "unrelated", state: { status: "active" } },
      { id: "foundry.guard", state: { status: "failed" } },
    ];
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(
      container.waitReady(makeClient({ plugins: async () => plugins })),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });

  it("rejects a lookalike safeguard id", async () => {
    const runner = new RecordingRunner();
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness(clock) }),
    );

    await expect(
      container.waitReady(
        makeClient({ plugins: async () => [{ id: "safeguard", state: { status: "active" } }] }),
      ),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });

  it("uses a 100 ms interval and 10 s timeout by default", () => {
    expect(READINESS_INTERVAL_MS).toBe(100);
    expect(READINESS_TIMEOUT_MS).toBe(10_000);
  });
});

describe("createExecutor", () => {
  it("single-flights concurrent starts over one container set", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved();
    const executor = createExecutor(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run),
    );

    const [first, second] = await Promise.all([executor.start(), executor.start()]);

    expect(first.baseURL).toBe(second.baseURL);
    expect(first.baseURL).toBe("http://unix");
    expect(first.socketPath).toBe(second.socketPath);
    expect(first.controlSocketPath).toBe(second.controlSocketPath);
    expect(first.serverPassword).toBe(resolved.serverPassword);
    expect(first.controlToken).toBe(resolved.controlToken);
    expect(first.networkName).toBe(resolved.networkName);
    expect(first.headers.Authorization).toBe(
      `Basic ${Buffer.from(`opencode:${resolved.serverPassword}`).toString("base64")}`,
    );
    expect(runner.count((args) => isImageInspect(args))).toBe(1);
    expect(runner.count((args) => args[0] === "run")).toBe(2);
    expect(runner.count((args) => args[0] === "port")).toBe(0);

    const third = await executor.start();
    expect(third.baseURL).toBe(first.baseURL);
    expect(runner.count((args) => isImageInspect(args))).toBe(1);

    await executor.close();
    await executor.close();
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
  });

  it("single-flights a failed start and allows a retry", async () => {
    let inspections = 0;
    const runner = new RecordingRunner((args) => {
      if (args[0] === "inspect") {
        inspections += 1;
        return inspections === 1 ? ok({ stdout: "false\n" }) : undefined;
      }
      return undefined;
    });
    const executor = createExecutor(makeResolved(), makeManifest(), "{}", options(runner.run));

    const [first, second] = await Promise.allSettled([executor.start(), executor.start()]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    expect(runner.count((args) => isImageInspect(args))).toBe(1);

    const retried = await executor.start();
    expect(retried.baseURL).toBe("http://unix");
    expect(runner.count((args) => isImageInspect(args))).toBe(2);

    await executor.close();
  });

  it("allows a fresh start after waitReady fails", async () => {
    const runner = new RecordingRunner();
    const executor = createExecutor(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { readiness: fastReadiness({ value: 0 }) }),
    );

    const first = await executor.start();
    await expect(
      first.waitReady(makeClient({ models: async () => [] })),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });

    const second = await executor.start();
    expect(second.baseURL).toBe("http://unix");
    expect(runner.count((args) => isImageInspect(args))).toBe(2);

    await executor.close();
  });

  it("closes a container set that is still starting", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let imageStarted = false;
    const runner = new RecordingRunner(async (args) => {
      if (isImageInspect(args)) {
        imageStarted = true;
        await gate;
      }
      return undefined;
    });
    const executor = createExecutor(makeResolved(), makeManifest(), "{}", options(runner.run));

    const startPromise = executor.start();
    await vi.waitFor(() => expect(imageStarted).toBe(true));
    const closePromise = executor.close();
    release();

    const [started] = await Promise.all([startPromise, closePromise]);
    expect(started.baseURL).toBe("http://unix");
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
    expect(existsSync(started.ipcDir)).toBe(false);

    await executor.close();
  });

  it("returns a waitReady bound to /workspace", async () => {
    const runner = new RecordingRunner();
    const executor = createExecutor(makeResolved(), makeManifest(), "{}", options(runner.run));
    const started = await executor.start();
    const seen: string[] = [];
    const client = makeClient({
      agents: async (input) => {
        seen.push(input.location.directory);
        return [{ id: READY_AGENT }];
      },
    });

    await started.waitReady(client);
    expect(seen).toEqual(["/workspace"]);
    await executor.close();
  });

  it("rejects start after close", async () => {
    const runner = new RecordingRunner();
    const executor = createExecutor(makeResolved(), makeManifest(), "{}", options(runner.run));
    await executor.close();

    await expect(executor.start()).rejects.toBeInstanceOf(FoundryError);
  });

  it("propagates boot failures without leaking resources", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "inspect" ? ok({ stdout: "false\n" }) : undefined,
    );
    const executor = createExecutor(makeResolved(), makeManifest(), "{}", options(runner.run));

    await expect(executor.start()).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
    expect(runner.count((args) => args[0] === "rm")).toBe(2);
    expect(runner.count((args) => args[0] === "network")).toBe(2);
    await executor.close();
  });
});

function execOutput(overrides: Partial<ExecOutput> = {}): ExecOutput {
  return {
    command: "node",
    args: ["-v"],
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "v24\n",
    stderr: "",
    truncated: { stdout: false, stderr: false },
    durationMs: 3,
    ...overrides,
  };
}

function makeDockerScript(body: string): string {
  const directory = makeWorkspace();
  const file = path.join(directory, "fake-docker");
  writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return file;
}

describe("buildExecArgs", () => {
  it("builds the exact docker exec argv without a shell", () => {
    const resolved = makeResolved();
    const input = {
      command: "node",
      args: ["-e", 'process.stdout.write("ok")'],
      cwd: "/workspace/packages/core",
    };

    expect(buildExecArgs(resolved, input)).toEqual([
      "exec",
      "-w",
      "/workspace/packages/core",
      resolved.containerName,
      "node",
      "-e",
      'process.stdout.write("ok")',
    ]);
  });

  it("keeps an empty argument list free of placeholders", () => {
    const resolved = makeResolved();

    expect(
      buildExecArgs(resolved, {
        command: "true",
        args: [],
        cwd: "/workspace",
      }),
    ).toEqual(["exec", "-w", "/workspace", resolved.containerName, "true"]);
  });

  it("wraps a tracked command with a PID file for group cleanup", () => {
    const resolved = makeResolved();
    const input = {
      command: "node",
      args: ["-e", 'process.stdout.write("ok")'],
      cwd: "/workspace",
    };

    expect(buildExecArgs(resolved, input, "abc123")).toEqual([
      "exec",
      "-w",
      "/workspace",
      resolved.containerName,
      "sh",
      "-c",
      "printf '%s' \"$$\" > \"$1.tmp\"; mv \"$1.tmp\" \"$1\"; shift; exec \"$@\"",
      "sh",
      "/run/foundry/state/command-abc123.pid",
      "node",
      "-e",
      'process.stdout.write("ok")',
    ]);
  });
});

describe("isolated exec seam", () => {
  it("passes the container cwd to the injected exec and returns its output", async () => {
    const seen: ExecInput[] = [];
    const output = execOutput();
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run, {
        exec: async (input) => {
          seen.push(input);
          return output;
        },
      }),
    );
    const input: ExecInput = {
      command: "node",
      args: ["-v"],
      cwd: "/workspace/packages/core",
      timeoutMs: 1234,
    };

    await expect(container.exec(input)).resolves.toEqual(output);
    expect(seen).toEqual([input]);
    await container.close();
  });

  it("forwards exec over one lazily started container set", async () => {
    const seen: ExecInput[] = [];
    const output = execOutput({ stdout: "mapped" });
    const runner = new RecordingRunner();
    const executor = createExecutor(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, {
        exec: async (input) => {
          seen.push(input);
          return output;
        },
      }),
    );

    const result = await executor.exec({
      command: "node",
      args: ["-v"],
      cwd: "/workspace",
      timeoutMs: 1234,
    });

    expect(result).toEqual(output);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.cwd).toBe("/workspace");
    expect(runner.count((args) => isImageInspect(args))).toBe(1);
    await executor.close();
  });

  it("rejects exec after close with RUNTIME_BOOT_FAILED", async () => {
    const executor = createExecutor(
      makeResolved(),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );
    await executor.close();

    await expect(
      executor.exec({
        command: "node",
        args: [],
        cwd: "/workspace",
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });
});

describe("default isolated exec", () => {
  it("times out with a fatal timed-out output", async () => {
    const command = makeDockerScript("setInterval(() => {}, 1000);");
    const container = await startContainerSet(
      makeResolved({ command }),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );
    const started = Date.now();

    const result = await container.exec({
      command: "sleep",
      args: [],
      cwd: "/workspace",
      timeoutMs: 50,
    });

    expect(result).toMatchObject({
      command: "sleep",
      args: [],
      exitCode: null,
      signal: null,
      timedOut: true,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    await container.close();
  });

  it("aborts with AbortError", async () => {
    const command = makeDockerScript("setInterval(() => {}, 1000);");
    const container = await startContainerSet(
      makeResolved({ command }),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );
    const controller = new AbortController();

    const pending = container.exec({
      command: "sleep",
      args: [],
      cwd: "/workspace",
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await container.close();
  });

  it("runs the process-group cleanup after a timeout", async () => {
    const directory = makeWorkspace();
    const log = path.join(directory, "docker-command.log");
    const command = path.join(directory, "fake-docker");
    writeFileSync(
      command,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$*" in *KILL*) exit 0 ;; esac\nsleep 10\n`,
      { mode: 0o755 },
    );
    const container = await startContainerSet(
      makeResolved({ command }),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );

    const result = await container.exec({
      command: "sleep",
      args: [],
      cwd: "/workspace",
      timeoutMs: 50,
    });

    expect(result.timedOut).toBe(true);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls.some((line) => line.includes("command-"))).toBe(true);
    expect(calls.some((line) => line.includes("kill -KILL"))).toBe(true);
    await container.close();
  });

  it("maps a spawn failure to COMMAND_FAILED", async () => {
    const command = path.join(makeWorkspace(), "missing-docker");
    const container = await startContainerSet(
      makeResolved({ command }),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );

    await expect(
      container.exec({
        command: "node",
        args: [],
        cwd: "/workspace",
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    await container.close();
  });

  it.each([125, 126, 127])("maps docker exit %i to COMMAND_FAILED", async (code) => {
    const command = makeDockerScript(
      `process.stderr.write("docker launch failed"); process.exit(${code});`,
    );
    const container = await startContainerSet(
      makeResolved({ command }),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );

    await expect(
      container.exec({
        command: "node",
        args: [],
        cwd: "/workspace",
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("docker launch failed"),
    });
    await container.close();
  });

  it("returns a completed non-zero result without treating it as a launch failure", async () => {
    const command = makeDockerScript(
      'process.stdout.write("boom"); process.exit(2);',
    );
    const container = await startContainerSet(
      makeResolved({ command }),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );

    const result = await container.exec({
      command: "node",
      args: [],
      cwd: "/workspace",
      timeoutMs: 1000,
    });

    expect(result).toMatchObject({
      exitCode: 2,
      signal: null,
      timedOut: false,
      stdout: "boom",
    });
    await container.close();
  });

  it("caps stdout at 1 MiB and drains the rest", async () => {
    const command = makeDockerScript(
      `process.stdout.write("x".repeat(${GATE_OUTPUT_LIMIT_BYTES + 4096}));`,
    );
    const container = await startContainerSet(
      makeResolved({ command }),
      makeManifest(),
      "{}",
      options(new RecordingRunner().run),
    );

    const result = await container.exec({
      command: "flood",
      args: [],
      cwd: "/workspace",
      timeoutMs: 10_000,
    });

    expect(Buffer.byteLength(result.stdout)).toBe(GATE_OUTPUT_LIMIT_BYTES);
    expect(result.truncated.stdout).toBe(true);
    expect(result.exitCode).toBe(0);
    await container.close();
  });
});

describe("executor step events", () => {
  it("emits started and completed events for a successful boot and readiness", async () => {
    const runner = new RecordingRunner();
    const events: ExecutorEvent[] = [];
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, { onEvent: (event) => events.push(event) }),
    );

    await container.waitReady(makeClient());
    await container.close();

    expect(
      events.map((event) => ["step" in event ? event.step : undefined, event.type]),
    ).toEqual([
      ["image", "executor.step.started"],
      ["image", "executor.step.completed"],
      ["network", "executor.step.started"],
      ["network", "executor.step.completed"],
      ["proxy", "executor.step.started"],
      ["proxy", "executor.step.completed"],
      ["agent", "executor.step.started"],
      ["agent", "executor.step.completed"],
      ["readiness", "executor.step.started"],
      ["readiness", "executor.step.completed"],
      [undefined, "executor.version"],
    ]);
    expect(
      events
        .filter(
          (event) =>
            event.type === "executor.step.completed" || event.type === "executor.step.failed",
        )
        .every((event) => event.durationMs >= 0),
    ).toBe(true);
  });

  it("emits a failed image step and preserves the boot failure", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "image"
        ? { stdout: "", stderr: "image missing", code: 1 }
        : undefined,
    );
    const events: ExecutorEvent[] = [];

    await expect(
      startContainerSet(
        makeResolved(),
        makeManifest(),
        "{}",
        options(runner.run, { onEvent: (event) => events.push(event) }),
      ),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });

    const failed = events.find((event) => event.type === "executor.step.failed");
    expect(failed?.step).toBe("image");
    if (failed?.type !== "executor.step.failed") throw new Error("expected a failed step");
    expect(failed.error).toBeInstanceOf(FoundryError);
    expect(failed.error.code).toBe("RUNTIME_BOOT_FAILED");
    expect(failed.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("emits a failed readiness step", async () => {
    const runner = new RecordingRunner();
    const events: ExecutorEvent[] = [];
    const clock = { value: 0 };
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, {
        onEvent: (event) => events.push(event),
        readiness: fastReadiness(clock),
      }),
    );

    await expect(
      container.waitReady(makeClient({ agents: async () => [] })),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });

    const failed = events.find(
      (event) => event.type === "executor.step.failed" && event.step === "readiness",
    );
    if (failed?.type !== "executor.step.failed") throw new Error("expected a failed readiness step");
    expect(failed.error.code).toBe("RUNTIME_BOOT_FAILED");
    expect(failed.durationMs).toBeGreaterThanOrEqual(0);
  });
});

const VERSION_INSPECT_FORMAT = ["image", "inspect", "--format", "{{json .RepoDigests}}"];

function repoDigests(body: string): (args: readonly string[]) => ContainerRunResult | undefined {
  return (args) => (args.includes("{{json .RepoDigests}}") ? ok({ stdout: body }) : undefined);
}

describe("executor.version events", () => {
  async function startWith(
    respond: (args: readonly string[]) => ContainerRunResult | undefined = () => undefined,
    resolved: ResolvedIsolatedConfig = makeResolved(),
    onEvent: (event: ExecutorEvent) => void = () => undefined,
  ) {
    const runner = new RecordingRunner(respond);
    const container = await startContainerSet(
      resolved,
      makeManifest(),
      "{}",
      options(runner.run, { onEvent, controlProbe: async () => ({ opencodeVersion: "2.5.0" }) }),
    );
    return { runner, container };
  }

  it("emits one executor.version event after readiness with the image digest", async () => {
    const events: ExecutorEvent[] = [];
    const { runner, container } = await startWith(
      repoDigests('["foundry/isolated@sha256:abc"]'),
      makeResolved(),
      (event) => events.push(event),
    );

    await container.waitReady(makeClient());
    await container.close();

    const version = events.filter((event) => event.type === "executor.version");
    expect(version).toHaveLength(1);
    expect(version[0]).toEqual({
      type: "executor.version",
      executorID: "abc123",
      image: "foundry/isolated:dev",
      imageDigest: "foundry/isolated@sha256:abc",
      opencodeVersion: "2.5.0",
    });
    expect(events.at(-1)?.type).toBe("executor.version");
    expect(events.map((event) => event.type).indexOf("executor.version")).toBe(
      events.map((event) => event.type).lastIndexOf("executor.step.completed") + 1,
    );
    expect(runner.count(isImageInspect)).toBe(1);
    expect(runner.count((args) => args[0] === "pull")).toBe(0);
  });

  it("reports unpinned when the image has no digest", async () => {
    const events: ExecutorEvent[] = [];
    const resolved = makeResolved({ image: "foundry/isolated:dev" });
    const { runner, container } = await startWith(repoDigests("null"), resolved, (event) =>
      events.push(event),
    );

    await container.waitReady(makeClient());
    await container.close();

    expect(events.find((event) => event.type === "executor.version")).toMatchObject({
      imageDigest: "unpinned: foundry/isolated:dev",
    });
    expect(runner.count(isImageInspect)).toBe(1);
    expect(runner.count((args) => args[0] === "pull")).toBe(0);
  });

  it.each([["null"], ["[]"]])(
    "treats an exit-zero %s digest query as a present image with one inspect",
    async (body) => {
      const events: ExecutorEvent[] = [];
      const { runner, container } = await startWith(repoDigests(body), makeResolved(), (event) =>
        events.push(event),
      );

      await expect(container.waitReady(makeClient())).resolves.toBeUndefined();
      await container.close();

      expect(runner.count(isImageInspect)).toBe(1);
      expect(
        runner.count((args) => args.includes("--format") && args.includes("{{json .RepoDigests}}")),
      ).toBe(1);
      expect(runner.count((args) => args[0] === "pull")).toBe(0);
      expect(events.find((event) => event.type === "executor.version")).toMatchObject({
        image: "foundry/isolated:dev",
        imageDigest: "unpinned: foundry/isolated:dev",
      });
    },
  );

  it.each([["[]"], ['""'], ["not json"]])(
    "reports unpinned for a %s digest list",
    async (body) => {
      const events: ExecutorEvent[] = [];
      const { container } = await startWith(repoDigests(body), makeResolved(), (event) =>
        events.push(event),
      );

      await container.waitReady(makeClient());
      await container.close();

      expect(events.find((event) => event.type === "executor.version")?.imageDigest).toBe(
        "unpinned: foundry/isolated:dev",
      );
    },
  );

  it("reports the digest gathered by the single image inspect call", async () => {
    const { runner, container } = await startWith(repoDigests('["foundry/isolated@sha256:abc"]'));

    await container.close();

    expect(runner.count((args) => args.includes("{{json .RepoDigests}}"))).toBe(1);
    expect(runner.count(isImageInspect)).toBe(1);
  });

  it("reports unknown when the control health probe has no version", async () => {
    const events: ExecutorEvent[] = [];
    const runner = new RecordingRunner(repoDigests("[]"));
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, {
        onEvent: (event) => events.push(event),
        controlProbe: async () => ({}),
      }),
    );

    await container.waitReady(makeClient());
    await container.close();

    const version = events.find((event) => event.type === "executor.version");
    expect(version).toMatchObject({ opencodeVersion: "unknown" });
    if (version?.type !== "executor.version") throw new Error("expected an executor.version event");
    expect(version.imageDigest).not.toBe("");
    expect(version.image).toBe("foundry/isolated:dev");
  });

  it("emits no executor.version event when readiness fails", async () => {
    const events: ExecutorEvent[] = [];
    const runner = new RecordingRunner(repoDigests("[]"));
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run, {
        onEvent: (event) => events.push(event),
        readiness: fastReadiness({ value: 0 }),
      }),
    );

    await expect(
      container.waitReady(makeClient({ agents: async () => [] })),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });

    expect(events.some((event) => event.type === "executor.version")).toBe(false);
  });

  it("reports the digest from one post-pull image inspect", async () => {
    const events: ExecutorEvent[] = [];
    let inspections = 0;
    const runner = new RecordingRunner((args) => {
      if (isImageInspect(args)) {
        inspections += 1;
        return inspections === 1
          ? ok({ code: 1 })
          : repoDigests('["foundry/isolated@sha256:pulled"]')(args);
      }
      if (args[0] === "pull") return ok({ stdout: "pulled\n" });
      return undefined;
    });
    const container = await startContainerSet(
      makeResolved({ defaultImage: true }),
      makeManifest(),
      "{}",
      options(runner.run, { onEvent: (event) => events.push(event) }),
    );

    await container.waitReady(makeClient());
    await container.close();

    expect(events.find((event) => event.type === "executor.version")?.imageDigest).toBe(
      "foundry/isolated@sha256:pulled",
    );
    expect(runner.count(isImageInspect)).toBe(2);
    expect(runner.count((args) => args[0] === "pull")).toBe(1);
  });

  it("reports unpinned with one post-pull inspect when no digest is available", async () => {
    const events: ExecutorEvent[] = [];
    let inspections = 0;
    const runner = new RecordingRunner((args) => {
      if (isImageInspect(args)) {
        inspections += 1;
        return inspections === 1 ? ok({ code: 1 }) : repoDigests("[]")(args);
      }
      if (args[0] === "pull") return ok({ stdout: "pulled\n" });
      return undefined;
    });
    const container = await startContainerSet(
      makeResolved({ defaultImage: true }),
      makeManifest(),
      "{}",
      options(runner.run, { onEvent: (event) => events.push(event) }),
    );

    await container.waitReady(makeClient());
    await container.close();

    expect(events.find((event) => event.type === "executor.version")?.imageDigest).toBe(
      "unpinned: foundry/isolated:dev",
    );
    expect(runner.count(isImageInspect)).toBe(2);
    expect(runner.count((args) => args[0] === "pull")).toBe(1);
  });

  it("does nothing without an onEvent sink", async () => {
    const runner = new RecordingRunner(repoDigests("[]"));
    const container = await startContainerSet(
      makeResolved(),
      makeManifest(),
      "{}",
      options(runner.run),
    );

    await expect(container.waitReady(makeClient())).resolves.toBeUndefined();
    await container.close();
  });
});

describe("credential source startup", () => {
  it("fails MODEL_UNAVAILABLE before starting containers when a source rejects", async () => {
    const runner = new RecordingRunner();
    const resolved = makeResolved({
      credentials: {
        openai: {
          getToken: async () => {
            throw new Error("token endpoint down");
          },
        },
      },
    });

    await expect(
      startContainerSet(resolved, makeManifest(), "{}", options(runner.run)),
    ).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
    expect(
      runner.calls.filter((call) => call.args[0] === "run" || call.args[0] === "image"),
    ).toHaveLength(0);
  });
});

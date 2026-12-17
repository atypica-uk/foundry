import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { performServerHandshake } from "../../../isolated/src/handshake";
import { createFoundry } from "../../../src/runtime/foundry";
import { defineAgent } from "../../../src/descriptors/agent";
import type { FoundryConfig } from "../../../src/config/config";
import { runWorkflow } from "../../../src/orchestration/run";
import { defineWorkflow } from "../../../src/orchestration/workflow";
import type { CapabilitySet } from "../../../src/runtime/capabilities";
import { DEFAULT_GATE_TIMEOUT_MS } from "../../../src/runtime/command";
import { FoundryError } from "../../../src/runtime/errors";
import { definePlugin } from "../../../src/plugins/definePlugin";
import type { ExecutorEvent, FoundryPlugin, SinkEvent } from "../../../src/plugins/contract";
import type {
  BrokerSession,
  BrokerSessionRegistry,
} from "../../../src/runtime/isolated/broker";
import type {
  BrokerRuntime,
  BrokerRuntimeOptions,
} from "../../../src/runtime/isolated/brokerRuntime";
import type { FoundryEvent, RunInput, RunUsage } from "../../../src/runtime/events";
import { usageToJson } from "../../../src/runtime/usage";
import {
  waitForReadiness,
  type ContainerSetOptions,
} from "../../../src/runtime/isolated/container";
import type { ResolvedIsolatedConfig } from "../../../src/runtime/isolated/config";
import type {
  ControlClient,
  ControlClientOptions,
} from "../../../src/runtime/isolated/controlClient";
import type {
  ExecInput,
  ExecOutput,
  Executor,
  ReadinessClient,
} from "../../../src/runtime/isolated/executor";
import { createUnixFetch, type UnixFetchOptions } from "../../../src/runtime/isolated/fetch";
import { buildManifest, type AgentManifest } from "../../../src/runtime/isolated/manifest";
import type { RepoCapture, RepoState } from "../../../src/runtime/repoState";
import type { Host } from "../../../src/runtime/runtime";

const makeMock = vi.hoisted(() => vi.fn());

vi.mock("@opencode/client", () => ({ OpenCode: { make: makeMock } }));

const policy = {
  tiers: {
    fast: { providerID: "openai", modelID: "gpt-4o" },
    balanced: { providerID: "openai", modelID: "gpt-4o" },
    powerful: { providerID: "openai", modelID: "gpt-4o" },
  },
  defaultTier: "balanced" as const,
};

const agents = [defineAgent({ id: "architect", description: "d", system: "s" })];

interface ClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
}

interface FakeClientOptions {
  failAgentListTimes?: number;
  onAgentList?: () => void;
  timeline?: string[];
  events?: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>;
  onPrompt?: () => void;
  instructions?: boolean;
}

function createFakeClient(options: FakeClientOptions = {}) {
  let agentListCalls = 0;
  const calls = {
    create: [] as Array<{ location: { directory: string } }>,
    modelList: [] as Array<{ location: { directory: string } }>,
    prompts: [] as string[],
    removed: [] as string[],
    subscribed: 0,
    instructions: [] as Array<{
      op: "put" | "remove";
      key: string;
      value?: unknown;
    }>,
  };

  const client = {
    session: {
      create: async (input: { location: { directory: string } }) => {
        calls.create.push(input);
        return { id: `ses_${calls.create.length}` };
      },
      prompt: async (input: { sessionID: string; text: string }) => {
        calls.prompts.push(input.text);
        options.timeline?.push("prompt");
        options.onPrompt?.();
      },
      switchAgent: async (_input: { sessionID: string; agent: string }) => {},
      switchModel: async (_input: {
        sessionID: string;
        model: { providerID: string; id: string };
      }) => {},
      wait: async (_input: { sessionID: string }) => {},
      remove: async (input: { sessionID: string }) => {
        calls.removed.push(input.sessionID);
      },
    },
    agent: {
      list: async (_input: { location: { directory: string } }) => {
        agentListCalls += 1;
        options.onAgentList?.();
        if (
          options.failAgentListTimes !== undefined &&
          agentListCalls <= options.failAgentListTimes
        ) {
          throw new Error("not ready");
        }
        return { data: [{ id: "architect" }] };
      },
    },
    plugin: {
      list: async (_input: { location: { directory: string } }) => ({
        data: [{ id: "foundry.guard", state: { status: "active" as const } }],
      }),
    },
    model: {
      list: async (input: { location: { directory: string } }) => {
        calls.modelList.push(input);
        return { data: [{ providerID: "openai", modelID: "gpt-4o" }] };
      },
    },
    ...(options.instructions === false
      ? {}
      : {
          experimental: {
            session: {
              instructions: {
                entry: {
                  put: async (input: { sessionID: string; key: string; value: unknown }) => {
                    calls.instructions.push({
                      op: "put",
                      key: input.key,
                      value: input.value,
                    });
                  },
                  remove: async (input: { sessionID: string; key: string }) => {
                    calls.instructions.push({ op: "remove", key: input.key });
                  },
                },
              },
            },
          },
        }),
    event: {
      subscribe: (_input?: { signal?: AbortSignal }) => {
        const index = calls.subscribed;
        calls.subscribed += 1;
        const script = options.events?.[index] ??
          options.events?.at(-1) ?? [{ type: "session.execution.succeeded", data: {} }];
        return {
          async *[Symbol.asyncIterator]() {
            for (const event of script) yield event;
          },
        };
      },
    },
  };

  return { client, calls };
}

interface FakeExecutorOptions {
  gate?: Promise<void>;
  waitReady?: (client: ReadinessClient) => Promise<void>;
  socketPath?: string;
  serverPassword?: string;
  controlToken?: string;
  controlSocketPath?: string;
  startError?: unknown;
  exec?: (input: ExecInput) => ExecOutput | Promise<ExecOutput>;
}

function createFakeExecutor(options: FakeExecutorOptions = {}) {
  const calls = { start: 0, close: 0, waitReady: 0, exec: 0 };
  const execInputs: ExecInput[] = [];
  const base = {
    baseURL: "http://unix",
    headers: { Authorization: "Basic abc" },
    serverPassword: options.serverPassword ?? "server-password",
    controlToken: options.controlToken ?? "control-token",
    ipcDir: "/tmp/foundry-ipc",
    socketPath: options.socketPath ?? "/tmp/foundry-ipc/server.sock",
    controlSocketPath: options.controlSocketPath ?? "/tmp/foundry-ipc/control.sock",
    networkName: "foundry-test",
  };
  let closed = false;

  const executor: Executor = {
    async start() {
      if (closed) {
        throw new FoundryError({
          code: "RUNTIME_BOOT_FAILED",
          message: "Isolated executor is closed",
        });
      }
      if (options.startError !== undefined) throw options.startError;
      calls.start += 1;
      if (options.gate) await options.gate;
      return {
        ...base,
        waitReady: async (client: ReadinessClient) => {
          calls.waitReady += 1;
          if (options.waitReady) {
            await options.waitReady(client);
            return;
          }
          await client.agent.list({ location: { directory: "/workspace" } });
        },
      };
    },
    async exec(input) {
      if (closed) {
        throw new FoundryError({
          code: "RUNTIME_BOOT_FAILED",
          message: "Isolated executor is closed",
        });
      }
      calls.exec += 1;
      execInputs.push(input);
      if (options.exec) return await options.exec(input);
      return {
        command: input.command,
        args: [...input.args],
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `exec:${input.cwd}`,
        stderr: "",
        truncated: { stdout: false, stderr: false },
        durationMs: 1,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      calls.close += 1;
    },
  };

  return { executor, calls, execInputs };
}

async function collect(iterable: AsyncIterable<FoundryEvent>): Promise<FoundryEvent[]> {
  const events: FoundryEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function terminalError(events: FoundryEvent[]): FoundryError {
  const terminal = events.at(-1);
  if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
  return terminal.error;
}

function terminalUsage(events: FoundryEvent[]): RunUsage | undefined {
  const terminal = events.at(-1);
  return terminal?.type === "run.failed" ? terminal.usage : undefined;
}

let options: ClientOptions[] = [];
let root: string;
let workspace: string;

function serve(client: unknown, onMake?: (input: ClientOptions) => void): void {
  makeMock.mockImplementation((input: ClientOptions) => {
    options.push(input);
    onMake?.(input);
    return client;
  });
}

interface FakeControlOptions {
  timeline?: string[];
  onSet?: (
    sessionID: string,
    capabilities: CapabilitySet,
    signal: AbortSignal | undefined,
    call: number,
  ) => void | Promise<void>;
  onClear?: (
    sessionID: string,
    signal: AbortSignal | undefined,
    call: number,
  ) => void | Promise<void>;
  onCapture?: (
    directory: string,
    capture: RepoCapture[] | "all",
    signal: AbortSignal | undefined,
    call: number,
  ) => RepoState | Promise<RepoState>;
}

const capturedState: RepoState = {
  head: "a".repeat(40),
  dirty: true,
  status: " M src/file.ts\n",
  changedFiles: ["src/file.ts"],
  diff: "diff --git a/src/file.ts b/src/file.ts\n",
};

function createFakeControl(options: FakeControlOptions = {}) {
  const sets: Array<{ sessionID: string; capabilities: CapabilitySet }> = [];
  const setSignals: Array<AbortSignal | undefined> = [];
  const clears: string[] = [];
  const clearSignals: Array<AbortSignal | undefined> = [];
  const captures: Array<{
    directory: string;
    capture: RepoCapture[] | "all";
    signal: AbortSignal | undefined;
  }> = [];
  const client: ControlClient = {
    health: async () => ({}),
    async setCapabilities(sessionID, capabilities, signal) {
      sets.push({ sessionID, capabilities });
      setSignals.push(signal);
      options.timeline?.push("set");
      await options.onSet?.(sessionID, capabilities, signal, sets.length);
    },
    async clearCapabilities(sessionID, signal) {
      clears.push(sessionID);
      clearSignals.push(signal);
      options.timeline?.push("clear");
      await options.onClear?.(sessionID, signal, clears.length);
    },
    async captureRepoState(directory, capture, signal) {
      captures.push({ directory, capture, signal });
      options.timeline?.push("capture");
      if (options.onCapture) {
        return await options.onCapture(directory, capture, signal, captures.length);
      }
      return capturedState;
    },
  };
  return { client, sets, setSignals, clears, clearSignals, captures };
}

interface BootInternals {
  __unixFetch?: typeof createUnixFetch;
  __createControlClient?: (options: ControlClientOptions) => ControlClient;
  __createBrokerRuntime?: (options: BrokerRuntimeOptions) => BrokerRuntime;
  __reapOrphans?: (resolved: ResolvedIsolatedConfig) => void | Promise<void>;
}

type ExecutorSource =
  | Executor
  | ((
      resolved: ResolvedIsolatedConfig,
      manifest: AgentManifest,
      configContent: string,
      options?: ContainerSetOptions,
    ) => Executor);

async function makeFoundry(
  source: ExecutorSource,
  overrides: Partial<FoundryConfig> = {},
  internals: BootInternals = {},
) {
  const factory = typeof source === "function" ? source : () => source;
  return createFoundry(
    {
      modelPolicy: policy,
      agents,
      runtime: {
        mode: "isolated",
        workspace,
        proxy: { credentials: { openai: "sk-test" } },
        broker: { mode: "host" },
      },
      ...overrides,
    },
    { __createExecutor: factory, __reapOrphans: async () => {}, ...internals },
  );
}

interface HandshakeServer {
  socketPath: string;
  connections: () => number;
  close: () => Promise<void>;
}

async function startHandshakeServer(
  password: string,
  handler: http.RequestListener,
): Promise<HandshakeServer> {
  const socketPath = path.join(root, `server-${Date.now()}-${Math.random()}.sock`);
  const httpServer = http.createServer(handler);
  let connections = 0;
  const sockets: net.Socket[] = [];
  const netServer = net.createServer((socket) => {
    connections += 1;
    sockets.push(socket);
    void performServerHandshake(socket, password).then((ok) => {
      if (!ok) {
        socket.destroy();
        return;
      }
      httpServer.emit("connection", socket);
      socket.resume();
    });
  });
  await new Promise<void>((resolve, reject) => {
    netServer.once("error", reject);
    netServer.listen(socketPath, () => {
      netServer.removeListener("error", reject);
      resolve();
    });
  });
  return {
    socketPath,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        netServer.close(() => httpServer.close(() => resolve()));
      }),
  };
}

beforeEach(() => {
  makeMock.mockReset();
  options = [];
  root = mkdtempSync(path.join(realpathSync("/tmp"), "foundry-wiring-"));
  workspace = path.join(root, "workspace");
  mkdirSync(workspace);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("createFoundry (isolated)", () => {
  it("starts one executor, builds an authenticated Unix client and waits for readiness", async () => {
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(foundry.stream("architect", { prompt: "design", directory: workspace }));

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(calls.start).toBe(1);
    expect(calls.waitReady).toBe(1);
    expect(options).toHaveLength(1);
    expect(options[0]?.baseUrl).toBe("http://unix");
    expect(options[0]?.headers).toEqual({ Authorization: "Basic abc" });
    expect(options[0]?.fetch).toBeTypeOf("function");
    expect(options[0]?.fetch).not.toBe(globalThis.fetch);
  });

  it("wraps up a run at the soft budget and returns the final answer", async () => {
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    const { client, calls } = createFakeClient({
      events: [
        [
          { type: "session.usage.updated", data: { cost: 0, tokens } },
          { type: "session.usage.updated", data: { cost: 0.9, tokens } },
        ],
        [
          { type: "session.text.delta", data: { delta: "final" } },
          { type: "session.execution.succeeded", data: {} },
        ],
      ],
    });
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "design",
        directory: workspace,
        budget: { maxCost: 1, wrapUp: { at: 0.85 } },
      }),
    );

    expect(calls.prompts).toHaveLength(2);
    expect(calls.prompts[1]).toContain("approaching the run budget");
    expect(events).toContainEqual({
      type: "run.wrapUp",
      runID: expect.any(String),
      dimension: "maxCost",
    });
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.output).toBe("final");
    expect(terminal.result.status).toBe("completed");
    expect(terminal.result.usage?.wrapUp).toBe(true);
  });

  it("fails if the wrap-up turn exceeds the hard budget", async () => {
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    const { client, calls } = createFakeClient({
      events: [
        [
          { type: "session.usage.updated", data: { cost: 0, tokens } },
          { type: "session.usage.updated", data: { cost: 0.9, tokens } },
        ],
        [{ type: "session.usage.updated", data: { cost: 1, tokens } }],
      ],
    });
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "design",
        directory: workspace,
        budget: { maxCost: 1, wrapUp: { at: 0.85, prompt: "finish" } },
      }),
    );

    expect(calls.prompts).toEqual(["design", "finish"]);
    expect(events).toContainEqual({
      type: "run.wrapUp",
      runID: expect.any(String),
      dimension: "maxCost",
    });
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.failed");
    if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
    expect(terminal.error.code).toBe("BUDGET_EXCEEDED");
    expect(terminal.usage?.wrapUp).toBe(true);
  });

  it("returns a validated run output value", async () => {
    const { client } = createFakeClient({
      events: [
        [
          { type: "session.text.delta", data: { delta: '{"answer":"ok"}' } },
          { type: "session.execution.succeeded", data: {} },
        ],
      ],
    });
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const result = await foundry.run("architect", {
      prompt: "answer",
      directory: workspace,
      output: { schema: z.object({ answer: z.string() }) },
    });

    expect(result.status).toBe("completed");
    expect(result.value).toEqual({ answer: "ok" });
    expect(result.usage?.repairs).toBeUndefined();
  });

  it("repairs invalid structured output in the same session", async () => {
    const { client, calls } = createFakeClient({
      events: [
        [
          { type: "session.text.delta", data: { delta: '{"answer":1}' } },
          { type: "session.execution.succeeded", data: {} },
        ],
        [
          { type: "session.text.delta", data: { delta: '{"answer":"fixed"}' } },
          { type: "session.execution.succeeded", data: {} },
        ],
      ],
    });
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "answer",
        directory: workspace,
        output: { schema: z.object({ answer: z.string() }) },
      }),
    );

    expect(calls.prompts).toHaveLength(2);
    expect(calls.prompts[1]).toContain("failed schema validation");
    expect(events).toContainEqual({
      type: "run.repair",
      runID: expect.any(String),
      attempt: 1,
      maxRepairs: 1,
      message: expect.stringContaining("schema validation"),
    });
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.value).toEqual({ answer: "fixed" });
    expect(terminal.result.usage?.repairs).toBe(1);
  });

  it("fails with ARTIFACT_VALIDATION_FAILED when repairs are exhausted", async () => {
    const invalid = [
      { type: "session.text.delta", data: { delta: "still not json" } },
      { type: "session.execution.succeeded", data: {} },
    ];
    const { client, calls } = createFakeClient({ events: [invalid, invalid] });
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "answer",
        directory: workspace,
        output: { schema: z.object({ answer: z.string() }) },
      }),
    );

    expect(calls.prompts).toHaveLength(2);
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.failed");
    if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
    expect(terminal.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(terminal.usage?.repairs).toBe(1);
  });

  it("fails BUDGET_EXCEEDED when the repair turn exhausts the budget", async () => {
    const { client, calls } = createFakeClient({
      events: [
        [
          { type: "session.step.started", data: {} },
          { type: "session.text.delta", data: { delta: "not json" } },
          { type: "session.execution.succeeded", data: {} },
        ],
        [{ type: "session.step.started", data: {} }],
      ],
    });
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "answer",
        directory: workspace,
        budget: { maxTurns: 2 },
        output: { schema: z.object({ answer: z.string() }) },
      }),
    );

    expect(calls.prompts).toHaveLength(2);
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.failed");
    if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
    expect(terminal.error.code).toBe("BUDGET_EXCEEDED");
    expect(terminal.usage?.repairs).toBe(1);
  });

  it("applies per-run system instructions through the instruction entry API", async () => {
    const { client, calls } = createFakeClient();
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "design",
        directory: workspace,
        system: { append: "Stage-specific instructions." },
      }),
    );

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(calls.prompts).toEqual(["design"]);
    expect(calls.instructions).toHaveLength(2);
    expect(calls.instructions[0]).toMatchObject({
      op: "put",
      value: "Stage-specific instructions.",
    });
    expect(calls.instructions[1]).toMatchObject({
      op: "remove",
      key: calls.instructions[0]!.key,
    });
  });

  it("falls back to a system prefix when the host has no instruction API", async () => {
    const { client, calls } = createFakeClient({ instructions: false });
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "design",
        directory: workspace,
        system: { append: "Stage-specific instructions." },
      }),
    );

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(calls.prompts[0]).toContain("<system_append>");
    expect(calls.prompts[0]).toContain("Stage-specific instructions.");
    expect(calls.prompts[0]).toContain("design");
    expect(calls.instructions).toEqual([]);
  });

  it("exposes the instance ID after the isolated executor starts", async () => {
    const { client } = createFakeClient();
    serve(client);
    let resolvedID: string | undefined;
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry((resolved) => {
      resolvedID = resolved.instanceID;
      return executor;
    });

    expect(foundry.instanceID).toBeUndefined();
    await collect(foundry.stream("architect", { prompt: "design", directory: workspace }));
    expect(resolvedID).toBeTypeOf("string");
    expect(foundry.instanceID).toBe(resolvedID);
  });

  it("registers the active broker session and clears it after the run", async () => {
    let sessions: BrokerSessionRegistry | undefined;
    let duringPrompt: BrokerSession | undefined;
    const { client } = createFakeClient({
      onPrompt: () => {
        duringPrompt = sessions?.resolve("ses_1");
      },
    });
    serve(client);
    const { executor } = createFakeExecutor();
    const tool = {
      name: "lookup",
      description: "Look something up.",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    };
    const agent = defineAgent({
      id: "architect",
      description: "d",
      system: "s",
      tools: ["read", "lookup"],
    });
    const plugin: FoundryPlugin = {
      id: "atypica.wiring-broker",
      apiVersion: 1,
      brokeredTools: [tool],
    };
    const foundry = await makeFoundry(
      (_resolved, _manifest, _config, options) => {
        sessions = options?.brokerSessions;
        return executor;
      },
      { agents: [agent], plugins: [plugin] },
    );

    const events = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(duringPrompt).toMatchObject({
      runID: expect.any(String),
      agentID: "architect",
      tools: ["lookup"],
    });
    expect(sessions?.resolve("ses_1")).toBeUndefined();
  });

  it("aggregates broker sidecar egress bytes into terminal run usage", async () => {
    let runtimeOptions: BrokerRuntimeOptions | undefined;
    let sessions: BrokerSessionRegistry | undefined;
    const modulePath = path.join(root, "sidecar-handler.mjs");
    writeFileSync(modulePath, `export async function run() { return { content: "ok" }; }\n`);
    const { client } = createFakeClient({
      onPrompt: () => {
        const session = sessions?.resolve("ses_1");
        if (session !== undefined) runtimeOptions?.onEgressBytes?.(session.runID, 42);
      },
    });
    serve(client);
    const { executor } = createFakeExecutor();
    const fakeRuntime: BrokerRuntime = {
      start: async () => {},
      attachAgentFrontend: async () => {
        throw new Error("not used");
      },
      invokeSidecarTool: async () => {
        throw new Error("not used");
      },
      close: async () => {},
    };
    const agent = defineAgent({
      id: "architect",
      description: "d",
      system: "s",
      tools: ["lookup"],
    });
    const plugin: FoundryPlugin = {
      id: "atypica.wiring-sidecar-usage",
      apiVersion: 1,
      brokeredTools: [
        {
          name: "lookup",
          description: "Look up.",
          input: { type: "object" },
          sidecar: { module: modulePath, export: "run" },
        },
      ],
    };
    const foundry = await makeFoundry(
      (_resolved, _manifest, _config, options) => {
        sessions = options?.brokerSessions;
        return executor;
      },
      {
        agents: [agent],
        plugins: [plugin],
        runtime: {
          mode: "isolated",
          workspace,
          proxy: { credentials: { openai: "sk-test" } },
          broker: { mode: "sidecar" },
        },
      },
      {
        __createBrokerRuntime: (options) => {
          runtimeOptions = options;
          return fakeRuntime;
        },
      },
    );

    const events = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.usage?.brokerEgressBytes).toBe(42);
    expect(usageToJson(terminal.result.usage!)).toMatchObject({
      brokerEgressBytes: 42,
    });
    await foundry.close();
  });

  it("reaps orphans before starting the executor", async () => {
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor();
    let releaseReap!: () => void;
    const reapGate = new Promise<void>((resolve) => {
      releaseReap = resolve;
    });
    let reapStarted!: () => void;
    const startedReap = new Promise<void>((resolve) => {
      reapStarted = resolve;
    });
    const reap = vi.fn(async (_resolved: ResolvedIsolatedConfig) => {
      reapStarted();
      await reapGate;
    });
    const foundry = await makeFoundry(executor, {}, { __reapOrphans: reap });

    const running = collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );
    await startedReap;
    expect(calls.start).toBe(0);
    releaseReap();
    const events = await running;

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(reap).toHaveBeenCalledTimes(1);
    expect(reap.mock.calls[0]![0].command).toBeDefined();
    expect(calls.start).toBe(1);
  });

  it("continues startup when orphan reaping fails", async () => {
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor();
    const reap = vi.fn(async (_resolved: ResolvedIsolatedConfig) => {
      throw new Error("reaper failed");
    });
    const foundry = await makeFoundry(executor, {}, { __reapOrphans: reap });

    const events = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(reap).toHaveBeenCalledTimes(1);
    expect(calls.start).toBe(1);
  });

  it("passes the executor socket path and password to the fetch", async () => {
    const secret = "distinct-fetch-secret-9f3a";
    const server = await startHandshakeServer(secret, (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "architect" }] }));
    });
    const base = createFakeClient();
    let probe: typeof fetch | undefined;
    const client = {
      ...base.client,
      agent: {
        list: async () => {
          const response = await probe!("http://unix/agent");
          return response.json();
        },
      },
    };
    serve(client, (input) => {
      probe = input.fetch;
    });
    const captured: UnixFetchOptions[] = [];
    const unixFetch: typeof createUnixFetch = (input) => {
      captured.push(input);
      return createUnixFetch(input);
    };
    const { executor, calls } = createFakeExecutor({
      socketPath: server.socketPath,
      serverPassword: secret,
    });
    const foundry = await makeFoundry(executor, {}, { __unixFetch: unixFetch });

    const events = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(captured).toEqual([
      { socketPath: server.socketPath, password: secret },
    ]);
    expect(server.connections()).toBe(1);
    expect(calls.close).toBe(0);
    await foundry.close();
    await server.close();
  });

  it("fails boot when the server rejects the executor password", async () => {
    const server = await startHandshakeServer("other-password", (_request, response) => {
      response.end("unexpected");
    });
    const base = createFakeClient();
    let probe: typeof fetch | undefined;
    const client = {
      ...base.client,
      agent: {
        list: async () => {
          const response = await probe!("http://unix/agent");
          return response.json();
        },
      },
    };
    serve(client, (input) => {
      probe = input.fetch;
    });
    const unixFetch: typeof createUnixFetch = (input) => createUnixFetch(input);
    const { executor, calls } = createFakeExecutor({
      socketPath: server.socketPath,
      waitReady: async (readiness) => {
        try {
          await readiness.agent.list({ location: { directory: "/workspace" } });
        } catch (error) {
          throw new FoundryError({
            code: "RUNTIME_BOOT_FAILED",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
    const foundry = await makeFoundry(executor, {}, { __unixFetch: unixFetch });

    const events = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );

    expect(terminalError(events).code).toBe("RUNTIME_BOOT_FAILED");
    expect(calls.close).toBe(1);
    await server.close();
  });

  it("maps client creation failures to RUNTIME_BOOT_FAILED and tears down", async () => {
    makeMock.mockImplementation(() => {
      throw new Error("client exploded");
    });
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    expect(terminalError(events).code).toBe("RUNTIME_BOOT_FAILED");
    expect(terminalError(events).message).toContain("Failed to start OpenCode runtime");
    expect(calls.close).toBe(1);
  });

  it("maps a real readiness timeout to RUNTIME_BOOT_FAILED", async () => {
    const base = createFakeClient();
    const client = {
      ...base.client,
      agent: {
        list: async () => {
          throw new Error("not up");
        },
      },
    };
    serve(client);
    const manifest = buildManifest(policy, agents);
    const { executor, calls } = createFakeExecutor({
      waitReady: (readiness) => waitForReadiness(readiness, manifest, { timeoutMs: 40, intervalMs: 5 }),
    });
    const foundry = await makeFoundry(executor);

    const events = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );

    expect(terminalError(events).code).toBe("RUNTIME_BOOT_FAILED");
    expect(terminalError(events).message).toContain("did not become ready");
    expect(calls.close).toBe(1);
  });

  it("maps the run directory for sessions and model validation", async () => {
    const subdirectory = path.join(workspace, "packages", "core");
    mkdirSync(subdirectory, { recursive: true });
    const { client, calls } = createFakeClient();
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const result = await foundry.run("architect", { prompt: "x", directory: subdirectory });

    expect(result.status).toBe("completed");
    expect(calls.create).toEqual([{ location: { directory: "/workspace/packages/core" } }]);
    expect(calls.modelList).toEqual([{ location: { directory: "/workspace/packages/core" } }]);
  });

  it("retries readiness and proceeds once the client is ready", async () => {
    const { client } = createFakeClient({ failAgentListTimes: 1 });
    serve(client);
    const { executor, calls } = createFakeExecutor({
      waitReady: async (readiness) => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            await readiness.agent.list({ location: { directory: "/workspace" } });
            return;
          } catch (error) {
            if (attempt >= 1) throw error;
          }
        }
      },
    });
    const foundry = await makeFoundry(executor);

    const events = await collect(foundry.stream("architect", { prompt: "design", directory: workspace }));

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(calls.start).toBe(1);
    expect(options).toHaveLength(1);
  });

  it("fails before run.started when readiness times out and starts a fresh executor", async () => {
    const { client, calls: clientCalls } = createFakeClient();
    serve(client);
    const created: Array<ReturnType<typeof createFakeExecutor>> = [];
    const factory = () => {
      const fake =
        created.length === 0
          ? createFakeExecutor({
              waitReady: async () => {
                throw new FoundryError({
                  code: "RUNTIME_BOOT_FAILED",
                  message: "Isolated agent did not become ready",
                });
              },
            })
          : createFakeExecutor();
      created.push(fake);
      return fake.executor;
    };
    const foundry = await makeFoundry(factory);

    const first = await collect(
      foundry.stream("architect", { prompt: "design", directory: workspace }),
    );

    expect(first.map((event) => event.type)).toEqual(["run.failed"]);
    expect(terminalError(first).code).toBe("RUNTIME_BOOT_FAILED");
    expect(clientCalls.create).toHaveLength(0);
    expect(clientCalls.prompts).toHaveLength(0);
    expect(clientCalls.subscribed).toBe(0);
    expect(options).toHaveLength(1);
    expect(created).toHaveLength(1);
    expect(created[0]!.calls.start).toBe(1);
    expect(created[0]!.calls.close).toBe(1);

    const second = await collect(
      foundry.stream("architect", { prompt: "retry", directory: workspace }),
    );

    expect(second.at(-1)?.type).toBe("run.completed");
    expect(created).toHaveLength(2);
    expect(created[0]!.executor).not.toBe(created[1]!.executor);
    expect(created[1]!.calls.start).toBe(1);
    expect(created[1]!.calls.close).toBe(0);
    expect(options).toHaveLength(2);
  });

  it("shares one start across concurrent runs", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor({ gate });
    const foundry = await makeFoundry(executor);

    const first = collect(foundry.stream("architect", { prompt: "one", directory: workspace }));
    const second = collect(foundry.stream("architect", { prompt: "two", directory: workspace }));
    release();
    const [eventsA, eventsB] = await Promise.all([first, second]);

    expect(eventsA.at(-1)?.type).toBe("run.completed");
    expect(eventsB.at(-1)?.type).toBe("run.completed");
    expect(calls.start).toBe(1);
    expect(calls.waitReady).toBe(1);
    expect(options).toHaveLength(1);
  });

  it("tears down the executor on close even though the adapted host is a no-op", async () => {
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    await foundry.run("architect", { prompt: "design", directory: workspace });
    await foundry.close();
    await foundry.close();

    expect(calls.close).toBe(1);
  });

  it("does not create an executor when no run started", async () => {
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    await foundry.close();

    expect(calls.start).toBe(0);
    expect(calls.close).toBe(0);
  });

  it("awaits an in-flight boot before closing", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor({ gate });
    const foundry = await makeFoundry(executor);

    const run = collect(foundry.stream("architect", { prompt: "x", directory: workspace }));
    await new Promise((resolve) => setTimeout(resolve, 5));

    let settled = false;
    const closing = foundry.close().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);

    release();
    await closing;
    const events = await run;

    expect(events.at(-1)?.type).toBe("run.failed");
    expect(calls.close).toBe(1);
  });

  it("allows an empty attachment list", async () => {
    const { client } = createFakeClient();
    serve(client);
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const result = await foundry.run("architect", {
      prompt: "x",
      directory: workspace,
      files: [],
    });

    expect(result.status).toBe("completed");
  });

  it.each<[string, RunInput]>([
    ["a directory outside the workspace", { prompt: "x", directory: "/tmp" }],
    ["host attachments", { prompt: "x", files: [{ uri: "file:///a.md" }] }],
    ["a caller-supplied session", { prompt: "x", sessionID: "ses_host" }],
    ["an invalid capture selection", { prompt: "x", capture: ["nope"] as never }],
  ])("rejects %s before starting the executor", async (_label, input) => {
    const { client, calls: clientCalls } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const events = await collect(foundry.stream("architect", input));

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    expect(terminalError(events).code).toBe("INVALID_DESCRIPTOR");
    expect(terminalUsage(events)).toBeDefined();
    expect(calls.start).toBe(0);
    expect(options).toHaveLength(0);
    expect(clientCalls.create).toHaveLength(0);
  });
});

describe("createFoundry capabilities (isolated)", () => {
  async function makeCapabilityFoundry(
    control: ReturnType<typeof createFakeControl>,
    clientOptions: FakeClientOptions = {},
    overrides: Partial<FoundryConfig> = {},
  ) {
    const { client, calls } = createFakeClient(clientOptions);
    serve(client);
    const { executor, calls: executorCalls } = createFakeExecutor();
    const foundry = await makeFoundry(executor, overrides, {
      __createControlClient: () => control.client,
    });
    return { foundry, clientCalls: calls, executorCalls };
  }

  it("maps roots, sets before the prompt and clears after success", async () => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const runDirectory = path.join(workspace, "packages", "core");
    mkdirSync(runDirectory, { recursive: true });
    const { foundry } = await makeCapabilityFoundry(control, { timeline });

    const result = await foundry.run("architect", {
      prompt: "read",
      directory: runDirectory,
      capabilities: {
        tools: ["read"],
        paths: [path.join(runDirectory, "src")],
        allowShell: false,
      },
    });

    expect(result.status).toBe("completed");
    expect(control.sets).toEqual([
      {
        sessionID: "ses_1",
        capabilities: {
          tools: ["read"],
          paths: ["/workspace/packages/core/src"],
          allowShell: false,
        },
      },
    ]);
    expect(control.clears).toEqual(["ses_1"]);
    expect(control.setSignals).toEqual([undefined]);
    expect(control.clearSignals).toEqual([undefined]);
    expect(timeline).toEqual(["set", "prompt", "clear"]);
  });

  it("ignores a clear failure without changing the terminal event", async () => {
    const timeline: string[] = [];
    const control = createFakeControl({
      timeline,
      onClear: () => {
        throw new Error("control clear failed");
      },
    });
    const { foundry } = await makeCapabilityFoundry(control, { timeline });

    const result = await foundry.run("architect", {
      prompt: "read",
      directory: workspace,
      capabilities: { tools: ["read"] },
    });

    expect(result.status).toBe("completed");
    expect(control.clears).toEqual(["ses_1"]);
    expect(timeline).toEqual(["set", "prompt", "clear"]);
  });

  it("clears after a failed attempt", async () => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const { foundry } = await makeCapabilityFoundry(
      control,
      {
        timeline,
        events: [
          [
            {
              type: "session.execution.failed",
              data: { sessionID: "ses_1", error: { message: "boom" } },
            },
          ],
        ],
      },
      { retry: { attempts: 1 } },
    );

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        directory: workspace,
        capabilities: { tools: ["read"] },
      }),
    );

    expect(events.at(-1)?.type).toBe("run.failed");
    expect(control.clears).toEqual(["ses_1"]);
    expect(timeline).toEqual(["set", "prompt", "clear"]);
  });

  it("treats an abort during set as an aborted run without clearing", async () => {
    const controller = new AbortController();
    const control = createFakeControl({
      onSet: () => {
        controller.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
    });
    const { foundry, clientCalls } = await makeCapabilityFoundry(control);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        directory: workspace,
        signal: controller.signal,
        capabilities: { tools: ["read"] },
      }),
    );

    const terminal = events.at(-1);
    expect(events.map((event) => event.type)).toEqual(["run.started", "run.completed"]);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.status).toBe("aborted");
    expect(clientCalls.prompts).toEqual([]);
    expect(control.setSignals).toEqual([controller.signal]);
    expect(control.clears).toEqual([]);
    expect(control.clearSignals).toEqual([]);
  });

  it("clears capabilities when a run aborts", async () => {
    const controller = new AbortController();
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const { foundry } = await makeCapabilityFoundry(control, {
      timeline,
      events: [[]],
      onPrompt: () => controller.abort(),
    });

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        directory: workspace,
        signal: controller.signal,
        capabilities: { tools: ["read"] },
        capture: "all",
      }),
    );

    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.status).toBe("aborted");
    expect(terminal.result.repo).toBeUndefined();
    expect(control.setSignals).toEqual([controller.signal]);
    expect(control.clearSignals).toEqual([undefined]);
    expect(control.captures).toEqual([]);
    expect(timeline).toEqual(["set", "prompt", "clear"]);
  });

  it("sets capabilities again on each retry with a fresh session", async () => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const { foundry } = await makeCapabilityFoundry(
      control,
      {
        timeline,
        events: [
          [
            {
              type: "session.execution.failed",
              data: {
                sessionID: "ses_1",
                error: { type: "provider.timeout", message: "fetch failed" },
              },
            },
          ],
          [{ type: "session.execution.succeeded", data: {} }],
        ],
      },
      { retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 } },
    );

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        directory: workspace,
        capabilities: { tools: ["read"] },
      }),
    );

    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.sessionID).toBe("ses_2");
    expect(events.filter((event) => event.type === "run.started")).toHaveLength(1);
    expect(control.sets.map((entry) => entry.sessionID)).toEqual(["ses_1", "ses_2"]);
    expect(control.clears).toEqual(["ses_1", "ses_2"]);
    expect(timeline).toEqual(["set", "prompt", "clear", "set", "prompt", "clear"]);
  });

  it("fails before run.started when the first set fails", async () => {
    const control = createFakeControl({
      onSet: (_sessionID, _capabilities, _signal, call) => {
        if (call === 1) throw new Error("control unavailable");
      },
    });
    const { foundry } = await makeCapabilityFoundry(control);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        directory: workspace,
        capabilities: { tools: ["read"] },
      }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    const error = terminalError(events);
    expect(error.code).toBe("RUN_FAILED");
    expect(error.kind).toBe("environment");
    expect(terminalUsage(events)).toBeDefined();
    expect(control.clears).toEqual([]);
    expect(control.clearSignals).toEqual([]);
  });

  it("fails after run.started when a retry set fails", async () => {
    const control = createFakeControl({
      onSet: (_sessionID, _capabilities, _signal, call) => {
        if (call === 2) throw new Error("control unavailable");
      },
    });
    const { foundry } = await makeCapabilityFoundry(
      control,
      {
        events: [
          [
            {
              type: "session.execution.failed",
              data: {
                sessionID: "ses_1",
                error: { type: "provider.timeout", message: "fetch failed" },
              },
            },
          ],
        ],
      },
      { retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 } },
    );

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        directory: workspace,
        capabilities: { tools: ["read"] },
      }),
    );

    expect(events.map((event) => event.type)).toEqual([
      "run.started",
      "run.retrying",
      "run.failed",
    ]);
    const error = terminalError(events);
    expect(error.code).toBe("RUN_FAILED");
    expect(error.kind).toBe("environment");
    expect(control.sets.map((entry) => entry.sessionID)).toEqual(["ses_1", "ses_2"]);
    expect(control.clears).toEqual(["ses_1"]);
    expect(control.clearSignals).toEqual([undefined]);
  });

  it.each<[string, CapabilitySet | undefined]>([
    ["no capability set", undefined],
    ["an empty capability set", {}],
  ])("makes no control calls with %s", async (_label, capabilities) => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const { foundry } = await makeCapabilityFoundry(control, { timeline });

    const result = await foundry.run("architect", {
      prompt: "x",
      directory: workspace,
      capabilities,
    });

    expect(result.status).toBe("completed");
    expect(control.sets).toEqual([]);
    expect(control.clears).toEqual([]);
    expect(timeline).toEqual(["prompt"]);
  });

  it.each<[string, CapabilitySet]>([
    ["tools: []", { tools: [] }],
    ["paths: []", { paths: [] }],
  ])("PUTs %s instead of deleting", async (_label, capabilities) => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const { foundry } = await makeCapabilityFoundry(control, { timeline });

    const result = await foundry.run("architect", {
      prompt: "x",
      directory: workspace,
      capabilities,
    });

    expect(result.status).toBe("completed");
    expect(control.sets).toEqual([{ sessionID: "ses_1", capabilities }]);
    expect(control.clears).toEqual(["ses_1"]);
    expect(timeline).toEqual(["set", "prompt", "clear"]);
  });

  it("applies capabilities from a workflow step", async () => {
    const control = createFakeControl();
    const { foundry } = await makeCapabilityFoundry(control);
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "plan",
          agent: "architect",
          produces: { name: "plan" },
          prompt: () => "plan",
          capabilities: { tools: ["read"], allowShell: false },
        },
      ],
    });

    const result = await runWorkflow(foundry, workflow, {
      prompt: "go",
      directory: workspace,
    });

    expect(result.status).toBe("completed");
    expect(control.sets).toEqual([
      { sessionID: "ses_1", capabilities: { tools: ["read"], allowShell: false } },
    ]);
  });

  it("rejects a capability root outside the run directory before starting", async () => {
    const control = createFakeControl();
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor, {}, {
      __createControlClient: () => control.client,
    });

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        directory: workspace,
        capabilities: { paths: [outside] },
      }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    expect(terminalError(events).code).toBe("INVALID_DESCRIPTOR");
    expect(calls.start).toBe(0);
    expect(control.sets).toEqual([]);
    expect(control.clears).toEqual([]);
  });
});

describe("createFoundry repo state (isolated)", () => {
  async function makeCaptureFoundry(
    control: ReturnType<typeof createFakeControl>,
    clientOptions: FakeClientOptions = {},
    overrides: Partial<FoundryConfig> = {},
  ) {
    const { client, calls } = createFakeClient(clientOptions);
    serve(client);
    const { executor, calls: executorCalls } = createFakeExecutor();
    const foundry = await makeFoundry(executor, overrides, {
      __createControlClient: () => control.client,
    });
    return { foundry, clientCalls: calls, executorCalls };
  }

  it("captures after a successful run with the container path and the run signal", async () => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const runDirectory = path.join(workspace, "packages", "core");
    mkdirSync(runDirectory, { recursive: true });
    const { foundry } = await makeCaptureFoundry(control, { timeline });
    const controller = new AbortController();

    const result = await foundry.run("architect", {
      prompt: "write",
      directory: runDirectory,
      capture: ["head", "diff"],
      signal: controller.signal,
    });

    expect(result.status).toBe("completed");
    expect(result.repo).toEqual(capturedState);
    expect(control.captures).toEqual([
      {
        directory: "/workspace/packages/core",
        capture: ["head", "diff"],
        signal: controller.signal,
      },
    ]);
    expect(timeline).toEqual(["prompt", "capture"]);
  });

  it("clears capabilities before capturing", async () => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const { foundry } = await makeCaptureFoundry(control, { timeline });

    const result = await foundry.run("architect", {
      prompt: "write",
      directory: workspace,
      capabilities: { tools: ["read"] },
      capture: ["head"],
    });

    expect(result.status).toBe("completed");
    expect(result.repo).toEqual(capturedState);
    expect(timeline).toEqual(["set", "prompt", "clear", "capture"]);
  });

  it('captures "all" without changing the terminal result', async () => {
    const control = createFakeControl();
    const { foundry } = await makeCaptureFoundry(control);

    const result = await foundry.run("architect", {
      prompt: "write",
      directory: workspace,
      capture: "all",
    });

    expect(result.status).toBe("completed");
    expect(result.output).toBe("");
    expect(result.repo).toEqual(capturedState);
    expect(control.captures.map((entry) => entry.capture)).toEqual(["all"]);
  });

  it("fails the run with REPO_STATE_FAILED and no repo when capture fails", async () => {
    const control = createFakeControl({
      onCapture: () => {
        throw new Error("capture exploded");
      },
    });
    const { foundry, clientCalls } = await makeCaptureFoundry(control);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "write",
        directory: workspace,
        capture: "all",
      }),
    );

    expect(events.some((event) => event.type === "run.completed")).toBe(false);
    const error = terminalError(events);
    expect(error.code).toBe("REPO_STATE_FAILED");
    expect(error.kind).toBe("environment");
    expect(error.retryable).toBe(false);
    expect(error.message).toBe("capture exploded");
    expect(terminalUsage(events)).toBeDefined();
    expect(control.captures).toHaveLength(1);
    expect(clientCalls.removed).toEqual(["ses_1"]);
  });

  it("maps a capture timeout to REPO_STATE_FAILED", async () => {
    const control = createFakeControl({
      onCapture: () => {
        throw new Error("Control request timed out after 20000ms");
      },
    });
    const { foundry } = await makeCaptureFoundry(control);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "write",
        directory: workspace,
        capture: ["diff"],
      }),
    );

    const error = terminalError(events);
    expect(error.code).toBe("REPO_STATE_FAILED");
    expect(error.message).toContain("timed out");
  });

  it("reports an aborted run without a repo when the signal aborts during capture", async () => {
    const controller = new AbortController();
    const control = createFakeControl({
      onCapture: () => {
        controller.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
    });
    const { foundry } = await makeCaptureFoundry(control);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "write",
        directory: workspace,
        signal: controller.signal,
        capture: "all",
      }),
    );

    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.status).toBe("aborted");
    expect(terminal.result.repo).toBeUndefined();
    expect(control.captures).toHaveLength(1);
  });

  it("captures only the successful attempt of a retry", async () => {
    const control = createFakeControl();
    const { foundry } = await makeCaptureFoundry(
      control,
      {
        events: [
          [
            {
              type: "session.execution.failed",
              data: {
                sessionID: "ses_1",
                error: { type: "provider.timeout", message: "fetch failed" },
              },
            },
          ],
          [{ type: "session.execution.succeeded", data: {} }],
        ],
      },
      { retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 } },
    );

    const result = await foundry.run("architect", {
      prompt: "write",
      directory: workspace,
      capture: ["head"],
    });

    expect(result.status).toBe("completed");
    expect(result.sessionID).toBe("ses_2");
    expect(result.repo).toEqual(capturedState);
    expect(control.captures).toHaveLength(1);
    expect(control.captures[0]?.capture).toEqual(["head"]);
  });

  it("does not capture a failed attempt", async () => {
    const control = createFakeControl();
    const { foundry } = await makeCaptureFoundry(
      control,
      {
        events: [
          [
            {
              type: "session.execution.failed",
              data: {
                sessionID: "ses_1",
                error: { type: "provider.timeout", message: "fetch failed" },
              },
            },
          ],
        ],
      },
      { retry: { attempts: 1 } },
    );

    const events = await collect(
      foundry.stream("architect", {
        prompt: "write",
        directory: workspace,
        capture: "all",
      }),
    );

    expect(events.at(-1)?.type).toBe("run.failed");
    expect(terminalError(events).code).not.toBe("REPO_STATE_FAILED");
    expect(control.captures).toEqual([]);
  });

  it("makes no control calls when capture is not requested", async () => {
    const timeline: string[] = [];
    const control = createFakeControl({ timeline });
    const { foundry } = await makeCaptureFoundry(control, { timeline });

    const result = await foundry.run("architect", {
      prompt: "write",
      directory: workspace,
    });

    expect(result.status).toBe("completed");
    expect(result.repo).toBeUndefined();
    expect(control.captures).toEqual([]);
    expect(timeline).toEqual(["prompt"]);
  });
});

describe("createFoundry command (isolated)", () => {
  function timedOut(input: ExecInput): ExecOutput {
    return {
      command: input.command,
      args: [...input.args],
      exitCode: null,
      signal: null,
      timedOut: true,
      stdout: "",
      stderr: "",
      truncated: { stdout: false, stderr: false },
      durationMs: 1,
    };
  }

  it("starts only the executor and runs in the mapped container cwd", async () => {
    const { executor, calls, execInputs } = createFakeExecutor();
    const foundry = await makeFoundry(executor);
    const subdirectory = path.join(workspace, "packages", "core");
    mkdirSync(subdirectory, { recursive: true });

    const result = await foundry.runCommand({
      command: "node",
      args: ["-e", 'process.stdout.write("ok")'],
      directory: workspace,
      cwd: "packages/core",
    });

    expect(result.cwd).toBe("packages/core");
    expect(result.command).toBe("node");
    expect(result.stdout).toBe("exec:/workspace/packages/core");
    expect(calls.start).toBe(1);
    expect(calls.waitReady).toBe(0);
    expect(calls.exec).toBe(1);
    expect(options).toHaveLength(0);
    expect(execInputs).toEqual([
      {
        command: "node",
        args: ["-e", 'process.stdout.write("ok")'],
        cwd: "/workspace/packages/core",
        timeoutMs: DEFAULT_GATE_TIMEOUT_MS,
      },
    ]);
    await foundry.close();
  });

  it("keeps the relative default cwd in the result", async () => {
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const result = await foundry.runCommand({ command: "true", directory: workspace });

    expect(result.cwd).toBe(".");
    await foundry.close();
  });

  it("maps a run directory to the matching container directory", async () => {
    const directory = path.join(workspace, "packages");
    mkdirSync(directory, { recursive: true });
    const { executor, execInputs } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    const result = await foundry.runCommand({ command: "true", directory });

    expect(result.cwd).toBe(".");
    expect(execInputs[0]?.cwd).toBe("/workspace/packages");
    await foundry.close();
  });

  it("never spawns the command on the host", async () => {
    const marker = path.join(workspace, "host-marker");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`;
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    await foundry.runCommand({
      command: process.execPath,
      args: ["-e", script],
      directory: workspace,
    });

    expect(existsSync(marker)).toBe(false);
    expect(calls.exec).toBe(1);
    await foundry.close();
  });

  it("reuses one executor for a command followed by an agent run", async () => {
    const { client } = createFakeClient();
    serve(client);
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    await foundry.runCommand({ command: "true", directory: workspace });
    const result = await foundry.run("architect", { prompt: "x", directory: workspace });

    expect(result.status).toBe("completed");
    expect(calls.start).toBe(1);
    expect(calls.exec).toBe(1);
    expect(calls.waitReady).toBe(1);
    expect(options).toHaveLength(1);
    await foundry.close();
  });

  it("keeps the executor on timeout and reuses it", async () => {
    const { executor, calls } = createFakeExecutor({
      exec: (input) =>
        input.command === "slow"
          ? timedOut(input)
          : {
              command: input.command,
              args: [...input.args],
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: "",
              truncated: { stdout: false, stderr: false },
              durationMs: 1,
            },
    });
    const foundry = await makeFoundry(executor);

    const first = await foundry.runCommand({ command: "slow", directory: workspace });

    expect(first.timedOut).toBe(true);
    expect(calls.start).toBe(1);
    expect(calls.close).toBe(0);

    const second = await foundry.runCommand({ command: "true", directory: workspace });

    expect(second.timedOut).toBe(false);
    expect(calls.start).toBe(1);
    expect(calls.close).toBe(0);
    await foundry.close();
    expect(calls.close).toBe(1);
  });

  it("keeps the executor when the command aborts mid-exec", async () => {
    const controller = new AbortController();
    let entered: () => void = () => undefined;
    const execEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { executor, calls } = createFakeExecutor({
      exec: (input) => {
        entered();
        const aborted = () => new DOMException("The command was aborted", "AbortError");
        if (input.signal?.aborted) return Promise.reject(aborted());
        return new Promise<ExecOutput>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(aborted()), { once: true });
        });
      },
    });
    const foundry = await makeFoundry(executor);

    const pending = foundry.runCommand({
      command: "sleep",
      directory: workspace,
      signal: controller.signal,
    });
    await execEntered;
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.start).toBe(1);
    expect(calls.close).toBe(0);
    await foundry.close();
    expect(calls.close).toBe(1);
  });

  it("does not boot the executor for a pre-aborted command", async () => {
    const controller = new AbortController();
    controller.abort();
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    await expect(
      foundry.runCommand({
        command: "true",
        directory: workspace,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.start).toBe(0);
    expect(calls.exec).toBe(0);
  });

  it("starts one executor for concurrent command calls", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { executor, calls } = createFakeExecutor({ gate });
    const foundry = await makeFoundry(executor);

    const first = foundry.runCommand({ command: "one", directory: workspace });
    const second = foundry.runCommand({ command: "two", directory: workspace });
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(a.exitCode).toBe(0);
    expect(b.exitCode).toBe(0);
    expect(calls.start).toBe(1);
    expect(calls.exec).toBe(2);
    await foundry.close();
  });

  it("retries after a synchronous executor construction failure", async () => {
    let attempts = 0;
    const factory = () => {
      attempts += 1;
      if (attempts === 1) throw new Error("constructor boom");
      return createFakeExecutor().executor;
    };
    const foundry = await makeFoundry(factory);

    await expect(
      foundry.runCommand({ command: "true", directory: workspace }),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("constructor boom"),
    });

    const result = await foundry.runCommand({ command: "true", directory: workspace });

    expect(result.exitCode).toBe(0);
    expect(attempts).toBe(2);
    await foundry.close();
  });

  it("does not disturb an in-progress boot when a command times out", async () => {
    let releaseBoot: () => void = () => undefined;
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });
    let entered: () => void = () => undefined;
    const waitReadyEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { executor, calls } = createFakeExecutor({
      exec: (input) => timedOut(input),
      waitReady: async () => {
        entered();
        await bootGate;
      },
    });
    const { client } = createFakeClient();
    serve(client);
    const foundry = await makeFoundry(executor);

    const firstRun = collect(
      foundry.stream("architect", { prompt: "x", directory: workspace }),
    );
    await waitReadyEntered;

    const command = await foundry.runCommand({ command: "slow", directory: workspace });

    expect(command.timedOut).toBe(true);
    expect(calls.start).toBe(1);
    expect(calls.close).toBe(0);

    releaseBoot();
    const events = await firstRun;

    expect(events.at(-1)?.type).toBe("run.completed");
    const result = await foundry.run("architect", { prompt: "again", directory: workspace });
    expect(result.status).toBe("completed");
    expect(calls.start).toBe(1);
    expect(calls.close).toBe(0);
    await foundry.close();
    expect(calls.close).toBe(1);
  });

  it("maps a closed executor at start to RUNTIME_BOOT_FAILED", async () => {
    const { executor } = createFakeExecutor();
    await executor.close();
    const foundry = await makeFoundry(executor);

    await expect(
      foundry.runCommand({ command: "true", directory: workspace }),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
  });

  it("maps a daemon start failure to RUNTIME_BOOT_FAILED", async () => {
    const { executor } = createFakeExecutor({
      startError: new Error("docker daemon is down"),
    });
    const foundry = await makeFoundry(executor);

    await expect(
      foundry.runCommand({ command: "true", directory: workspace }),
    ).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining("docker daemon is down"),
    });
  });

  it("rejects a command in client mode with INVALID_DESCRIPTOR", async () => {
    const foundry = await createFoundry({
      modelPolicy: policy,
      agents,
      runtime: { mode: "client", baseURL: "http://127.0.0.1:1" },
    });

    await expect(
      foundry.runCommand({ command: "true", directory: workspace }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
    await foundry.close();
  });

  it("rejects a directory outside the workspace before starting the executor", async () => {
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    await expect(
      foundry.runCommand({ command: "true", directory: root }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
    expect(calls.start).toBe(0);
  });

  it("rejects a symlinked cwd escape before starting the executor", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(workspace, "escape"), "dir");
    const { executor, calls } = createFakeExecutor();
    const foundry = await makeFoundry(executor);

    await expect(
      foundry.runCommand({ command: "true", directory: workspace, cwd: "escape" }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
    expect(calls.start).toBe(0);
  });
});

describe("createFoundry (embedded regression)", () => {
  it("keeps using an injected host and never builds an isolated client", async () => {
    let closed = 0;
    const host: Host = {
      sessions: {
        create: async () => ({ id: "ses_embedded" }),
        prompt: async () => {},
        switchAgent: async () => {},
        switchModel: async () => {},
        wait: async () => {},
      },
      models: {
        list: async () => [{ providerID: "openai", modelID: "gpt-4o" }],
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "session.execution.succeeded", data: {} };
          },
        }),
      },
      close: async () => {
        closed += 1;
      },
    };
    const foundry = await createFoundry({ modelPolicy: policy, agents }, { __host: host });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));
    await foundry.close();

    expect(events.at(-1)?.type).toBe("run.completed");
    expect(makeMock).not.toHaveBeenCalled();
    expect(closed).toBe(1);
  });
});

describe("plugin sink close (isolated)", () => {
  it("closes sinks when the isolated executor is torn down", async () => {
    const closed: string[] = [];
    const plugin = definePlugin({
      id: "atypica.close",
      apiVersion: 1,
      sinks: [
        {
          id: "s",
          onEvent: () => {},
          close: () => {
            closed.push("s");
          },
        },
      ],
    });
    const { executor } = createFakeExecutor();
    const foundry = await makeFoundry(executor, { plugins: [plugin] });

    await foundry.close();

    expect(closed).toEqual(["s"]);
  });
});

describe("executor event subscription", () => {
  function isolatedConfig(plugins: FoundryPlugin[] = []) {
    return {
      modelPolicy: policy,
      agents,
      plugins,
      runtime: {
        mode: "isolated" as const,
        workspace,
        proxy: { credentials: { openai: "sk-test" } },
      },
    };
  }

  function factory(executor: Executor, emitted: ExecutorEvent[]) {
    return (
      _resolved: ResolvedIsolatedConfig,
      _manifest: AgentManifest,
      _content: string,
      options?: { onEvent?: (event: ExecutorEvent) => void },
    ) => {
      for (const event of emitted) options?.onEvent?.(event);
      return executor;
    };
  }

  it("delivers boot events to public listeners and plugin sinks", async () => {
    const { executor } = createFakeExecutor();
    const sinkEvents: SinkEvent[] = [];
    const plugin = definePlugin({
      id: "atypica.exec",
      apiVersion: 1,
      sinks: [
        {
          id: "executor",
          scopes: ["executor"],
          onEvent: (event) => sinkEvents.push(event),
        },
      ],
    });
    const emitted: ExecutorEvent[] = [
      { type: "executor.step.started", executorID: "exec", step: "agent" },
      {
        type: "executor.step.completed",
        executorID: "exec",
        step: "agent",
        durationMs: 1,
      },
    ];
    const foundry = await createFoundry(isolatedConfig([plugin]), {
      __createExecutor: factory(executor, emitted),
      __reapOrphans: async () => {},
    });
    const seen: ExecutorEvent[] = [];
    foundry.subscribeExecutor((event) => seen.push(event));

    await foundry.runCommand({ command: "true", directory: workspace });

    expect(seen.some((event) => "step" in event && event.step === "reap")).toBe(true);
    expect(seen.some((event) => "step" in event && event.step === "agent")).toBe(true);
    expect(sinkEvents.some((event) => event.scope === "executor")).toBe(true);
    await foundry.close();
  });

  it("isolates a throwing listener and does not replay past events", async () => {
    const { executor } = createFakeExecutor();
    const emitted: ExecutorEvent[] = [
      { type: "executor.step.started", executorID: "exec", step: "agent" },
    ];
    const foundry = await createFoundry(isolatedConfig(), {
      __createExecutor: factory(executor, emitted),
      __reapOrphans: async () => {},
    });
    const seen: ExecutorEvent[] = [];
    foundry.subscribeExecutor(() => {
      throw new Error("listener boom");
    });
    foundry.subscribeExecutor((event) => seen.push(event));

    await foundry.runCommand({ command: "true", directory: workspace });

    expect(seen.length).toBeGreaterThan(0);
    const late: ExecutorEvent[] = [];
    foundry.subscribeExecutor((event) => late.push(event));
    await foundry.runCommand({ command: "true", directory: workspace });
    expect(late).toHaveLength(0);
    await foundry.close();
  });

  it("stops delivery after unsubscribe", async () => {
    const { executor } = createFakeExecutor();
    const emitted: ExecutorEvent[] = [
      { type: "executor.step.started", executorID: "exec", step: "agent" },
    ];
    const foundry = await createFoundry(isolatedConfig(), {
      __createExecutor: factory(executor, emitted),
      __reapOrphans: async () => {},
    });
    const seen: ExecutorEvent[] = [];
    const unsubscribe = foundry.subscribeExecutor((event) => seen.push(event));
    unsubscribe();

    await foundry.runCommand({ command: "true", directory: workspace });

    expect(seen).toHaveLength(0);
    await foundry.close();
  });

  it("delivers once and stops after close", async () => {
    let emit: ((event: ExecutorEvent) => void) | undefined;
    const { executor } = createFakeExecutor();
    const event: ExecutorEvent = {
      type: "executor.step.started",
      executorID: "exec",
      step: "agent",
    };
    const foundry = await createFoundry(isolatedConfig(), {
      __createExecutor: (_resolved, _manifest, _content, options) => {
        emit = options?.onEvent;
        return executor;
      },
      __reapOrphans: async () => {},
    });
    const seen: ExecutorEvent[] = [];
    foundry.subscribeExecutor((entry) => seen.push(entry));

    await foundry.runCommand({ command: "true", directory: workspace });
    emit?.(event);

    expect(
      seen.filter(
        (entry) => entry.type === "executor.step.started" && entry.step === "agent",
      ),
    ).toHaveLength(1);

    await foundry.close();
    const before = seen.length;
    emit?.(event);
    expect(seen).toHaveLength(before);
  });
});

describe("plugin provider routes and credential wiring", () => {
  it("activates a plugin route in isolated mode", async () => {
    const customPolicy = {
      tiers: {
        fast: { providerID: "acme", modelID: "m" },
        balanced: { providerID: "acme", modelID: "m" },
        powerful: { providerID: "acme", modelID: "m" },
      },
      defaultTier: "balanced" as const,
    };
    const plugin = definePlugin({
      id: "atypica.route",
      apiVersion: 1,
      providerRoutes: [
        {
          providerID: "acme",
          baseURL: "https://acme.test/v1",
          modelPaths: ["/v1/chat"],
          auth: { type: "bearer" },
          credential: "acme-key",
          models: [{ id: "m", contextWindow: 128_000, maxOutputTokens: 8_192 }],
        },
      ],
    });
    const { executor } = createFakeExecutor();
    let resolved: ResolvedIsolatedConfig | undefined;
    const foundry = await makeFoundry(
      executor,
      { modelPolicy: customPolicy, plugins: [plugin] },
      {
        __reapOrphans: async (value) => {
          resolved = value;
        },
      },
    );

    await foundry.runCommand({ command: "true", directory: workspace });

    expect(resolved?.routes.acme).toEqual({
      baseURL: "https://acme.test/v1",
      auth: { type: "bearer" },
      modelPaths: ["/v1/chat"],
      models: { m: { id: "m", contextWindow: 128_000, maxOutputTokens: 8_192 } },
    });
    expect(resolved?.credentials.acme).toBe("acme-key");
    await foundry.close();
  });

  it("preserves MODEL_UNAVAILABLE from an executor start", async () => {
    const { executor } = createFakeExecutor({
      startError: new FoundryError({
        code: "MODEL_UNAVAILABLE",
        kind: "model_unavailable",
        message: "credential source failed",
      }),
    });
    const foundry = await makeFoundry(executor);

    await expect(
      foundry.runCommand({ command: "true", directory: workspace }),
    ).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });

    await foundry.close();
  });
});

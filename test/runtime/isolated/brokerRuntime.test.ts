import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrokeredTool, CredentialSource } from "../../../src/plugins/contract";
import type { ResolvedIsolatedConfig } from "../../../src/runtime/isolated/config";
import {
  createBrokerRuntime,
  type BrokerRuntime,
  type BrokerRuntimeOptions,
} from "../../../src/runtime/isolated/brokerRuntime";
import { createBrokerSessionRegistry } from "../../../src/runtime/isolated/broker";
import type {
  ContainerRunner,
  ContainerRunResult,
} from "../../../src/runtime/isolated/containerRunner";
import { runBrokerSidecar } from "../../../isolated/src/broker/sidecar";
import { performMutualClientHandshake } from "../../../isolated/src/handshake";
import { performClientHandshake } from "../../../isolated/src/handshake";

const SHORT_TMP = realpathSync("/tmp");
const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const servers: HttpServer[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function ok(overrides: Partial<ContainerRunResult> = {}): ContainerRunResult {
  return { stdout: "", stderr: "", code: 0, ...overrides };
}

async function listen(server: HttpServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return address.port;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === flag) values.push(args[index + 1]!);
  }
  return values;
}

function mountMap(args: readonly string[]): Record<string, string> {
  const mounts: Record<string, string> = {};
  for (const value of valuesAfter(args, "--mount")) {
    const parts = value.split(",");
    const source = parts.find((part) => part.startsWith("source="))?.slice("source=".length);
    const destination = parts
      .find((part) => part.startsWith("destination="))
      ?.slice("destination=".length);
    if (source !== undefined && destination !== undefined) mounts[destination] = source;
  }
  return mounts;
}

class TestRuntime {
  root: string;
  workspace: string;
  ipcRoot: string;
  resolved: ResolvedIsolatedConfig;
  sessions: ReturnType<typeof createBrokerSessionRegistry>;
  tool: BrokeredTool;
  secondTool?: BrokeredTool;
  runner: ContainerRunner;
  calls: string[][] = [];
  snapshots: Array<{
    args: string[];
    mounts: Record<string, string>;
    manifest: string;
    token: string;
    modules: Record<string, string>;
    controlSocket: boolean;
    egressSocket: boolean;
  }> = [];
  sidecarErrors: unknown[] = [];
  sidecarTasks: Promise<void>[] = [];
  runtime: BrokerRuntime;
  private sidecarOptions: Parameters<typeof runBrokerSidecar>[0];
  private fakeSidecar?: (mounts: Record<string, string>, token: string) => Promise<void> | void;
  private token: string;

  constructor(options: {
    moduleCode?: string;
    moduleCode2?: string;
    tool?: Partial<BrokeredTool>;
    secondTool?: Partial<BrokeredTool>;
    maxOutputBytes?: number;
    maxEgressBytes?: number;
    sidecarOptions?: Parameters<typeof runBrokerSidecar>[0];
    runtimeOptions?: Partial<BrokerRuntimeOptions>;
    fakeSidecar?: (mounts: Record<string, string>, token: string) => Promise<void> | void;
  } = {}) {
    this.root = mkdtempSync(path.join(SHORT_TMP, "foundry-br-"));
    roots.push(this.root);
    this.workspace = path.join(this.root, "workspace");
    this.ipcRoot = path.join(this.root, "ipc");
    mkdirSync(this.workspace);
    mkdirSync(this.ipcRoot);
    const modulePath = path.join(this.root, "handler.mjs");
    writeFileSync(
      modulePath,
      options.moduleCode ??
        `export async function run(input, context) { return { content: JSON.stringify({ q: input.q, option: context.options, token: context.credentials.API_KEY, runID: context.runID, sessionID: context.sessionID, agentID: context.agentID, callID: context.callID }) }; }`,
    );
    let secondModulePath: string | undefined;
    if (options.moduleCode2 !== undefined) {
      secondModulePath = path.join(this.root, "handler2.mjs");
      writeFileSync(secondModulePath, options.moduleCode2);
    }
    this.tool = {
      name: "lookup",
      description: "Look up documentation.",
      input: { type: "object" },
      sidecar: {
        module: modulePath,
        export: "run",
        options: { source: "docs" },
        credentials: { API_KEY: "credential-secret" },
      },
      maxOutputBytes: options.maxOutputBytes ?? 64 * 1024,
      maxEgressBytes: options.maxEgressBytes ?? 1024 * 1024,
      ...options.tool,
    };
    if (options.secondTool !== undefined && secondModulePath !== undefined) {
      const secondOverrides = options.secondTool;
      const secondSidecar = secondOverrides.sidecar;
      this.secondTool = {
        name: "second",
        description: "Second tool.",
        input: { type: "object" },
        maxOutputBytes: secondOverrides.maxOutputBytes ?? 64 * 1024,
        maxEgressBytes: secondOverrides.maxEgressBytes ?? 1024 * 1024,
        ...secondOverrides,
        sidecar: {
          module: secondModulePath,
          export: secondSidecar?.export ?? "run",
          ...(secondSidecar?.options === undefined
            ? {}
            : { options: secondSidecar.options }),
          ...(secondSidecar?.credentials === undefined
            ? {}
            : { credentials: secondSidecar.credentials }),
        },
      };
    }
    this.sessions = createBrokerSessionRegistry();
    this.token = "sidecar-token-secret";
    this.resolved = {
      instanceID: "abc123",
      image: "foundry/isolated:dev",
      pull: false,
      defaultImage: false,
      command: "docker",
      workspace: this.workspace,
      workspaceReadOnly: false,
      ipcRoot: this.ipcRoot,
      labels: { "com.example.team": "foundry" },
      serverPassword: "server-password",
      proxyToken: "proxy-token",
      controlToken: "control-token",
      brokerToken: "broker-token-secret",
      sidecarToken: this.token,
      broker: { mode: "sidecar", memoryMb: 512, cpus: 1, pidsLimit: 256 },
      routes: {},
      credentials: {},
      containerName: "foundry-abc123-agent",
      proxyName: "foundry-abc123-proxy",
      brokerName: "foundry-abc123-broker",
      networkName: "foundry-abc123",
    };
    this.sidecarOptions = options.sidecarOptions;
    this.fakeSidecar = options.fakeSidecar;
    this.runner = async (args) => {
      this.calls.push([...args]);
      if (args[0] === "image" && args[1] === "inspect") return ok();
      if (args[0] === "run" && args.includes(this.resolved.brokerName)) {
        const mounts = mountMap(args);
        const socketsDir = mounts["/run/foundry-broker"]!;
        const modulesDir = mounts["/opt/foundry/broker/modules"]!;
        const manifestPath = mounts["/opt/foundry/broker/manifest.json"]!;
        const tokenFile = mounts["/opt/foundry/broker-sidecar-token"]!;
        const modules = Object.fromEntries(
          readdirSync(modulesDir).map((name) => [
            name,
            readFileSync(path.join(modulesDir, name), "utf8"),
          ]),
        );
        this.snapshots.push({
          args: [...args],
          mounts,
          manifest: readFileSync(manifestPath, "utf8"),
          token: readFileSync(tokenFile, "utf8"),
          modules,
          controlSocket: statSync(path.join(socketsDir, "control.sock")).isSocket(),
          egressSocket: statSync(path.join(socketsDir, "egress.sock")).isSocket(),
        });
        const task = (async () => {
          if (this.fakeSidecar !== undefined) {
            await this.fakeSidecar(mounts, this.token);
            return;
          }
          await runBrokerSidecar({
            socketDir: socketsDir,
            modulesDir,
            manifestPath,
            tokenFile,
            connectIntervalMs: 4,
            cancelGraceMs: 60,
            validationTimeoutMs: 1_000,
            ...this.sidecarOptions,
          });
        })().catch((error: unknown) => {
          this.sidecarErrors.push(error);
        });
        this.sidecarTasks.push(task);
        return ok({ stdout: "container-id\n" });
      }
      return ok();
    };
    const tools = this.secondTool === undefined ? [this.tool] : [this.tool, this.secondTool];
    this.runtime = createBrokerRuntime({
      resolved: this.resolved,
      tools,
      sessions: this.sessions,
      runner: this.runner,
      ownerPID: 4242,
      uid: 1000,
      gid: 1000,
      ...options.runtimeOptions,
    });
    cleanups.push(async () => {
      await this.runtime.close().catch(() => undefined);
      for (const task of this.sidecarTasks) {
        await Promise.race([
          task,
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      }
    });
  }

  get runCalls(): string[][] {
    return this.calls.filter((args) => args[0] === "run");
  }

  get removeCalls(): string[][] {
    return this.calls.filter((args) => args[0] === "rm");
  }
}

function invocation(
  tool: BrokeredTool,
  overrides: Partial<Parameters<BrokerRuntime["invokeSidecarTool"]>[0]> = {},
) {
  const controller = new AbortController();
  const progress: string[] = [];
  const egress: number[] = [];
  const request = {
    tool,
    input: { q: "hi" },
    runID: "run_1",
    sessionID: "ses_1",
    agentID: "worker",
    callID: "call_1",
    timeoutMs: 2_000,
    signal: controller.signal,
    progress: (status: string) => progress.push(status),
    onEgressBytes: (bytes: number) => egress.push(bytes),
    ...overrides,
  };
  return { request, progress, egress, controller };
}

function waitForFile(file: string, timeoutMs = 3_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      try {
        resolve(readFileSync(file, "utf8"));
      } catch {
        if (Date.now() >= deadline) reject(new Error(`timed out waiting for ${file}`));
        else setTimeout(tick, 10);
      }
    };
    tick();
  });
}

async function isAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForDead(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await isAlive(pid))) return;
    if (Date.now() >= deadline) throw new Error(`process ${pid} still alive`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

class FrameQueue {
  private buffer = Buffer.alloc(0);
  private queue: unknown[] = [];
  private waiter: ((value: unknown) => void) | undefined;
  private failure: Error | undefined;

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const marker = this.buffer.indexOf(0x0a);
        if (marker === -1) return;
        const line = this.buffer.subarray(0, marker).toString("utf8").replace(/\r$/, "");
        this.buffer = this.buffer.subarray(marker + 1);
        if (line.trim() === "") continue;
        const parsed = JSON.parse(line) as unknown;
        if (this.waiter !== undefined) {
          const waiter = this.waiter;
          this.waiter = undefined;
          waiter(parsed);
        } else {
          this.queue.push(parsed);
        }
      }
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("socket closed")));
  }

  next(timeoutMs = 3_000): Promise<Record<string, unknown>> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift() as Record<string, unknown>);
    }
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      this.waiter = (value) => {
        if (timer !== undefined) clearTimeout(timer);
        this.waiter = undefined;
        if (value === undefined) reject(this.failure ?? new Error("socket closed"));
        else resolve(value as Record<string, unknown>);
      };
      timer = setTimeout(() => {
        this.waiter = undefined;
        reject(new Error("timed out waiting for frame"));
      }, timeoutMs);
    });
  }

  private fail(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    if (this.waiter !== undefined) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter(undefined);
    }
  }
}

async function startFakeControl(options: {
  mounts: Record<string, string>;
  token: string;
  mode: "ignore-cancel" | "drop-on-call" | "validate-fail" | "malformed-frame" | "oversized-frame";
}): Promise<{ socket: Socket; frames: FrameQueue; send(value: unknown): void }> {
  const socket = netConnect(path.join(options.mounts["/run/foundry-broker"]!, "control.sock"));
  await once(socket, "connect");
  const authenticated = await performMutualClientHandshake(socket, options.token, {
    timeoutMs: 1_000,
  });
  if (!authenticated) throw new Error("fake sidecar handshake failed");
  const frames = new FrameQueue(socket);
  socket.resume();
  const send = (value: unknown) => socket.write(`${JSON.stringify(value)}\n`);
  send({ type: "ready" });
  void (async () => {
    for (;;) {
      const frame = await frames.next(5_000).catch(() => undefined);
      if (frame === undefined) return;
      if (frame.type === "validate") {
        if (options.mode === "validate-fail") {
          send({ type: "validated", id: frame.id, ok: false, message: "bundle validation failed" });
        } else {
          send({ type: "validated", id: frame.id, ok: true });
        }
        continue;
      }
      if (frame.type === "call") {
        if (options.mode === "drop-on-call") {
          socket.destroy();
          return;
        }
        if (options.mode === "malformed-frame") {
          socket.write("{not-json\n");
        }
        if (options.mode === "oversized-frame") {
          socket.write("x".repeat(25_300_000));
        }
      }
    }
  })();
  return { socket, frames, send };
}

describe("broker sidecar runtime", () => {
  it("starts a networkless read-only sidecar, delivers options/credentials and enforces bidirectional call policy", async () => {
    const seen: Array<{ url?: string; host?: string; method?: string }> = [];
    const server = createHttpServer((request, response) => {
      seen.push({ url: request.url, host: request.headers.host, method: request.method });
      response.end("body");
    });
    const port = await listen(server);
    const moduleCode = `
export async function run(input, context) {
  context.progress("working");
  const first = await context.fetch(input.first, { headers: { host: "evil.example" } });
  const body1 = await first.text();
  const second = await context.fetch(input.second);
  const body2 = await second.text();
  return { content: JSON.stringify({
    option: context.options.source,
    token: context.credentials.API_KEY,
    credentialsFrozen: Object.isFrozen(context.credentials),
    runID: context.runID,
    sessionID: context.sessionID,
    agentID: context.agentID,
    callID: context.callID,
    body1,
    body2,
  }) };
}
`;
    const runtime = new TestRuntime({
      moduleCode,
      tool: {
        egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
      },
    });
    runtime.resolved.credentials = { TEST_PROVIDER: "provider-secret" } as never;
    const controller = new AbortController();
    const progress: string[] = [];
    const egress: number[] = [];
    const outcome = await runtime.runtime.invokeSidecarTool({
      tool: runtime.tool,
      input: {
        first: `http://127.0.0.1:${port}/one?x=1`,
        second: `http://127.0.0.1:${port}/two`,
      },
      runID: "run_1",
      sessionID: "ses_1",
      agentID: "worker",
      callID: "call_1",
      timeoutMs: 2_000,
      signal: controller.signal,
      progress: (status) => progress.push(status),
      onEgressBytes: (bytes) => egress.push(bytes),
    });

    expect(progress).toEqual(["working"]);
    expect(JSON.parse(outcome.result.content)).toEqual({
      option: "docs",
      token: "credential-secret",
      credentialsFrozen: true,
      runID: "run_1",
      sessionID: "ses_1",
      agentID: "worker",
      callID: "call_1",
      body1: "body",
      body2: "body",
    });
    expect(egress).toEqual([8]);
    expect(outcome.egressBytes).toBe(8);
    expect(egress[0]).toBe(outcome.egressBytes);
    expect(seen).toEqual([
      { url: "/one?x=1", host: `127.0.0.1:${port}`, method: "GET" },
      { url: "/two", host: `127.0.0.1:${port}`, method: "GET" },
    ]);

    expect(runtime.runCalls).toHaveLength(1);
    const args = runtime.runCalls[0]!;
    expect(args).toContain("--network");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    expect(args).toContain("--read-only");
    expect(args[args.indexOf("--user") + 1]).toBe("1000:1000");
    expect(valuesAfter(args, "--tmpfs")).toEqual([
      "/tmp:rw,noexec,nosuid,size=64m",
      "/home/foundry:rw,noexec,nosuid,size=16m,mode=1777",
    ]);
    expect(valuesAfter(args, "-e")).toEqual([
      "FOUNDRY_ROLE=broker",
      "FOUNDRY_BROKER_MANIFEST=/opt/foundry/broker/manifest.json",
      "FOUNDRY_BROKER_TOKEN_FILE=/opt/foundry/broker-sidecar-token",
      "FOUNDRY_BROKER_SOCKET_DIR=/run/foundry-broker",
      "FOUNDRY_BROKER_MODULES_DIR=/opt/foundry/broker/modules",
      "HOME=/home/foundry",
    ]);
    expect(args).toContain("--cap-drop");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args).toContain("no-new-privileges");
    expect(args[args.indexOf("--memory") + 1]).toBe("512m");
    expect(args[args.indexOf("--memory-swap") + 1]).toBe("512m");
    expect(args[args.indexOf("--cpus") + 1]).toBe("1");
    expect(args[args.indexOf("--pids-limit") + 1]).toBe("256");
    expect(valuesAfter(args, "--mount")).toHaveLength(4);
    for (const mount of valuesAfter(args, "--mount")) expect(mount).toContain(",readonly");
    expect(args.join(" ")).not.toContain("credential-secret");
    expect(args.join(" ")).not.toContain("sidecar-token-secret");
    expect(args.join(" ")).not.toContain("--env-file");
    expect(args.join(" ")).not.toContain("broker-token-secret");
    expect(args.join(" ")).not.toContain("provider-secret");
    expect(valuesAfter(args, "-e").join("\n")).not.toContain("secret");
    const snapshot = runtime.snapshots[0]!;
    expect(snapshot.controlSocket).toBe(true);
    expect(snapshot.egressSocket).toBe(true);
    expect(snapshot.manifest).not.toContain("credential-secret");
    expect(snapshot.manifest).toContain('"source": "docs"');
    expect(snapshot.manifest).toContain('"workerHeapMb": 48');
    expect(Object.values(snapshot.modules).join("\n")).not.toContain("credential-secret");
    expect(Object.values(snapshot.modules).join("\n")).not.toContain("provider-secret");
    expect(snapshot.manifest).not.toContain("provider-secret");
    expect(Object.values(snapshot.mounts)).not.toContain(runtime.workspace);
    expect(snapshot.token).toBe("sidecar-token-secret");
    const socketsDir = snapshot.mounts["/run/foundry-broker"]!;
    const modulesDir = snapshot.mounts["/opt/foundry/broker/modules"]!;
    const manifestPath = snapshot.mounts["/opt/foundry/broker/manifest.json"]!;
    const tokenPath = snapshot.mounts["/opt/foundry/broker-sidecar-token"]!;
    expect(statSync(socketsDir).mode & 0o777).toBe(0o700);
    expect(statSync(modulesDir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(socketsDir, "control.sock")).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(socketsDir, "egress.sock")).mode & 0o777).toBe(0o600);
    expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    for (const name of Object.keys(snapshot.modules)) {
      expect(statSync(path.join(modulesDir, name)).mode & 0o777).toBe(0o600);
    }

    await runtime.runtime.close();
    expect(runtime.removeCalls.some((call) => call.includes("foundry-abc123-broker"))).toBe(true);
    const socketsParent = path.dirname(snapshot.mounts["/run/foundry-broker"]!);
    expect(existsSync(socketsParent)).toBe(false);
  });

  it("rejects unconfigured tools and missing or oversized inputs before sending calls", async () => {
    const runtime = new TestRuntime({ tool: { maxInputBytes: 100 } });
    await runtime.runtime.start();
    const base = invocation(runtime.tool).request;
    await expect(
      runtime.runtime.invokeSidecarTool({
        ...base,
        tool: { ...runtime.tool, name: "not_configured" },
      }),
    ).rejects.toMatchObject({ code: "RUN_FAILED", message: expect.stringMatching(/not configured/i) });
    await expect(
      runtime.runtime.invokeSidecarTool({ ...base, input: undefined }),
    ).rejects.toMatchObject({ code: "RUN_FAILED", message: expect.stringMatching(/input is missing/i) });
    await expect(
      runtime.runtime.invokeSidecarTool({ ...base, input: { q: "x".repeat(200) } }),
    ).rejects.toMatchObject({
      code: "RUN_FAILED",
      message: expect.stringMatching(/input exceeds 100 bytes/i),
    });
    expect(runtime.runCalls).toHaveLength(1);
    const valid = await runtime.runtime.invokeSidecarTool(base);
    expect(valid.result.content).toContain('"q":"hi"');
  });

  it("streams request bodies over context.fetch and fails closed on oversized egress headers", async () => {
    const bodies: string[] = [];
    let requestHeaderHits = 0;
    const server = createHttpServer((request, response) => {
      if (request.url === "/request-header-overflow") {
        requestHeaderHits += 1;
        response.end("hit");
        return;
      }
      if (request.url === "/response-header-overflow") {
        response.setHeader("x-big", "a".repeat(70_000));
        response.end("ok");
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        bodies.push(body);
        response.end(body.toUpperCase());
      });
    });
    const port = await listen(server);
    const streamingModule = `
export async function run(input, context) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("streamed-"));
      controller.enqueue(new TextEncoder().encode("body"));
      controller.close();
    },
  });
  const response = await context.fetch(input.url, {
    method: "POST",
    body: stream,
    duplex: "half",
  });
  return { content: await response.text() };
}
`;
    const streaming = new TestRuntime({
      moduleCode: streamingModule,
      tool: { egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["POST"] } },
    });
    const outcome = await streaming.runtime.invokeSidecarTool(
      invocation(streaming.tool, {
        input: { url: `http://127.0.0.1:${port}/stream` },
      }).request,
    );
    expect(outcome.result.content).toBe("STREAMED-BODY");
    expect(bodies).toEqual(["streamed-body"]);

    const caughtModule = `
export async function run(input, context) {
  try {
    await context.fetch(input.url, input.headers ? { headers: input.headers } : undefined);
    return { content: "caught" };
  } catch {
    return { content: "caught" };
  }
}
`;
    const headerRuntime = new TestRuntime({
      moduleCode: caughtModule,
      tool: {
        egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
        maxInputBytes: 1_048_576,
      },
    });
    const requestHeaderCall = invocation(headerRuntime.tool, {
      input: {
        url: `http://127.0.0.1:${port}/request-header-overflow`,
        headers: { "x-big": "a".repeat(70_000) },
      },
    });
    await expect(headerRuntime.runtime.invokeSidecarTool(requestHeaderCall.request)).rejects.toThrow(
      /request headers exceed/i,
    );
    expect(requestHeaderHits).toBe(0);

    const responseHeaderCall = invocation(headerRuntime.tool, {
      callID: "call_2",
      input: { url: `http://127.0.0.1:${port}/response-header-overflow` },
    });
    await expect(headerRuntime.runtime.invokeSidecarTool(responseHeaderCall.request)).rejects.toThrow(
      /response headers exceed/i,
    );
  });

  it("carries near-4 MiB results across the sidecar control channel", async () => {
    const content = "z".repeat(4_194_304);
    const runtime = new TestRuntime({
      moduleCode: `export async function run() { return { content: "z".repeat(4194304) }; }`,
      maxOutputBytes: 4_194_304,
    });
    const outcome = await runtime.runtime.invokeSidecarTool(invocation(runtime.tool).request);
    expect(outcome.result.content).toBe(content);
  });

  it("rejects a second control connection while the sidecar supervisor is active", async () => {
    const runtime = new TestRuntime();
    await runtime.runtime.start();
    const controlSocketPath = path.join(
      runtime.snapshots[0]!.mounts["/run/foundry-broker"]!,
      "control.sock",
    );
    const second = netConnect(controlSocketPath);
    await once(second, "connect");
    const accepted = await performMutualClientHandshake(second, runtime.resolved.sidecarToken!, {
      timeoutMs: 300,
    });
    expect(accepted).toBe(false);
    second.destroy();
    const outcome = await runtime.runtime.invokeSidecarTool(invocation(runtime.tool).request);
    expect(outcome.result.content).toContain('"q":"hi"');
  });

  it("denies absent-egress fetch authoritatively even when the handler catches and returns", async () => {
    let hits = 0;
    const server = createHttpServer((_request, response) => {
      hits += 1;
      response.end("hit");
    });
    const port = await listen(server);
    const caughtModule = `
export async function run(input, context) {
  try {
    await context.fetch(input.url);
    return { content: "unexpected" };
  } catch (error) {
    return { content: "caught" };
  }
}
`;
    const runtime = new TestRuntime({
      moduleCode: caughtModule,
      tool: { egress: undefined },
      moduleCode2: `export async function run(input) { return { content: "second:" + input.q }; }`,
      secondTool: { sidecar: { module: "", export: "run" } as never },
    });
    const first = invocation(runtime.tool, {
      input: { url: `http://127.0.0.1:${port}/denied` },
    });
    await expect(runtime.runtime.invokeSidecarTool(first.request)).rejects.toThrow(
      /denied|Egress origin/i,
    );
    expect(hits).toBe(0);
    expect(first.egress).toEqual([0]);

    const second = invocation(runtime.secondTool!, { runID: "run_2" });
    await expect(runtime.runtime.invokeSidecarTool(second.request)).resolves.toMatchObject({
      result: { content: "second:hi" },
    });
  });

  it("hard-cancels signal-ignoring workers and descendants on timeout and abort", async () => {
    const hangModule = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
export async function run(input) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(input.pidFile, JSON.stringify({ worker: process.pid, child: child.pid }));
  await new Promise(() => {});
}
`;
    const runtime = new TestRuntime({
      moduleCode: hangModule,
      sidecarOptions: { cancelGraceMs: 80 },
    });
    const pidFile = path.join(runtime.root, "timeout.json");
    const timeoutInvocation = invocation(runtime.tool, {
      input: { pidFile },
      timeoutMs: 1_000,
    });
    await expect(runtime.runtime.invokeSidecarTool(timeoutInvocation.request)).rejects.toThrow(
      /timed out/,
    );
    const timeoutPids = JSON.parse(readFileSync(pidFile, "utf8")) as {
      worker: number;
      child: number;
    };
    await waitForDead(timeoutPids.worker);
    await waitForDead(timeoutPids.child);

    const abortFile = path.join(runtime.root, "abort.json");
    const abortInvocation = invocation(runtime.tool, {
      input: { pidFile: abortFile },
      timeoutMs: 5_000,
      callID: "call_abort",
    });
    const pending = runtime.runtime.invokeSidecarTool(abortInvocation.request);
    await waitForFile(abortFile);
    abortInvocation.controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    const abortPids = JSON.parse(readFileSync(abortFile, "utf8")) as {
      worker: number;
      child: number;
    };
    await waitForDead(abortPids.worker);
    await waitForDead(abortPids.child);
  });

  it("kills the sidecar container as a backstop when cancellation hangs and when control is lost", async () => {
    const hung = new TestRuntime({
      runtimeOptions: { cancelGraceMs: 100 },
      fakeSidecar: async (mounts, token) => {
        const fake = await startFakeControl({ mounts, token, mode: "ignore-cancel" });
        cleanups.push(async () => {
          fake.socket.destroy();
        });
      },
    });
    const request = invocation(hung.tool, { timeoutMs: 50 });
    await expect(hung.runtime.invokeSidecarTool(request.request)).rejects.toThrow(/timed out/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hung.removeCalls.some((call) => call.includes("foundry-abc123-broker"))).toBe(true);
    await expect(hung.runtime.invokeSidecarTool(invocation(hung.tool).request)).rejects.toMatchObject({
      code: "RUN_FAILED",
    });

    const dropped = new TestRuntime({
      fakeSidecar: async (mounts, token) => {
        const fake = await startFakeControl({ mounts, token, mode: "drop-on-call" });
        cleanups.push(async () => {
          fake.socket.destroy();
        });
      },
    });
    await expect(dropped.runtime.invokeSidecarTool(invocation(dropped.tool).request)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dropped.removeCalls.some((call) => call.includes("foundry-abc123-broker"))).toBe(true);
    await expect(dropped.runtime.invokeSidecarTool(invocation(dropped.tool).request)).rejects.toMatchObject({
      code: "RUN_FAILED",
    });
  });

  it("closes the control channel and kills the sidecar on malformed or oversized core frames", async () => {
    for (const mode of ["malformed-frame", "oversized-frame"] as const) {
      const runtime = new TestRuntime({
        fakeSidecar: async (mounts, token) => {
          const fake = await startFakeControl({ mounts, token, mode });
          cleanups.push(async () => {
            fake.socket.destroy();
          });
        },
      });
      await expect(
        runtime.runtime.invokeSidecarTool(invocation(runtime.tool).request),
      ).rejects.toMatchObject({ code: "RUN_FAILED" });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(runtime.removeCalls.some((call) => call.includes("foundry-abc123-broker"))).toBe(true);
      await expect(
        runtime.runtime.invokeSidecarTool(invocation(runtime.tool).request),
      ).rejects.toMatchObject({ code: "RUN_FAILED" });
    }
  });

  it("fails calls and kills the sidecar without crashing on control transport errors", async () => {
    for (const target of ["socket", "server"] as const) {
      const runtime = new TestRuntime({
        fakeSidecar: async (mounts, token) => {
          const fake = await startFakeControl({ mounts, token, mode: "ignore-cancel" });
          cleanups.push(async () => {
            fake.socket.destroy();
          });
        },
      });
      await runtime.runtime.start();
      const pending = runtime.runtime.invokeSidecarTool(
        invocation(runtime.tool, { timeoutMs: 5_000 }).request,
      );
      pending.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const internals = runtime.runtime as unknown as {
        controlSocket?: Socket;
        controlServer?: { emit(event: string, ...args: unknown[]): boolean };
      };
      if (target === "socket") {
        const socket = internals.controlSocket;
        expect(socket).toBeDefined();
        socket!.emit("error", new Error("simulated control reset"));
      } else {
        const server = internals.controlServer;
        expect(server).toBeDefined();
        server!.emit("error", new Error("simulated control server failure"));
      }
      await expect(pending).rejects.toMatchObject({
        code: "RUN_FAILED",
        message: expect.stringMatching(/control (?:connection|server) failed|unavailable/i),
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(runtime.removeCalls.some((call) => call.includes("foundry-abc123-broker"))).toBe(true);
      await expect(
        runtime.runtime.invokeSidecarTool(invocation(runtime.tool).request),
      ).rejects.toMatchObject({ code: "RUN_FAILED" });
      await runtime.runtime.close();
    }
  });

  it("fails boot on bundle validation errors and cleans up the sidecar resources", async () => {
    const runtime = new TestRuntime({
      moduleCode: `export const other = 1;`,
    });
    await expect(runtime.runtime.start()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringMatching(/does not export function/),
    });
    expect(runtime.removeCalls.some((call) => call.includes("foundry-abc123-broker"))).toBe(true);
    await expect(runtime.runtime.start()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
    });
    expect(runtime.runCalls).toHaveLength(1);
    await runtime.runtime.close();
  });

  it("maps cached sidecar startup failures to RUN_FAILED for calls while boot stays RUNTIME_BOOT_FAILED", async () => {
    const runtime = new TestRuntime({ moduleCode: `export const other = 1;` });
    const request = invocation(runtime.tool).request;
    await expect(runtime.runtime.invokeSidecarTool(request)).rejects.toMatchObject({
      code: "RUN_FAILED",
      message: expect.stringMatching(/failed to start.*does not export function/is),
    });
    await expect(runtime.runtime.invokeSidecarTool(request)).rejects.toMatchObject({
      code: "RUN_FAILED",
      message: expect.stringMatching(/failed to start/i),
    });
    await expect(runtime.runtime.start()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
    });
    await expect(
      runtime.runtime.attachAgentFrontend(path.join(runtime.root, "frontend.sock")),
    ).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
    expect(runtime.runCalls).toHaveLength(1);
    expect(runtime.removeCalls.some((call) => call.includes("foundry-abc123-broker"))).toBe(true);
    await runtime.runtime.close();
  });

  it("fails boot for missing sidecar modules and removes IPC resources", async () => {
    const runtime = new TestRuntime();
    rmSync(path.join(runtime.root, "handler.mjs"));
    await expect(runtime.runtime.start()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringMatching(/not readable/i),
    });
    expect(readdirSync(runtime.ipcRoot)).toEqual([]);
    await expect(runtime.runtime.start()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
    });
    expect(runtime.runCalls).toHaveLength(0);
    await runtime.runtime.close();
  });

  it("serves the agent-facing broker frontend over sidecar mode and reports run egress bytes", async () => {
    const server = createHttpServer((_request, response) => response.end("agent-body"));
    const port = await listen(server);
    const moduleCode = `
export async function run(input, context) {
  const response = await context.fetch(input.url);
  return { content: await response.text() };
}
`;
    const egress = vi.fn();
    const runtime = new TestRuntime({
      moduleCode,
      tool: { egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] } },
      runtimeOptions: { onEgressBytes: egress },
    });
    const frontendPath = path.join(runtime.root, "frontend", "broker.sock");
    mkdirSync(path.dirname(frontendPath));
    const frontend = await runtime.runtime.attachAgentFrontend(frontendPath);
    runtime.sessions.register("ses_1", {
      runID: "run_1",
      agentID: "worker",
      tools: ["lookup"],
    });
    const token = "broker-token-secret";
    const socket = netConnect(frontendPath);
    await once(socket, "connect");
    cleanups.push(async () => {
      socket.destroy();
    });
    expect(await performClientHandshake(socket, token)).toBe(true);
    const frames = new FrameQueue(socket);
    socket.resume();
    socket.write(`${JSON.stringify({ type: "auth", token })}\n`);
    expect(await frames.next()).toEqual({ type: "ready" });
    socket.write(
      `${JSON.stringify({
        type: "call",
        id: "call_agent",
        tool: "lookup",
        input: { url: `http://127.0.0.1:${port}/agent` },
        sessionID: "ses_1",
      })}\n`,
    );
    const result = await frames.next();
    expect(result).toEqual({
      type: "result",
      id: "call_agent",
      result: { content: "agent-body" },
    });
    expect(egress).toHaveBeenCalledWith("run_1", 10);
    await frontend.close();
    expect(existsSync(frontendPath)).toBe(false);
  });

});

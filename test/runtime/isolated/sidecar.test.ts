import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runBrokerSidecar } from "../../../isolated/src/broker/sidecar";
import { performMutualServerHandshake } from "../../../src/runtime/isolated/handshake";

const SHORT_TMP = realpathSync("/tmp");
const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class FrameQueue {
  private buffer = Buffer.alloc(0);
  private queue: unknown[] = [];
  private waiter: ((value: unknown) => void) | undefined;
  private failure: Error | undefined;
  private ended = false;

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const marker = this.buffer.indexOf(0x0a);
        if (marker === -1) return;
        const line = this.buffer.subarray(0, marker).toString("utf8").replace(/\r$/, "");
        this.buffer = this.buffer.subarray(marker + 1);
        if (line.trim() === "") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.fail(new Error("invalid JSON frame"));
          return;
        }
        this.push(parsed);
      }
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => {
      this.ended = true;
      this.fail(new Error("socket closed"));
    });
  }

  next(timeoutMs = 3_000): Promise<Record<string, unknown>> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift() as Record<string, unknown>);
    }
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      this.waiter = (value) => {
        if (timer !== undefined) clearTimeout(timer);
        this.waiter = undefined;
        if (value === undefined) reject(this.failure ?? new Error("socket closed"));
        else resolve(value as Record<string, unknown>);
      };
      timer = setTimeout(() => {
        this.waiter = undefined;
        reject(new Error("timed out waiting for sidecar frame"));
      }, timeoutMs);
      if (this.ended || this.failure !== undefined) {
        const error = this.failure ?? new Error("socket closed");
        this.waiter = undefined;
        if (timer !== undefined) clearTimeout(timer);
        reject(error);
      }
    });
  }

  private push(value: unknown): void {
    if (this.waiter !== undefined) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter(value);
      return;
    }
    this.queue.push(value);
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

interface HostSidecar {
  socket: Socket;
  frames: FrameQueue;
  send(value: unknown): void;
  root: string;
  runPromise: Promise<void>;
}

async function startHost(options: {
  tools: Record<
    string,
    { module: string; export: string; options?: unknown; maxOutputBytes?: number }
  >;
  modules: Record<string, string>;
  sidecar?: Parameters<typeof runBrokerSidecar>[0];
  workerHeapMb?: number;
  onConnection?: (socket: Socket, options: { socketsDir: string; token: string }) => Promise<void> | void;
}): Promise<HostSidecar> {
  const root = mkdtempSync(path.join(SHORT_TMP, "foundry-sidecar-"));
  roots.push(root);
  const socketsDir = path.join(root, "sockets");
  const modulesDir = path.join(root, "modules");
  mkdirSync(socketsDir);
  mkdirSync(modulesDir);
  for (const [name, content] of Object.entries(options.modules)) {
    writeFileSync(path.join(modulesDir, name), content);
  }
  const manifestPath = path.join(root, "manifest.json");
  const tokenFile = path.join(root, "broker-sidecar-token");
  const token = "sidecar-token-secret";
  writeFileSync(tokenFile, token, { mode: 0o600 });
  writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 1,
      workerHeapMb: options.workerHeapMb ?? 48,
      tools: Object.fromEntries(
        Object.entries(options.tools).map(([name, entry]) => [
          name,
          {
            module: entry.module,
            export: entry.export,
            ...(entry.options === undefined ? {} : { options: entry.options }),
            maxOutputBytes: entry.maxOutputBytes ?? 4096,
          },
        ]),
      ),
    }),
  );
  const controlPath = path.join(socketsDir, "control.sock");
  let resolveConnection!: (value: { socket: Socket; frames: FrameQueue }) => void;
  let rejectConnection!: (error: Error) => void;
  const connection = new Promise<{ socket: Socket; frames: FrameQueue }>((resolve, reject) => {
    resolveConnection = resolve;
    rejectConnection = reject;
  });
  const sockets: Socket[] = [];
  const server: NetServer = createServer((socket) => {
    sockets.push(socket);
    if (options.onConnection !== undefined) {
      void options.onConnection(socket, { socketsDir, token });
      return;
    }
    void performMutualServerHandshake(socket, token, { timeoutMs: 2_000 }).then((ok) => {
      if (!ok) {
        socket.destroy();
        return;
      }
      const frames = new FrameQueue(socket);
      socket.resume();
      resolveConnection({ socket, frames });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(controlPath, () => resolve());
  });
  const runPromise = runBrokerSidecar({
    socketDir: socketsDir,
    modulesDir,
    manifestPath,
    tokenFile,
    connectAttempts: 100,
    connectIntervalMs: 5,
    cancelGraceMs: 50,
    validationTimeoutMs: 5_000,
    ...options.sidecar,
  });
  void runPromise.catch((error: unknown) => rejectConnection(error instanceof Error ? error : new Error(String(error))));
  const connected = await connection;
  cleanups.push(async () => {
    connected.socket.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runPromise.catch(() => undefined);
  });
  return {
    socket: connected.socket,
    frames: connected.frames,
    send(value) {
      connected.socket.write(`${JSON.stringify(value)}\n`);
    },
    root,
    runPromise,
  };
}

function callFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "call",
    id: "call_1",
    tool: "lookup",
    input: { q: "hi" },
    runID: "run_1",
    sessionID: "ses_1",
    agentID: "worker",
    callID: "call_1",
    credentials: { API_KEY: "credential-secret" },
    egressToken: "egress-token",
    deadlineMs: 2_000,
    ...overrides,
  };
}

async function waitForJsonFile<T>(file: string, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for JSON in ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

async function waitForFile(file: string, timeoutMs = 3_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

async function waitForFileContent(
  file: string,
  expected: string,
  timeoutMs = 3_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const content = readFileSync(file, "utf8");
      if (content === expected) return content;
    } catch {}
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${expected} in ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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
    if (Date.now() >= deadline) throw new Error(`process ${pid} is still alive`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const lookupModule = `
export async function run(input, context) {
  context.progress("start");
  context.progress("x".repeat(10000));
  return {
    content: JSON.stringify({
      q: input.q,
      option: context.options.source,
      token: context.credentials.API_KEY,
      credentialsFrozen: Object.isFrozen(context.credentials),
      runID: context.runID,
      sessionID: context.sessionID,
      agentID: context.agentID,
      callID: context.callID,
      heapFlag: process.execArgv.find((arg) => arg.startsWith("--max-old-space-size=")) ?? null,
      envKeys: Object.keys(process.env).filter(
        (key) => key !== "NODE_CHANNEL_FD" && key !== "__CF_USER_TEXT_ENCODING",
      ).length,
      hasPathEnv: Object.hasOwn(process.env, "PATH"),
      argvHasSecrets: process.argv.some(
        (arg) => arg.includes("credential-secret") || arg.includes("egress-token"),
      ),
    }),
  };
}
`;

const failureModule = `
export async function run(input) {
  if (input.mode === "throw") throw new Error("e".repeat(10000));
  if (input.mode === "invalid") return { content: 1 };
  if (input.mode === "large") return { content: "z".repeat(5000) };
  return { content: "ok" };
}
`;

const hangModule = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
export async function run(input) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(input.pidFile, JSON.stringify({ worker: process.pid, child: child.pid }));
  await new Promise(() => {});
}
`;

const crashModule = `
export async function run() {
  process.exit(1);
}
`;

const signalModule = `
import { writeFileSync } from "node:fs";
export async function run(input, context) {
  writeFileSync(input.file, "started");
  context.signal.addEventListener("abort", () => {
    writeFileSync(input.file, "aborted");
  }, { once: true });
  await new Promise(() => {});
}
`;

const detachedModule = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
export async function run(input) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: true,
  });
  writeFileSync(input.pidFile, JSON.stringify({ worker: process.pid, child: child.pid }));
  await new Promise(() => {});
}
`;

const detachedResultModule = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
export async function run(input) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: true,
  });
  writeFileSync(input.pidFile, JSON.stringify({ worker: process.pid, child: child.pid }));
  return { content: "done" };
}
`;

const hangingValidationModule = `
await new Promise(() => {});
export async function run() {
  return { content: "never" };
}
`;

const syntaxErrorModule = "export async function run( {";

describe("broker sidecar supervisor", () => {
  it("mutually authenticates, validates modules and forwards calls with options, credentials and clipped frames", async () => {
    const host = await startHost({
      workerHeapMb: 24,
      modules: {
        "lookup.mjs": lookupModule,
        "failure.mjs": failureModule,
      },
      tools: {
        lookup: { module: "lookup.mjs", export: "run", options: { source: "docs" } },
        bad: { module: "lookup.mjs", export: "missing" },
        failure: { module: "failure.mjs", export: "run", maxOutputBytes: 1000 },
      },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });

    host.send({
      type: "validate",
      id: "validate_1",
      pairs: [{ tool: "bad", module: "lookup.mjs", export: "missing" }],
    });
    const failedValidation = await host.frames.next();
    expect(failedValidation).toMatchObject({ type: "validated", id: "validate_1", ok: false });
    expect(String(failedValidation.message)).toMatch(/does not export function/);

    host.send({
      type: "validate",
      id: "validate_2",
      pairs: [
        { tool: "lookup", module: "lookup.mjs", export: "run" },
        { tool: "failure", module: "failure.mjs", export: "run" },
      ],
    });
    expect(await host.frames.next()).toEqual({
      type: "validated",
      id: "validate_2",
      ok: true,
    });

    host.send(callFrame());
    const progress1 = await host.frames.next();
    expect(progress1).toEqual({ type: "progress", id: "call_1", status: "start" });
    const progress2 = await host.frames.next();
    expect(progress2.type).toBe("progress");
    expect(Buffer.byteLength(String(progress2.status), "utf8")).toBeLessThanOrEqual(4096);
    const result = await host.frames.next();
    expect(result.type).toBe("result");
    const output = JSON.parse(String((result.result as { content: string }).content));
    expect(output).toEqual({
      q: "hi",
      option: "docs",
      token: "credential-secret",
      credentialsFrozen: true,
      runID: "run_1",
      sessionID: "ses_1",
      agentID: "worker",
      callID: "call_1",
      heapFlag: "--max-old-space-size=24",
      envKeys: 0,
      hasPathEnv: false,
      argvHasSecrets: false,
    });

    host.send(
      callFrame({ id: "call_throw", input: { mode: "throw" }, tool: "failure" }),
    );
    const thrown = await host.frames.next();
    expect(thrown.type).toBe("error");
    expect(thrown.code).toBe("RUN_FAILED");
    expect(Buffer.byteLength(String(thrown.message), "utf8")).toBeLessThanOrEqual(8192);

    host.send(
      callFrame({ id: "call_invalid", input: { mode: "invalid" }, tool: "failure" }),
    );
    expect(await host.frames.next()).toMatchObject({
      type: "error",
      id: "call_invalid",
      message: expect.stringMatching(/invalid result/),
    });

    host.send(
      callFrame({ id: "call_large", input: { mode: "large" }, tool: "failure" }),
    );
    expect(await host.frames.next()).toMatchObject({
      type: "error",
      id: "call_large",
      message: expect.stringMatching(/output exceeds 1000 bytes/),
    });

    host.send(
      callFrame({ id: "call_unknown", tool: "missing" }),
    );
    expect(await host.frames.next()).toMatchObject({
      type: "error",
      id: "call_unknown",
      message: expect.stringMatching(/Unknown brokered tool/),
    });
  });

  it("cancels and times out handlers that ignore signal and kills descendant process groups", async () => {
    const host = await startHost({
      modules: {
        "hang.mjs": hangModule,
        "lookup.mjs": lookupModule,
      },
      tools: {
        hang: { module: "hang.mjs", export: "run" },
        lookup: { module: "lookup.mjs", export: "run", options: { source: "docs" } },
      },
      sidecar: { cancelGraceMs: 100, maxWorkers: 1 },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });
    host.send({
      type: "validate",
      id: "validate",
      pairs: [{ tool: "hang", module: "hang.mjs", export: "run" }],
    });
    expect(await host.frames.next()).toMatchObject({ type: "validated", ok: true });

    const firstPidFile = path.join(host.root, "first.json");
    host.send(
      callFrame({
        id: "call_cancel",
        tool: "hang",
        input: { pidFile: firstPidFile },
        deadlineMs: 5_000,
      }),
    );
    const firstPids = await waitForJsonFile<{
      worker: number;
      child: number;
    }>(firstPidFile);
    host.send({ type: "cancel", id: "call_cancel" });
    const cancelled = await host.frames.next();
    expect(cancelled).toEqual({ type: "cancelled", id: "call_cancel" });
    await waitForDead(firstPids.worker);
    await waitForDead(firstPids.child);

    const secondPidFile = path.join(host.root, "second.json");
    host.send(
      callFrame({
        id: "call_timeout",
        tool: "hang",
        input: { pidFile: secondPidFile },
        deadlineMs: 1_000,
      }),
    );
    const secondPids = await waitForJsonFile<{
      worker: number;
      child: number;
    }>(secondPidFile);
    const timedOut = await host.frames.next(3_000);
    expect(timedOut).toMatchObject({
      type: "error",
      id: "call_timeout",
      code: "RUN_FAILED",
      message: expect.stringMatching(/timed out after 1000ms/),
    });
    await waitForDead(secondPids.worker);
    await waitForDead(secondPids.child);

    host.send({
      type: "call",
      ...callFrame({ id: "call_after", input: { q: "alive" } }),
    });
    expect((await host.frames.next()).type).toBe("progress");
    expect((await host.frames.next()).type).toBe("progress");
    const after = await host.frames.next();
    expect(after.type).toBe("result");
  });

  it("reports worker crashes, spawn failures and queue timeouts without killing the supervisor", async () => {
    const host = await startHost({
      modules: {
        "crash.mjs": crashModule,
        "hang.mjs": hangModule,
        "lookup.mjs": lookupModule,
      },
      tools: {
        crash: { module: "crash.mjs", export: "run" },
        hang: { module: "hang.mjs", export: "run" },
        lookup: { module: "lookup.mjs", export: "run", options: { source: "docs" } },
      },
      sidecar: { maxWorkers: 1 },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });
    host.send({
      type: "validate",
      id: "validate",
      pairs: [
        { tool: "crash", module: "crash.mjs", export: "run" },
        { tool: "lookup", module: "lookup.mjs", export: "run" },
      ],
    });
    expect(await host.frames.next()).toMatchObject({ type: "validated", ok: true });

    host.send(callFrame({ id: "call_crash", tool: "crash" }));
    expect(await host.frames.next()).toMatchObject({
      type: "error",
      id: "call_crash",
      message: expect.stringMatching(/exited unexpectedly/),
    });
    host.send(callFrame({ id: "call_lookup", tool: "lookup", input: { q: "ok" } }));
    expect((await host.frames.next()).type).toBe("progress");
    expect((await host.frames.next()).type).toBe("progress");
    expect((await host.frames.next()).type).toBe("result");

    const blockFile = path.join(host.root, "block.json");
    host.send(
      callFrame({
        id: "call_block",
        tool: "hang",
        input: { pidFile: blockFile },
        deadlineMs: 5_000,
      }),
    );
    await waitForFile(blockFile);
    host.send(
      callFrame({
        id: "call_queued",
        tool: "lookup",
        input: { q: "queued" },
        deadlineMs: 60,
      }),
    );
    const queued = await host.frames.next();
    expect(queued).toMatchObject({
      type: "error",
      id: "call_queued",
      message: expect.stringMatching(/waited too long|timed out/),
    });
    host.send({ type: "cancel", id: "call_block" });
    expect(await host.frames.next()).toEqual({ type: "cancelled", id: "call_block" });

    const missingHost = await startHost({
      modules: { "lookup.mjs": lookupModule },
      tools: { lookup: { module: "lookup.mjs", export: "run" } },
      sidecar: { workerScript: path.join("/tmp", "missing-worker-script.js") },
    });
    expect(await missingHost.frames.next()).toEqual({ type: "ready" });
    missingHost.send({
      type: "validate",
      id: "validate_missing",
      pairs: [{ tool: "lookup", module: "lookup.mjs", export: "run" }],
    });
    expect(await missingHost.frames.next()).toMatchObject({
      type: "validated",
      id: "validate_missing",
      ok: false,
      message: expect.stringMatching(/validation worker failed|exited/i),
    });
  });

  it("aborts context.signal on cancellation and kills detached descendants on Linux", async () => {
    const host = await startHost({
      modules: {
        "signal.mjs": signalModule,
        "detached.mjs": detachedModule,
        "detached-result.mjs": detachedResultModule,
        "hang.mjs": hangModule,
      },
      tools: {
        signal: { module: "signal.mjs", export: "run" },
        detached: { module: "detached.mjs", export: "run" },
        detachedReturn: { module: "detached-result.mjs", export: "run" },
        hang: { module: "hang.mjs", export: "run" },
      },
      sidecar: { cancelGraceMs: 100, maxWorkers: 2 },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });
    host.send({
      type: "validate",
      id: "validate_signal",
      pairs: [
        { tool: "signal", module: "signal.mjs", export: "run" },
        { tool: "detached", module: "detached.mjs", export: "run" },
        { tool: "detachedReturn", module: "detached-result.mjs", export: "run" },
      ],
    });
    expect(await host.frames.next()).toMatchObject({ type: "validated", ok: true });

    const signalFile = path.join(host.root, "signal.txt");
    host.send(
      callFrame({
        id: "call_signal",
        tool: "signal",
        input: { file: signalFile },
        deadlineMs: 5_000,
      }),
    );
    expect(await waitForFile(signalFile)).toBe("started");
    host.send({ type: "cancel", id: "call_signal" });
    expect(await host.frames.next()).toEqual({ type: "cancelled", id: "call_signal" });
    await waitForFile(signalFile);
    expect(readFileSync(signalFile, "utf8")).toBe("aborted");

    if (existsSync("/proc/self")) {
      const detachedFile = path.join(host.root, "detached.json");
      host.send(
        callFrame({
          id: "call_detached",
          tool: "detached",
          input: { pidFile: detachedFile },
          deadlineMs: 5_000,
        }),
      );
      const pids = await waitForJsonFile<{
        worker: number;
        child: number;
      }>(detachedFile);
      host.send({ type: "cancel", id: "call_detached" });
      expect(await host.frames.next()).toEqual({ type: "cancelled", id: "call_detached" });
      await waitForDead(pids.worker);
      await waitForDead(pids.child);

      const detachedResultFile = path.join(host.root, "detached-result.json");
      host.send(
        callFrame({
          id: "call_detached_result",
          tool: "detachedReturn",
          input: { pidFile: detachedResultFile },
          deadlineMs: 5_000,
        }),
      );
      const resultPids = await waitForJsonFile<{
        worker: number;
        child: number;
      }>(detachedResultFile);
      expect(await host.frames.next()).toMatchObject({
        type: "result",
        id: "call_detached_result",
        result: { content: "done" },
      });
      await waitForDead(resultPids.worker);
      await waitForDead(resultPids.child);
    }
  });

  it("aborts active handlers and reaps detached descendants on control-channel loss", async () => {
    const host = await startHost({
      modules: {
        "signal.mjs": signalModule,
        "detached.mjs": detachedModule,
      },
      tools: {
        signal: { module: "signal.mjs", export: "run" },
        detached: { module: "detached.mjs", export: "run" },
      },
      sidecar: { cancelGraceMs: 100, maxWorkers: 2 },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });
    host.send({
      type: "validate",
      id: "validate_shutdown",
      pairs: [
        { tool: "signal", module: "signal.mjs", export: "run" },
        { tool: "detached", module: "detached.mjs", export: "run" },
      ],
    });
    expect(await host.frames.next()).toMatchObject({ type: "validated", ok: true });
    const signalFile = path.join(host.root, "signal-channel-loss.txt");
    host.send(
      callFrame({
        id: "call_channel_signal",
        tool: "signal",
        input: { file: signalFile },
        deadlineMs: 5_000,
      }),
    );
    expect(await waitForFile(signalFile)).toBe("started");
    let pids: { worker: number; child: number } | undefined;
    if (existsSync("/proc/self")) {
      const detachedFile = path.join(host.root, "detached-channel-loss.json");
      host.send(
        callFrame({
          id: "call_channel_detached",
          tool: "detached",
          input: { pidFile: detachedFile },
          deadlineMs: 5_000,
        }),
      );
      pids = await waitForJsonFile<{ worker: number; child: number }>(detachedFile);
    }
    host.socket.destroy();
    expect(await waitForFileContent(signalFile, "aborted")).toBe("aborted");
    await host.runPromise;
    if (pids !== undefined) {
      await waitForDead(pids.worker);
      await waitForDead(pids.child);
    }
  });

  it("aborts active handlers on malformed host frames and rejects malformed call/validation fields", async () => {
    const invalidFrames: unknown[] = [
      callFrame({ tool: "x".repeat(300) }),
      callFrame({ id: "bad id" }),
      callFrame({ callID: "bad id" }),
      callFrame({ egressToken: "bad token" }),
      callFrame({ credentials: { bad: "value" } }),
      callFrame({ credentials: { API_KEY: "x".repeat(4097) } }),
      callFrame({
        credentials: Object.fromEntries(
          Array.from({ length: 17 }, (_, index) => [`KEY_${index}`, "value"]),
        ),
      }),
      {
        type: "validate",
        id: "v",
        pairs: Array.from({ length: 257 }, () => ({
          tool: "lookup",
          module: "lookup.mjs",
          export: "run",
        })),
      },
      {
        type: "validate",
        id: "v",
        pairs: [{ tool: "lookup", module: "../lookup.mjs", export: "run" }],
      },
    ];
    for (const invalid of invalidFrames) {
      const host = await startHost({
        modules: { "lookup.mjs": lookupModule },
        tools: { lookup: { module: "lookup.mjs", export: "run" } },
      });
      expect(await host.frames.next()).toEqual({ type: "ready" });
      host.send(invalid);
      await expect(host.frames.next()).rejects.toThrow(/closed/);
      await host.runPromise;
    }

    const activeHost = await startHost({
      modules: { "signal.mjs": signalModule },
      tools: { signal: { module: "signal.mjs", export: "run" } },
      sidecar: { cancelGraceMs: 100 },
    });
    expect(await activeHost.frames.next()).toEqual({ type: "ready" });
    const signalFile = path.join(activeHost.root, "signal-malformed.txt");
    activeHost.send(
      callFrame({
        id: "call_malformed_signal",
        tool: "signal",
        input: { file: signalFile },
        deadlineMs: 5_000,
      }),
    );
    expect(await waitForFile(signalFile)).toBe("started");
    activeHost.send({ type: "not-a-frame" });
    await expect(activeHost.frames.next()).rejects.toThrow(/closed/);
    expect(await waitForFileContent(signalFile, "aborted")).toBe("aborted");
    await activeHost.runPromise;
  });

  it("closes the channel fail-closed on duplicate active call ids", async () => {
    const host = await startHost({
      modules: { "signal.mjs": signalModule },
      tools: { signal: { module: "signal.mjs", export: "run" } },
      sidecar: { cancelGraceMs: 100 },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });
    const signalFile = path.join(host.root, "signal-duplicate.txt");
    host.send(
      callFrame({
        id: "call_duplicate",
        tool: "signal",
        input: { file: signalFile },
        deadlineMs: 5_000,
      }),
    );
    expect(await waitForFile(signalFile)).toBe("started");
    host.send(
      callFrame({
        id: "call_duplicate",
        tool: "signal",
        input: { file: path.join(host.root, "second-signal.txt") },
        deadlineMs: 5_000,
      }),
    );
    await expect(host.frames.next()).rejects.toThrow(/closed/);
    expect(await waitForFileContent(signalFile, "aborted")).toBe("aborted");
    await host.runPromise;
  });

  it("fails hanging and syntax-error validation without killing the supervisor", async () => {
    const host = await startHost({
      modules: {
        "hanging.mjs": hangingValidationModule,
        "syntax.mjs": syntaxErrorModule,
        "lookup.mjs": lookupModule,
      },
      tools: {
        hanging: { module: "hanging.mjs", export: "run" },
        syntax: { module: "syntax.mjs", export: "run" },
        lookup: { module: "lookup.mjs", export: "run" },
      },
      sidecar: { validationTimeoutMs: 2_000 },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });
    host.send({
      type: "validate",
      id: "validate_timeout",
      pairs: [{ tool: "hanging", module: "hanging.mjs", export: "run" }],
    });
    expect(await host.frames.next()).toMatchObject({
      type: "validated",
      id: "validate_timeout",
      ok: false,
      message: expect.stringMatching(/timed out/i),
    });
    host.send({
      type: "validate",
      id: "validate_syntax",
      pairs: [{ tool: "syntax", module: "syntax.mjs", export: "run" }],
    });
    const syntax = await host.frames.next();
    expect(syntax).toMatchObject({ type: "validated", id: "validate_syntax", ok: false });
    expect(Buffer.byteLength(String(syntax.message), "utf8")).toBeLessThanOrEqual(8192);
    host.send({
      type: "validate",
      id: "validate_after",
      pairs: [{ tool: "lookup", module: "lookup.mjs", export: "run" }],
    });
    expect(await host.frames.next()).toEqual({
      type: "validated",
      id: "validate_after",
      ok: true,
    });
  });

  it("aborts the active handler when the worker IPC channel disconnects", async () => {
    const root = mkdtempSync(path.join(SHORT_TMP, "foundry-worker-disconnect-"));
    roots.push(root);
    const modulePath = path.join(root, "signal.mjs");
    writeFileSync(modulePath, signalModule);
    const signalFile = path.join(root, "signal.txt");
    const compiled = new URL("../../../isolated/dist/broker/worker.js", import.meta.url);
    const source = new URL("../../../isolated/src/broker/worker.ts", import.meta.url);
    const workerScript = fileURLToPath(existsSync(compiled) ? compiled : source);
    const child = spawn(process.execPath, [workerScript], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {},
    });
    cleanups.push(async () => {
      child.kill("SIGKILL");
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    child.send({
      type: "invoke",
      modulePath,
      exportName: "run",
      options: undefined,
      input: { file: signalFile },
      credentials: {},
      egressToken: "egress-token",
      socketPath: path.join(root, "egress.sock"),
      maxOutputBytes: 4096,
      runID: "run_1",
      sessionID: "ses_1",
      agentID: "worker",
      callID: "call_1",
      deadlineMs: 5_000,
    });
    expect(await waitForFileContent(signalFile, "started")).toBe("started");
    child.disconnect();
    expect(await waitForFileContent(signalFile, "aborted")).toBe("aborted");
    await exited;
  });

  it("closes the control channel fail-closed on malformed host frames", async () => {
    const host = await startHost({
      modules: { "lookup.mjs": lookupModule },
      tools: { lookup: { module: "lookup.mjs", export: "run" } },
    });
    expect(await host.frames.next()).toEqual({ type: "ready" });
    host.send({ type: "not-a-frame" });
    await expect(host.frames.next()).rejects.toThrow(/closed/);
    await host.runPromise;
    expect(existsSync(path.join(host.root, "sockets", "control.sock"))).toBe(true);
  });
});

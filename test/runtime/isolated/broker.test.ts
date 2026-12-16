import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BrokeredTool } from "../../../src/plugins/contract";
import {
  createBrokerSessionRegistry,
  startBrokerServer,
  type RunningBrokerServer,
} from "../../../src/runtime/isolated/broker";
import { performClientHandshake } from "../../../isolated/src/handshake";

const SHORT_TMP = realpathSync("/tmp");
const roots: string[] = [];
const servers: RunningBrokerServer[] = [];
const sockets: Socket[] = [];

function makeRoot(): string {
  const root = mkdtempSync(path.join(SHORT_TMP, "foundry-broker-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class FrameReader {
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
        const line = this.buffer.subarray(0, marker).toString("utf8");
        this.buffer = this.buffer.subarray(marker + 1);
        if (line.trim() === "") continue;
        this.push(JSON.parse(line));
      }
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("socket closed")));
  }

  next(): Promise<Record<string, unknown>> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift() as Record<string, unknown>);
    }
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiter = (value) => {
        this.waiter = undefined;
        if (value === undefined) reject(this.failure ?? new Error("socket closed"));
        else resolve(value as Record<string, unknown>);
      };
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

async function connect(
  socketPath: string,
  token: string,
): Promise<{ socket: Socket; frames: FrameReader }> {
  const socket = netConnect(socketPath);
  sockets.push(socket);
  await once(socket, "connect");
  const authenticated = await performClientHandshake(socket, token);
  expect(authenticated).toBe(true);
  const frames = new FrameReader(socket);
  socket.write(`${JSON.stringify({ type: "auth", token })}\n`);
  expect(await frames.next()).toEqual({ type: "ready" });
  return { socket, frames };
}

function send(socket: Socket, value: unknown): void {
  socket.write(`${JSON.stringify(value)}\n`);
}

async function setup(tools: BrokeredTool[], maxInflight?: number) {
  const root = makeRoot();
  const socketPath = path.join(root, "broker.sock");
  const token = "broker-token";
  const sessions = createBrokerSessionRegistry();
  const server = await startBrokerServer({
    socketPath,
    token,
    tools,
    sessions,
    ...(maxInflight === undefined ? {} : { maxInflight }),
  });
  servers.push(server);
  return { root, socketPath, token, sessions, server };
}

describe("broker server", () => {
  it("runs a declared tool and returns its result", async () => {
    const calls: Array<{ input: unknown; context: Record<string, unknown> }> = [];
    const tool: BrokeredTool = {
      name: "lookup",
      description: "Look up documentation.",
      input: { type: "object" },
      execute: async (input, context) => {
        calls.push({
          input,
          context: {
            runID: context.runID,
            sessionID: context.sessionID,
            agentID: context.agentID,
            callID: context.callID,
          },
        });
        context.progress("halfway");
        return { content: "found" };
      },
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["lookup"] });

    const { socket, frames } = await connect(socketPath, token);
    send(socket, { type: "call", id: "call_1", tool: "lookup", input: { q: "x" }, sessionID: "ses_1" });

    expect(await frames.next()).toEqual({ type: "progress", id: "call_1", status: "halfway" });
    expect(await frames.next()).toEqual({
      type: "result",
      id: "call_1",
      result: { content: "found" },
    });
    expect(calls).toEqual([
      {
        input: { q: "x" },
        context: {
          runID: "run_1",
          sessionID: "ses_1",
          agentID: "worker",
          callID: "call_1",
        },
      },
    ]);
  });

  it("carries near-4 MiB results and clips handler progress and error text", async () => {
    const maxContent = "a".repeat(4_194_304);
    const tool: BrokeredTool = {
      name: "large",
      description: "d",
      input: { type: "object" },
      maxOutputBytes: 4_194_304,
      execute: async (_input, context) => {
        context.progress("p".repeat(10_000));
        return { content: maxContent };
      },
    };
    const failing: BrokeredTool = {
      name: "failing",
      description: "d",
      input: { type: "object" },
      execute: async () => {
        throw new Error("e".repeat(10_000));
      },
    };
    const { socketPath, token, sessions } = await setup([tool, failing]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["large", "failing"] });
    const { socket, frames } = await connect(socketPath, token);
    send(socket, { type: "call", id: "call_large", tool: "large", input: {}, sessionID: "ses_1" });
    const progress = await frames.next();
    expect(progress.type).toBe("progress");
    expect(Buffer.byteLength(String(progress.status), "utf8")).toBeLessThanOrEqual(4096);
    const result = await frames.next();
    expect(result.type).toBe("result");
    expect((result.result as { content: string }).content).toHaveLength(4_194_304);

    send(socket, { type: "call", id: "call_fail", tool: "failing", input: {}, sessionID: "ses_1" });
    const failed = await frames.next();
    expect(failed.type).toBe("error");
    expect(Buffer.byteLength(String(failed.message), "utf8")).toBeLessThan(9_000);
  });

  it("preserves an error result as a completed result", async () => {
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      execute: async () => ({ content: "not found", isError: true }),
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["lookup"] });
    const { socket, frames } = await connect(socketPath, token);

    send(socket, { type: "call", id: "call_1", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect(await frames.next()).toEqual({
      type: "result",
      id: "call_1",
      result: { content: "not found", isError: true },
    });
  });

  it("rejects unknown tools, undeclared tools and inactive sessions", async () => {
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: [] });
    const { socket, frames } = await connect(socketPath, token);

    send(socket, { type: "call", id: "call_1", tool: "missing", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).message).toMatch(/Unknown brokered tool/);

    send(socket, { type: "call", id: "call_2", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).message).toMatch(/not declared/);

    send(socket, { type: "call", id: "call_3", tool: "lookup", input: {}, sessionID: "ses_2" });
    expect((await frames.next()).message).toMatch(/not from an active run/);
  });

  it("rejects duplicate call ids and malformed frames", async () => {
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      execute: async () => ({ content: "ok" }),
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["lookup"] });
    const { socket, frames } = await connect(socketPath, token);

    send(socket, { type: "call", id: "call_1", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).type).toBe("result");
    send(socket, { type: "call", id: "call_1", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).message).toMatch(/Duplicate broker call id/);

    send(socket, { type: "call", id: "../bad", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).message).toMatch(/Malformed broker call frame/);
  });

  it("bounds input and output sizes", async () => {
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      maxInputBytes: 10,
      maxOutputBytes: 4,
      execute: async () => ({ content: "too-long" }),
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["lookup"] });
    const { socket, frames } = await connect(socketPath, token);

    send(socket, {
      type: "call",
      id: "call_1",
      tool: "lookup",
      input: { value: "much longer than ten bytes" },
      sessionID: "ses_1",
    });
    expect((await frames.next()).message).toMatch(/input exceeds/);

    send(socket, { type: "call", id: "call_2", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).message).toMatch(/output exceeds/);
  });

  it("turns a throw into an error and omits an unhandled rejection", async () => {
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      execute: async () => {
        throw new Error("boom");
      },
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["lookup"] });
    const { socket, frames } = await connect(socketPath, token);

    send(socket, { type: "call", id: "call_1", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).message).toMatch(/boom/);
  });

  it("aborts the handler signal on cancel", async () => {
    let aborted = false;
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      timeoutMs: 5_000,
      execute: async (_input, context) => {
        context.progress("started");
        await new Promise<void>((resolve) => {
          context.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { content: "late" };
      },
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["lookup"] });
    const { socket, frames } = await connect(socketPath, token);

    send(socket, { type: "call", id: "call_1", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect(await frames.next()).toEqual({ type: "progress", id: "call_1", status: "started" });
    send(socket, { type: "cancel", id: "call_1" });
    expect((await frames.next()).message).toMatch(/cancelled/);
    await expect.poll(() => aborted).toBe(true);
  });

  it("times out a slow handler", async () => {
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: { type: "object" },
      timeoutMs: 20,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return { content: "late" };
      },
    };
    const { socketPath, token, sessions } = await setup([tool]);
    sessions.register("ses_1", { runID: "run_1", agentID: "worker", tools: ["lookup"] });
    const { socket, frames } = await connect(socketPath, token);

    send(socket, { type: "call", id: "call_1", tool: "lookup", input: {}, sessionID: "ses_1" });
    expect((await frames.next()).message).toMatch(/timed out/);
  });

  it("removes the socket on close and rejects unauthenticated clients", async () => {
    const { socketPath, token } = await setup([]);
    expect(existsSync(socketPath)).toBe(true);

    const socket = netConnect(socketPath);
    sockets.push(socket);
    await once(socket, "connect");
    expect(await performClientHandshake(socket, token)).toBe(true);
    const frames = new FrameReader(socket);
    socket.write(`${JSON.stringify({ type: "auth", token: "wrong" })}\n`);
    expect((await frames.next()).message).toMatch(/authentication failed/);

    await servers.pop()!.close();
    expect(existsSync(socketPath)).toBe(false);
    expect(token).toBe("broker-token");
  });
});

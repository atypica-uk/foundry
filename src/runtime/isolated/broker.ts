import { timingSafeEqual } from "node:crypto";
import { unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import type { BrokeredTool, BrokeredToolContext } from "../../plugins/contract";
import {
  BROKER_DEFAULT_MAX_INPUT_BYTES,
  BROKER_DEFAULT_MAX_OUTPUT_BYTES,
  BROKER_DEFAULT_TIMEOUT_MS,
  BROKER_MAX_TIMEOUT_MS,
  MAX_BROKER_INPUT_BYTES,
  MAX_BROKER_OUTPUT_BYTES,
} from "../../plugins/limits";
import type { ToolResult } from "../../descriptors/tool";
import { performServerHandshake } from "./handshake";

export {
  BROKER_DEFAULT_MAX_INPUT_BYTES,
  BROKER_DEFAULT_MAX_OUTPUT_BYTES,
  BROKER_DEFAULT_TIMEOUT_MS,
  BROKER_MAX_TIMEOUT_MS,
} from "../../plugins/limits";

/** The broker socket name inside the shared IPC directory. */
export const BROKER_SOCKET_NAME = "broker.sock";

/** The read-only broker token mount inside the agent container. */
export const BROKER_TOKEN_MOUNT = "/opt/foundry/secrets/broker-token";

/** The read-only broker tool manifest mount inside the agent container. */
export const BROKER_MANIFEST_MOUNT = "/opt/foundry/broker-tools.json";

/** The default deadline for the broker handshake. */
export const BROKER_HANDSHAKE_TIMEOUT_MS = 5_000;

/** The default maximum number of in-flight calls per run. */
export const BROKER_DEFAULT_MAX_INFLIGHT = 8;

/** The hard maximum number of in-flight calls per run. */
export const BROKER_MAX_INFLIGHT = 32;

const MAX_AGENT_CALL_FRAME_BYTES = 6 * MAX_BROKER_INPUT_BYTES + 192 * 1024;
const MAX_AGENT_RESULT_FRAME_BYTES = 6 * MAX_BROKER_OUTPUT_BYTES + 64 * 1024;
const MAX_PROGRESS_BYTES = 4 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_CALL_ID_LENGTH = 128;
const CALL_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const MAX_SESSION_ID_LENGTH = 128;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The active run a broker call is resolved against. */
export interface BrokerSession {
  runID: string;
  agentID: string;
  /** The brokered tools this run may call, intersected with its capabilities. */
  tools: readonly string[];
}

/** The host's active-run map used to resolve broker calls. */
export interface BrokerSessionRegistry {
  register(sessionID: string, session: BrokerSession): void;
  clear(sessionID: string): void;
  resolve(sessionID: string): BrokerSession | undefined;
  clearAll(): void;
}

/** Creates an empty broker session registry. */
export function createBrokerSessionRegistry(): BrokerSessionRegistry {
  const sessions = new Map<string, BrokerSession>();
  return {
    register(sessionID, session) {
      sessions.set(sessionID, session);
    },
    clear(sessionID) {
      sessions.delete(sessionID);
    },
    resolve(sessionID) {
      return sessions.get(sessionID);
    },
    clearAll() {
      sessions.clear();
    },
  };
}

/** One tool advertised to the agent-side broker client. */
export interface BrokerToolManifestEntry {
  name: string;
  description: string;
  input: Record<string, unknown>;
  namespace?: string;
  timeoutMs: number;
}

/** The manifest the agent-side broker client reads to register tools. */
export interface BrokerToolManifest {
  tools: BrokerToolManifestEntry[];
}

/** Builds the read-only broker tool manifest mounted into the agent container. */
export function generateBrokerToolManifest(
  tools: readonly BrokeredTool[],
): string {
  const manifest: BrokerToolManifest = {
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input: tool.input,
      ...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
      timeoutMs: tool.timeoutMs ?? BROKER_DEFAULT_TIMEOUT_MS,
    })),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** One broker call handed to an optional host invoker. */
export interface BrokerInvocation {
  tool: BrokeredTool;
  input: unknown;
  timeoutMs: number;
  deadline: number;
  context: BrokeredToolContext;
}

/** Options for the host-side broker server. */
export interface BrokerServerOptions {
  socketPath: string;
  token: string;
  tools: readonly BrokeredTool[];
  sessions: BrokerSessionRegistry;
  handshakeTimeoutMs?: number;
  maxInflight?: number;
  invoke?: (invocation: BrokerInvocation) => Promise<ToolResult>;
}

/** A running host-side broker server. */
export interface RunningBrokerServer {
  socketPath: string;
  close(): Promise<void>;
}

interface BrokerCall {
  id: string;
  sessionID: string;
  controller: AbortController;
  finish(frame: BrokerFrame): void;
}

type BrokerFrame =
  | { type: "ready" }
  | { type: "progress"; id: string; status: string }
  | { type: "result"; id: string; result: ToolResult }
  | { type: "error"; id: string; code: string; message: string; details?: unknown };

interface ConnectionState {
  socket: Socket;
  calls: Map<string, BrokerCall>;
  seen: Set<string>;
  authenticated: boolean;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function frame(value: BrokerFrame): string {
  return `${JSON.stringify(value)}\n`;
}

function errorFrame(
  id: string,
  code: string,
  message: string,
  details?: unknown,
): BrokerFrame {
  return {
    type: "error",
    id,
    code,
    message,
    ...(details === undefined ? {} : { details }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function clipUtf8(value: string, maxBytes: number): string {
  if (byteLength(value) <= maxBytes) return value;
  let end = value.length;
  while (end > 0 && byteLength(value.slice(0, end)) > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  return value.slice(0, end);
}

function removeIfExists(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
}

interface Waiter {
  key: string;
  resolve(release: () => void): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal;
  onAbort: () => void;
}

interface Limiter {
  acquire(key: string, deadline: number, signal: AbortSignal): Promise<() => void>;
  close(): void;
}

function createLimiter(max: number): Limiter {
  const active = new Map<string, number>();
  const queues = new Map<string, Waiter[]>();
  let closed = false;

  const release = (key: string): void => {
    const current = (active.get(key) ?? 1) - 1;
    if (current <= 0) active.delete(key);
    else active.set(key, current);

    const queue = queues.get(key);
    if (queue === undefined || queue.length === 0) return;
    const waiter = queue.shift()!;
    if (queue.length === 0) queues.delete(key);
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    if (closed || waiter.signal.aborted) {
      waiter.reject(new Error("broker call was cancelled"));
      release(key);
      return;
    }
    active.set(key, (active.get(key) ?? 0) + 1);
    waiter.resolve(() => release(key));
  };

  return {
    acquire(key, deadline, signal) {
      if (closed) return Promise.reject(new Error("broker server is closed"));
      if (signal.aborted) return Promise.reject(new Error("broker call was cancelled"));
      if ((active.get(key) ?? 0) < max) {
        active.set(key, (active.get(key) ?? 0) + 1);
        return Promise.resolve(() => release(key));
      }

      return new Promise<() => void>((resolve, reject) => {
        const remaining = Math.max(0, deadline - Date.now());
        const waiter: Waiter = {
          key,
          resolve,
          reject,
          signal,
          onAbort: () => {
            removeWaiter(waiter);
            reject(new Error("broker call was cancelled"));
          },
          timer: setTimeout(() => {
            removeWaiter(waiter);
            reject(new Error("broker call waited too long for a concurrency slot"));
          }, remaining),
        };
        const queue = queues.get(key) ?? [];
        queue.push(waiter);
        queues.set(key, queue);
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      });
    },
    close() {
      closed = true;
      for (const [key, queue] of queues) {
        for (const waiter of queue) {
          clearTimeout(waiter.timer);
          waiter.signal.removeEventListener("abort", waiter.onAbort);
          waiter.reject(new Error("broker server is closed"));
        }
        queues.delete(key);
      }
    },
  };

  function removeWaiter(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    const queue = queues.get(waiter.key);
    if (queue === undefined) return;
    const index = queue.indexOf(waiter);
    if (index !== -1) queue.splice(index, 1);
    if (queue.length === 0) queues.delete(waiter.key);
  }
}

function attachFrames(
  socket: Socket,
  onFrame: (value: unknown) => void,
  onError: (error: Error) => void,
  maxFrameBytes: number,
): void {
  let buffer: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const marker = buffer.indexOf(0x0a);
      if (marker === -1) {
        if (buffer.length > maxFrameBytes) onError(new Error("broker frame is too large"));
        return;
      }
      if (marker > maxFrameBytes) {
        onError(new Error("broker frame is too large"));
        return;
      }
      const line = buffer.subarray(0, marker).toString("utf8").replace(/\r$/, "");
      buffer = buffer.subarray(marker + 1);
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        onError(new Error("broker frame is not valid JSON"));
        return;
      }
      onFrame(parsed);
    }
  });
}

function parseCall(
  value: unknown,
): { id: string; tool: string; input: unknown; sessionID: string } | undefined {
  if (!isRecord(value) || value.type !== "call") return undefined;
  const { id, tool, sessionID } = value;
  if (
    typeof id !== "string" ||
    id === "" ||
    id.length > MAX_CALL_ID_LENGTH ||
    !CALL_ID_PATTERN.test(id)
  ) {
    return undefined;
  }
  if (typeof tool !== "string" || tool === "") return undefined;
  if (
    typeof sessionID !== "string" ||
    sessionID === "" ||
    sessionID.length > MAX_SESSION_ID_LENGTH ||
    !SESSION_ID_PATTERN.test(sessionID)
  ) {
    return undefined;
  }
  if (!Object.hasOwn(value, "input")) return undefined;
  return { id, tool, input: value.input, sessionID };
}

/**
 * Starts the authenticated host-side broker for brokered tools.
 *
 * The agent connects over the shared IPC socket, completes the `FOUNDRY/1`
 * HMAC handshake with the broker token, and sends an `auth` frame before any
 * call. Calls are resolved against `sessions`, checked against that run's
 * declared tool set, bounded by input/output bytes and the call deadline, and
 * limited to `maxInflight` concurrent calls per run.
 */
export async function startBrokerServer(
  options: BrokerServerOptions,
): Promise<RunningBrokerServer> {
  if (options.token.trim() === "") throw new Error("Broker token is required");
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? BROKER_HANDSHAKE_TIMEOUT_MS;
  const maxInflight = Math.min(
    Math.max(1, options.maxInflight ?? BROKER_DEFAULT_MAX_INFLIGHT),
    BROKER_MAX_INFLIGHT,
  );
  const limiter = createLimiter(maxInflight);
  const connections = new Set<ConnectionState>();
  const sockets = new Set<Socket>();

  removeIfExists(options.socketPath);

  const deliver = (connection: ConnectionState, value: BrokerFrame): void => {
    if (connection.socket.destroyed || connection.socket.writableEnded) return;
    const encoded = frame(value);
    if (Buffer.byteLength(encoded, "utf8") > MAX_AGENT_RESULT_FRAME_BYTES) {
      connection.socket.destroy();
      return;
    }
    connection.socket.write(encoded);
  };

  const failConnection = (connection: ConnectionState, message: string): void => {
    if (connection.socket.destroyed || connection.socket.writableEnded) return;
    connection.socket.end(frame(errorFrame("", "RUN_FAILED", message)));
  };

  const handleCall = async (
    connection: ConnectionState,
    parsed: { id: string; tool: string; input: unknown; sessionID: string },
  ): Promise<void> => {
    const { id, sessionID } = parsed;
    if (connection.seen.has(id)) {
      deliver(connection, errorFrame(id, "RUN_FAILED", `Duplicate broker call id "${id}"`));
      return;
    }
    connection.seen.add(id);

    const tool = tools.get(parsed.tool);
    if (tool === undefined) {
      deliver(
        connection,
        errorFrame(id, "RUN_FAILED", `Unknown brokered tool "${parsed.tool}"`),
      );
      return;
    }
    const session = options.sessions.resolve(sessionID);
    if (session === undefined) {
      deliver(
        connection,
        errorFrame(id, "RUN_FAILED", "Brokered tool call is not from an active run"),
      );
      return;
    }
    if (!session.tools.includes(tool.name)) {
      deliver(
        connection,
        errorFrame(
          id,
          "RUN_FAILED",
          `Brokered tool "${tool.name}" is not declared by agent "${session.agentID}"`,
        ),
      );
      return;
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(parsed.input);
    } catch {
      deliver(connection, errorFrame(id, "RUN_FAILED", "Brokered tool input is not serializable"));
      return;
    }
    const maxInputBytes = tool.maxInputBytes ?? BROKER_DEFAULT_MAX_INPUT_BYTES;
    if (byteLength(serialized) > maxInputBytes) {
      deliver(
        connection,
        errorFrame(
          id,
          "RUN_FAILED",
          `Brokered tool "${tool.name}" input exceeds ${maxInputBytes} bytes`,
        ),
      );
      return;
    }

    const timeoutMs = Math.min(
      tool.timeoutMs ?? BROKER_DEFAULT_TIMEOUT_MS,
      BROKER_MAX_TIMEOUT_MS,
    );
    const deadline = Date.now() + timeoutMs;
    const controller = new AbortController();
    const maxOutputBytes = tool.maxOutputBytes ?? BROKER_DEFAULT_MAX_OUTPUT_BYTES;

    let ended = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let release: (() => void) | undefined;

    const call: BrokerCall = {
      id,
      sessionID,
      controller,
      finish(value) {
        if (ended) return;
        ended = true;
        if (timer !== undefined) clearTimeout(timer);
        connection.calls.delete(id);
        deliver(connection, value);
      },
    };

    const fail = (message: string, details?: unknown): void => {
      call.finish(errorFrame(id, "RUN_FAILED", message, details));
    };

    connection.calls.set(id, call);

    try {
      release = await limiter.acquire(session.runID, deadline, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        fail(error instanceof Error ? error.message : "Broker call was not admitted");
      } else {
        fail("Brokered tool call was cancelled");
      }
      return;
    }

    if (controller.signal.aborted) {
      fail("Brokered tool call was cancelled");
      release();
      return;
    }

    timer = setTimeout(() => {
      controller.abort();
      fail(`Brokered tool "${tool.name}" timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    const context: BrokeredToolContext = {
      signal: controller.signal,
      runID: session.runID,
      sessionID,
      agentID: session.agentID,
      callID: id,
      progress(status) {
        if (ended || typeof status !== "string") return;
        deliver(connection, {
          type: "progress",
          id,
          status: clipUtf8(status, MAX_PROGRESS_BYTES),
        });
      },
    };

    if (options.invoke === undefined && tool.execute === undefined) {
      fail(`Brokered tool "${tool.name}" has no execute handler in host broker mode`);
      release();
      return;
    }

    try {
      const result =
        options.invoke === undefined
          ? await tool.execute!(parsed.input, context)
          : await options.invoke({
              tool,
              input: parsed.input,
              timeoutMs,
              deadline,
              context,
            });
      if (ended) return;
      if (!isRecord(result) || typeof result.content !== "string") {
        fail(`Brokered tool "${tool.name}" returned an invalid result`);
        return;
      }
      if (byteLength(result.content) > maxOutputBytes) {
        fail(
          `Brokered tool "${tool.name}" output exceeds ${maxOutputBytes} bytes`,
        );
        return;
      }
      call.finish({
        type: "result",
        id,
        result: {
          content: result.content,
          ...(result.isError === true ? { isError: true } : {}),
        },
      });
    } catch (error) {
      if (!ended) {
        fail(
          `Brokered tool "${tool.name}" failed: ${clipUtf8(
            error instanceof Error ? error.message : String(error),
            MAX_ERROR_BYTES,
          )}`,
        );
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release?.();
      connection.calls.delete(id);
    }
  };

  const handleFrame = (connection: ConnectionState, value: unknown): void => {
    if (!connection.authenticated) {
      if (
        isRecord(value) &&
        value.type === "auth" &&
        typeof value.token === "string" &&
        safeEqual(value.token, options.token)
      ) {
        connection.authenticated = true;
        deliver(connection, { type: "ready" });
        return;
      }
      failConnection(connection, "Broker authentication failed");
      return;
    }

    if (!isRecord(value)) {
      failConnection(connection, "Broker frame must be an object");
      return;
    }
    if (value.type === "call") {
      const parsed = parseCall(value);
      if (parsed === undefined) {
        failConnection(connection, "Malformed broker call frame");
        return;
      }
      void handleCall(connection, parsed);
      return;
    }
    if (value.type === "cancel") {
      if (typeof value.id !== "string") {
        failConnection(connection, "Malformed broker cancel frame");
        return;
      }
      const call = connection.calls.get(value.id);
      if (call === undefined) return;
      call.controller.abort();
      call.finish(errorFrame(value.id, "RUN_FAILED", "Brokered tool call was cancelled"));
      return;
    }
    if (value.type === "progress") return;
    failConnection(connection, "Unknown broker frame type");
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    const connection: ConnectionState = {
      socket,
      calls: new Map(),
      seen: new Set(),
      authenticated: false,
    };
    connections.add(connection);

    socket.once("close", () => {
      sockets.delete(socket);
      connections.delete(connection);
      for (const call of connection.calls.values()) {
        call.controller.abort();
        call.finish(
          errorFrame(call.id, "RUN_FAILED", "Broker connection closed before the call completed"),
        );
      }
    });
    socket.on("error", () => socket.destroy());

    void performServerHandshake(socket, options.token, {
      timeoutMs: handshakeTimeoutMs,
    }).then((authenticated) => {
      if (!authenticated) {
        socket.destroy();
        return;
      }
      attachFrames(
        socket,
        (value) => handleFrame(connection, value),
        (error) => failConnection(connection, error.message),
        MAX_AGENT_CALL_FRAME_BYTES,
      );
      socket.resume();
    });
  });

  try {
    await listen(server, options.socketPath);
  } catch (error) {
    limiter.close();
    removeIfExists(options.socketPath);
    throw error;
  }

  return {
    socketPath: options.socketPath,
    close: () =>
      new Promise<void>((resolve) => {
        limiter.close();
        for (const connection of connections) {
          for (const call of connection.calls.values()) {
            call.controller.abort();
            call.finish(
              errorFrame(call.id, "RUN_FAILED", "Broker server closed before the call completed"),
            );
          }
          connection.socket.destroy();
        }
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          removeIfExists(options.socketPath);
          resolve();
        });
      }),
  };
}

/** Resolves the broker socket path for one IPC directory. */
export function brokerSocketPath(ipcDir: string): string {
  return path.join(ipcDir, "sockets", BROKER_SOCKET_NAME);
}

import { readFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import {
  Error as ToolError,
  type Info as PromiseToolInfo,
  type Result as PromiseToolResult,
} from "@opencode/plugin/promise/tool";
import type { Tool } from "@opencode/schema/tool";
import { performClientHandshake } from "../handshake.js";

/** The stable id the broker client plugin exposes to readiness. */
export const BROKER_PLUGIN_ID = "foundry.broker";

/** The marker the broker client plugin exposes alongside its id. */
export const BROKER_MARKER = "foundry.broker.active";

/** The broker socket inside the agent container. */
export const BROKER_SOCKET_PATH = "/run/foundry/broker.sock";

/** The read-only broker token mount inside the agent container. */
export const BROKER_TOKEN_PATH = "/opt/foundry/secrets/broker-token";

/** The read-only broker manifest mount inside the agent container. */
export const BROKER_MANIFEST_PATH = "/opt/foundry/broker-tools.json";

/** The default call deadline when the manifest does not set one. */
export const BROKER_DEFAULT_TIMEOUT_MS = 30_000;

/** Extra time the client allows beyond the host-side call deadline. */
const BROKER_CLIENT_GRACE_MS = 5_000;

/** The default handshake deadline. */
const BROKER_HANDSHAKE_TIMEOUT_MS = 5_000;

/** The maximum accepted broker frame size. */
const BROKER_MAX_FRAME_BYTES = 6 * 4_194_304 + 64 * 1024;

/** One tool the host advertises through the read-only manifest. */
export interface BrokerClientTool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  namespace?: string;
  timeoutMs?: number;
}

/** The read-only manifest the host mounts into the agent container. */
export interface BrokerClientManifest {
  tools: BrokerClientTool[];
}

/** Optional path overrides used by tests. */
export interface BrokerClientOptions {
  socketPath?: string;
  tokenPath?: string;
  manifestPath?: string;
  env?: NodeJS.ProcessEnv;
}

interface BrokerFrame {
  type?: unknown;
  id?: unknown;
  status?: unknown;
  result?: unknown;
  code?: unknown;
  message?: unknown;
}

/** The minimal plugin context the broker client needs. */
export interface BrokerPluginContext {
  tool: {
    transform(
      callback: (editor: {
        namespace(namespace: { name: string; description: string }): void;
        add(tool: PromiseToolInfo): void;
      }) => void,
    ): Promise<{ dispose(): Promise<void> | void }>;
  };
}

/** The plugin definition the OpenCode loader expects. */
export interface BrokerPlugin {
  id: string;
  marker: string;
  setup(context: BrokerPluginContext): Promise<(() => Promise<void> | void) | void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPath(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const value = env[key];
  return value === undefined || value === "" ? fallback : value;
}

function loadManifest(file: string): BrokerClientManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Broker manifest is not readable: ${file}`, { cause: error });
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.tools)) {
    throw new Error(`Broker manifest is malformed: ${file}`);
  }
  const tools: BrokerClientTool[] = [];
  for (const entry of parsed.tools) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      entry.name === "" ||
      typeof entry.description !== "string" ||
      !isRecord(entry.input)
    ) {
      throw new Error(`Broker manifest contains an invalid tool entry: ${file}`);
    }
    tools.push({
      name: entry.name,
      description: entry.description,
      input: entry.input,
      ...(typeof entry.namespace === "string" && entry.namespace !== ""
        ? { namespace: entry.namespace }
        : {}),
      ...(typeof entry.timeoutMs === "number" && entry.timeoutMs > 0
        ? { timeoutMs: entry.timeoutMs }
        : {}),
    });
  }
  return { tools };
}

function loadToken(file: string): string {
  let token: string;
  try {
    token = readFileSync(file, "utf8").trim();
  } catch (error) {
    throw new Error(`Broker token is not readable: ${file}`, { cause: error });
  }
  if (token === "") throw new Error(`Broker token file is empty: ${file}`);
  return token;
}

class FrameStream {
  private buffer = Buffer.alloc(0);
  private frames: unknown[] = [];
  private waiter: ((frame: unknown) => void) | undefined;
  private failure: Error | undefined;
  private ended = false;

  constructor(private readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const marker = this.buffer.indexOf(0x0a);
        if (marker === -1) {
          if (this.buffer.length > BROKER_MAX_FRAME_BYTES) {
            this.fail(new Error("Broker frame is too large"));
          }
          return;
        }
        if (marker > BROKER_MAX_FRAME_BYTES) {
          this.fail(new Error("Broker frame is too large"));
          return;
        }
        const line = this.buffer.subarray(0, marker).toString("utf8").replace(/\r$/, "");
        this.buffer = this.buffer.subarray(marker + 1);
        if (line.trim() === "") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.fail(new Error("Broker frame is not valid JSON"));
          return;
        }
        this.push(parsed);
      }
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => {
      this.ended = true;
      if (this.waiter !== undefined) {
        this.waiter(undefined);
        this.waiter = undefined;
      }
    });
  }

  next(): Promise<unknown> {
    if (this.frames.length > 0) return Promise.resolve(this.frames.shift());
    if (this.failure !== undefined) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(new Error("Broker connection closed"));
    return new Promise((resolve, reject) => {
      this.waiter = (frame) => {
        this.waiter = undefined;
        if (frame === undefined) reject(new Error("Broker connection closed"));
        else resolve(frame);
      };
      if (this.failure !== undefined) {
        this.waiter = undefined;
        reject(this.failure);
      }
    });
  }

  private push(frame: unknown): void {
    if (this.waiter !== undefined) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter(frame);
      return;
    }
    this.frames.push(frame);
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

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Broker call timed out after ${milliseconds}ms`)),
      milliseconds,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function connect(socketPath: string, signal: AbortSignal): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    const socket = netConnect(socketPath);
    const onAbort = () => {
      socket.destroy();
      reject(new DOMException("The operation was aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("error", (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    socket.once("connect", () => {
      signal.removeEventListener("abort", onAbort);
      socket.removeAllListeners("error");
      socket.on("error", () => socket.destroy());
      resolve(socket);
    });
  });
}

function writeFrame(socket: Socket, value: unknown): void {
  if (socket.destroyed) return;
  socket.write(`${JSON.stringify(value)}\n`);
}

function resultOf(value: unknown): { content: string; isError?: boolean } {
  if (!isRecord(value) || typeof value.content !== "string") {
    throw new Error("Broker result is malformed");
  }
  return {
    content: value.content,
    ...(value.isError === true ? { isError: true } : {}),
  };
}

interface ToolCallContext {
  readonly signal: AbortSignal;
  readonly sessionID: string;
  readonly id: string;
  readonly progress: (update: Record<string, unknown>) => Promise<void>;
}

async function callBroker(
  tool: BrokerClientTool,
  input: unknown,
  context: ToolCallContext,
  options: { socketPath: string; token: string },
): Promise<PromiseToolResult> {
  const socket = await connect(options.socketPath, context.signal);
  const deadline = Date.now() + (tool.timeoutMs ?? BROKER_DEFAULT_TIMEOUT_MS) + BROKER_CLIENT_GRACE_MS;
  let stream: FrameStream | undefined;
  let cancelled = false;

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    writeFrame(socket, { type: "cancel", id: context.id });
    socket.destroy();
  };
  context.signal.addEventListener("abort", cancel, { once: true });

  try {
    const authenticated = await performClientHandshake(
      socket,
      options.token,
      undefined,
      { timeoutMs: BROKER_HANDSHAKE_TIMEOUT_MS },
    );
    if (!authenticated) throw new Error("Broker handshake failed");

    stream = new FrameStream(socket);
    writeFrame(socket, { type: "auth", token: options.token });
    const ready = await withTimeout(
      stream.next(),
      Math.max(1, deadline - Date.now()),
    );
    if (!isRecord(ready) || ready.type !== "ready") {
      throw new Error("Broker did not accept the session");
    }

    writeFrame(socket, {
      type: "call",
      id: context.id,
      tool: tool.name,
      input,
      sessionID: context.sessionID,
    });

    for (;;) {
      const frame = await withTimeout(
        stream.next(),
        Math.max(1, deadline - Date.now()),
      );
      if (!isRecord(frame)) throw new Error("Broker frame is malformed");
      if (frame.type === "progress" && typeof frame.status === "string") {
        void context.progress({ status: frame.status }).catch(() => undefined);
        continue;
      }
      if (frame.type === "result") {
        const result = resultOf(frame.result);
        return {
          content: result.content,
          ...(result.isError === true ? { metadata: { isError: true } } : {}),
        };
      }
      if (frame.type === "error") {
        const message =
          typeof frame.message === "string" ? frame.message : "Brokered tool failed";
        const code = typeof frame.code === "string" ? frame.code : "RUN_FAILED";
        throw new ToolError({ message, metadata: { code } });
      }
      throw new Error("Broker returned an unknown frame");
    }
  } finally {
    context.signal.removeEventListener("abort", cancel);
    socket.destroy();
  }
}

/**
 * Creates the agent-side broker plugin.
 *
 * The plugin reads the host-generated manifest and registers each tool with
 * OpenCode. Every call opens one authenticated broker connection, forwards the
 * call, relays progress and returns the host result.
 */
export function createBrokerPlugin(options: BrokerClientOptions = {}): BrokerPlugin {
  const env = options.env ?? process.env;
  const socketPath = options.socketPath ?? readPath(env, "FOUNDRY_BROKER_SOCKET", BROKER_SOCKET_PATH);
  const tokenPath = options.tokenPath ?? readPath(env, "FOUNDRY_BROKER_TOKEN_FILE", BROKER_TOKEN_PATH);
  const manifestPath =
    options.manifestPath ?? readPath(env, "FOUNDRY_BROKER_MANIFEST", BROKER_MANIFEST_PATH);

  return {
    id: BROKER_PLUGIN_ID,
    marker: BROKER_MARKER,
    async setup(context) {
      const manifest = loadManifest(manifestPath);
      if (manifest.tools.length === 0) return;
      const token = loadToken(tokenPath);

      const registration = await context.tool.transform((editor) => {
        const namespaces = new Set<string>();
        for (const tool of manifest.tools) {
          if (tool.namespace !== undefined && !namespaces.has(tool.namespace)) {
            editor.namespace({
              name: tool.namespace,
              description: `Brokered tools in the ${tool.namespace} namespace.`,
            });
            namespaces.add(tool.namespace);
          }
          editor.add({
            name: tool.name,
            description: tool.description,
            input: tool.input as unknown as Tool.ValueSchema<unknown>,
            ...(tool.namespace === undefined
              ? {}
              : { options: { namespace: tool.namespace } }),
            execute: async (input, context) =>
              callBroker(
                tool,
                input,
                {
                  signal: context.signal,
                  sessionID: context.sessionID,
                  id: String(context.id),
                  progress: (update) => context.progress(update),
                },
                { socketPath, token },
              ),
          });
        }
      });

      return () => registration.dispose();
    },
  };
}

const broker = createBrokerPlugin();

export default broker;

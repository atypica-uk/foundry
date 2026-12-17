import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { connect as netConnect, createServer as createNetServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Fiber } from "effect";
import { ServerProcess } from "@opencode/server/process";
import {
  CONTROL_SOCKET_PATH,
  CONTROL_STATE_DIRECTORY,
  resolveControlToken,
  startControlServer,
  type RunningControlServer,
} from "./control.js";
import {
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  performServerHandshake,
} from "./handshake.js";
import { proxyConfigFromEnvironment, startProxy, type RunningProxy } from "./proxy.js";
import { runBrokerSidecar } from "./broker/sidecar.js";

/** The loopback port the agent server binds inside the container. */
export const AGENT_SERVER_PORT = 4096;

/** The loopback port the generated provider config points at. */
export const AGENT_PROXY_PORT = 4097;

/** The Unix socket the host client reaches the agent server through. */
export const SERVER_SOCKET_PATH = "/run/foundry/server.sock";

/** The Unix socket the proxy container listens on. */
export const PROXY_SOCKET_PATH = "/run/foundry/proxy.sock";

/** The sqlite database path under the agent container's tmpfs `/tmp`. */
export const DEFAULT_DATABASE_PATH = "/tmp/opencode/state.db";

/** The curated, empty global config directory baked into the image. */
export const CURATED_CONFIG_DIRECTORY = "/opt/foundry/config/curated";

/** The OpenCode version record baked into the image by the Dockerfile. */
export const VERSION_FILE_PATH = "/opt/foundry/version.json";

/** The subset of process environment the container entrypoints read. */
export type ServerEnvironment = NodeJS.ProcessEnv;

/** A pair of relays bridging host Unix sockets and container loopback ports. */
export interface RelayPair {
  close(): Promise<void>;
}

/** Optional relay paths and ports for tests. */
export interface RelayOptions {
  serverPassword: string;
  serverSocket?: string;
  proxySocket?: string;
  serverPort?: number;
  proxyPort?: number;
  connectAttempts?: number;
  connectIntervalMs?: number;
  handshakeTimeoutMs?: number;
}

interface RelayClientState {
  closed: boolean;
  attempt?: Socket;
}

const DEFAULT_CONNECT_ATTEMPTS = 50;
const DEFAULT_CONNECT_INTERVAL_MS = 100;

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function removeSocket(socketPath: string): void {
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function connectWithRetry(
  socketPath: string,
  attempts: number,
  intervalMs: number,
  state: RelayClientState,
): Promise<Socket> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (state.closed) throw new Error(`Relay client closed before connecting to ${socketPath}`);
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = netConnect(socketPath);
        state.attempt = socket;
        const onError = (error: Error) => {
          socket.destroy();
          reject(error);
        };
        socket.once("error", onError);
        socket.once("connect", () => {
          socket.removeListener("error", onError);
          if (state.attempt === socket) state.attempt = undefined;
          resolve(socket);
        });
      });
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await wait(intervalMs);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Cannot connect to ${socketPath}`);
}

async function connectTcpWithRetry(
  port: number,
  host: string,
  attempts: number,
  intervalMs: number,
  state: RelayClientState,
): Promise<Socket> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (state.closed) throw new Error(`Relay client closed before connecting to ${host}:${port}`);
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = netConnect({ port, host });
        state.attempt = socket;
        const onError = (error: Error) => {
          socket.destroy();
          reject(error);
        };
        socket.once("error", onError);
        socket.once("connect", () => {
          socket.removeListener("error", onError);
          if (state.attempt === socket) state.attempt = undefined;
          resolve(socket);
        });
      });
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await wait(intervalMs);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Cannot connect to ${host}:${port}`);
}

function bridge(left: Socket, right: Socket): void {
  const destroyBoth = () => {
    left.destroy();
    right.destroy();
  };
  left.on("error", destroyBoth);
  right.on("error", destroyBoth);
  left.on("close", () => right.destroy());
  right.on("close", () => left.destroy());
  left.pipe(right);
  right.pipe(left);
}

function listen(server: Server, target: string | { port: number; host: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    const ready = () => {
      server.removeListener("error", onError);
      resolve();
    };
    if (typeof target === "string") server.listen(target, ready);
    else server.listen(target.port, target.host, ready);
  });
}

function closeServer(server: Server, sockets: ReadonlySet<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function trackClient(client: Socket, sockets: Set<Socket>): RelayClientState {
  const state: RelayClientState = { closed: false };
  sockets.add(client);
  client.once("close", () => sockets.delete(client));
  client.on("error", () => client.destroy());
  client.once("close", () => {
    state.closed = true;
    state.attempt?.destroy();
    state.attempt = undefined;
  });
  return state;
}

function relayTo(
  client: Socket,
  state: RelayClientState,
  connect: () => Promise<Socket>,
  sockets: Set<Socket>,
): void {
  connect().then(
    (upstream) => {
      if (state.closed) {
        upstream.destroy();
        return;
      }
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.on("error", () => {
        client.destroy();
        upstream.destroy();
      });
      bridge(client, upstream);
    },
    () => client.destroy(),
  );
}

/**
 * Starts both agent relays: the host-facing Unix server socket forwarding to
 * `127.0.0.1:4096`, and the loopback provider port forwarding to the proxy's
 * Unix socket.
 *
 * The server relay completes the HMAC handshake before piping any bytes. Relays
 * start before the agent server so the host may connect as soon as the socket
 * appears; connections retry briefly while the server boots.
 */
export async function startRelayPair(options: RelayOptions): Promise<RelayPair> {
  const serverSocket = options.serverSocket ?? SERVER_SOCKET_PATH;
  const proxySocket = options.proxySocket ?? PROXY_SOCKET_PATH;
  const serverPort = options.serverPort ?? AGENT_SERVER_PORT;
  const proxyPort = options.proxyPort ?? AGENT_PROXY_PORT;
  const attempts = options.connectAttempts ?? DEFAULT_CONNECT_ATTEMPTS;
  const interval = options.connectIntervalMs ?? DEFAULT_CONNECT_INTERVAL_MS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

  mkdirSync(dirname(serverSocket), { recursive: true });
  removeSocket(serverSocket);

  const sockets = new Set<Socket>();

  const serverRelay = createNetServer((client) => {
    const state = trackClient(client, sockets);
    performServerHandshake(client, options.serverPassword, {
      timeoutMs: handshakeTimeoutMs,
    }).then(
      (authenticated) => {
        if (!authenticated) {
          client.destroy();
          return;
        }
        relayTo(
          client,
          state,
          () => connectTcpWithRetry(serverPort, "127.0.0.1", attempts, interval, state),
          sockets,
        );
      },
      () => client.destroy(),
    );
  });
  const proxyRelay = createNetServer((client) => {
    const state = trackClient(client, sockets);
    relayTo(
      client,
      state,
      () => connectWithRetry(proxySocket, attempts, interval, state),
      sockets,
    );
  });

  try {
    await listen(serverRelay, serverSocket);
    await listen(proxyRelay, { port: proxyPort, host: "127.0.0.1" });
  } catch (error) {
    await closeServer(serverRelay, sockets).catch(() => undefined);
    await closeServer(proxyRelay, sockets).catch(() => undefined);
    removeSocket(serverSocket);
    throw error;
  }

  return {
    close: async () => {
      await Promise.all([
        closeServer(serverRelay, sockets).catch(() => undefined),
        closeServer(proxyRelay, sockets).catch(() => undefined),
      ]);
      removeSocket(serverSocket);
    },
  };
}

/** Resolves the server password from a mounted file or the environment. */
export function resolveServerPassword(env: ServerEnvironment = process.env): string {
  const file = env.FOUNDRY_PASSWORD_FILE;
  if (file !== undefined && file !== "") return readFileSync(file, "utf8").trim();
  const password = env.FOUNDRY_PASSWORD ?? env.OPENCODE_PASSWORD;
  if (password === undefined || password === "") {
    throw new Error("FOUNDRY_PASSWORD_FILE, FOUNDRY_PASSWORD or OPENCODE_PASSWORD is required");
  }
  return password;
}

/** Reads the generated OpenCode config content from its mount or the environment. */
export function resolveConfigContent(env: ServerEnvironment = process.env): string {
  if (env.FOUNDRY_CONFIG_CONTENT !== undefined && env.FOUNDRY_CONFIG_CONTENT !== "") {
    return env.FOUNDRY_CONFIG_CONTENT;
  }
  const file = env.FOUNDRY_CONFIG;
  if (file !== undefined && file !== "") return readFileSync(file, "utf8");
  throw new Error("FOUNDRY_CONFIG or FOUNDRY_CONFIG_CONTENT is required");
}

/**
 * Builds the `ServerProcess.start` options for the agent container.
 *
 * Project and Claude config loading stay off, the curated directory replaces
 * the global config directory, and models are never fetched from models.dev.
 */
export function createAgentServerOptions(env: ServerEnvironment = process.env) {
  return {
    password: resolveServerPassword(env),
    hostname: "127.0.0.1",
    port: AGENT_SERVER_PORT,
    database: { path: env.FOUNDRY_DB_PATH ?? DEFAULT_DATABASE_PATH },
    models: { fetch: false },
    instructions: { claude: false },
    config: {
      project: false,
      claude: false,
      directory: env.FOUNDRY_CONFIG_DIR ?? CURATED_CONFIG_DIRECTORY,
      content: resolveConfigContent(env),
    },
  };
}

/** Resolves the control state directory, ignoring an empty environment override. */
export function resolveControlStateDirectory(env: ServerEnvironment = process.env): string {
  return env.FOUNDRY_CONTROL_STATE_DIR || CONTROL_STATE_DIRECTORY;
}

/**
 * Resolves the OpenCode version the image was built with.
 *
 * Reads `FOUNDRY_VERSION_FILE`, or the baked `/opt/foundry/version.json`, and
 * returns `"unknown"` when the file is absent, unreadable or malformed. A
 * missing version must never fail readiness.
 */
export function resolveOpenCodeVersion(env: ServerEnvironment = process.env): string {
  const file = env.FOUNDRY_VERSION_FILE || VERSION_FILE_PATH;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "unknown";
    const version = (parsed as Record<string, unknown>).opencodeVersion;
    if (typeof version !== "string" || version.trim() === "") return "unknown";
    return version;
  } catch {
    return "unknown";
  }
}

function installStopHandlers(stop: (signal: NodeJS.Signals) => Promise<void>): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void stop(signal);
    });
  }
}

async function runAgent(env: ServerEnvironment): Promise<void> {
  const options = createAgentServerOptions(env);
  const control: RunningControlServer = await startControlServer({
    token: resolveControlToken(env),
    socketPath: env.FOUNDRY_CONTROL_SOCKET ?? CONTROL_SOCKET_PATH,
    stateDirectory: resolveControlStateDirectory(env),
    opencodeVersion: resolveOpenCodeVersion(env),
  });
  let relays: RelayPair;
  try {
    relays = await startRelayPair({ serverPassword: options.password });
  } catch (error) {
    await control.close().catch(() => undefined);
    throw error;
  }
  mkdirSync(dirname(options.database.path), { recursive: true });
  const program = Effect.scoped(
    Effect.gen(function* () {
      const server = yield* ServerProcess.start(options);
      console.log(
        JSON.stringify({ event: "listening", address: server.address, pid: process.pid }),
      );
      yield* Effect.never;
    }),
  );
  const fiber = Effect.runFork(program as Effect.Effect<void, never, never>);
  let stopping = false;
  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.error(JSON.stringify({ event: "stopping", signal }));
    try {
      await Effect.runPromise(Fiber.interrupt(fiber) as Effect.Effect<void, never, never>);
    } finally {
      await relays.close().catch(() => undefined);
      await control.close().catch(() => undefined);
      console.error(JSON.stringify({ event: "stopped" }));
      process.exit(0);
    }
  };
  installStopHandlers(stop);

  try {
    await Effect.runPromise(Fiber.join(fiber) as Effect.Effect<void, unknown, never>);
  } catch (error) {
    if (stopping) return;
    console.error(
      JSON.stringify({
        event: "failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    await relays.close().catch(() => undefined);
    await control.close().catch(() => undefined);
    process.exit(1);
  }
}

async function runProxy(env: ServerEnvironment): Promise<void> {
  const proxy: RunningProxy = await startProxy(proxyConfigFromEnvironment(env));
  let stopping = false;
  installStopHandlers(async (signal) => {
    if (stopping) return;
    stopping = true;
    console.error(JSON.stringify({ event: "stopping", signal }));
    await proxy.close();
    console.error(JSON.stringify({ event: "stopped" }));
    process.exit(0);
  });
  await new Promise<never>(() => undefined);
}

async function runBroker(env: ServerEnvironment): Promise<void> {
  return runBrokerSidecar({
    socketDir: env.FOUNDRY_BROKER_SOCKET_DIR || undefined,
    manifestPath: env.FOUNDRY_BROKER_MANIFEST || undefined,
    tokenFile: env.FOUNDRY_BROKER_TOKEN_FILE || undefined,
    modulesDir: env.FOUNDRY_BROKER_MODULES_DIR || undefined,
  });
}

/** Runs the container entrypoint, switching on `FOUNDRY_ROLE` (`agent` by default). */
export async function main(env: ServerEnvironment = process.env): Promise<void> {
  const role = env.FOUNDRY_ROLE ?? "agent";
  if (role === "proxy") return runProxy(env);
  if (role === "broker") return runBroker(env);
  if (role !== "agent") throw new Error(`Unknown FOUNDRY_ROLE: ${role}`);
  return runAgent(env);
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

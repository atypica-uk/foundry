import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import path from "node:path";
import {
  capabilityStateDirectory,
  capabilityStatePath,
  isValidSessionID,
  parseCapabilityState,
  serializeCapabilityState,
  type CapabilityState,
} from "./capabilityState.js";
import { performServerHandshake } from "./handshake.js";
import {
  captureRepoState,
  RepoCaptureError,
  validateRepoCapture,
  type RepoCapture,
} from "./repoCapture.js";

/** The Unix socket the agent control server listens on. */
export const CONTROL_SOCKET_PATH = "/run/foundry/control.sock";

/** The writable state root inside the agent container. */
export const CONTROL_STATE_DIRECTORY = "/run/foundry/state";

/** The read-only control token mount inside the agent container. */
export const CONTROL_TOKEN_PATH = "/opt/foundry/secrets/control-token";

/** The default deadline for the control handshake. */
export const CONTROL_HANDSHAKE_TIMEOUT_MS = 2_000;

/** The default deadline for one control request. */
export const CONTROL_REQUEST_TIMEOUT_MS = 5_000;

/** The default maximum control request body size. */
export const CONTROL_MAX_BODY_BYTES = 64 * 1024;

/** The default workspace root repository capture is confined to. */
export const CONTROL_WORKSPACE_ROOT = "/workspace";

/** The default total deadline for one repository state capture. */
export const CONTROL_CAPTURE_TIMEOUT_MS = 15_000;

/** Options for starting the agent control server. */
export interface ControlServerOptions {
  token: string;
  socketPath?: string;
  stateDirectory?: string;
  workspaceRoot?: string;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * The total deadline for one repository state capture. The host client's
   * `captureTimeoutMs` must match this value; the image server uses the default
   * unless configured.
   */
  captureTimeoutMs?: number;
  maxBodyBytes?: number;
  /**
   * The OpenCode release baked into the image, reported by `GET /health`. The
   * host cannot otherwise tell which OpenCode version the container runs.
   */
  opencodeVersion?: string;
}

/** A running control server bound to one Unix socket. */
export interface RunningControlServer {
  socketPath: string;
  stateDirectory: string;
  close(): Promise<void>;
}

class ControlRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ControlRequestError";
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function authorized(header: string | undefined, token: string): boolean {
  if (header === undefined) return false;
  const match = /^Bearer (.+)$/.exec(header);
  if (match === null) return false;
  return safeEqual(match[1]!, token);
}

function sendJSON(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
  });
  response.end(payload);
}

function sendEmpty(response: ServerResponse, status: number): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status);
  response.end();
}

function removeIfExists(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    return;
  }
}

function readBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new ControlRequestError(413, "control request body is too large"));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", (error) => reject(error));
  });
}

function writeCapabilityState(
  stateDirectory: string,
  sessionID: string,
  state: CapabilityState,
): void {
  const directory = capabilityStateDirectory(stateDirectory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const target = capabilityStatePath(stateDirectory, sessionID);
  const temporary = path.join(
    directory,
    `.${sessionID}.${randomBytes(8).toString("hex")}.tmp`,
  );
  writeFileSync(temporary, serializeCapabilityState(state), { mode: 0o600, flag: "wx" });
  try {
    chmodSync(temporary, 0o600);
    renameSync(temporary, target);
  } catch (error) {
    removeIfExists(temporary);
    throw error;
  }
}

function removeCapabilityState(stateDirectory: string, sessionID: string): void {
  try {
    unlinkSync(capabilityStatePath(stateDirectory, sessionID));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function parsePutBody(text: string): { sessionID: string; capabilities: CapabilityState } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ControlRequestError(400, "control request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ControlRequestError(400, "control request body must be an object");
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "sessionID" && key !== "capabilities") {
      throw new ControlRequestError(400, `unknown control request field: ${key}`);
    }
  }
  if (!isValidSessionID(record.sessionID)) {
    throw new ControlRequestError(400, "invalid session id");
  }
  if (!Object.hasOwn(record, "capabilities")) {
    throw new ControlRequestError(400, "capabilities are required");
  }
  let capabilities: CapabilityState;
  try {
    capabilities = parseCapabilityState(record.capabilities);
  } catch (error) {
    throw new ControlRequestError(
      400,
      error instanceof Error ? error.message : "invalid capabilities",
    );
  }
  return { sessionID: record.sessionID, capabilities };
}

function sessionFromQuery(url: URL): string {
  const sessionID = url.searchParams.get("sessionID");
  if (!isValidSessionID(sessionID)) {
    throw new ControlRequestError(400, "invalid session id");
  }
  return sessionID;
}

function parseRepoStateBody(text: string): {
  directory: string;
  capture: RepoCapture[] | "all";
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ControlRequestError(400, "control request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ControlRequestError(400, "control request body must be an object");
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "directory" && key !== "capture") {
      throw new ControlRequestError(400, `unknown control request field: ${key}`);
    }
  }
  if (typeof record.directory !== "string") {
    throw new ControlRequestError(400, "repository directory is required");
  }
  if (!Object.hasOwn(record, "capture")) {
    throw new ControlRequestError(400, "repository capture is required");
  }
  let capture: RepoCapture[] | "all";
  try {
    capture = validateRepoCapture(record.capture);
  } catch (error) {
    throw new ControlRequestError(
      400,
      error instanceof Error ? error.message : "invalid repository capture",
    );
  }
  return { directory: record.directory, capture };
}

function containedDirectory(directory: string, workspaceRoot: string): string {
  if (!path.isAbsolute(directory)) {
    throw new ControlRequestError(400, "repository directory must be absolute");
  }
  let resolved: string;
  let root: string;
  try {
    resolved = realpathSync(directory);
  } catch {
    throw new ControlRequestError(400, "repository directory is not accessible");
  }
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(resolved);
  } catch {
    throw new ControlRequestError(400, "repository directory is not accessible");
  }
  if (!info.isDirectory()) {
    throw new ControlRequestError(400, "repository directory is not a directory");
  }
  try {
    root = realpathSync(workspaceRoot);
  } catch {
    throw new ControlRequestError(500, "workspace root is not accessible");
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new ControlRequestError(400, "repository directory is outside the workspace");
  }
  return resolved;
}

interface HandlerOptions {
  token: string;
  stateDirectory: string;
  workspaceRoot: string;
  captureTimeoutMs: number;
  maxBodyBytes: number;
  opencodeVersion: string;
}

function createHandler(
  options: HandlerOptions,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    void (async () => {
      try {
        if (!authorized(request.headers.authorization, options.token)) {
          sendJSON(response, 401, { error: "unauthorized" });
          return;
        }
        const url = new URL(request.url ?? "/", "http://localhost");
        if (url.pathname === "/health") {
          if (request.method !== "GET") {
            sendJSON(response, 405, { error: "method not allowed" });
            return;
          }
          sendJSON(response, 200, { ok: true, opencodeVersion: options.opencodeVersion });
          return;
        }
        if (url.pathname === "/repo-state") {
          if (request.method !== "POST") {
            sendJSON(response, 405, { error: "method not allowed" });
            return;
          }
          let text: string;
          try {
            text = await readBody(request, options.maxBodyBytes);
          } catch (error) {
            if (error instanceof ControlRequestError && error.status === 413) {
              throw new ControlRequestError(400, error.message);
            }
            throw error;
          }
          const body = parseRepoStateBody(text);
          const directory = containedDirectory(body.directory, options.workspaceRoot);
          const controller = new AbortController();
          const abort = () => controller.abort();
          const onRequestClose = () => {
            if (!request.complete) abort();
          };
          const onResponseClose = () => {
            if (!response.writableEnded) abort();
          };
          request.once("aborted", abort);
          request.once("close", onRequestClose);
          response.once("close", onResponseClose);
          if (response.destroyed || response.writableEnded) abort();
          try {
            const state = await captureRepoState(directory, body.capture, {
              timeoutMs: options.captureTimeoutMs,
              signal: controller.signal,
            });
            sendJSON(response, 200, state);
          } catch (error) {
            if (error instanceof RepoCaptureError) {
              throw new ControlRequestError(500, error.message);
            }
            throw error;
          } finally {
            request.removeListener("aborted", abort);
            request.removeListener("close", onRequestClose);
            response.removeListener("close", onResponseClose);
          }
          return;
        }
        if (url.pathname !== "/capabilities") {
          sendJSON(response, 404, { error: "not found" });
          return;
        }
        if (request.method === "PUT") {
          const body = parsePutBody(await readBody(request, options.maxBodyBytes));
          writeCapabilityState(options.stateDirectory, body.sessionID, body.capabilities);
          sendEmpty(response, 204);
          return;
        }
        if (request.method === "DELETE") {
          removeCapabilityState(options.stateDirectory, sessionFromQuery(url));
          sendEmpty(response, 204);
          return;
        }
        sendJSON(response, 405, { error: "method not allowed" });
      } catch (error) {
        if (error instanceof ControlRequestError) {
          sendJSON(response, error.status, { error: error.message });
          return;
        }
        sendJSON(response, 500, { error: "control request failed" });
      }
    })();
  };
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

/** Resolves the control token from a mounted file or the environment. */
export function resolveControlToken(env: NodeJS.ProcessEnv = process.env): string {
  const file = env.FOUNDRY_CONTROL_TOKEN_FILE;
  if (file !== undefined && file !== "") {
    let contents: string;
    try {
      contents = readFileSync(file, "utf8");
    } catch (error) {
      throw new Error(`Control token file is not readable: ${file}`, { cause: error });
    }
    const token = contents.trim();
    if (token === "") throw new Error(`Control token file is empty: ${file}`);
    return token;
  }
  const token = env.FOUNDRY_CONTROL_TOKEN;
  if (token === undefined || token === "") {
    throw new Error("FOUNDRY_CONTROL_TOKEN_FILE or FOUNDRY_CONTROL_TOKEN is required");
  }
  return token;
}

/**
 * Starts the authenticated control server for capabilities and repository state.
 *
 * Every connection must complete the control-token handshake and every request
 * must carry `Authorization: Bearer <token>`. `PUT /capabilities` writes one
 * session file atomically at mode 0600; `DELETE /capabilities` removes it;
 * `POST /repo-state` captures a repository under `workspaceRoot`; and
 * `GET /health` reports readiness together with the baked OpenCode version.
 */
export async function startControlServer(
  options: ControlServerOptions,
): Promise<RunningControlServer> {
  if (options.token.trim() === "") throw new Error("Control token is required");
  const socketPath = options.socketPath ?? CONTROL_SOCKET_PATH;
  const stateDirectory = options.stateDirectory ?? CONTROL_STATE_DIRECTORY;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? CONTROL_HANDSHAKE_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? CONTROL_REQUEST_TIMEOUT_MS;
  const captureTimeoutMs = options.captureTimeoutMs ?? CONTROL_CAPTURE_TIMEOUT_MS;
  const workspaceRoot = options.workspaceRoot ?? CONTROL_WORKSPACE_ROOT;
  const maxBodyBytes = options.maxBodyBytes ?? CONTROL_MAX_BODY_BYTES;
  const opencodeVersion = options.opencodeVersion ?? "unknown";
  const socketTimeoutMs = Math.max(requestTimeoutMs, captureTimeoutMs + 5_000);

  mkdirSync(path.dirname(socketPath), { recursive: true });
  mkdirSync(capabilityStateDirectory(stateDirectory), { recursive: true, mode: 0o700 });
  chmodSync(capabilityStateDirectory(stateDirectory), 0o700);
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const sockets = new Set<Socket>();
  const httpServer = createHttpServer(
    createHandler({
      token: options.token,
      stateDirectory,
      workspaceRoot,
      captureTimeoutMs,
      maxBodyBytes,
      opencodeVersion,
    }),
  );
  httpServer.requestTimeout = socketTimeoutMs;
  httpServer.headersTimeout = requestTimeoutMs;
  httpServer.setTimeout(socketTimeoutMs);

  const netServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void performServerHandshake(socket, options.token, {
      timeoutMs: handshakeTimeoutMs,
    }).then((authenticated) => {
      if (!authenticated) {
        socket.destroy();
        return;
      }
      httpServer.emit("connection", socket);
      socket.resume();
    });
  });

  try {
    await listen(netServer, socketPath);
  } catch (error) {
    httpServer.close();
    removeIfExists(socketPath);
    throw error;
  }

  return {
    socketPath,
    stateDirectory,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        netServer.close(() => {
          httpServer.close(() => {
            removeIfExists(socketPath);
            resolve();
          });
        });
      }),
  };
}

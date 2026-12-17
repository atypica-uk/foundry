import http from "node:http";
import net from "node:net";
import type { Socket } from "node:net";
import type { CapabilitySet } from "../capabilities";
import { FoundryError, type FoundryErrorCode } from "../errors";
import { isRepoState, type RepoCapture, type RepoState } from "../repoState";
import {
  assertHostSocketPath,
  performClientHandshake,
  type HandshakeOptions,
} from "./handshake";

/** The default deadline for one host control request. */
export const DEFAULT_CONTROL_TIMEOUT_MS = 2_000;

/** The default deadline for the control handshake. */
export const DEFAULT_CONTROL_HANDSHAKE_TIMEOUT_MS = 2_000;

/** The default total deadline for one repository state capture. */
export const DEFAULT_CAPTURE_TIMEOUT_MS = 15_000;

/** Extra slack over the capture deadline for transport and response delivery. */
const CAPTURE_REQUEST_GRACE_MS = 5_000;

/** The maximum repository state response the client will collect. */
const MAX_CAPTURE_RESPONSE_BYTES = 16 * 1024 * 1024;

/** The session identifier shape accepted by the control server. */
/** The session identifier shape accepted by the control server. */
export const CONTROL_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The maximum accepted control session identifier length. */
export const CONTROL_MAX_SESSION_ID_LENGTH = 128;

/** Narrows a value to an acceptable control session identifier. */
export function isValidControlSessionID(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CONTROL_MAX_SESSION_ID_LENGTH &&
    CONTROL_SESSION_ID_PATTERN.test(value)
  );
}

/** Construction options for a host control client. */
export interface ControlClientOptions {
  controlSocketPath: string;
  controlToken: string;
  timeoutMs?: number;
  handshakeTimeoutMs?: number;
  /**
   * The total repository capture deadline. Keep it in step with the control
   * server's `captureTimeoutMs`; that server uses its default unless
   * configured.
   */
  captureTimeoutMs?: number;
}

/** The host surface for capabilities and repository state over the control socket. */
export interface ControlClient {
  /**
   * Probes the control socket. Resolves with the OpenCode release the agent
   * reports, or an empty object when the agent does not report one.
   */
  health(signal?: AbortSignal): Promise<{ opencodeVersion?: string }>;
  setCapabilities(
    sessionID: string,
    capabilities: CapabilitySet,
    signal?: AbortSignal,
  ): Promise<void>;
  clearCapabilities(sessionID: string, signal?: AbortSignal): Promise<void>;
  captureRepoState(
    directory: string,
    capture: RepoCapture[] | "all",
    signal?: AbortSignal,
  ): Promise<RepoState>;
}

interface ControlResponse {
  status: number;
  body: string;
}

interface RequestLimits {
  timeoutMs?: number;
  maxBytes?: number;
  code?: FoundryErrorCode;
}

function abortError(): Error {
  return new DOMException("The operation was aborted", "AbortError");
}

function controlFailed(
  code: FoundryErrorCode,
  message: string,
  cause?: unknown,
): FoundryError {
  return new FoundryError({
    code,
    message,
    kind: "environment",
    ...(cause === undefined ? {} : { cause }),
  });
}

const MAX_ERROR_DETAIL_CHARS = 200;

function responseErrorDetail(response: ControlResponse): string {
  try {
    const parsed: unknown = JSON.parse(response.body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "";
    const error = (parsed as Record<string, unknown>).error;
    if (typeof error !== "string") return "";
    const text = error.trim();
    if (text === "") return "";
    const detail =
      text.length > MAX_ERROR_DETAIL_CHARS
        ? `${text.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
        : text;
    return `: ${detail}`;
  } catch {
    return "";
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function assertSessionID(sessionID: string): void {
  if (!isValidControlSessionID(sessionID)) {
    throw controlFailed(
      "RUN_FAILED",
      `Invalid control session id: ${JSON.stringify(sessionID)}`,
    );
  }
}

function connect(
  options: ControlClientOptions,
  signal: AbortSignal,
  code: FoundryErrorCode,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    let socket: Socket | undefined;
    let settled = false;

    const finish = (error?: Error, value?: Socket) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value!);
    };

    const onAbort = () => {
      socket?.destroy();
      finish(abortError());
    };

    if (signal.aborted) {
      finish(abortError());
      return;
    }

    try {
      assertHostSocketPath(options.controlSocketPath);
    } catch (error) {
      finish(
        controlFailed(code, error instanceof Error ? error.message : String(error), error),
      );
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });

    socket = net.createConnection({ path: options.controlSocketPath });
    socket.once("error", (error) => {
      finish(controlFailed(code, `Control connection failed: ${error.message}`, error));
    });
    socket.once("connect", () => {
      const active = socket!;
      active.removeAllListeners("error");
      active.on("error", () => undefined);
      performClientHandshake(active, options.controlToken, undefined, {
        timeoutMs: options.handshakeTimeoutMs ?? DEFAULT_CONTROL_HANDSHAKE_TIMEOUT_MS,
      } satisfies HandshakeOptions).then((authenticated) => {
        if (!authenticated) {
          active.destroy();
          finish(controlFailed(code, "Control handshake failed"));
          return;
        }
        finish(undefined, active);
      });
    });
  });
}

function send(
  socket: Socket,
  method: string,
  path: string,
  body: string | undefined,
  headers: Record<string, string>,
  signal: AbortSignal,
  code: FoundryErrorCode,
  maxBytes: number,
): Promise<ControlResponse> {
  return new Promise<ControlResponse>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: ControlResponse) => {
      if (settled) return;
      settled = true;
      if (error !== undefined) {
        socket.destroy();
        reject(error);
        return;
      }
      resolve(value!);
    };

    const request = http.request({
      method,
      path,
      headers: {
        ...headers,
        host: "localhost",
        connection: "close",
        ...(body === undefined
          ? {}
          : {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
            }),
      },
      createConnection: () => socket,
      signal,
    });
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          response.destroy();
          finish(
            controlFailed(
              code,
              `Control response exceeded the ${maxBytes}-byte cap`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        finish(undefined, {
          status: response.statusCode ?? 500,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      response.on("error", (error) => {
        finish(controlFailed(code, `Control response failed: ${error.message}`, error));
      });
    });
    request.on("error", (error) => {
      finish(controlFailed(code, `Control request failed: ${error.message}`, error));
    });
    request.end(body);
  });
}

async function request(
  options: ControlClientOptions,
  method: string,
  path: string,
  body: string | undefined,
  signal?: AbortSignal,
  limits: RequestLimits = {},
): Promise<ControlResponse> {
  const code = limits.code ?? "RUN_FAILED";
  const timeoutMs = limits.timeoutMs ?? options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const maxBytes = limits.maxBytes ?? Number.POSITIVE_INFINITY;
  if (signal?.aborted) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const socket = await connect(options, controller.signal, code);
    try {
      const response = await send(
        socket,
        method,
        path,
        body,
        { authorization: `Bearer ${options.controlToken}` },
        controller.signal,
        code,
        maxBytes,
      );
      if (response.status < 200 || response.status >= 300) {
        throw controlFailed(
          code,
          `Control request ${method} ${path} failed with status ${response.status}${responseErrorDetail(response)}`,
        );
      }
      return response;
    } catch (error) {
      socket.destroy();
      throw error;
    }
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (timedOut) {
      throw controlFailed(code, `Control request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Creates a host control client for one agent control socket.
 *
 * Every request asserts the socket path, completes the control-token
 * handshake, and sends `Authorization: Bearer`; requests are bounded by a short
 * timeout. `setCapabilities` accepts the run signal so an abort can surface as
 * an aborted run; callers should invoke `clearCapabilities` without the run
 * signal so clearing after an abort still gets a fresh deadline.
 *
 * `captureRepoState` asks the agent to capture a repository state inside the
 * container. It allows the capture deadline plus transport slack, caps the
 * response at 16 MiB, validates the shape, and reports every failure except an
 * abort as a `REPO_STATE_FAILED` environment error.
 */
export function createControlClient(options: ControlClientOptions): ControlClient {
  return {
    async health(signal?: AbortSignal): Promise<{ opencodeVersion?: string }> {
      const response = await request(options, "GET", "/health", undefined, signal);
      const parsed = parseJson(response.body);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const { opencodeVersion } = parsed as Record<string, unknown>;
      return typeof opencodeVersion === "string" ? { opencodeVersion } : {};
    },
    async setCapabilities(
      sessionID: string,
      capabilities: CapabilitySet,
      signal?: AbortSignal,
    ): Promise<void> {
      assertSessionID(sessionID);
      await request(
        options,
        "PUT",
        "/capabilities",
        JSON.stringify({ sessionID, capabilities }),
        signal,
      );
    },
    async clearCapabilities(sessionID: string, signal?: AbortSignal): Promise<void> {
      assertSessionID(sessionID);
      await request(
        options,
        "DELETE",
        `/capabilities?sessionID=${encodeURIComponent(sessionID)}`,
        undefined,
        signal,
      );
    },
    async captureRepoState(
      directory: string,
      capture: RepoCapture[] | "all",
      signal?: AbortSignal,
    ): Promise<RepoState> {
      const timeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
      const response = await request(
        options,
        "POST",
        "/repo-state",
        JSON.stringify({ directory, capture }),
        signal,
        {
          timeoutMs: timeoutMs + CAPTURE_REQUEST_GRACE_MS,
          maxBytes: MAX_CAPTURE_RESPONSE_BYTES,
          code: "REPO_STATE_FAILED",
        },
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.body);
      } catch (error) {
        throw controlFailed(
          "REPO_STATE_FAILED",
          "Control repository state response was not valid JSON",
          error,
        );
      }
      if (!isRepoState(parsed)) {
        throw controlFailed(
          "REPO_STATE_FAILED",
          "Control repository state response was not a valid RepoState",
        );
      }
      return parsed;
    },
  };
}

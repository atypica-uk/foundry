import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestOptions,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Transform } from "node:stream";
import { mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { normalizeEgressPolicy, type NormalizedEgressPolicy } from "../../plugins/egress";

/** The reserved header workers use to present their per-call egress token. */
export const EGRESS_TOKEN_HEADER = "x-foundry-egress-token";

const MAX_EGRESS_HEADER_BYTES = 64 * 1024;
const MAX_EGRESS_REQUESTS_PER_CALL = 64;
const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "PRI"]);
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** A hostname resolver result used for SSRF checks and connection pinning. */
export interface ResolvedEgressAddress {
  address: string;
  family: number;
}

/** Construction options for the host-owned egress relay. */
export interface EgressRelayOptions {
  socketPath: string;
  /** Test seam for DNS resolution; defaults to `dns.promises.lookup`. */
  resolveHost?: (hostname: string) => Promise<readonly ResolvedEgressAddress[]>;
  /** Test seam for a private TLS CA used by local certificate tests. */
  ca?: string | readonly string[];
  /** Test seam that permits private resolved addresses for local pinning tests. */
  allowPrivateAddressesForTests?: boolean;
  maxHeaderBytes?: number;
}

/** One active call's egress authorization and authoritative failure callback. */
export interface EgressCallRegistration {
  tool: string;
  egress: { hosts: string[]; methods?: string[] } | undefined;
  maxEgressBytes: number;
  deadlineAt: number;
  onViolation: (message: string) => void;
}

/** A per-call egress token handle; settling invalidates it immediately. */
export interface EgressCallHandle {
  readonly token: string;
  readonly bytes: number;
  readonly violation: string | undefined;
  readonly ended: boolean;
  settle(): number;
}

/** A listening host egress relay. */
export interface RunningEgressRelay {
  socketPath: string;
  register(registration: EgressCallRegistration): EgressCallHandle;
  close(): Promise<void>;
}

interface ActiveRequest {
  abort(): void;
}

interface CallState {
  token: string;
  tool: string;
  policy: NormalizedEgressPolicy;
  maxEgressBytes: number;
  deadlineAt: number;
  onViolation: (message: string) => void;
  usedBytes: number;
  violation: string | undefined;
  ended: boolean;
  requests: number;
  active: Set<ActiveRequest>;
}

function removeSocket(socketPath: string): void {
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function rawHeaderBytes(rawHeaders: readonly string[]): number {
  let bytes = 0;
  for (const value of rawHeaders) bytes += Buffer.byteLength(value, "utf8") + 4;
  return bytes;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function isIpLiteral(hostname: string): boolean {
  return isIP(stripBrackets(hostname)) !== 0;
}

function privateIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function privateIpv6(address: string): boolean {
  const lower = stripBrackets(address).toLowerCase().split("%")[0]!;
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  if (lower.startsWith("ff")) return true;
  if (lower.startsWith("2001:db8:")) return true;
  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice("::ffff:".length);
    if (tail.includes(".")) return privateIpv4(tail);
    const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (match !== null) {
      const high = parseInt(match[1]!, 16);
      const low = parseInt(match[2]!, 16);
      return privateIpv4(
        `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`,
      );
    }
  }
  return false;
}

/** Returns whether an IP address is private, loopback, link-local, multicast or reserved. */
export function isPrivateAddress(address: string): boolean {
  const bare = stripBrackets(address);
  const family = isIP(bare);
  if (family === 4) return privateIpv4(bare);
  if (family === 6) return privateIpv6(bare);
  return true;
}

function canonicalOrigin(url: URL): string {
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  const port = url.port === "" ? defaultPort : Number(url.port);
  return `${url.protocol}//${url.hostname}:${port}`;
}

function normalizeHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(",") : value;
}

function responseHeaders(
  headers: IncomingHttpHeaders,
): Record<string, string | string[]> {
  const connectionTokens = new Set(
    (normalizeHeaderValue(headers.connection) ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token !== ""),
  );
  const result: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(lower) || connectionTokens.has(lower)) continue;
    result[name] = value;
  }
  return result;
}

function upstreamHeaders(
  headers: IncomingHttpHeaders,
  authority: string,
): Record<string, string | string[]> {
  const connectionTokens = new Set(
    (normalizeHeaderValue(headers.connection) ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token !== ""),
  );
  const result: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined) continue;
    if (
      lower === EGRESS_TOKEN_HEADER ||
      lower === "host" ||
      lower === "expect" ||
      HOP_BY_HOP.has(lower) ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    result[name] = value;
  }
  result.host = authority;
  return result;
}

function sendError(response: ServerResponse, status: number, message: string): void {
  if (response.destroyed || response.writableEnded) return;
  try {
    for (const name of response.getHeaderNames()) response.removeHeader(name);
    const payload = `${JSON.stringify({ error: message })}\n`;
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      connection: "close",
    });
    response.end(payload);
  } catch {
    response.destroy();
  }
}

function lookupFor(address: ResolvedEgressAddress) {
  return ((
    _hostname: string,
    options: unknown,
    callback?: (...args: unknown[]) => void,
  ): void => {
    const done =
      typeof options === "function"
        ? (options as (...args: unknown[]) => void)
        : callback!;
    if (
      typeof options === "object" &&
      options !== null &&
      (options as { all?: boolean }).all === true
    ) {
      done(null, [{ address: address.address, family: address.family }]);
      return;
    }
    done(null, address.address, address.family);
  }) as RequestOptions["lookup"];
}

function defaultResolveHost(hostname: string): Promise<readonly ResolvedEgressAddress[]> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

/**
 * Starts the host-owned egress relay on a Unix socket.
 *
 * The relay validates every HTTP(S) request against the active call's
 * normalized egress policy, pins DNS-resolved addresses, enforces
 * `maxEgressBytes` across all requests in the call, and invokes the
 * authoritative violation callback on policy or bound failures.
 */
export async function startEgressRelay(
  options: EgressRelayOptions,
): Promise<RunningEgressRelay> {
  const maxHeaderBytes = options.maxHeaderBytes ?? MAX_EGRESS_HEADER_BYTES;
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const calls = new Map<string, CallState>();
  let closed = false;

  mkdirSync(path.dirname(options.socketPath), { recursive: true });
  removeSocket(options.socketPath);

  const abortActive = (call: CallState): void => {
    for (const request of [...call.active]) {
      try {
        request.abort();
      } catch {}
    }
    call.active.clear();
  };

  const unregister = (call: CallState): void => {
    if (calls.get(call.token) === call) calls.delete(call.token);
  };

  const violate = (call: CallState, message: string): void => {
    if (call.ended) return;
    call.ended = true;
    call.violation = message;
    unregister(call);
    abortActive(call);
    try {
      call.onViolation(message);
    } catch {}
  };

  const settle = (call: CallState): number => {
    if (!call.ended) {
      call.ended = true;
      unregister(call);
      abortActive(call);
    }
    return call.usedBytes;
  };

  const addBytes = (call: CallState, bytes: number): boolean => {
    if (call.ended) return false;
    if (call.usedBytes + bytes > call.maxEgressBytes) {
      violate(
        call,
        `Brokered tool "${call.tool}" exceeded maxEgressBytes (${call.maxEgressBytes} bytes)`,
      );
      return false;
    }
    call.usedBytes += bytes;
    return true;
  };

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    request.pause();
    const rawToken = request.headers[EGRESS_TOKEN_HEADER];
    if (typeof rawToken !== "string" || rawToken === "") {
      sendError(response, 401, "Invalid or expired broker egress token");
      request.resume();
      return;
    }
    const call = calls.get(rawToken);
    if (call === undefined || call.ended) {
      sendError(response, 401, "Invalid or expired broker egress token");
      request.resume();
      return;
    }
    if (Date.now() > call.deadlineAt) {
      violate(call, `Brokered tool "${call.tool}" egress token expired`);
      sendError(response, 401, "Invalid or expired broker egress token");
      request.resume();
      return;
    }
    if (rawHeaderBytes(request.rawHeaders) > maxHeaderBytes) {
      violate(
        call,
        `Brokered tool "${call.tool}" request headers exceeded ${maxHeaderBytes} bytes`,
      );
      sendError(response, 431, "Egress request headers are too large");
      request.resume();
      return;
    }
    if (call.requests >= MAX_EGRESS_REQUESTS_PER_CALL) {
      violate(
        call,
        `Brokered tool "${call.tool}" exceeded the maximum egress requests per call`,
      );
      sendError(response, 429, "Too many egress requests for one call");
      request.resume();
      return;
    }

    const rawURL = request.url;
    let url: URL;
    try {
      if (typeof rawURL !== "string" || !rawURL.includes("://")) {
        throw new Error("request target must be an absolute URL");
      }
      url = new URL(rawURL);
    } catch {
      violate(call, `Brokered tool "${call.tool}" sent a malformed egress request target`);
      sendError(response, 400, "Malformed egress request target");
      request.resume();
      return;
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== ""
    ) {
      violate(
        call,
        `Brokered tool "${call.tool}" sent an invalid or credential-bearing egress target`,
      );
      sendError(response, 400, "Invalid egress request target");
      request.resume();
      return;
    }
    const method = request.method;
    if (
      method === undefined ||
      method !== method.toUpperCase() ||
      FORBIDDEN_METHODS.has(method) ||
      !call.policy.methods.has(method)
    ) {
      violate(
        call,
        `Egress method "${method ?? "unknown"}" is denied for brokered tool "${call.tool}"`,
      );
      sendError(response, 403, "Egress method denied");
      request.resume();
      return;
    }
    const origin = canonicalOrigin(url);
    if (!call.policy.origins.has(origin)) {
      violate(
        call,
        `Egress origin "${url.protocol}//${url.host}" is denied for brokered tool "${call.tool}"`,
      );
      sendError(response, 403, "Egress origin denied");
      request.resume();
      return;
    }

    const connectHost = stripBrackets(url.hostname);
    const isIp = isIP(connectHost) !== 0;
    let pinned: ResolvedEgressAddress | undefined;
    if (!isIp) {
      let addresses: readonly ResolvedEgressAddress[];
      try {
        addresses = await resolveHost(connectHost);
      } catch (error) {
        if (!call.ended) {
          sendError(
            response,
            502,
            `Egress host could not be resolved: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        request.destroy();
        return;
      }
      if (call.ended) {
        request.destroy();
        response.destroy();
        return;
      }
      if (addresses.length === 0) {
        violate(call, `Egress host "${connectHost}" did not resolve`);
        sendError(response, 502, "Egress host did not resolve");
        request.destroy();
        return;
      }
      if (
        options.allowPrivateAddressesForTests !== true &&
        addresses.some((entry) => isPrivateAddress(entry.address))
      ) {
        violate(
          call,
          `Egress host "${connectHost}" resolved to a blocked private/reserved address (SSRF guard)`,
        );
        sendError(response, 403, "Egress host resolved to a blocked address");
        request.destroy();
        return;
      }
      pinned = addresses[0]!;
    }

    call.requests += 1;
    const requestOptions: RequestOptions = {
      method,
      path: `${url.pathname}${url.search}`,
      headers: upstreamHeaders(request.headers, url.host),
      hostname: connectHost,
      port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
      agent: false,
      maxHeaderSize: maxHeaderBytes,
      ...(pinned === undefined ? {} : { lookup: lookupFor(pinned) }),
      ...(url.protocol === "https:"
        ? {
            ...(isIp ? {} : { servername: connectHost }),
            ...(options.ca === undefined ? {} : { ca: options.ca }),
          }
        : {}),
    };

    let upstreamRequest: ReturnType<typeof httpRequest> | undefined;
    let upstreamResponse: IncomingMessage | undefined;
    let cleaned = false;
    const active: ActiveRequest = {
      abort() {
        cleaned = true;
        try {
          upstreamRequest?.destroy();
        } catch {}
        try {
          upstreamResponse?.destroy();
        } catch {}
        try {
          request.destroy();
        } catch {}
        try {
          response.destroy();
        } catch {}
      },
    };
    call.active.add(active);
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      call.active.delete(active);
    };

    const failRequestStream = (message?: string): void => {
      cleanup();
      try {
        upstreamRequest?.destroy();
      } catch {}
      if (message !== undefined && !response.headersSent) {
        sendError(response, 413, message);
      } else if (!response.writableEnded) {
        response.destroy();
      }
      request.destroy();
    };

    const responseCounter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (call.ended || !addBytes(call, chunk.length)) {
          callback(new Error("egress byte limit exceeded"));
          return;
        }
        callback(null, chunk);
      },
    });
    responseCounter.on("error", () => {
      cleanup();
      try {
        upstreamResponse?.destroy();
      } catch {}
      if (!response.headersSent) {
        sendError(
          response,
          413,
          `Brokered tool "${call.tool}" exceeded maxEgressBytes (${call.maxEgressBytes} bytes)`,
        );
      } else {
        response.destroy();
      }
    });

    const requestCounter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (call.ended || !addBytes(call, chunk.length)) {
          callback(new Error("egress byte limit exceeded"));
          return;
        }
        callback(null, chunk);
      },
    });
    requestCounter.on("error", () => {
      failRequestStream(
        call.violation ??
          `Brokered tool "${call.tool}" exceeded maxEgressBytes (${call.maxEgressBytes} bytes)`,
      );
    });

    request.on("aborted", () => active.abort());
    response.on("close", () => {
      if (!response.writableEnded) active.abort();
      cleanup();
    });
    response.on("finish", cleanup);

    try {
      const requester = url.protocol === "https:" ? httpsRequest : httpRequest;
      upstreamRequest = requester(requestOptions, (upstream) => {
        upstreamResponse = upstream;
        if (call.ended || cleaned) {
          upstream.destroy();
          return;
        }
        if (rawHeaderBytes(upstream.rawHeaders) > maxHeaderBytes) {
          violate(
            call,
            `Brokered tool "${call.tool}" response headers exceeded ${maxHeaderBytes} bytes`,
          );
          upstream.destroy();
          cleanup();
          sendError(response, 502, "Upstream response headers are too large");
          return;
        }
        const status = upstream.statusCode ?? 502;
        try {
          response.statusCode = status;
          if (upstream.statusMessage !== undefined) response.statusMessage = upstream.statusMessage;
          for (const [name, value] of Object.entries(responseHeaders(upstream.headers))) {
            response.setHeader(name, value);
          }
        } catch {
          upstream.destroy();
          cleanup();
          sendError(response, 502, "Invalid upstream response headers");
          return;
        }
        upstream.on("error", () => {
          cleanup();
          if (!response.writableEnded) response.destroy();
        });
        upstream.on("aborted", () => {
          cleanup();
          if (!response.writableEnded) response.destroy();
        });
        upstream.pipe(responseCounter).pipe(response);
      });
      upstreamRequest.on("error", () => {
        cleanup();
        if (!response.headersSent && !response.writableEnded) {
          sendError(response, 502, "Upstream request failed");
        } else if (!response.writableEnded) {
          response.destroy();
        }
      });
      request.pipe(requestCounter).pipe(upstreamRequest);
    } catch (error) {
      cleanup();
      sendError(
        response,
        502,
        error instanceof Error ? error.message : "Invalid upstream request",
      );
      request.destroy();
    }
  };

  const server: HttpServer = createServer(
    { maxHeaderSize: maxHeaderBytes },
    (request, response) => {
      void handle(request, response).catch((error: unknown) => {
        sendError(
          response,
          500,
          error instanceof Error ? error.message : "Egress relay failed",
        );
      });
    },
  );
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("connect", (request, socket) => {
    const token = request.headers[EGRESS_TOKEN_HEADER];
    if (typeof token === "string") {
      const call = calls.get(token);
      if (call !== undefined) {
        violate(call, `Egress method "CONNECT" is denied for brokered tool "${call.tool}"`);
      }
    }
    socket.destroy();
  });
  server.on("upgrade", (request, socket) => {
    const token = request.headers[EGRESS_TOKEN_HEADER];
    if (typeof token === "string") {
      const call = calls.get(token);
      if (call !== undefined) {
        violate(
          call,
          `Egress protocol upgrade is denied for brokered tool "${call.tool}"`,
        );
      }
    }
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(options.socketPath, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  return {
    socketPath: options.socketPath,
    register(registration) {
      if (closed) throw new Error("Egress relay is closed");
      let token: string;
      do {
        token = randomBytes(32).toString("base64url");
      } while (calls.has(token));
      let policy: NormalizedEgressPolicy;
      try {
        policy = normalizeEgressPolicy(registration.egress);
      } catch (error) {
        throw new Error(
          error instanceof Error ? error.message : "Invalid egress policy",
          { cause: error },
        );
      }
      const call: CallState = {
        token,
        tool: registration.tool,
        policy,
        maxEgressBytes: registration.maxEgressBytes,
        deadlineAt: registration.deadlineAt,
        onViolation: registration.onViolation,
        usedBytes: 0,
        violation: undefined,
        ended: false,
        requests: 0,
        active: new Set(),
      };
      calls.set(token, call);
      return {
        get token() {
          return token;
        },
        get bytes() {
          return call.usedBytes;
        },
        get violation() {
          return call.violation;
        },
        get ended() {
          return call.ended;
        },
        settle() {
          return settle(call);
        },
      };
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      for (const call of calls.values()) {
        call.ended = true;
        abortActive(call);
      }
      calls.clear();
      return new Promise<void>((resolve) => {
        server.close(() => {
          removeSocket(options.socketPath);
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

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
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { normalizeEgressPolicy, type NormalizedEgressPolicy } from "../../plugins/egress";

/** The reserved header workers use to present their per-call egress token. */
export const EGRESS_TOKEN_HEADER = "x-foundry-egress-token";

const MAX_EGRESS_HEADER_BYTES = 64 * 1024;
const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "PRI"]);
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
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
  /**
   * Called when an oversized/malformed request cannot be attributed to a token;
   * all active calls are then failed closed.
   */
  onUnattributedViolation?: (message: string) => void;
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
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function ipv4BytesToDotted(bytes: readonly number[]): string {
  return bytes.map((byte) => String(byte)).join(".");
}

function parseIpv4Tail(value: string): [number, number] | undefined {
  const parts = value.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return undefined;
  }
  const [a, b, c, d] = octets as [number, number, number, number];
  return [(a << 8) | b, (c << 8) | d];
}

function parseIpv6Side(side: string): number[] | undefined {
  if (side === "") return [];
  const segments = side.split(":");
  if (segments.some((segment) => segment === "")) return undefined;
  const groups: number[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.includes(".")) {
      if (index !== segments.length - 1) return undefined;
      const tail = parseIpv4Tail(segment);
      if (tail === undefined) return undefined;
      groups.push(...tail);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(segment)) return undefined;
    groups.push(parseInt(segment, 16));
  }
  return groups;
}

function ipv6Bytes(address: string): number[] | undefined {
  const bare = stripBrackets(address).toLowerCase().split("%")[0]!;
  const halves = bare.split("::");
  if (halves.length > 2) return undefined;
  const left = parseIpv6Side(halves[0] ?? "");
  const right = halves.length === 2 ? parseIpv6Side(halves[1] ?? "") : [];
  if (left === undefined || right === undefined) return undefined;
  let groups: number[];
  if (halves.length === 1) {
    if (left.length !== 8) return undefined;
    groups = left;
  } else {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return undefined;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  }
  const bytes: number[] = [];
  for (const group of groups) bytes.push((group >> 8) & 0xff, group & 0xff);
  return bytes;
}

function privateIpv6(address: string): boolean {
  const bytes = ipv6Bytes(address);
  if (bytes === undefined) return true;
  if (bytes.slice(0, 12).every((byte) => byte === 0)) return true;
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return privateIpv4(ipv4BytesToDotted(bytes.slice(12)));
  }
  if (
    bytes.slice(0, 8).every((byte) => byte === 0) &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    bytes[10] === 0x00 &&
    bytes[11] === 0x00
  ) {
    return privateIpv4(ipv4BytesToDotted(bytes.slice(12)));
  }
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    if (bytes[4] === 0x00 && bytes[5] === 0x01) return true;
    if (bytes.slice(4, 12).every((byte) => byte === 0)) return true;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true;
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x00
  ) {
    return true;
  }
  if ((bytes[0]! & 0xfe) === 0xfc) return true;
  const firstGroup = (bytes[0]! << 8) | bytes[1]!;
  if ((firstGroup & 0xffc0) === 0xfe80) return true;
  if ((firstGroup & 0xffc0) === 0xfec0) return true;
  if (bytes[0] === 0xff) return true;
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x0d &&
    bytes[3] === 0xb8
  ) {
    return true;
  }
  if (
    bytes[0] === 0x01 &&
    bytes[1] === 0x00 &&
    bytes.slice(2, 8).every((byte) => byte === 0)
  ) {
    return true;
  }
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x02 &&
    bytes[4] === 0x00 &&
    bytes[5] === 0x00
  ) {
    return true;
  }
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x00 &&
    ((bytes[3]! & 0xf0) === 0x10 || (bytes[3]! & 0xf0) === 0x20)
  ) {
    return true;
  }
  if (bytes[0] === 0x3f && bytes[1] === 0xfe) return true;
  if (bytes[0] === 0x3f && bytes[1] === 0xff && (bytes[2]! & 0xf0) === 0) return true;
  if (bytes[0] === 0x5f && bytes[1] === 0x00) return true;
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

  mkdirSync(path.dirname(options.socketPath), { recursive: true, mode: 0o700 });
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
    if (request.destroyed || response.destroyed) return;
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
    const authorityStart = rawURL.indexOf("://") + 3;
    const authorityRemainder = rawURL.slice(authorityStart);
    const authorityEnd = authorityRemainder.search(/[/?#]/);
    const authority =
      authorityEnd === -1 ? authorityRemainder : authorityRemainder.slice(0, authorityEnd);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      authority.includes("@") ||
      url.hash !== "" ||
      rawURL.includes("#")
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
      if (
        call.ended ||
        request.destroyed ||
        request.aborted ||
        response.destroyed
      ) {
        request.destroy();
        response.destroy();
        return;
      }
      if (Date.now() > call.deadlineAt) {
        violate(call, `Brokered tool "${call.tool}" egress token expired`);
        sendError(response, 401, "Invalid or expired broker egress token");
        request.destroy();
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
      upstreamRequest.on("error", (error: NodeJS.ErrnoException) => {
        if (
          error.code === "HPE_HEADER_OVERFLOW" ||
          /header.*(overflow|too large)/i.test(error.message)
        ) {
          violate(
            call,
            `Brokered tool "${call.tool}" response headers exceeded ${maxHeaderBytes} bytes`,
          );
        }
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

  const parserMaxHeaderBytes = maxHeaderBytes + 64 * 1024;
  const server: HttpServer = createServer(
    { maxHeaderSize: parserMaxHeaderBytes },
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
  server.on("clientError", (error: NodeJS.ErrnoException & { rawPacket?: Buffer }, socket) => {
    if (error.code === "HPE_HEADER_OVERFLOW") {
      const raw = error.rawPacket?.toString("latin1") ?? "";
      const match = /(?:^|\r\n)x-foundry-egress-token[ \t]*:[ \t]*([^\r\n]+)/i.exec(raw);
      const token = match?.[1]?.trim();
      const call = token === undefined ? undefined : calls.get(token);
      const message =
        call === undefined
          ? `Brokered sidecar sent egress request headers exceeding ${maxHeaderBytes} bytes`
          : `Brokered tool "${call.tool}" request headers exceeded ${maxHeaderBytes} bytes`;
      if (call !== undefined) {
        violate(call, message);
      } else {
        for (const activeCall of [...calls.values()]) {
          violate(activeCall, message);
        }
        try {
          options.onUnattributedViolation?.(message);
        } catch {}
      }
    }
    socket.destroy();
  });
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

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(options.socketPath);
    });
    chmodSync(options.socketPath, 0o600);
  } catch (error) {
    server.close();
    server.closeAllConnections();
    removeSocket(options.socketPath);
    throw error;
  }
  server.on("error", (error: Error) => {
    const message = `Egress relay error: ${error.message}`;
    for (const call of [...calls.values()]) violate(call, message);
    try {
      options.onUnattributedViolation?.(message);
    } catch {}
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

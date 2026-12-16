import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import type { Socket } from "node:net";

/** The wire version prefix for the host↔agent challenge-response handshake. */
export const FOUNDRY_HANDSHAKE_VERSION = "FOUNDRY/1";

/** The default deadline for a complete handshake. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

/** The default maximum handshake line size. */
export const DEFAULT_HANDSHAKE_MAX_BYTES = 1_024;

/** Timing and size bounds for one handshake. */
export interface HandshakeOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

/** Creates a random, URL-safe challenge for one host connection. */
export function createHandshakeChallenge(): string {
  return randomBytes(32).toString("base64url");
}

/** Computes the HMAC-SHA256 digest the agent must return for a challenge. */
export function handshakeDigest(password: string, challenge: string): string {
  return createHmac("sha256", password).update(challenge).digest("base64url");
}

/** Formats the host's challenge line. */
export function handshakeRequestLine(challenge: string): string {
  return `${FOUNDRY_HANDSHAKE_VERSION} ${challenge}\n`;
}

/** Formats the agent's response line. */
export function handshakeResponseLine(password: string, challenge: string): string {
  return `${FOUNDRY_HANDSHAKE_VERSION} ${handshakeDigest(password, challenge)}\n`;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface ReadLineResult {
  line: string;
  rest: Buffer;
}

function readLine(buffer: Buffer, maxBytes: number): ReadLineResult | undefined {
  const marker = buffer.indexOf(0x0a);
  if (marker === -1) {
    if (buffer.length > maxBytes) throw new Error("handshake line is too long");
    return undefined;
  }
  if (marker > maxBytes) throw new Error("handshake line is too long");
  const line = buffer
    .subarray(0, marker)
    .toString("utf8")
    .replace(/\r$/, "");
  return { line, rest: buffer.subarray(marker + 1) };
}

/**
 * Performs the host side of the handshake on a Unix socket.
 *
 * Resolves `true` only after the agent proves knowledge of the server password
 * for this connection's challenge; extra buffered bytes are preserved and the
 * socket is destroyed on any failure.
 */
export function performClientHandshake(
  socket: Socket,
  password: string,
  challenge: string = createHandshakeChallenge(),
  options: HandshakeOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_HANDSHAKE_MAX_BYTES;

  return new Promise<boolean>((resolve) => {
    let buffer: Buffer = Buffer.alloc(0);
    let settled = false;
    const expected = handshakeDigest(password, challenge);
    const timer = setTimeout(() => finish(false), timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!ok) socket.destroy();
      resolve(ok);
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let parsed: ReadLineResult | undefined;
      try {
        parsed = readLine(buffer, maxBytes);
      } catch {
        finish(false);
        return;
      }
      if (parsed === undefined) return;
      const match = /^FOUNDRY\/1 ([A-Za-z0-9_-]{1,256})$/.exec(parsed.line);
      if (match === null || !safeEqual(match[1]!, expected)) {
        finish(false);
        return;
      }
      const rest = parsed.rest;
      finish(true);
      if (rest.length > 0) socket.unshift(rest);
    };

    const onError = () => finish(false);
    const onClose = () => finish(false);

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.write(handshakeRequestLine(challenge));
  });
}

/**
 * Performs the responder side of the handshake on a Unix socket.
 *
 * The initiator sends `FOUNDRY/1 <challenge>`; this writes the matching
 * `HMAC-SHA256(password, challenge)` response. Extra buffered bytes are
 * preserved and the socket is paused for the caller to resume.
 */
export function performServerHandshake(
  socket: Socket,
  password: string,
  options: HandshakeOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_HANDSHAKE_MAX_BYTES;

  return new Promise<boolean>((resolve) => {
    let buffer: Buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(false), timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!ok) socket.destroy();
      resolve(ok);
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let parsed: ReadLineResult | undefined;
      try {
        parsed = readLine(buffer, maxBytes);
      } catch {
        finish(false);
        return;
      }
      if (parsed === undefined) return;
      const match = /^FOUNDRY\/1 ([A-Za-z0-9_-]{1,256})$/.exec(parsed.line);
      if (match === null) {
        finish(false);
        return;
      }
      const response = handshakeResponseLine(password, match[1]!);
      const rest = parsed.rest;
      socket.pause();
      socket.write(response, () => {
        finish(true);
        if (rest.length > 0) socket.unshift(rest);
      });
    };

    const onError = () => finish(false);
    const onClose = () => finish(false);

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}


/**
 * Performs the host side of a mutual handshake: the host challenges first,
 * then the peer challenges back so the sidecar proves the token in both
 * directions.
 */
export function performMutualServerHandshake(
  socket: Socket,
  password: string,
  options: HandshakeOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_HANDSHAKE_MAX_BYTES;
  return new Promise<boolean>((resolve) => {
    let buffer: Buffer = Buffer.alloc(0);
    let settled = false;
    let stage = 0;
    const challenge = createHandshakeChallenge();
    const expected = handshakeDigest(password, challenge);
    const timer = setTimeout(() => finish(false), timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!ok) {
        socket.destroy();
        resolve(false);
        return;
      }
      socket.pause();
      resolve(true);
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        let parsed: ReadLineResult | undefined;
        try {
          parsed = readLine(buffer, maxBytes);
        } catch {
          finish(false);
          return;
        }
        if (parsed === undefined) return;
        buffer = parsed.rest;
        const match = /^FOUNDRY\/1 ([A-Za-z0-9_-]{1,256})$/.exec(parsed.line);
        if (match === null) {
          finish(false);
          return;
        }
        if (stage === 0) {
          if (!safeEqual(match[1]!, expected)) {
            finish(false);
            return;
          }
          stage = 1;
          continue;
        }
        if (stage === 1) {
          socket.write(handshakeResponseLine(password, match[1]!));
          if (buffer.length > 0) socket.unshift(buffer);
          finish(true);
          return;
        }
      }
    };

    const onError = () => finish(false);
    const onClose = () => finish(false);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.write(handshakeRequestLine(challenge));
  });
}

/**
 * Performs the peer side of a mutual handshake with the host.
 *
 * The host sends its challenge first; this replies with the HMAC and sends a
 * reciprocal challenge, then verifies the host's response.
 */
export function performMutualClientHandshake(
  socket: Socket,
  password: string,
  options: HandshakeOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_HANDSHAKE_MAX_BYTES;
  return new Promise<boolean>((resolve) => {
    let buffer: Buffer = Buffer.alloc(0);
    let settled = false;
    let stage = 0;
    const challenge = createHandshakeChallenge();
    const expected = handshakeDigest(password, challenge);
    const timer = setTimeout(() => finish(false), timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!ok) {
        socket.destroy();
        resolve(false);
        return;
      }
      socket.pause();
      resolve(true);
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        let parsed: ReadLineResult | undefined;
        try {
          parsed = readLine(buffer, maxBytes);
        } catch {
          finish(false);
          return;
        }
        if (parsed === undefined) return;
        buffer = parsed.rest;
        const match = /^FOUNDRY\/1 ([A-Za-z0-9_-]{1,256})$/.exec(parsed.line);
        if (match === null) {
          finish(false);
          return;
        }
        if (stage === 0) {
          socket.write(handshakeResponseLine(password, match[1]!));
          socket.write(handshakeRequestLine(challenge));
          stage = 1;
          continue;
        }
        if (!safeEqual(match[1]!, expected)) {
          finish(false);
          return;
        }
        if (buffer.length > 0) socket.unshift(buffer);
        finish(true);
        return;
      }
    };

    const onError = () => finish(false);
    const onClose = () => finish(false);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

/**
 * Verifies that the host socket path is a real socket, not a symlink or
 * another file type, immediately before connecting.
 */
export function assertHostSocketPath(socketPath: string): void {
  let info;
  try {
    info = lstatSync(socketPath);
  } catch (error) {
    throw new Error(`Host socket does not exist: ${socketPath}`, { cause: error });
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Host socket path must not be a symlink: ${socketPath}`);
  }
  if (!info.isSocket()) {
    throw new Error(`Host socket path is not a socket: ${socketPath}`);
  }
}

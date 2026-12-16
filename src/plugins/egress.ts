import type { Json } from "../types";

/** One normalized exact egress origin. */
export interface ParsedEgressOrigin {
  scheme: "http:" | "https:";
  hostname: string;
  port: number;
  /** Canonical `scheme://host:port` key with an explicit effective port. */
  origin: string;
  /** The Host header authority for non-default ports, otherwise the hostname. */
  authority: string;
}

/** A normalized brokered-tool egress policy. */
export interface NormalizedEgressPolicy {
  origins: ReadonlySet<string>;
  methods: ReadonlySet<string>;
}

const DEFAULT_METHODS = ["GET", "HEAD"] as const;
const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "PRI"]);
const METHOD_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Z]+$/;

function originError(message: string): never {
  throw new Error(message);
}

/**
 * Parses one sidecar egress host into an exact origin.
 *
 * Bare hosts and `host:port` entries imply HTTPS. Plaintext requires an
 * explicit `http://` origin. Userinfo, paths, queries, fragments, wildcards
 * and whitespace are rejected.
 */
export function parseEgressOrigin(value: string): ParsedEgressOrigin {
  if (value.trim() === "" || value.trim() !== value) {
    originError("egress host must be a non-empty origin without surrounding whitespace");
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    originError(`egress host "${value}" must not contain whitespace or control characters`);
  }
  if (value.includes("*")) {
    originError(`egress host "${value}" must not contain wildcards`);
  }
  if (value.includes("@")) {
    originError(`egress host "${value}" must not contain userinfo`);
  }
  const hasScheme = value.includes("://");
  let candidate: string;
  if (hasScheme) {
    const marker = value.indexOf("://");
    const scheme = value.slice(0, marker + 3).toLowerCase();
    if (scheme !== "https://" && scheme !== "http://") {
      originError(`egress host "${value}" must use http or https`);
    }
    const authority = value.slice(marker + 3);
    if (
      authority === "" ||
      authority.includes("/") ||
      authority.includes("?") ||
      authority.includes("#") ||
      authority.endsWith(":")
    ) {
      originError(`egress host "${value}" must be an exact origin without a path, query or fragment`);
    }
    candidate = `${scheme}${authority}`;
  } else {
    if (
      value.includes("/") ||
      value.includes("?") ||
      value.includes("#") ||
      value.endsWith(":")
    ) {
      originError(`egress host "${value}" must be an exact hostname or origin`);
    }
    candidate = `https://${value}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    originError(`egress host "${value}" is not a valid origin`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    originError(`egress host "${value}" must use http or https`);
  }
  if (url.username !== "" || url.password !== "") {
    originError(`egress host "${value}" must not contain userinfo`);
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    originError(`egress host "${value}" must be an exact origin without a path, query or fragment`);
  }
  if (url.hostname === "") {
    originError(`egress host "${value}" must include a hostname`);
  }
  const scheme = url.protocol as "http:" | "https:";
  const port = url.port === "" ? (scheme === "https:" ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    originError(`egress host "${value}" has an invalid port`);
  }
  const defaultPort = scheme === "https:" ? 443 : 80;
  return {
    scheme,
    hostname: url.hostname,
    port,
    origin: `${scheme}//${url.hostname}:${port}`,
    authority: port === defaultPort ? url.hostname : `${url.hostname}:${port}`,
  };
}

/** Validates one egress methods list and returns an error message or undefined. */
export function validateEgressMethods(methods: readonly string[]): string | undefined {
  if (methods.length === 0) return "methods must be non-empty";
  const seen = new Set<string>();
  for (const method of methods) {
    if (method.trim() === "" || method !== method.toUpperCase()) {
      return "methods entries must be uppercase HTTP tokens";
    }
    if (!METHOD_PATTERN.test(method)) {
      return `methods entry "${method}" is not a valid HTTP token`;
    }
    if (FORBIDDEN_METHODS.has(method)) {
      return `method "${method}" is not allowed`;
    }
    if (seen.has(method)) {
      return `method "${method}" is duplicated`;
    }
    seen.add(method);
  }
  return undefined;
}

/** Normalizes an egress declaration into exact origins and allowed methods. */
export function normalizeEgressPolicy(
  egress: { hosts: string[]; methods?: string[] } | undefined,
): NormalizedEgressPolicy {
  const origins = new Set<string>();
  for (const host of egress?.hosts ?? []) {
    origins.add(parseEgressOrigin(host).origin);
  }
  const methods = new Set<string>(
    egress?.methods === undefined ? DEFAULT_METHODS : egress.methods,
  );
  return { origins, methods };
}

const MAX_JSON_DEPTH = 32;
const MAX_OPTIONS_BYTES = 64 * 1024;

/** Returns an error message when a value is not bounded JSON, otherwise undefined. */
export function validateJsonValue(value: unknown): string | undefined {
  const active = new Set<object>();
  const visit = (current: unknown, depth: number): string | undefined => {
    if (depth > MAX_JSON_DEPTH) return `must have depth at most ${MAX_JSON_DEPTH}`;
    if (current === null || typeof current === "string" || typeof current === "boolean") {
      return undefined;
    }
    if (typeof current === "number") {
      return Number.isFinite(current) ? undefined : "must contain only finite numbers";
    }
    if (typeof current !== "object") {
      return "must be JSON-serializable (no functions, undefined or symbols)";
    }
    if (active.has(current)) return "must not contain cycles";
    const prototype = Object.getPrototypeOf(current);
    if (Array.isArray(current)) {
      active.add(current);
      try {
        for (const entry of current) {
          const issue = visit(entry, depth + 1);
          if (issue !== undefined) return issue;
        }
        return undefined;
      } finally {
        active.delete(current);
      }
    }
    if (prototype !== Object.prototype && prototype !== null) {
      return "must contain only plain objects, arrays and JSON primitives";
    }
    active.add(current);
    try {
      for (const entry of Object.values(current as Record<string, unknown>)) {
        const issue = visit(entry, depth + 1);
        if (issue !== undefined) return issue;
      }
      return undefined;
    } finally {
      active.delete(current);
    }
  };
  const issue = visit(value, 0);
  if (issue !== undefined) return issue;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return "must be JSON-serializable";
    if (Buffer.byteLength(serialized, "utf8") > MAX_OPTIONS_BYTES) {
      return `must be at most ${MAX_OPTIONS_BYTES} bytes`;
    }
  } catch {
    return "must be JSON-serializable";
  }
  return undefined;
}

/** Returns whether a JSON value is within the sidecar options size and depth bounds. */
export function isBoundedJson(value: Json): boolean {
  return validateJsonValue(value) === undefined;
}

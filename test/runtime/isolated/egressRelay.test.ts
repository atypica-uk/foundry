import { execFileSync } from "node:child_process";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server as HttpServer,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EGRESS_TOKEN_HEADER,
  isPrivateAddress,
  startEgressRelay,
  type EgressCallHandle,
  type RunningEgressRelay,
} from "../../../src/runtime/isolated/egressRelay";

const roots: string[] = [];
const relays: RunningEgressRelay[] = [];
const httpServers: HttpServer[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(realpathSync("/tmp"), "foundry-egress-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const server of httpServers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const relay of relays.splice(0)) await relay.close().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function listen(server: HttpServer, host = "127.0.0.1", port = 0): Promise<number> {
  httpServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return address.port;
}

async function makeRelay(
  options: Omit<Parameters<typeof startEgressRelay>[0], "socketPath"> = {},
): Promise<{ relay: RunningEgressRelay; socketPath: string }> {
  const socketPath = path.join(tempRoot(), "egress.sock");
  const relay = await startEgressRelay({ socketPath, ...options });
  relays.push(relay);
  return { relay, socketPath };
}

function register(
  relay: RunningEgressRelay,
  overrides: Partial<Parameters<RunningEgressRelay["register"]>[0]> = {},
): { handle: EgressCallHandle; violations: string[] } {
  const violations: string[] = [];
  const handle = relay.register({
    tool: "lookup",
    egress: { hosts: ["example.com"], methods: ["GET"] },
    maxEgressBytes: 1024 * 1024,
    deadlineAt: Date.now() + 10_000,
    onViolation: (message) => violations.push(message),
    ...overrides,
  });
  return { handle, violations };
}

interface RelayRequestResult {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

function requestRelay(
  socketPath: string,
  options: {
    target: string;
    token?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<RelayRequestResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
      ...(options.token === undefined ? {} : { [EGRESS_TOKEN_HEADER]: options.token }),
    };
    const body =
      options.body === undefined
        ? undefined
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body);
    if (body !== undefined) headers["content-length"] = String(body.length);
    const req = httpRequest(
      {
        socketPath,
        method: options.method ?? "GET",
        path: options.target,
        headers,
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: response.headers,
          }),
        );
        response.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function tlsFixture(directory: string, commonName: string, san: string): {
  key: string;
  cert: string;
} {
  const keyPath = path.join(directory, `${commonName}.key`);
  const certPath = path.join(directory, `${commonName}.crt`);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      `/CN=${commonName}`,
      "-addext",
      `subjectAltName=${san}`,
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") };
}

describe("sidecar egress relay", () => {
  it("allows configured origins/methods, rewrites Host, and counts body bytes", async () => {
    const seen: Array<{ url?: string; host?: string; method?: string; body: string }> = [];
    const server = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          url: request.url,
          host: request.headers.host,
          method: request.method,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.end("hello");
      });
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();
    const { handle, violations } = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["POST"] },
    });

    const result = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/echo?x=1`,
      token: handle.token,
      method: "POST",
      headers: { host: "evil.example" },
      body: "abc",
    });

    expect(result.status).toBe(200);
    expect(result.body).toBe("hello");
    expect(seen).toEqual([
      { url: "/echo?x=1", host: `127.0.0.1:${port}`, method: "POST", body: "abc" },
    ]);
    expect(handle.bytes).toBe(8);
    expect(violations).toEqual([]);
    expect(handle.settle()).toBe(8);
    expect(handle.ended).toBe(true);
  });

  it("denies downgrade, origin, port, method, credential and fragment violations without upstream hits", async () => {
    let hits = 0;
    const server = createHttpServer((_request, response) => {
      hits += 1;
      response.end("hit");
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();

    const downgrade = register(relay, {
      egress: { hosts: ["example.com"], methods: ["GET"] },
    });
    const deniedUpgrade = await requestRelay(socketPath, {
      target: "http://example.com/",
      token: downgrade.handle.token,
    });
    expect(deniedUpgrade.status).toBe(403);
    expect(downgrade.violations[0]).toMatch(/origin|denied/i);

    const local = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    const post = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/`,
      token: local.handle.token,
      method: "POST",
    });
    expect(post.status).toBe(403);
    expect(local.violations[0]).toMatch(/method/i);

    const other = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    const wrongPort = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port + 1}/`,
      token: other.handle.token,
    });
    expect(wrongPort.status).toBe(403);
    expect(other.violations[0]).toMatch(/origin/i);

    for (const target of [
      `http://user:pass@127.0.0.1:${port}/`,
      `http://@127.0.0.1:${port}/`,
      `http://127.0.0.1:${port}/x#fragment`,
    ]) {
      const entry = register(relay, {
        egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
      });
      const result = await requestRelay(socketPath, {
        target,
        token: entry.handle.token,
      });
      expect(result.status).toBe(400);
      expect(entry.violations[0]).toMatch(/invalid|credential|fragment|target/i);
    }

    const absent = register(relay, { egress: undefined });
    const absentResult = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/`,
      token: absent.handle.token,
    });
    expect(absentResult.status).toBe(403);
    expect(absent.violations[0]).toMatch(/origin.*denied/i);
    expect(hits).toBe(0);
  });

  it("rejects invalid, expired and settled tokens", async () => {
    const server = createHttpServer((_request, response) => response.end("ok"));
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();

    const invalid = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/`,
      token: "nope",
    });
    expect(invalid.status).toBe(401);

    const expired = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
      deadlineAt: Date.now() - 1,
    });
    const expiredResult = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/`,
      token: expired.handle.token,
    });
    expect(expiredResult.status).toBe(401);
    expect(expired.violations[0]).toMatch(/expired/i);

    const settled = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    settled.handle.settle();
    const settledResult = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/`,
      token: settled.handle.token,
    });
    expect(settledResult.status).toBe(401);
  });

  it("rejects invalid egress policies at registration", async () => {
    const { relay } = await makeRelay();
    for (const egress of [
      { hosts: ["*"] },
      { hosts: ["http://127.0.0.1"], methods: ["get"] },
      { hosts: ["http://127.0.0.1"], methods: ["TRACE"] },
      { hosts: ["http://127.0.0.1"], methods: ["GET", "GET"] },
    ]) {
      expect(() => register(relay, { egress })).toThrow(
        /wildcard|uppercase|not allowed|duplicated|egress|host|method/i,
      );
    }
  });

  it("blocks private resolution for hostname origins but allows explicit IP-literal origins", async () => {
    let hits = 0;
    const server = createHttpServer((_request, response) => {
      hits += 1;
      response.end("ok");
    });
    const port = await listen(server);

    const blockedResolve = await makeRelay({
      resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const blocked = register(blockedResolve.relay, {
      egress: { hosts: [`http://docs.test:${port}`], methods: ["GET"] },
    });
    const blockedResult = await requestRelay(blockedResolve.socketPath, {
      target: `http://docs.test:${port}/`,
      token: blocked.handle.token,
    });
    expect(blockedResult.status).toBe(403);
    expect(blocked.violations[0]).toMatch(/SSRF|private|reserved/i);
    expect(hits).toBe(0);

    const mixedResolve = await makeRelay({
      resolveHost: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    const mixed = register(mixedResolve.relay, {
      egress: { hosts: [`http://mixed.test:${port}`], methods: ["GET"] },
    });
    const mixedResult = await requestRelay(mixedResolve.socketPath, {
      target: `http://mixed.test:${port}/`,
      token: mixed.handle.token,
    });
    expect(mixedResult.status).toBe(403);
    expect(hits).toBe(0);

    const explicit = await makeRelay();
    const direct = register(explicit.relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    const directResult = await requestRelay(explicit.socketPath, {
      target: `http://127.0.0.1:${port}/`,
      token: direct.handle.token,
    });
    expect(directResult.status).toBe(200);
    expect(hits).toBe(1);
  });

  it("pins the validated resolved address for the connection", async () => {
    let hits = 0;
    const server = createHttpServer((_request, response) => {
      hits += 1;
      response.end("pinned");
    });
    const port = await listen(server);
    let resolutions = 0;
    const { relay, socketPath } = await makeRelay({
      allowPrivateAddressesForTests: true,
      resolveHost: async () => {
        resolutions += 1;
        return resolutions === 1
          ? [{ address: "127.0.0.1", family: 4 }]
          : [{ address: "127.0.0.2", family: 4 }];
      },
    });
    const { handle, violations } = register(relay, {
      egress: { hosts: [`http://rebind.test:${port}`], methods: ["GET"] },
    });
    const result = await requestRelay(socketPath, {
      target: `http://rebind.test:${port}/`,
      token: handle.token,
      headers: { host: "rebind.test" },
    });
    expect(result.status).toBe(200);
    expect(result.body).toBe("pinned");
    expect(resolutions).toBe(1);
    expect(hits).toBe(1);
    expect(violations).toEqual([]);
  });

  it("enforces maxEgressBytes across multiple requests and invalidates the token", async () => {
    const server = createHttpServer((request, response) => {
      request.resume();
      request.on("end", () => response.end("1234"));
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();
    const { handle, violations } = register(relay, {
      tool: "chatty",
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["POST"] },
      maxEgressBytes: 10,
    });
    expect(handle.token).not.toBe("");

    const first = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/one`,
      token: handle.token,
      method: "POST",
      body: "abc",
    });
    expect(first.status).toBe(200);
    expect(handle.bytes).toBe(7);

    await expect(
      requestRelay(socketPath, {
        target: `http://127.0.0.1:${port}/two`,
        token: handle.token,
        method: "POST",
        body: "abc",
      }),
    ).rejects.toThrow();
    expect(violations).toEqual([
      expect.stringMatching(/maxEgressBytes.*10/i),
    ]);
    expect(handle.ended).toBe(true);
    expect(handle.bytes).toBeLessThanOrEqual(10);

    const third = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/three`,
      token: handle.token,
    });
    expect(third.status).toBe(401);
  });

  it("aborts a request body that exceeds maxEgressBytes without forwarding the full body", async () => {
    let received = 0;
    let bodyCompleted = false;
    const server = createHttpServer((request, response) => {
      request.on("data", (chunk: Buffer) => {
        received += chunk.length;
      });
      request.on("end", () => {
        bodyCompleted = true;
        response.end("ok");
      });
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();
    const { handle, violations } = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["POST"] },
      maxEgressBytes: 16,
    });
    await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/upload`,
      token: handle.token,
      method: "POST",
      body: "x".repeat(64 * 1024),
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toBeLessThanOrEqual(16);
    expect(bodyCompleted).toBe(false);
    expect(handle.ended).toBe(true);
    expect(handle.bytes).toBeLessThanOrEqual(16);
    expect(violations[0]).toMatch(/maxEgressBytes.*16/i);
  });

  it("reuses a call token across requests and strips hop-by-hop headers", async () => {
    const received: Array<{ path?: string; headers: IncomingHttpHeaders }> = [];
    const server = createHttpServer((request, response) => {
      request.resume();
      request.on("end", () => {
        received.push({ path: request.url, headers: request.headers });
        response.setHeader("connection", "x-remove-response");
        response.setHeader("x-remove-response", "secret");
        response.setHeader("proxy-connection", "keep-alive");
        response.setHeader("x-keep-response", "yes");
        response.end("body");
      });
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();
    const { handle, violations } = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    const requestHeaders = {
      host: "evil.example",
      "x-keep": "yes",
      connection: "x-remove",
      "x-remove": "secret",
      "proxy-connection": "keep-alive",
      "proxy-authorization": "Basic secret",
      "keep-alive": "timeout=5",
    };

    for (const path of ["/one", "/two"]) {
      const result = await requestRelay(socketPath, {
        target: `http://127.0.0.1:${port}${path}`,
        token: handle.token,
        headers: requestHeaders,
      });
      expect(result.status).toBe(200);
      expect(result.body).toBe("body");
      expect(result.headers["x-keep-response"]).toBe("yes");
      expect(result.headers["x-remove-response"]).toBeUndefined();
      expect(result.headers["proxy-connection"]).toBeUndefined();
    }

    expect(handle.bytes).toBe(8);
    expect(violations).toEqual([]);
    expect(received).toHaveLength(2);
    for (const [index, entry] of received.entries()) {
      expect(entry.path).toBe(index === 0 ? "/one" : "/two");
      expect(entry.headers.host).toBe(`127.0.0.1:${port}`);
      expect(entry.headers["x-keep"]).toBe("yes");
      expect(entry.headers["x-remove"]).toBeUndefined();
      expect(entry.headers["proxy-connection"]).toBeUndefined();
      expect(entry.headers["proxy-authorization"]).toBeUndefined();
      expect(entry.headers["keep-alive"]).toBeUndefined();
      expect(entry.headers[EGRESS_TOKEN_HEADER]).toBeUndefined();
    }
  });

  it("rechecks the call deadline after async DNS resolution", async () => {
    let hits = 0;
    const server = createHttpServer((request, response) => {
      request.resume();
      request.on("end", () => {
        hits += 1;
        response.end("ok");
      });
    });
    const port = await listen(server);
    let markResolving!: () => void;
    const resolving = new Promise<void>((resolve) => {
      markResolving = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { relay, socketPath } = await makeRelay({
      allowPrivateAddressesForTests: true,
      resolveHost: async () => {
        markResolving();
        await gate;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    });
    const { handle, violations } = register(relay, {
      egress: { hosts: [`http://deadline.test:${port}`], methods: ["GET"] },
      deadlineAt: Date.now() + 30,
    });
    const pending = requestRelay(socketPath, {
      target: `http://deadline.test:${port}/slow`,
      token: handle.token,
    });
    await resolving;
    await new Promise((resolve) => setTimeout(resolve, 60));
    release();
    const result = await pending;
    expect(result.status).toBe(401);
    expect(violations[0]).toMatch(/expired/i);
    expect(hits).toBe(0);
    expect(handle.ended).toBe(true);
  });

  it("leaves a call usable when its client disconnects during DNS resolution", async () => {
    let hits = 0;
    const server = createHttpServer((request, response) => {
      request.resume();
      request.on("end", () => {
        hits += 1;
        response.end("ok");
      });
    });
    const port = await listen(server);
    let markResolving!: () => void;
    const resolving = new Promise<void>((resolve) => {
      markResolving = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { relay, socketPath } = await makeRelay({
      allowPrivateAddressesForTests: true,
      resolveHost: async () => {
        markResolving();
        await gate;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    });
    const { handle, violations } = register(relay, {
      egress: { hosts: [`http://abort.test:${port}`], methods: ["GET"] },
    });

    const socket = netConnect(socketPath);
    socket.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(
      `GET http://abort.test:${port}/first HTTP/1.1\r\nHost: abort.test\r\n${EGRESS_TOKEN_HEADER}: ${handle.token}\r\n\r\n`,
    );
    await resolving;
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.destroy();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(hits).toBe(0);
    expect(violations).toEqual([]);
    expect(handle.ended).toBe(false);
    const next = await requestRelay(socketPath, {
      target: `http://abort.test:${port}/second`,
      token: handle.token,
    });
    expect(next.status).toBe(200);
    expect(hits).toBe(1);
    expect(handle.bytes).toBe(2);
    expect(violations).toEqual([]);
  });

  it("aborts in-flight upstream requests when the relay closes", async () => {
    let upstreamClosed = false;
    let releaseStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      releaseStarted = resolve;
    });
    const server = createHttpServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("partial");
      releaseStarted();
      request.on("close", () => {
        upstreamClosed = true;
      });
      response.on("close", () => {
        upstreamClosed = true;
      });
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();
    const { handle } = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });

    const pending = requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/slow`,
      token: handle.token,
    });
    pending.catch(() => undefined);
    await started;
    const closing = relay.close();
    await expect(pending).rejects.toThrow();
    await closing;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(upstreamClosed).toBe(true);
    expect(handle.ended).toBe(true);
  });

  it("returns redirects without following them and rejects upgrades and CONNECT", async () => {
    let hits = 0;
    let redirectHits = 0;
    const server = createHttpServer((request, response) => {
      if (request.url === "/redirect") {
        redirectHits += 1;
        response.writeHead(302, { location: "/other" });
        response.end();
        return;
      }
      hits += 1;
      response.end("other");
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();
    const { handle } = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    const redirect = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/redirect`,
      token: handle.token,
    });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe("/other");
    expect(redirectHits).toBe(1);
    expect(hits).toBe(0);

    const connect = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    await new Promise<void>((resolve) => {
      const socket = netConnect(socketPath, () => {
        socket.write(
          `CONNECT http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1\r\n${EGRESS_TOKEN_HEADER}: ${connect.handle.token}\r\n\r\n`,
        );
      });
      socket.on("close", () => resolve());
      socket.on("error", () => resolve());
      socket.resume();
    });
    expect(connect.violations[0]).toMatch(/CONNECT|method|denied/i);

    const upgrade = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    await new Promise<void>((resolve) => {
      const socket = netConnect(socketPath, () => {
        socket.write(
          `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${EGRESS_TOKEN_HEADER}: ${upgrade.handle.token}\r\n\r\n`,
        );
      });
      socket.on("close", () => resolve());
      socket.on("error", () => resolve());
      socket.resume();
    });
    expect(upgrade.violations[0]).toMatch(/upgrade|denied/i);
  });

  it("aborts an in-flight upstream request when the call settles", async () => {
    let upstreamClosed = false;
    let releaseStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      releaseStarted = resolve;
    });
    const server = createHttpServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("partial");
      releaseStarted();
      request.on("close", () => {
        upstreamClosed = true;
      });
      response.on("close", () => {
        upstreamClosed = true;
      });
    });
    const port = await listen(server);
    const { relay, socketPath } = await makeRelay();
    const { handle, violations } = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });

    const pending = requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/slow`,
      token: handle.token,
    });
    pending.catch(() => undefined);
    await started;
    handle.settle();
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(violations).toEqual([]);
    expect(upstreamClosed).toBe(true);
  });

  it("validates TLS hostnames/SNI and rewrites Host for HTTPS", async () => {
    const root = tempRoot();
    const fixture = tlsFixture(root, "test.example", "DNS:test.example,IP:127.0.0.1");
    let seen: { host?: string; servername?: string; body?: string } | undefined;
    const server = createHttpsServer(
      { key: fixture.key, cert: fixture.cert },
      (request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const tlsSocket = request.socket as TLSSocket;
          seen = {
            host: request.headers.host,
            servername:
              typeof tlsSocket.servername === "string" ? tlsSocket.servername : undefined,
            body: Buffer.concat(chunks).toString("utf8"),
          };
          response.end("secure");
        });
      },
    );
    const port = await listen(server, "127.0.0.1");
    const { relay, socketPath } = await makeRelay({
      ca: fixture.cert,
      allowPrivateAddressesForTests: true,
      resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const { handle, violations } = register(relay, {
      egress: { hosts: [`https://test.example:${port}`], methods: ["POST"] },
    });
    const result = await requestRelay(socketPath, {
      target: `https://test.example:${port}/tls`,
      token: handle.token,
      method: "POST",
      headers: { host: "evil.example" },
      body: "abc",
    });
    expect(result.status).toBe(200);
    expect(result.body).toBe("secure");
    expect(seen).toEqual({
      host: `test.example:${port}`,
      servername: "test.example",
      body: "abc",
    });
    expect(violations).toEqual([]);
  });

  it("fails closed authoritatively on oversized request and response header caps", async () => {
    let hits = 0;
    const server = createHttpServer((request, response) => {
      hits += 1;
      if (request.url === "/large-response-headers") {
        response.setHeader("x-big", "a".repeat(4096));
        response.end("ok");
        return;
      }
      response.end("ok");
    });
    const port = await listen(server);
    const unattributed: string[] = [];
    const { relay, socketPath } = await makeRelay({
      maxHeaderBytes: 1024,
      onUnattributedViolation: (message) => unattributed.push(message),
    });
    const requestEntry = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    const requestHeaderResult = await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/`,
      token: requestEntry.handle.token,
      headers: { "x-big": "a".repeat(2048) },
    });
    expect(requestHeaderResult.status).toBe(431);
    expect(requestEntry.violations[0]).toMatch(/request headers exceeded 1024 bytes/i);
    expect(hits).toBe(0);

    const responseEntry = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    await requestRelay(socketPath, {
      target: `http://127.0.0.1:${port}/large-response-headers`,
      token: responseEntry.handle.token,
    }).catch(() => undefined);
    expect(responseEntry.violations[0]).toMatch(/response headers exceeded 1024 bytes/i);
    expect(responseEntry.handle.ended).toBe(true);
    expect(unattributed).toEqual([]);

    const writeOversized = (head: string): Promise<void> =>
      new Promise((resolve) => {
        const socket = netConnect(socketPath, () => {
          socket.write(head);
        });
        socket.on("close", () => resolve());
        socket.on("error", () => resolve());
        socket.resume();
      });

    const parserEntry = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    await writeOversized(
      `GET http://127.0.0.1:${port}/ HTTP/1.1\r\n${EGRESS_TOKEN_HEADER}: ${parserEntry.handle.token}\r\nHost: 127.0.0.1\r\nx-big: ${"a".repeat(150000)}\r\n\r\n`,
    );
    expect(parserEntry.violations[0]).toMatch(
      /request headers (?:exceeded|exceeding) 1024 bytes/i,
    );
    expect(parserEntry.handle.ended).toBe(true);

    const hitsBeforeUnattributed = hits;
    const unattributedEntry = register(relay, {
      egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
    });
    const unattributedBefore = unattributed.length;
    await writeOversized(
      `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: 127.0.0.1\r\nx-big: ${"a".repeat(150000)}\r\n\r\n`,
    );
    expect(unattributedEntry.violations[0]).toMatch(/request headers exceeding 1024 bytes/i);
    expect(unattributedEntry.handle.ended).toBe(true);
    expect(unattributed.length).toBe(unattributedBefore + 1);
    expect(unattributed.at(-1)).toMatch(/request headers exceeding 1024 bytes/i);
    expect(hits).toBe(hitsBeforeUnattributed);
  });

  it("rejects hostname-mismatched and untrusted TLS certificates before sending requests", async () => {
    const root = tempRoot();
    const other = tlsFixture(root, "other.example", "DNS:other.example");
    let hits = 0;
    const server = createHttpsServer(
      { key: other.key, cert: other.cert },
      (_request, response) => {
        hits += 1;
        response.end("ok");
      },
    );
    const port = await listen(server, "127.0.0.1");
    const mismatchRelay = await makeRelay({
      ca: other.cert,
      allowPrivateAddressesForTests: true,
      resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const mismatch = register(mismatchRelay.relay, {
      egress: { hosts: [`https://test.example:${port}`], methods: ["GET"] },
    });
    const mismatchResult = await requestRelay(mismatchRelay.socketPath, {
      target: `https://test.example:${port}/`,
      token: mismatch.handle.token,
    });
    expect(mismatchResult.status).toBe(502);
    expect(hits).toBe(0);

    const untrustedRelay = await makeRelay({
      allowPrivateAddressesForTests: true,
      resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const untrusted = register(untrustedRelay.relay, {
      egress: { hosts: [`https://other.example:${port}`], methods: ["GET"] },
    });
    const untrustedResult = await requestRelay(untrustedRelay.socketPath, {
      target: `https://other.example:${port}/`,
      token: untrusted.handle.token,
    });
    expect(untrustedResult.status).toBe(502);
    expect(hits).toBe(0);
  });
});

describe("isPrivateAddress", () => {
  it("classifies loopback, private, link-local, multicast, reserved and public addresses", () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.1.1",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:0:127.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b:1::1",
      "2002:7f00:1::",
      "2001:0::1",
      "fec0::1",
      "::7f00:1",
      "2001:db8::1",
      "192.88.99.1",
      "2001:10::1",
      "2001:20::1",
      "3ffe::1",
      "3fff::1",
      "5f00::1",
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of [
      "93.184.216.34",
      "8.8.8.8",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
    ]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });
});

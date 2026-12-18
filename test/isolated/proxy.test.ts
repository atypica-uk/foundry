import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  proxyConfigFromEnvironment,
  startProxy,
  type ProxyAuth,
  type ProxyConfig,
  type RunningProxy,
  type StartProxyOptions,
} from "../../isolated/src/proxy";

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Upstream {
  socketPath: string;
  requests: CapturedRequest[];
  aborted: string[];
  closed: string[];
  respond: (
    handler: (
      request: CapturedRequest,
      write: (chunk: string) => void,
      response: import("node:http").ServerResponse,
    ) => Promise<void> | void,
  ) => void;
  close(): Promise<void>;
}

interface ProxyResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  firstChunkAt?: number;
}

const TOKEN = "run-token";

let root: string;
let proxy: RunningProxy | undefined;
let upstream: Upstream | undefined;

function startUpstream(socketPath: string): Promise<Upstream> {
  const requests: CapturedRequest[] = [];
  const aborted: string[] = [];
  const closed: string[] = [];
  let handler: (
    request: CapturedRequest,
    write: (chunk: string) => void,
    response: import("node:http").ServerResponse,
  ) => Promise<void> | void = (_request, write) => {
    write("ok");
  };
  const server = createHttpServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("aborted", () => aborted.push(request.url ?? ""));
    response.on("close", () => closed.push(request.url ?? ""));
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const captured: CapturedRequest = {
        method: request.method ?? "GET",
        url: request.url ?? "/",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(captured);
      response.setHeader("content-type", "text/plain");
      void Promise.resolve(handler(captured, (chunk) => response.write(chunk), response))
        .then(() => response.end())
        .catch(() => response.destroy());
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve({
        socketPath,
        requests,
        aborted,
        closed,
        respond: (next) => {
          handler = next;
        },
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

function proxyRequest(
  socketPath: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; onChunk?: () => void } = {},
): Promise<ProxyResponse> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const request = httpRequest(
      {
        socketPath,
        path,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
      },
      (response) => {
        const chunks: Buffer[] = [];
        let firstChunkAt: number | undefined;
        response.on("data", (chunk: Buffer) => {
          if (firstChunkAt === undefined) firstChunkAt = Date.now();
          chunks.push(chunk);
          options.onChunk?.();
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
            ...(firstChunkAt === undefined ? {} : { firstChunkAt: firstChunkAt - startedAt }),
          }),
        );
      },
    );
    request.on("error", reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function route(auth: ProxyAuth, modelPaths: string[]): ProxyConfig["routes"][string] {
  return {
    baseURL: `unix:${upstream!.socketPath}`,
    auth,
    modelPaths,
  };
}

function config(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    token: TOKEN,
    socketPath: join(root, "proxy.sock"),
    credentials: {
      openai: "real-openai-key",
      anthropic: "real-anthropic-key",
      google: "real-google-key",
      openrouter: "real-openrouter-key",
      mistral: "real-mistral-key",
    },
    routes: {
      openai: route({ type: "bearer" }, ["/chat/completions", "/models"]),
      anthropic: route(
        { type: "header", header: "x-api-key", headers: { "anthropic-version": "2023-06-01" } },
        ["/messages", "/models"],
      ),
      google: route({ type: "query", parameter: "key" }, [
        "/models/*:generateContent",
        "/models/*:streamGenerateContent",
        "/models/*:countTokens",
        "/models",
      ]),
      openrouter: route({ type: "bearer" }, ["/chat/completions", "/models"]),
      mistral: route({ type: "bearer" }, ["/chat/completions", "/models"]),
    },
    ...overrides,
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "foundry-proxy-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await upstream?.close();
  upstream = undefined;
});

async function setup(
  overrides: Partial<ProxyConfig> = {},
  proxyOptions: StartProxyOptions = {},
): Promise<ProxyConfig> {
  const sockets = mkdtempSync(join(root, "run-"));
  upstream = await startUpstream(join(sockets, "upstream.sock"));
  proxy = await startProxy(
    config({ socketPath: join(sockets, "proxy.sock"), ...overrides }),
    proxyOptions,
  );
  return config({ socketPath: join(sockets, "proxy.sock"), ...overrides });
}

describe("proxy authentication and routing", () => {
  it("rejects a missing or wrong token without touching the upstream", async () => {
    const current = await setup();

    const missing = await proxyRequest(current.socketPath!, "/openai/chat/completions");
    const wrong = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers: { authorization: "Bearer wrong" },
    });

    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(upstream!.requests).toHaveLength(0);
  });

  it("rejects unknown providers and model paths", async () => {
    const current = await setup();

    const unknownProvider = await proxyRequest(current.socketPath!, "/unknown/models", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const unknownPath = await proxyRequest(current.socketPath!, "/openai/responses", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });

    expect(unknownProvider.status).toBe(404);
    expect(unknownPath.status).toBe(404);
    expect(upstream!.requests).toHaveLength(0);
  });

  it("rejects plain and encoded traversal", async () => {
    const current = await setup();

    for (const path of [
      "/openai/../chat/completions",
      "/openai/%2e%2e/chat/completions",
      "/openai/%2E%2E/chat/completions",
      "/openai/..%2fchat/completions",
      "/openai/%2fchat/completions",
      "/openai/%5c..%5cchat/completions",
      "/openai/%252e%252e/chat/completions",
      "/openai/%252fchat%252fcompletions",
      "/openai/chat%20completions",
    ]) {
      const response = await proxyRequest(current.socketPath!, path, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.status, path).toBe(400);
    }
    expect(upstream!.requests).toHaveLength(0);
  });

  it("strips the run token and hop-by-hop headers before forwarding", async () => {
    const current = await setup();
    upstream!.respond((request, write) => {
      write(JSON.stringify(request.headers));
    });

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers: {
        authorization: `Bearer ${TOKEN}`,
        connection: "keep-alive, x-remove",
        "x-remove": "secret",
        te: "trailers",
        "proxy-authorization": "Basic abc",
        "content-type": "application/json",
      },
    });

    expect(response.status).toBe(200);
    const forwarded = upstream!.requests[0];
    expect(forwarded.headers.authorization).toBe("Bearer real-openai-key");
    expect(forwarded.headers["x-remove"]).toBeUndefined();
    expect(forwarded.headers.te).toBeUndefined();
    expect(forwarded.headers["proxy-authorization"]).toBeUndefined();
    expect(JSON.stringify(forwarded.headers)).not.toContain(TOKEN);
  });

  it("injects Anthropic x-api-key and anthropic-version", async () => {
    const current = await setup();

    const response = await proxyRequest(current.socketPath!, "/anthropic/messages", {
      headers: { "x-api-key": TOKEN, "content-type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(upstream!.requests[0].headers["x-api-key"]).toBe("real-anthropic-key");
    expect(upstream!.requests[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(JSON.stringify(upstream!.requests[0].headers)).not.toContain(TOKEN);
  });

  it("replaces the Google query key and preserves other query parameters", async () => {
    const current = await setup();

    const response = await proxyRequest(
      current.socketPath!,
      "/google/models/gemini-1.5:generateContent?key=" + TOKEN + "&alt=sse",
      { headers: { "content-type": "application/json" } },
    );

    expect(response.status).toBe(200);
    const url = new URL(upstream!.requests[0].url, "http://upstream");
    expect(url.pathname).toBe("/models/gemini-1.5:generateContent");
    expect(url.searchParams.get("key")).toBe("real-google-key");
    expect(url.searchParams.get("alt")).toBe("sse");
    expect(url.searchParams.get("key")).not.toBe(TOKEN);
  });

  it("preserves Google action separators in forwarded paths", async () => {
    const current = await setup();
    upstream!.respond((request, write) => {
      write(request.url);
    });

    const requests = [
      { path: "/google/models/gemini-1.5:generateContent?key=" + TOKEN, pathname: "/models/gemini-1.5:generateContent" },
      {
        path: "/google/models/gemini-1.5:streamGenerateContent?key=" + TOKEN + "&alt=sse",
        pathname: "/models/gemini-1.5:streamGenerateContent",
      },
      { path: "/google/models/gemini-1.5:countTokens?key=" + TOKEN, pathname: "/models/gemini-1.5:countTokens" },
    ];

    for (const entry of requests) {
      const response = await proxyRequest(current.socketPath!, entry.path);
      expect(response.status, entry.path).toBe(200);
      const forwarded = new URL(response.body, "http://upstream");
      expect(forwarded.pathname).toBe(entry.pathname);
      expect(forwarded.searchParams.get("key")).toBe("real-google-key");
    }
    expect(new URL(upstream!.requests[1].url, "http://upstream").searchParams.get("alt")).toBe(
      "sse",
    );
  });

  it("accepts the run token as x-api-key and as a query key", async () => {
    const current = await setup();

    const header = await proxyRequest(current.socketPath!, "/anthropic/messages", {
      headers: { "x-api-key": TOKEN },
    });
    const query = await proxyRequest(current.socketPath!, "/google/models", {
      headers: { authorization: "Bearer " + TOKEN },
    });
    const queryToken = await proxyRequest(current.socketPath!, "/google/models?key=" + TOKEN);
    const googleHeader = await proxyRequest(current.socketPath!, "/google/models", {
      headers: { "x-goog-api-key": TOKEN },
    });

    expect(header.status).toBe(200);
    expect(query.status).toBe(200);
    expect(queryToken.status).toBe(200);
    expect(googleHeader.status).toBe(200);
  });
});

describe("proxy allowlist and streaming", () => {
  it("enforces each provider's model paths", async () => {
    const current = await setup();

    const allowed = await proxyRequest(current.socketPath!, "/openai/models", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const chat = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const google = await proxyRequest(
      current.socketPath!,
      "/google/models/gemini-1.5:generateContent",
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    const googleStream = await proxyRequest(
      current.socketPath!,
      "/google/models/gemini-1.5:streamGenerateContent?alt=sse",
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    const googleCount = await proxyRequest(
      current.socketPath!,
      "/google/models/gemini-1.5:countTokens",
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    const googleDenied = await proxyRequest(
      current.socketPath!,
      "/google/models/gemini-1.5:embedContent",
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );

    expect(allowed.status).toBe(200);
    expect(chat.status).toBe(200);
    expect(google.status).toBe(200);
    expect(googleStream.status).toBe(200);
    expect(googleCount.status).toBe(200);
    expect(googleDenied.status).toBe(404);
    expect(upstream!.requests).toHaveLength(5);
  });

  it("streams the upstream response before it completes", async () => {
    const current = await setup();
    upstream!.respond(async (_request, write) => {
      write("first;");
      await new Promise((resolve) => setTimeout(resolve, 150));
      write("second;");
    });

    let chunks = 0;
    const startedAt = Date.now();
    let firstChunkAt = 0;
    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers: { authorization: `Bearer ${TOKEN}` },
      onChunk: () => {
        chunks += 1;
        if (chunks === 1) firstChunkAt = Date.now();
      },
    });

    expect(response.status).toBe(200);
    expect(response.body).toBe("first;second;");
    expect(chunks).toBeGreaterThanOrEqual(2);
    expect(firstChunkAt - startedAt).toBeLessThan(150);
  });

  it("strips hop-by-hop response headers", async () => {
    const current = await setup();
    upstream!.respond((_request, write, response) => {
      response.setHeader("connection", "x-secret");
      response.setHeader("x-secret", "leak");
      response.setHeader("proxy-authenticate", "Basic abc");
      write("ok");
    });

    const response = await proxyRequest(current.socketPath!, "/openai/models", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });

    expect(response.status).toBe(200);
    expect(response.headers["proxy-authenticate"]).toBeUndefined();
    expect(response.headers["x-secret"]).toBeUndefined();
  });
});

describe("proxy bodies, upstream errors and startup validation", () => {
  it("forwards a POST JSON body unchanged", async () => {
    const current = await setup();
    upstream!.respond((request, write) => {
      write(
        JSON.stringify({
          method: request.method,
          body: request.body,
          contentType: request.headers["content-type"],
        }),
      );
    });

    const payload = JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "hello" }],
    });
    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    const captured = JSON.parse(response.body) as {
      method: string;
      body: string;
      contentType: string;
    };
    expect(captured.method).toBe("POST");
    expect(captured.body).toBe(payload);
    expect(captured.contentType).toBe("application/json");
    expect(upstream!.requests[0].body).toBe(payload);
  });

  it("passes non-2xx status, body and headers through", async () => {
    const current = await setup();

    for (const [status, message] of [
      [429, "slow down"],
      [500, "boom"],
    ] as const) {
      upstream!.respond((_request, write, response) => {
        response.statusCode = status;
        response.setHeader("content-type", "application/json");
        response.setHeader("x-upstream-status", String(status));
        write(JSON.stringify({ error: message }));
      });

      const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ input: message }),
      });

      expect(response.status).toBe(status);
      expect(response.body).toBe(JSON.stringify({ error: message }));
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.headers["x-upstream-status"]).toBe(String(status));
    }
  });

  it("fails boot when a route is missing its model paths", async () => {
    const current = await setup();
    (current.routes.openai as unknown as Record<string, unknown>).modelPaths = undefined;

    await expect(startProxy(current)).rejects.toThrow(/modelPaths/);
  });

  it("fails boot when an authenticated route has no credential", async () => {
    const current = await setup();
    delete current.credentials.openai;

    await expect(startProxy(current)).rejects.toThrow(/requires a credential/);
  });

  it("reads a credentials file per request and fails closed when it loses a credential", async () => {
    const credentialsFile = join(root, "credentials.json");
    const initial = {
      openai: "first-key",
      anthropic: "real-anthropic-key",
      google: "real-google-key",
      openrouter: "real-openrouter-key",
      mistral: "real-mistral-key",
    };
    writeFileSync(credentialsFile, JSON.stringify(initial));
    const current = await setup({ credentials: {}, credentialsFile });
    const headers = { authorization: `Bearer ${TOKEN}` };

    const first = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers,
    });
    expect(first.status).toBe(200);
    expect(upstream!.requests.at(-1)?.headers.authorization).toBe("Bearer first-key");

    writeFileSync(
      credentialsFile,
      JSON.stringify({ ...initial, openai: "second-key" }),
    );
    const second = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers,
    });
    expect(second.status).toBe(200);
    expect(upstream!.requests.at(-1)?.headers.authorization).toBe("Bearer second-key");

    writeFileSync(credentialsFile, "{}");
    const third = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers,
    });
    expect(third.status).toBe(400);
    expect(third.body).toContain("model credential unavailable");
  });

  it("destroys the upstream request when the client closes", async () => {
    const current = await setup();
    const request = httpRequest({
      socketPath: current.socketPath,
      path: "/openai/chat/completions",
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
    });
    request.on("error", () => undefined);
    request.write('{"partial":');
    await new Promise((resolve) => setTimeout(resolve, 50));
    request.destroy();

    const deadline = Date.now() + 1_000;
    while (upstream!.aborted.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(upstream!.aborted).toContain("/chat/completions");
  });

  it("destroys the upstream when the client closes after a complete request", async () => {
    const current = await setup();
    upstream!.respond(() => undefined);
    const request = httpRequest({
      socketPath: current.socketPath,
      path: "/openai/chat/completions",
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
    });
    request.on("error", () => undefined);
    request.end(JSON.stringify({ complete: true }));

    const deadline = Date.now() + 1_000;
    while (upstream!.requests.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(upstream!.requests).toHaveLength(1);
    request.destroy();

    const closeDeadline = Date.now() + 1_000;
    while (upstream!.closed.length === 0 && Date.now() < closeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(upstream!.closed).toContain("/chat/completions");
  });

  it("stops an in-flight upstream response when the client disconnects", async () => {
    const current = await setup();
    upstream!.respond(async (_request, write, response) => {
      while (!response.destroyed) {
        write("chunk");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    const request = httpRequest({
      socketPath: current.socketPath,
      path: "/openai/chat/completions",
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
    });
    request.on("error", () => undefined);
    const responsePromise = new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        request.once("response", resolve);
        request.once("error", reject);
      },
    );
    request.end(JSON.stringify({ complete: true }));

    const response = await responsePromise;
    await new Promise<void>((resolve) => response.once("data", () => resolve()));
    response.destroy();

    const deadline = Date.now() + 1_000;
    while (upstream!.closed.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(upstream!.closed).toContain("/chat/completions");
  });
});

async function waitForLogs(logs: string[], count: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (logs.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("proxy request diagnostics", () => {
  it("stays disabled by default", async () => {
    const logs: string[] = [];
    const current = await setup({}, { log: (line) => logs.push(line) });

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-4o", input: "secret" }),
    });

    expect(response.status).toBe(200);
    expect(logs).toEqual([]);
  });

  it("logs bounded request metadata without tokens, credentials or bodies", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    const responseBody = JSON.stringify({ ok: true, secret: "response-secret" });
    upstream!.respond((_request, write, response) => {
      response.setHeader("content-type", "application/json");
      write(responseBody);
    });
    const requestBody = JSON.stringify({
      model: "gpt-4o",
      reasoning_effort: "high",
      output_config: { effort: "high" },
      messages: [{ role: "user", content: "request-secret-prompt" }],
    });

    const response = await proxyRequest(
      current.socketPath!,
      `/openai/chat/completions?key=${TOKEN}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: requestBody,
      },
    );
    await waitForLogs(logs, 1);

    expect(response.status).toBe(200);
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      event: "proxy.request",
      method: "POST",
      providerID: "openai",
      modelPath: "/chat/completions",
      upstreamPath: "/chat/completions",
      status: 200,
      requestBytes: Buffer.byteLength(requestBody),
      responseBytes: Buffer.byteLength(responseBody),
      model: "gpt-4o",
      effort: "high",
    });
    expect(entry.durationMs).toEqual(expect.any(Number));
    const serialized = logs.join("\n");
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain("real-openai-key");
    expect(serialized).not.toContain("request-secret-prompt");
    expect(serialized).not.toContain("response-secret");
    expect(serialized).not.toContain("key=");
  });

  it("redacts query credentials and logs allowlisted reasoning fields", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    upstream!.respond((_request, write) => write("ok"));
    const requestBody = JSON.stringify({
      model: "claude-sonnet",
      output_config: { effort: "high" },
      thinking: {
        type: "enabled",
        budget_tokens: 4096,
        secret: "thinking-secret",
      },
      messages: [{ role: "user", content: "query-secret" }],
    });

    const response = await proxyRequest(
      current.socketPath!,
      `/google/models/claude-sonnet:generateContent?key=${TOKEN}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: requestBody,
      },
    );
    await waitForLogs(logs, 1);

    expect(response.status).toBe(200);
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      event: "proxy.request",
      providerID: "google",
      modelPath: "/models/claude-sonnet:generateContent",
      upstreamPath: "/models/claude-sonnet:generateContent",
      status: 200,
      model: "claude-sonnet",
      effort: "high",
      reasoning: { type: "enabled", budget_tokens: 4096 },
    });
    const serialized = logs.join("\n");
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain("real-google-key");
    expect(serialized).not.toContain("query-secret");
    expect(serialized).not.toContain("thinking-secret");
    expect(serialized).not.toContain("key=");
  });

  it("bounds oversized request diagnostics", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    upstream!.respond((_request, write) => write("ok"));
    const requestBody = JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: `${"x".repeat(80 * 1024)}body-secret` }],
    });

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: requestBody,
    });
    await waitForLogs(logs, 1);

    expect(response.status).toBe(200);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.length).toBeLessThan(4_096);
    expect(logs[0]).not.toContain("body-secret");
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry.requestBytes).toBe(Buffer.byteLength(requestBody));
    expect(entry).not.toHaveProperty("model");
  });

  it("logs rejected requests without exposing the rejected token", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    const wrongToken = "wrong-secret-token";

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers: { authorization: `Bearer ${wrongToken}` },
    });
    await waitForLogs(logs, 1);

    expect(response.status).toBe(401);
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({ event: "proxy.request", method: "GET", status: 401 });
    expect(logs[0]).not.toContain(wrongToken);
    expect(logs[0]).not.toContain(TOKEN);
  });

  it("logs metadata for non-JSON bodies without logging the body", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    const body = "plain-secret-body";
    upstream!.respond((_request, write) => write("ok"));

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "text/plain",
      },
      body,
    });
    await waitForLogs(logs, 1);

    expect(response.status).toBe(200);
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      event: "proxy.request",
      providerID: "openai",
      status: 200,
      requestBytes: Buffer.byteLength(body),
      responseBytes: 2,
    });
    expect(entry).not.toHaveProperty("model");
    expect(logs[0]).not.toContain(body);
  });

  it("scrubs the run token from echoed model metadata", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    upstream!.respond((_request, write) => write("ok"));

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `gpt-4o-${TOKEN}` }),
    });
    await waitForLogs(logs, 1);

    expect(response.status).toBe(200);
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry.model).toBe("gpt-4o-[redacted]");
    expect(logs[0]).not.toContain(TOKEN);
  });

  it("fully scrubs secrets that overlap the redaction marker", async () => {
    const logs: string[] = [];
    const shortToken = "red";
    const current = await setup(
      { token: shortToken, logRequests: true },
      { log: (line) => logs.push(line) },
    );
    upstream!.respond((_request, write) => write("ok"));

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${shortToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: `gpt-4o-${shortToken}` }),
    });
    await waitForLogs(logs, 1);

    expect(response.status).toBe(200);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({
      event: "proxy.request",
      providerID: "openai",
      status: 200,
    });
    expect(logs[0]).not.toContain(shortToken);
  });

  it("logs upstream connection failures as 502 without leaking request data", async () => {
    const sockets = mkdtempSync(join(root, "run-"));
    const logs: string[] = [];
    const current: ProxyConfig = {
      token: TOKEN,
      socketPath: join(sockets, "proxy.sock"),
      logRequests: true,
      credentials: { openai: "real-openai-key" },
      routes: {
        openai: {
          baseURL: `unix:${join(sockets, "missing.sock")}`,
          auth: { type: "bearer" },
          modelPaths: ["/chat/completions"],
        },
      },
    };
    proxy = await startProxy(current, { log: (line) => logs.push(line) });
    const body = JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "upstream-secret" }],
    });

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body,
    });
    await waitForLogs(logs, 1);

    expect(response.status).toBe(502);
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      event: "proxy.request",
      providerID: "openai",
      status: 502,
      requestBytes: Buffer.byteLength(body),
    });
    expect(logs[0]).not.toContain("upstream-secret");
    expect(logs[0]).not.toContain("real-openai-key");
    expect(logs[0]).not.toContain(TOKEN);
  });

  it("logs aborted response streams without response body data", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    upstream!.respond(async (_request, write, response) => {
      write("stream-secret-chunk");
      while (!response.destroyed) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    const request = httpRequest({
      socketPath: current.socketPath,
      path: "/openai/chat/completions",
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
    });
    request.on("error", () => undefined);
    const responsePromise = new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        request.once("response", resolve);
        request.once("error", reject);
      },
    );
    request.end(JSON.stringify({ complete: true }));

    const response = await responsePromise;
    await new Promise<void>((resolve) => response.once("data", () => resolve()));
    response.destroy();
    await waitForLogs(logs, 1);

    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      event: "proxy.request",
      providerID: "openai",
      status: 200,
      aborted: true,
    });
    expect(logs[0]).not.toContain("stream-secret-chunk");
  });

  it("counts bytes across streamed response chunks", async () => {
    const logs: string[] = [];
    const current = await setup({ logRequests: true }, { log: (line) => logs.push(line) });
    upstream!.respond(async (_request, write) => {
      write("first-secret;");
      await new Promise((resolve) => setTimeout(resolve, 50));
      write("second-secret;");
    });
    let chunks = 0;

    const response = await proxyRequest(current.socketPath!, "/openai/chat/completions", {
      headers: { authorization: `Bearer ${TOKEN}` },
      onChunk: () => {
        chunks += 1;
      },
    });
    await waitForLogs(logs, 1);

    expect(response.status).toBe(200);
    expect(response.body).toBe("first-secret;second-secret;");
    expect(chunks).toBeGreaterThanOrEqual(2);
    expect(logs).toHaveLength(1);
    const entry = JSON.parse(logs[0]!) as Record<string, unknown>;
    expect(entry.responseBytes).toBe(Buffer.byteLength("first-secret;second-secret;"));
    expect(logs[0]).not.toContain("first-secret");
    expect(logs[0]).not.toContain("second-secret");
  });

  it("parses the opt-in logging flag from the proxy environment", () => {
    const routes = {
      acme: {
        baseURL: "https://acme.test/v1",
        auth: { type: "none" },
        modelPaths: ["/chat"],
      },
    };
    const env = {
      FOUNDRY_PROXY_TOKEN: TOKEN,
      FOUNDRY_ROUTES: JSON.stringify(routes),
      FOUNDRY_CREDENTIALS: "{}",
    };
    expect(proxyConfigFromEnvironment(env).logRequests).toBeUndefined();
    expect(
      proxyConfigFromEnvironment({ ...env, FOUNDRY_PROXY_LOG_REQUESTS: "1" }).logRequests,
    ).toBe(true);
    expect(
      proxyConfigFromEnvironment({ ...env, FOUNDRY_PROXY_LOG_REQUESTS: "false" }).logRequests,
    ).toBeUndefined();
    expect(() =>
      proxyConfigFromEnvironment({ ...env, FOUNDRY_PROXY_LOG_REQUESTS: "yes" }),
    ).toThrow(/FOUNDRY_PROXY_LOG_REQUESTS/);
  });
});

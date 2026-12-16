import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkerFetch } from "../../isolated/src/broker/worker";

const SHORT_TMP = realpathSync("/tmp");
const roots: string[] = [];
const servers: HttpServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function startSocketServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ socketPath: string }> {
  const root = mkdtempSync(path.join(SHORT_TMP, "foundry-worker-fetch-"));
  roots.push(root);
  const socketPath = path.join(root, "egress.sock");
  const server = createHttpServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return { socketPath };
}

describe("broker worker fetch", () => {
  it("sends absolute-form requests with the reserved token and streams bodies", async () => {
    let seen:
      | {
          method?: string;
          url?: string;
          headers: Record<string, string | string[] | undefined>;
          body: string;
        }
      | undefined;
    const { socketPath } = await startSocketServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen = {
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        response.writeHead(200, { "content-type": "text/plain", "x-echo": "yes" });
        response.end("pong");
      });
    });
    const fetcher = createWorkerFetch(socketPath, "egress-token-secret");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed"));
        controller.close();
      },
    });
    const response = await fetcher("http://docs.example:8443/v1/items?q=1", {
      method: "POST",
      headers: {
        authorization: "Bearer model-secret",
        "x-foundry-egress-token": "spoofed",
        "x-custom": "kept",
        "content-length": "999",
      },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-echo")).toBe("yes");
    expect(await response.text()).toBe("pong");
    expect(seen).toMatchObject({
      method: "POST",
      url: "http://docs.example:8443/v1/items?q=1",
      body: "streamed",
    });
    expect(seen?.headers.authorization).toBe("Bearer model-secret");
    expect(seen?.headers["x-custom"]).toBe("kept");
    expect(seen?.headers["x-foundry-egress-token"]).toBe("egress-token-secret");
    expect(seen?.headers["content-length"]).toBeUndefined();
  });

  it("rejects already-aborted and in-flight aborted fetches", async () => {
    let hits = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const { socketPath } = await startSocketServer((request) => {
      hits += 1;
      request.resume();
      markStarted();
    });
    const fetcher = createWorkerFetch(socketPath, "egress-token-secret");

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      fetcher("http://docs.example:8443/never", { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(hits).toBe(0);

    const controller = new AbortController();
    const pending = fetcher("http://docs.example:8443/slow", { signal: controller.signal });
    pending.catch(() => undefined);
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(hits).toBe(1);
  });
});

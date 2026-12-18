import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const fixture = fileURLToPath(new URL("../fixtures/embedded-exit.mjs", import.meta.url));

function startMockProvider() {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "test-model", object: "model" }] }));
        return;
      }
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        res.end();
        return;
      }
      let model = "test-model";
      try {
        const parsed = JSON.parse(body) as { model?: unknown };
        if (typeof parsed.model === "string") model = parsed.model;
      } catch {}
      const created = Math.floor(Date.now() / 1000);
      const chunk = {
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
      };
      const stop = {
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify(stop)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise<{ server: ReturnType<typeof createServer>; port: number }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Mock provider did not bind to a TCP port");
      }
      resolve({ server, port: address.port });
    });
  });
}

describe("embedded host process exit", () => {
  it("exits naturally after running and closing Foundry with a workspace", async () => {
    const { server, port } = await startMockProvider();
    const workspace = await mkdtemp(path.join(tmpdir(), "foundry-embedded-exit-"));
    try {
      await writeFile(
        path.join(workspace, "opencode.json"),
        JSON.stringify({
          providers: {
            mock: {
              name: "Mock",
              package: "@opencode/ai/providers/openai-compatible",
              settings: {
                baseURL: `http://127.0.0.1:${port}/v1`,
                apiKey: "test",
              },
              models: {
                "test-model": {
                  name: "Test",
                  limit: { context: 100_000, output: 8_000 },
                  cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }],
                },
              },
            },
          },
        }),
      );
      await writeFile(path.join(workspace, "example.txt"), "hello\n");

      const child = spawn(process.execPath, [fixture], {
        cwd: workspace,
        env: {
          ...process.env,
          FOUNDRY_TEST_WORKSPACE: workspace,
          FOUNDRY_TEST_PORT: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let closed = false;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.includes("CLOSED ")) closed = true;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(
              new Error(
                `Embedded host process did not exit after close.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
              ),
            );
          }, 20_000);
          child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.on("exit", (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        },
      );

      expect(closed, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(true);
      expect(stdout).toContain("CLOSED completed");
      expect(result).toEqual({ code: 0, signal: null });
    } finally {
      server.close();
      server.closeAllConnections?.();
      await rm(workspace, { recursive: true, force: true });
    }
  }, 30_000);
});

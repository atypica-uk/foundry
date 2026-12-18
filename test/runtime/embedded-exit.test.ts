import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

function isolatedEnv(home: string, workspace: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("OPENCODE_")) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    FOUNDRY_TEST_WORKSPACE: workspace,
    FOUNDRY_TEST_PORT: String(port),
  };
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 2_000);
  });
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    });
  });
  child.kill("SIGKILL");
  await Promise.race([closed, timeout]);
}

describe("embedded host process exit", () => {
  it("exits naturally after running and closing Foundry with a workspace", async () => {
    const { server, port } = await startMockProvider();
    const root = await mkdtemp(path.join(tmpdir(), "foundry-embedded-exit-"));
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    let child: ChildProcess | undefined;
    try {
      await mkdir(workspace);
      await mkdir(home);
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

      const spawned = spawn(process.execPath, [fixture], {
        cwd: workspace,
        env: isolatedEnv(home, workspace, port),
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = spawned;
      let stdout = "";
      let stderr = "";
      let closed = false;
      spawned.stdout.setEncoding("utf8");
      spawned.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.includes("CLOSED ")) closed = true;
      });
      spawned.stderr.setEncoding("utf8");
      spawned.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            spawned.kill("SIGKILL");
          }, 20_000);
          spawned.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          spawned.once("close", (code, signal) => {
            clearTimeout(timer);
            if (timedOut) {
              reject(
                new Error(
                  `Embedded host process did not exit after close.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
                ),
              );
              return;
            }
            resolve({ code, signal });
          });
        },
      );

      expect(closed, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(true);
      expect(stdout).toContain("CLOSED completed");
      expect(result).toEqual({ code: 0, signal: null });
    } finally {
      await stopChild(child);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

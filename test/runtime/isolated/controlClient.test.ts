import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type Socket } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CAPTURE_TIMEOUT_MS,
  DEFAULT_CONTROL_TIMEOUT_MS,
  createControlClient,
  type ControlClient,
} from "../../../src/runtime/isolated/controlClient";
import { FoundryError } from "../../../src/runtime/errors";
import { startControlServer, type RunningControlServer } from "../../../isolated/src/control";
import { capabilityStateDirectory } from "../../../isolated/src/capabilityState";
import { performServerHandshake } from "../../../isolated/src/handshake";

const TOKEN = "control-token-secret";
const SESSION = "ses_client_1";

interface HangingServer {
  socketPath: string;
  close(): Promise<void>;
}

let root = "";
let stateDirectory = "";
let workspaceRoot = "";
let servers: Array<RunningControlServer | HangingServer> = [];

beforeEach(() => {
  root = mkdtempSync(path.join(realpathSync("/tmp"), "foundry-control-client-"));
  stateDirectory = path.join(root, "state");
  workspaceRoot = path.join(root, "workspace");
  mkdirSync(workspaceRoot);
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  if (root !== "") rmSync(root, { recursive: true, force: true });
  root = "";
});

function startClient(socketPath: string): { client: ControlClient } {
  return {
    client: createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 500,
      handshakeTimeoutMs: 500,
    }),
  };
}

async function startServer(
  options: { captureTimeoutMs?: number; opencodeVersion?: string } = {},
): Promise<{ client: ControlClient; socketPath: string }> {
  const socketPath = path.join(root, "control.sock");
  const server = await startControlServer({
    token: TOKEN,
    socketPath,
    stateDirectory,
    workspaceRoot,
    ...options,
  });
  servers.push(server);
  return {
    client: createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 500,
      handshakeTimeoutMs: 500,
      captureTimeoutMs: options.captureTimeoutMs ?? 2_000,
    }),
    socketPath,
  };
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
}

function initRepo(): string {
  const repo = path.join(workspaceRoot, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(path.join(repo, "tracked.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

async function startResponder(status: number, body: string): Promise<string> {
  const socketPath = path.join(root, `responder-${Date.now()}-${Math.random()}.sock`);
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void performServerHandshake(socket, TOKEN).then((authenticated) => {
      if (!authenticated) {
        socket.destroy();
        return;
      }
      socket.on("error", () => {});
      let buffer = "";
      let responded = false;
      socket.on("data", (chunk: Buffer) => {
        if (responded) return;
        buffer += chunk.toString("latin1");
        if (!buffer.includes("\r\n\r\n")) return;
        responded = true;
        const payload = Buffer.from(body, "utf8");
        socket.write(
          `HTTP/1.1 ${status} ${status === 200 ? "OK" : "Error"}\r\ncontent-type: application/json\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`,
        );
        socket.end(payload);
      });
      socket.resume();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  servers.push({
    socketPath,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  });
  return socketPath;
}

function expectRepoFailed(error: unknown): FoundryError {
  expect(error).toBeInstanceOf(FoundryError);
  const foundry = error as FoundryError;
  expect(foundry.code).toBe("REPO_STATE_FAILED");
  expect(foundry.kind).toBe("environment");
  return foundry;
}

async function startHangingServer(): Promise<string> {
  const socketPath = path.join(root, "hanging.sock");
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void performServerHandshake(socket, TOKEN);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  servers.push({
    socketPath,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  });
  return socketPath;
}

function expectRunFailed(error: unknown): FoundryError {
  expect(error).toBeInstanceOf(FoundryError);
  const foundry = error as FoundryError;
  expect(foundry.code).toBe("RUN_FAILED");
  expect(foundry.kind).toBe("environment");
  return foundry;
}

describe("createControlClient", () => {
  it("writes capability state over the authenticated control socket", async () => {
    const { client } = await startServer();

    await client.setCapabilities(SESSION, {
      tools: ["read"],
      paths: ["/workspace/sub"],
      allowShell: false,
    });

    const file = path.join(capabilityStateDirectory(stateDirectory), `${SESSION}.json`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      tools: ["read"],
      paths: ["/workspace/sub"],
      allowShell: false,
    });
  });

  it("clears capability state and treats an unknown session as success", async () => {
    const { client } = await startServer();

    await client.setCapabilities(SESSION, { tools: [] });
    await client.clearCapabilities(SESSION);
    await expect(client.clearCapabilities("ses_missing")).resolves.toBeUndefined();

    expect(readdirSync(capabilityStateDirectory(stateDirectory))).toEqual([]);
  });

  it("probes health and reports the baked OpenCode version", async () => {
    const { client } = await startServer({ opencodeVersion: "2.5.0" });

    await expect(client.health()).resolves.toEqual({ opencodeVersion: "2.5.0" });
  });

  it("tolerates an /health body without opencodeVersion", async () => {
    const socketPath = await startResponder(200, JSON.stringify({ ok: true }));
    const { client } = await startClient(socketPath);

    await expect(client.health()).resolves.toEqual({});
  });

  it("tolerates an empty /health body", async () => {
    const socketPath = await startResponder(200, "");
    const { client } = await startClient(socketPath);

    await expect(client.health()).resolves.toEqual({});
  });

  it("tolerates a non-JSON /health body", async () => {
    const socketPath = await startResponder(200, "ok");
    const { client } = await startClient(socketPath);

    await expect(client.health()).resolves.toEqual({});
  });

  it("captures repository state over the authenticated control socket", async () => {
    const { client } = await startServer();
    const repo = initRepo();
    writeFileSync(path.join(repo, "tracked.txt"), "two\n");
    writeFileSync(path.join(repo, "new.txt"), "new\n");
    const head = git(repo, ["rev-parse", "HEAD"]).trim();

    const state = await client.captureRepoState(repo, "all");

    expect(state.dirty).toBe(true);
    expect(state.head).toBe(head);
    expect(state.status).toContain("tracked.txt");
    expect(state.changedFiles).toEqual(expect.arrayContaining(["tracked.txt", "new.txt"]));
    expect(state.diff).toContain("+two");
  });

  it("maps a capture rejection by the server to REPO_STATE_FAILED", async () => {
    const { client } = await startServer();
    const outside = path.join(path.dirname(workspaceRoot), "outside");
    mkdirSync(outside);

    const error = await client.captureRepoState(outside, "all").catch((value: unknown) => value);

    expectRepoFailed(error);
  });

  it("rejects the wrong control token with REPO_STATE_FAILED", async () => {
    const { socketPath } = await startServer();
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: "wrong-token",
      timeoutMs: 500,
      handshakeTimeoutMs: 500,
    });

    const error = await client
      .captureRepoState(path.join(workspaceRoot, "repo"), "all")
      .catch((value: unknown) => value);
    expect(expectRepoFailed(error).message).toContain("handshake");
  });

  it("rejects a missing or non-socket control path with REPO_STATE_FAILED", async () => {
    const missing = createControlClient({
      controlSocketPath: path.join(root, "missing.sock"),
      controlToken: TOKEN,
    });
    const file = path.join(root, "not-a-socket");
    writeFileSync(file, "regular file");
    const regular = createControlClient({
      controlSocketPath: file,
      controlToken: TOKEN,
    });

    const missingError = await missing
      .captureRepoState(path.join(workspaceRoot, "repo"), "all")
      .catch((value: unknown) => value);
    const regularError = await regular
      .captureRepoState(path.join(workspaceRoot, "repo"), "all")
      .catch((value: unknown) => value);

    expect(expectRepoFailed(missingError).message).toContain("Host socket");
    expect(expectRepoFailed(regularError).message).toContain("not a socket");
  });

  it("rejects an invalid capture response body", async () => {
    const invalidJSON = await startResponder(200, "not json");
    const invalidShape = await startResponder(
      200,
      JSON.stringify({ dirty: "yes", status: "", changedFiles: [] }),
    );

    for (const socketPath of [invalidJSON, invalidShape]) {
      const client = createControlClient({
        controlSocketPath: socketPath,
        controlToken: TOKEN,
        timeoutMs: 500,
        handshakeTimeoutMs: 500,
      });
      const error = await client
        .captureRepoState(path.join(workspaceRoot, "repo"), "all")
        .catch((value: unknown) => value);
      expectRepoFailed(error);
    }
  });

  it("rejects a non-success status with REPO_STATE_FAILED", async () => {
    const socketPath = await startResponder(500, JSON.stringify({ error: "capture failed" }));
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 500,
      handshakeTimeoutMs: 500,
    });

    const error = await client
      .captureRepoState(path.join(workspaceRoot, "repo"), "all")
      .catch((value: unknown) => value);
    const message = expectRepoFailed(error).message;
    expect(message).toContain("status 500");
    expect(message).toContain("capture failed");
  });

  it("bounds the server error detail in the failure message", async () => {
    const detail = "x".repeat(300);
    const socketPath = await startResponder(500, JSON.stringify({ error: detail }));
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 500,
      handshakeTimeoutMs: 500,
    });

    const error = await client
      .captureRepoState(path.join(workspaceRoot, "repo"), "all")
      .catch((value: unknown) => value);

    const message = expectRepoFailed(error).message;
    expect(message).toContain(`${"x".repeat(200)}…`);
    expect(message).not.toContain("x".repeat(201));
  });

  it("caps a capture response at 16 MiB", async () => {
    const oversized = JSON.stringify({
      dirty: false,
      status: "",
      changedFiles: [],
      diff: "x".repeat(16 * 1024 * 1024 + 1),
    });
    const socketPath = await startResponder(200, oversized);
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 500,
      handshakeTimeoutMs: 500,
    });

    const error = await client
      .captureRepoState(path.join(workspaceRoot, "repo"), "all")
      .catch((value: unknown) => value);
    expect(expectRepoFailed(error).message).toMatch(/exceeded/i);
  });

  it("rejects before connecting when a capture signal is already aborted", async () => {
    const { client } = await startServer();
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.captureRepoState(path.join(workspaceRoot, "repo"), "all", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("surfaces an abort during a capture as AbortError", async () => {
    const socketPath = await startHangingServer();
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 5_000,
      handshakeTimeoutMs: 500,
      captureTimeoutMs: 10_000,
    });
    const controller = new AbortController();
    const pending = client.captureRepoState(
      path.join(workspaceRoot, "repo"),
      "all",
      controller.signal,
    );
    setTimeout(() => controller.abort(), 50);

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("bounds a capture with the capture deadline", async () => {
    const socketPath = await startHangingServer();
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 100,
      handshakeTimeoutMs: 500,
      captureTimeoutMs: 1,
    });
    const started = Date.now();

    const error = await client
      .captureRepoState(path.join(workspaceRoot, "repo"), "all")
      .catch((value: unknown) => value);

    expect(expectRepoFailed(error).message).toContain("timed out after 5001ms");
    expect(Date.now() - started).toBeLessThan(7_000);
  }, 10_000);

  it("rejects the wrong control token before any request", async () => {
    const { socketPath } = await startServer();
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: "wrong-token",
      timeoutMs: 500,
      handshakeTimeoutMs: 500,
    });

    const error = await client.health().catch((value: unknown) => value);
    expect(expectRunFailed(error).message).toContain("handshake");
  });

  it("rejects a missing control path", async () => {
    const client = createControlClient({
      controlSocketPath: path.join(root, "missing.sock"),
      controlToken: TOKEN,
      timeoutMs: 500,
    });

    const error = await client.health().catch((value: unknown) => value);
    expect(expectRunFailed(error).message).toContain("Host socket");
  });

  it("rejects a regular file at the control path", async () => {
    const file = path.join(root, "not-a-socket");
    writeFileSync(file, "regular file");
    const client = createControlClient({
      controlSocketPath: file,
      controlToken: TOKEN,
      timeoutMs: 500,
    });

    const error = await client.health().catch((value: unknown) => value);
    expect(expectRunFailed(error).message).toContain("not a socket");
  });

  it("rejects an invalid session id without connecting", async () => {
    const client = createControlClient({
      controlSocketPath: path.join(root, "missing.sock"),
      controlToken: TOKEN,
    });

    const error = await client
      .setCapabilities("../escape", { tools: [] })
      .catch((value: unknown) => value);
    expect(expectRunFailed(error).message).toContain("Invalid control session id");
  });

  it("bounds a request with a short timeout", async () => {
    const socketPath = await startHangingServer();
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 100,
      handshakeTimeoutMs: 100,
    });
    const started = Date.now();

    const error = await client.health().catch((value: unknown) => value);

    expect(expectRunFailed(error).message).toContain("timed out after 100ms");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("rejects before connecting when the signal is already aborted", async () => {
    const { client } = await startServer();
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.setCapabilities(SESSION, { tools: [] }, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("surfaces an abort during a set as AbortError", async () => {
    const socketPath = await startHangingServer();
    const client = createControlClient({
      controlSocketPath: socketPath,
      controlToken: TOKEN,
      timeoutMs: 5_000,
      handshakeTimeoutMs: 500,
    });
    const controller = new AbortController();
    const pending = client.setCapabilities(SESSION, { tools: [] }, controller.signal);
    setTimeout(() => controller.abort(), 50);

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("documents a short default timeout and the capture default", () => {
    expect(DEFAULT_CONTROL_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    expect(DEFAULT_CAPTURE_TIMEOUT_MS).toBe(15_000);
  });
});

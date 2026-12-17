import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTROL_CAPTURE_TIMEOUT_MS,
  CONTROL_SOCKET_PATH,
  CONTROL_STATE_DIRECTORY,
  CONTROL_TOKEN_PATH,
  CONTROL_WORKSPACE_ROOT,
  resolveControlToken,
  startControlServer,
  type RunningControlServer,
} from "../../isolated/src/control";
import { resolveOpenCodeVersion } from "../../isolated/src/server";
import {
  MAX_SESSION_ID_LENGTH,
  capabilityStateDirectory,
  capabilityStatePath,
  isValidSessionID,
  parseCapabilityState,
} from "../../isolated/src/capabilityState";
import { performClientHandshake } from "../../isolated/src/handshake";

const TOKEN = "control-token-secret";

interface RawRequest {
  method: string;
  path: string;
  body?: string;
  authorization?: string;
}

interface RawResponse {
  status: number;
  body: string;
}

function readAll(socket: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("end", () => resolve(Buffer.concat(chunks)));
    socket.once("close", () => resolve(Buffer.concat(chunks)));
  });
}

function parseResponse(raw: Buffer): RawResponse {
  const headerEnd = raw.indexOf("\r\n\r\n");
  if (headerEnd === -1) throw new Error("response has no header terminator");
  const lines = raw.subarray(0, headerEnd).toString("latin1").split("\r\n");
  const status = Number.parseInt(lines[0]?.split(" ")[1] ?? "0", 10);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon !== -1) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  let body = raw.subarray(headerEnd + 4);
  const length = headers["content-length"];
  if (length !== undefined) body = body.subarray(0, Number(length));
  return { status, body: body.toString("utf8") };
}

function rawRequest(
  socketPath: string,
  token: string,
  request: RawRequest,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const socket = netConnect(socketPath);
    socket.once("error", reject);
    socket.once("connect", () => {
      void (async () => {
        try {
          if (!(await performClientHandshake(socket, token, "control-test"))) {
            throw new Error("handshake failed");
          }
          const headers: string[] = [
            `${request.method} ${request.path} HTTP/1.1`,
            "host: localhost",
            "connection: close",
          ];
          if (request.authorization !== undefined) {
            headers.push(`authorization: ${request.authorization}`);
          }
          if (request.body !== undefined) {
            headers.push("content-type: application/json");
            headers.push(`content-length: ${Buffer.byteLength(request.body)}`);
          }
          socket.write(`${headers.join("\r\n")}\r\n\r\n${request.body ?? ""}`);
          resolve(parseResponse(await readAll(socket)));
        } catch (error) {
          socket.destroy();
          reject(error);
        }
      })();
    });
  });
}

function rawRequestWithoutHandshake(socketPath: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const socket = netConnect(socketPath);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("control server did not close an unauthenticated connection"));
    }, 1_000);
    const finish = () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    };
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", finish);
    socket.once("close", finish);
    socket.once("connect", () => {
      socket.write("GET /health HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n");
    });
  });
}

function versionFileFor(contents: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), "foundry-version-"));
  versions.push(directory);
  const file = path.join(directory, "version.json");
  writeFileSync(file, contents);
  return file;
}

async function getHealth(contents: string): Promise<unknown> {
  const versionFile = versionFileFor(contents);
  const { socketPath } = await startServer({
    opencodeVersion: resolveOpenCodeVersion({ FOUNDRY_VERSION_FILE: versionFile }),
  });
  const response = await rawRequest(socketPath, TOKEN, {
    method: "GET",
    path: "/health",
    authorization: `Bearer ${TOKEN}`,
  });
  expect(response.status).toBe(200);
  return JSON.parse(response.body);
}

let root = "";
const servers: RunningControlServer[] = [];
const versions: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await server.close();
  if (root !== "") rmSync(root, { recursive: true, force: true });
  for (const directory of versions.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  root = "";
});

interface StartServerOptions {
  maxBodyBytes?: number;
  workspaceRoot?: string;
  captureTimeoutMs?: number;
  requestTimeoutMs?: number;
  opencodeVersion?: string;
}

async function startServer(options: StartServerOptions = {}): Promise<{
  server: RunningControlServer;
  socketPath: string;
  stateDirectory: string;
  workspaceRoot: string;
}> {
  root = mkdtempSync(path.join(tmpdir(), "foundry-control-"));
  const socketPath = path.join(root, "control.sock");
  const stateDirectory = path.join(root, "state");
  const workspaceRoot = options.workspaceRoot ?? path.join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const server = await startControlServer({
    token: TOKEN,
    socketPath,
    stateDirectory,
    workspaceRoot,
    ...options,
  });
  servers.push(server);
  return { server, socketPath, stateDirectory, workspaceRoot };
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

function initRepo(directory: string): string {
  mkdirSync(directory, { recursive: true });
  git(directory, ["init", "-q", "-b", "main"]);
  writeFileSync(path.join(directory, "tracked.txt"), "one\n");
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "initial"]);
  return directory;
}

function repoStateRequest(socketPath: string, body: string, authorization?: string) {
  return rawRequest(socketPath, TOKEN, {
    method: "POST",
    path: "/repo-state",
    body,
    ...(authorization === undefined ? {} : { authorization }),
  });
}

function capsFile(stateDirectory: string, sessionID: string): string {
  return capabilityStatePath(stateDirectory, sessionID);
}

describe("control server", () => {
  it("serves health with the handshake and bearer token", async () => {
    const { socketPath } = await startServer();

    const response = await rawRequest(socketPath, TOKEN, {
      method: "GET",
      path: "/health",
      authorization: `Bearer ${TOKEN}`,
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true, opencodeVersion: "unknown" });
  });

  it("reports opencodeVersion in /health", async () => {
    const body = await getHealth(JSON.stringify({ opencodeVersion: "2.5.0" }));
    expect(body).toEqual({ ok: true, opencodeVersion: "2.5.0" });
  });

  it("reports unknown when no version is available", async () => {
    const { socketPath } = await startServer({
      opencodeVersion: resolveOpenCodeVersion({
        FOUNDRY_VERSION_FILE: "/nonexistent/version.json",
      }),
    });
    const response = await rawRequest(socketPath, TOKEN, {
      method: "GET",
      path: "/health",
      authorization: `Bearer ${TOKEN}`,
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true, opencodeVersion: "unknown" });
  });

  it("rejects requests without a bearer token or with the wrong one", async () => {
    const { socketPath } = await startServer();

    for (const authorization of [undefined, "Bearer wrong-token", "Basic abc"]) {
      const response = await rawRequest(socketPath, TOKEN, {
        method: "GET",
        path: "/health",
        ...(authorization === undefined ? {} : { authorization }),
      });
      expect(response.status).toBe(401);
    }
  });

  it("closes a connection that sends HTTP without the handshake", async () => {
    const { socketPath } = await startServer();

    const received = await rawRequestWithoutHandshake(socketPath);

    expect(received.length).toBe(0);
  });

  it("rejects a connection that fails the control-token handshake", async () => {
    const { socketPath } = await startServer();
    const socket = netConnect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("connect", () => resolve());
    });

    await expect(performClientHandshake(socket, "wrong-token")).resolves.toBe(false);
    socket.destroy();
  });

  it("writes a validated state file atomically at mode 0600", async () => {
    const { socketPath, stateDirectory } = await startServer();
    const capabilities = {
      tools: ["read"],
      paths: ["/workspace"],
      allowShell: false,
    };

    const response = await rawRequest(socketPath, TOKEN, {
      method: "PUT",
      path: "/capabilities",
      body: JSON.stringify({ sessionID: "ses_1", capabilities }),
      authorization: `Bearer ${TOKEN}`,
    });

    expect(response.status).toBe(204);
    const file = capsFile(stateDirectory, "ses_1");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(capabilities);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(capabilityStateDirectory(stateDirectory))).toEqual(["ses_1.json"]);
  });

  it("writes {} as baseline and preserves empty arrays as deny-all", async () => {
    const { socketPath, stateDirectory } = await startServer();

    for (const capabilities of [{}, { tools: [] }, { paths: [] }]) {
      const sessionID = `ses_${Object.keys(capabilities).join("_") || "baseline"}`;
      const response = await rawRequest(socketPath, TOKEN, {
        method: "PUT",
        path: "/capabilities",
        body: JSON.stringify({ sessionID, capabilities }),
        authorization: `Bearer ${TOKEN}`,
      });
      expect(response.status).toBe(204);
      expect(JSON.parse(readFileSync(capsFile(stateDirectory, sessionID), "utf8"))).toEqual(
        capabilities,
      );
    }
  });

  it("rejects malformed bodies, unknown fields and invalid session ids", async () => {
    const { socketPath, stateDirectory } = await startServer();

    const bodies: Array<{ body: string; label: string }> = [
      { label: "invalid json", body: "{" },
      { label: "array body", body: "[]" },
      { label: "missing capabilities", body: JSON.stringify({ sessionID: "ses_1" }) },
      {
        label: "unknown body field",
        body: JSON.stringify({ sessionID: "ses_1", capabilities: {}, extra: true }),
      },
      {
        label: "unknown capability field",
        body: JSON.stringify({
          sessionID: "ses_1",
          capabilities: { tools: [], network: true },
        }),
      },
      {
        label: "bad tools",
        body: JSON.stringify({ sessionID: "ses_1", capabilities: { tools: "read" } }),
      },
      {
        label: "relative path",
        body: JSON.stringify({ sessionID: "ses_1", capabilities: { paths: ["relative"] } }),
      },
      {
        label: "bad allowShell",
        body: JSON.stringify({ sessionID: "ses_1", capabilities: { allowShell: "no" } }),
      },
    ];
    for (const sessionID of ["../escape", "a/b", "", "a".repeat(MAX_SESSION_ID_LENGTH + 1)]) {
      bodies.push({
        label: `bad session id ${sessionID}`,
        body: JSON.stringify({ sessionID, capabilities: {} }),
      });
    }

    for (const { body } of bodies) {
      const response = await rawRequest(socketPath, TOKEN, {
        method: "PUT",
        path: "/capabilities",
        body,
        authorization: `Bearer ${TOKEN}`,
      });
      expect(response.status).toBe(400);
    }
    expect(readdirSync(capabilityStateDirectory(stateDirectory))).toEqual([]);
  });

  it("deletes a state file and treats an unknown session as a no-op", async () => {
    const { socketPath, stateDirectory } = await startServer();
    await rawRequest(socketPath, TOKEN, {
      method: "PUT",
      path: "/capabilities",
      body: JSON.stringify({ sessionID: "ses_delete", capabilities: { tools: [] } }),
      authorization: `Bearer ${TOKEN}`,
    });
    expect(readdirSync(capabilityStateDirectory(stateDirectory))).toEqual(["ses_delete.json"]);

    const deleted = await rawRequest(socketPath, TOKEN, {
      method: "DELETE",
      path: "/capabilities?sessionID=ses_delete",
      authorization: `Bearer ${TOKEN}`,
    });
    const unknown = await rawRequest(socketPath, TOKEN, {
      method: "DELETE",
      path: "/capabilities?sessionID=ses_unknown",
      authorization: `Bearer ${TOKEN}`,
    });

    expect(deleted.status).toBe(204);
    expect(unknown.status).toBe(204);
    expect(readdirSync(capabilityStateDirectory(stateDirectory))).toEqual([]);
  });

  it("rejects an invalid delete session id", async () => {
    const { socketPath } = await startServer();

    for (const query of ["", "?sessionID=../escape", "?sessionID=a/b"]) {
      const response = await rawRequest(socketPath, TOKEN, {
        method: "DELETE",
        path: `/capabilities${query}`,
        authorization: `Bearer ${TOKEN}`,
      });
      expect(response.status).toBe(400);
    }
  });

  it("leaves one complete state file under concurrent writes", async () => {
    const { socketPath, stateDirectory } = await startServer();

    const writes = Array.from({ length: 8 }, (_, index) =>
      rawRequest(socketPath, TOKEN, {
        method: "PUT",
        path: "/capabilities",
        body: JSON.stringify({
          sessionID: "ses_race",
          capabilities: { tools: index % 2 === 0 ? [] : ["read"], allowShell: index === 3 },
        }),
        authorization: `Bearer ${TOKEN}`,
      }),
    );
    const responses = await Promise.all(writes);

    expect(responses.every((response) => response.status === 204)).toBe(true);
    const parsed = parseCapabilityState(
      JSON.parse(readFileSync(capsFile(stateDirectory, "ses_race"), "utf8")),
    );
    expect(parsed).toBeDefined();
    expect(readdirSync(capabilityStateDirectory(stateDirectory))).toEqual(["ses_race.json"]);
  });

  it("rejects oversized bodies", async () => {
    const { socketPath } = await startServer({ maxBodyBytes: 32 });

    const response = await rawRequest(socketPath, TOKEN, {
      method: "PUT",
      path: "/capabilities",
      body: JSON.stringify({
        sessionID: "ses_1",
        capabilities: { tools: ["read", "write"] },
      }),
      authorization: `Bearer ${TOKEN}`,
    });

    expect(response.status).toBe(413);
  });

  it("reports unknown routes and methods", async () => {
    const { socketPath } = await startServer();

    const unknown = await rawRequest(socketPath, TOKEN, {
      method: "GET",
      path: "/missing",
      authorization: `Bearer ${TOKEN}`,
    });
    const postCaps = await rawRequest(socketPath, TOKEN, {
      method: "POST",
      path: "/capabilities",
      authorization: `Bearer ${TOKEN}`,
    });
    const postHealth = await rawRequest(socketPath, TOKEN, {
      method: "POST",
      path: "/health",
      authorization: `Bearer ${TOKEN}`,
    });

    expect(unknown.status).toBe(404);
    expect(postCaps.status).toBe(405);
    expect(postHealth.status).toBe(405);
  });

  it("requires authorization and POST for repo-state", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    initRepo(path.join(workspaceRoot, "repo"));
    const body = JSON.stringify({ directory: path.join(workspaceRoot, "repo"), capture: "all" });

    const unauthorized = await repoStateRequest(socketPath, body);
    const wrongMethod = await rawRequest(socketPath, TOKEN, {
      method: "GET",
      path: "/repo-state",
      authorization: `Bearer ${TOKEN}`,
    });

    expect(unauthorized.status).toBe(401);
    expect(wrongMethod.status).toBe(405);
  });

  it("rejects malformed repo-state bodies and unknown fields", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const repo = initRepo(path.join(workspaceRoot, "repo"));
    const bodies = [
      "{",
      "[]",
      JSON.stringify({ capture: "all" }),
      JSON.stringify({ directory: repo }),
      JSON.stringify({ directory: repo, capture: "all", extra: true }),
      JSON.stringify({ directory: 7, capture: "all" }),
      JSON.stringify({ directory: "repo", capture: "all" }),
    ];

    for (const body of bodies) {
      const response = await repoStateRequest(socketPath, body, `Bearer ${TOKEN}`);
      expect(response.status).toBe(400);
    }
  });

  it("rejects a directory outside the workspace root", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const outside = initRepo(path.join(path.dirname(workspaceRoot), "outside"));

    const response = await repoStateRequest(
      socketPath,
      JSON.stringify({ directory: outside, capture: "all" }),
      `Bearer ${TOKEN}`,
    );

    expect(response.status).toBe(400);
  });

  it("rejects traversal, prefix siblings and symlink escapes", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const outside = initRepo(path.join(path.dirname(workspaceRoot), "outside"));
    const traversal = `${workspaceRoot}/../outside`;
    const sibling = initRepo(`${workspaceRoot}-evil`);
    const link = path.join(workspaceRoot, "link");
    symlinkSync(outside, link);

    for (const directory of [traversal, sibling, link]) {
      const response = await repoStateRequest(
        socketPath,
        JSON.stringify({ directory, capture: "all" }),
        `Bearer ${TOKEN}`,
      );
      expect(response.status).toBe(400);
    }
  });

  it("rejects a directory that is a regular file", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const file = path.join(workspaceRoot, "file.txt");
    writeFileSync(file, "not a directory\n");

    const response = await repoStateRequest(
      socketPath,
      JSON.stringify({ directory: file, capture: "all" }),
      `Bearer ${TOKEN}`,
    );

    expect(response.status).toBe(400);
  });

  it("maps an oversized repo-state body to 400", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const repo = initRepo(path.join(workspaceRoot, "repo"));
    const body = JSON.stringify({
      directory: repo,
      capture: "all",
      padding: "x".repeat(70 * 1024),
    });

    const response = await repoStateRequest(socketPath, body, `Bearer ${TOKEN}`);

    expect(response.status).toBe(400);
  });

  it("rejects invalid capture selections", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const repo = initRepo(path.join(workspaceRoot, "repo"));

    for (const capture of [[], ["head", "head"], ["index"], "nope", 7, null]) {
      const response = await repoStateRequest(
        socketPath,
        JSON.stringify({ directory: repo, capture }),
        `Bearer ${TOKEN}`,
      );
      expect(response.status).toBe(400);
    }
  });

  it("captures repository state for a real git repository", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const repo = initRepo(path.join(workspaceRoot, "repo"));
    writeFileSync(path.join(repo, "tracked.txt"), "two\n");
    writeFileSync(path.join(repo, "new.txt"), "new\n");
    const head = git(repo, ["rev-parse", "HEAD"]).trim();

    const response = await repoStateRequest(
      socketPath,
      JSON.stringify({ directory: repo, capture: "all" }),
      `Bearer ${TOKEN}`,
    );

    expect(response.status).toBe(200);
    const state = JSON.parse(response.body) as {
      dirty: boolean;
      head: string;
      status: string;
      changedFiles: string[];
      diff: string;
    };
    expect(state.dirty).toBe(true);
    expect(state.head).toBe(head);
    expect(state.status).toContain("tracked.txt");
    expect(state.changedFiles).toEqual(expect.arrayContaining(["tracked.txt", "new.txt"]));
    expect(state.diff).toContain("+two");
  });

  it("reports a capture failure as a 500", async () => {
    const { socketPath, workspaceRoot } = await startServer();
    const repo = initRepo(path.join(workspaceRoot, "repo"));
    const subdirectory = path.join(repo, "sub");
    mkdirSync(subdirectory);

    const response = await repoStateRequest(
      socketPath,
      JSON.stringify({ directory: subdirectory, capture: "all" }),
      `Bearer ${TOKEN}`,
    );

    expect(response.status).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/does not match/i);
  });

  it("keeps the socket alive across a slow capture", async () => {
    const { socketPath, workspaceRoot } = await startServer({
      requestTimeoutMs: 10,
      captureTimeoutMs: 2_000,
    });
    const repo = initRepo(path.join(workspaceRoot, "repo"));
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const shimDirectory = path.join(path.dirname(socketPath), "shim");
    mkdirSync(shimDirectory);
    const shim = path.join(shimDirectory, "git");
    writeFileSync(shim, `#!/bin/sh\nsleep 0.1\nexec ${realGit} "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${shimDirectory}${path.delimiter}${process.env.PATH ?? ""}`);

    const response = await repoStateRequest(
      socketPath,
      JSON.stringify({ directory: repo, capture: ["head"] }),
      `Bearer ${TOKEN}`,
    );

    expect(response.status, response.body).toBe(200);
    expect(JSON.parse(response.body).head).toBe(git(repo, ["rev-parse", "HEAD"]).trim());
  });

  it("honours a short capture deadline", async () => {
    const { socketPath, workspaceRoot } = await startServer({
      requestTimeoutMs: 5_000,
      captureTimeoutMs: 100,
    });
    const repo = initRepo(path.join(workspaceRoot, "repo"));
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const shimDirectory = path.join(path.dirname(socketPath), "timeout-shim");
    mkdirSync(shimDirectory);
    const shim = path.join(shimDirectory, "git");
    writeFileSync(shim, `#!/bin/sh\nsleep 1\nexec ${realGit} "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${shimDirectory}${path.delimiter}${process.env.PATH ?? ""}`);
    const started = Date.now();

    const response = await repoStateRequest(
      socketPath,
      JSON.stringify({ directory: repo, capture: "all" }),
      `Bearer ${TOKEN}`,
    );

    expect(response.status).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/timed out/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("aborts an in-flight capture when the client disconnects", async () => {
    const { socketPath, workspaceRoot } = await startServer({
      requestTimeoutMs: 5_000,
      captureTimeoutMs: 5_000,
    });
    const repo = initRepo(path.join(workspaceRoot, "repo"));
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const shimDirectory = path.join(path.dirname(socketPath), "disconnect-shim");
    mkdirSync(shimDirectory);
    const started = path.join(shimDirectory, "started");
    const finished = path.join(shimDirectory, "finished");
    const shim = path.join(shimDirectory, "git");
    writeFileSync(
      shim,
      `#!/bin/sh\ntouch '${started}'\nsleep 0.3\ntouch '${finished}'\nexec ${realGit} "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${shimDirectory}${path.delimiter}${process.env.PATH ?? ""}`);

    const socket = netConnect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    expect(await performClientHandshake(socket, TOKEN, "control-test")).toBe(true);
    const body = JSON.stringify({ directory: repo, capture: ["head"] });
    socket.write(
      [
        "POST /repo-state HTTP/1.1",
        "host: localhost",
        "connection: close",
        `authorization: Bearer ${TOKEN}`,
        "content-type: application/json",
        `content-length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ].join("\r\n"),
    );

    const startDeadline = Date.now() + 1_000;
    while (!existsSync(started) && Date.now() < startDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(started)).toBe(true);

    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(existsSync(finished)).toBe(false);
  });

  it("pins the container paths and resolves the token from a file or env", () => {
    expect(CONTROL_SOCKET_PATH).toBe("/run/foundry/control.sock");
    expect(CONTROL_STATE_DIRECTORY).toBe("/run/foundry/state");
    expect(CONTROL_TOKEN_PATH).toBe("/opt/foundry/secrets/control-token");
    expect(CONTROL_WORKSPACE_ROOT).toBe("/workspace");
    expect(CONTROL_CAPTURE_TIMEOUT_MS).toBe(15_000);
    expect(resolveControlToken({ FOUNDRY_CONTROL_TOKEN: "abc" })).toBe("abc");
    const directory = mkdtempSync(path.join(tmpdir(), "foundry-token-"));
    try {
      const file = path.join(directory, "token");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "from-file\n");
      expect(resolveControlToken({ FOUNDRY_CONTROL_TOKEN_FILE: file })).toBe("from-file");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    expect(() => resolveControlToken({})).toThrow();
  });

  it("resolves the baked OpenCode version and never throws", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "foundry-version-resolve-"));
    try {
      const valid = path.join(directory, "valid.json");
      writeFileSync(valid, JSON.stringify({ opencodeVersion: "2.5.0" }));
      expect(resolveOpenCodeVersion({ FOUNDRY_VERSION_FILE: valid })).toBe("2.5.0");

      const invalid = ["", "{", "[]", "null", "{}", '{"opencodeVersion":""}'];
      const files = invalid.map((contents, index) => {
        const file = path.join(directory, `invalid-${index}.json`);
        writeFileSync(file, contents);
        return file;
      });
      const nonString = path.join(directory, "non-string.json");
      writeFileSync(nonString, '{"opencodeVersion":7}');
      const unreadable = [nonString, path.join(directory, "missing.json"), directory, ""];
      for (const file of [...files, ...unreadable]) {
        expect(resolveOpenCodeVersion({ FOUNDRY_VERSION_FILE: file })).toBe("unknown");
      }
      expect(resolveOpenCodeVersion({})).toBe("unknown");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails clearly when the control token file is missing or empty", async () => {
    root = mkdtempSync(path.join(tmpdir(), "foundry-control-token-"));
    const missing = path.join(root, "missing-token");
    const empty = path.join(root, "empty-token");
    writeFileSync(empty, "\n");

    expect(() => resolveControlToken({ FOUNDRY_CONTROL_TOKEN_FILE: missing })).toThrow(
      /not readable/,
    );
    expect(() => resolveControlToken({ FOUNDRY_CONTROL_TOKEN_FILE: empty })).toThrow(/empty/);
    await expect(
      startControlServer({
        token: "",
        socketPath: path.join(root, "empty.sock"),
        stateDirectory: path.join(root, "state"),
      }),
    ).rejects.toThrow(/Control token is required/);
  });
});

describe("capability state schema", () => {
  it("validates session ids and refuses traversal", () => {
    for (const valid of ["ses_1", "A-b_9", "a".repeat(MAX_SESSION_ID_LENGTH)]) {
      expect(isValidSessionID(valid)).toBe(true);
    }
    for (const invalid of ["", "../x", "a/b", "a.b", "a".repeat(MAX_SESSION_ID_LENGTH + 1)]) {
      expect(isValidSessionID(invalid)).toBe(false);
    }
    expect(() => capabilityStatePath("/state", "../escape")).toThrow();
  });

  it("accepts known fields and rejects unknown or malformed shapes", () => {
    expect(parseCapabilityState({})).toEqual({});
    expect(parseCapabilityState({ tools: [], paths: [], allowShell: true })).toEqual({
      tools: [],
      paths: [],
      allowShell: true,
    });

    for (const invalid of [
      null,
      [],
      "state",
      { tools: [1] },
      { tools: [""] },
      { paths: ["relative"] },
      { allowShell: 1 },
      { extra: true },
    ]) {
      expect(() => parseCapabilityState(invalid)).toThrow();
    }
  });
});

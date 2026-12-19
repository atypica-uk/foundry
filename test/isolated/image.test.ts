import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTROL_STATE_DIRECTORY } from "../../isolated/src/control";
import { GUARD_PLUGIN_ID } from "../../isolated/src/guard";
import { performClientHandshake } from "../../isolated/src/handshake";
import {
  AGENT_PROXY_PORT,
  AGENT_SERVER_PORT,
  CURATED_CONFIG_DIRECTORY,
  DEFAULT_DATABASE_PATH,
  PROXY_SOCKET_PATH,
  SERVER_SOCKET_PATH,
  createAgentServerOptions,
  resolveConfigContent,
  resolveControlStateDirectory,
  resolveServerPassword,
  startRelayPair,
} from "../../isolated/src/server";
import { DEFAULT_PROXY_SOCKET } from "../../isolated/src/proxy";
import { resolveIsolatedConfig } from "../../src/runtime/isolated/config";
import { generateOpenCodeConfig } from "../../src/runtime/isolated/configFile";
import { startContainerSet, waitForReadiness } from "../../src/runtime/isolated/container";
import type { ReadinessClient } from "../../src/runtime/isolated/executor";
import { buildManifest } from "../../src/runtime/isolated/manifest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const isolatedRoot = join(repoRoot, "isolated");

interface LocationList<T> {
  data: T[];
}

let imageRoot: string;
let buildRoot: string;

beforeAll(() => {
  imageRoot = mkdtempSync(join(tmpdir(), "foundry-image-"));
  buildRoot = join(imageRoot, "build");
  execFileSync(
    process.execPath,
    [
      join(repoRoot, "node_modules/typescript/bin/tsc"),
      "-p",
      join(isolatedRoot, "tsconfig.json"),
      "--outDir",
      buildRoot,
    ],
    { cwd: repoRoot, stdio: "pipe" },
  );
  mkdirSync(join(imageRoot, "opt/foundry"), { recursive: true });
  copyFileSync(
    join(buildRoot, "capabilityState.js"),
    join(imageRoot, "opt/foundry/capabilityState.js"),
  );
  copyFileSync(
    join(buildRoot, "repoCapture.js"),
    join(imageRoot, "opt/foundry/repoCapture.js"),
  );
  copyFileSync(
    join(buildRoot, "handshake.js"),
    join(imageRoot, "opt/foundry/handshake.js"),
  );
  copyFileSync(
    join(buildRoot, "control.js"),
    join(imageRoot, "opt/foundry/control.js"),
  );
  copyFileSync(
    join(isolatedRoot, "src/guard/package.json"),
    join(buildRoot, "guard/package.json"),
  );
  execFileSync("cp", ["-R", join(buildRoot, "guard"), join(imageRoot, "opt/foundry/guard")]);
  mkdirSync(join(buildRoot, "plugins/guard"), { recursive: true });
  copyFileSync(
    join(isolatedRoot, "src/plugins/guard/package.json"),
    join(buildRoot, "plugins/guard/package.json"),
  );
  copyFileSync(
    join(isolatedRoot, "src/plugins/guard/index.js"),
    join(buildRoot, "plugins/guard/index.js"),
  );
  mkdirSync(join(buildRoot, "plugins/git-tools"), { recursive: true });
  copyFileSync(
    join(isolatedRoot, "src/plugins/git-tools/package.json"),
    join(buildRoot, "plugins/git-tools/package.json"),
  );
  copyFileSync(
    join(isolatedRoot, "src/plugins/git-tools/index.js"),
    join(buildRoot, "plugins/git-tools/index.js"),
  );
  mkdirSync(join(buildRoot, "plugins/broker"), { recursive: true });
  copyFileSync(
    join(isolatedRoot, "src/plugins/broker/package.json"),
    join(buildRoot, "plugins/broker/package.json"),
  );
  copyFileSync(
    join(isolatedRoot, "src/plugins/broker/index.js"),
    join(buildRoot, "plugins/broker/index.js"),
  );
  mkdirSync(join(imageRoot, "opt/foundry/plugins"), { recursive: true });
  execFileSync("cp", [
    "-R",
    join(buildRoot, "plugins/guard"),
    join(imageRoot, "opt/foundry/plugins/guard"),
  ]);
  execFileSync("cp", [
    "-R",
    join(buildRoot, "git-tools"),
    join(imageRoot, "opt/foundry/git-tools"),
  ]);
  execFileSync("cp", [
    "-R",
    join(buildRoot, "plugins/git-tools"),
    join(imageRoot, "opt/foundry/plugins/git-tools"),
  ]);
  execFileSync("cp", [
    "-R",
    join(buildRoot, "broker"),
    join(imageRoot, "opt/foundry/broker"),
  ]);
  execFileSync("cp", [
    "-R",
    join(buildRoot, "plugins/broker"),
    join(imageRoot, "opt/foundry/plugins/broker"),
  ]);
});

afterAll(() => {
  rmSync(imageRoot, { recursive: true, force: true });
});

describe("agent server entrypoint", () => {
  it("passes project, claude, curated directory and models.fetch options", () => {
    const options = createAgentServerOptions({
      FOUNDRY_PASSWORD: "server-password",
      FOUNDRY_CONFIG_CONTENT: JSON.stringify({ agents: {}, mcp: {} }),
    });

    expect(options.hostname).toBe("127.0.0.1");
    expect(options.port).toBe(AGENT_SERVER_PORT);
    expect(options.database.path).toBe(DEFAULT_DATABASE_PATH);
    expect(options.models.fetch).toBe(false);
    expect(options.instructions.claude).toBe(false);
    expect(options.config.project).toBe(false);
    expect(options.config.claude).toBe(false);
    expect(options.config.directory).toBe(CURATED_CONFIG_DIRECTORY);
    expect(options.config.content).toBe(JSON.stringify({ agents: {}, mcp: {} }));
  });

  it("reads the password from a mounted file and the config from a mounted path", () => {
    const root = mkdtempSync(join(tmpdir(), "foundry-server-env-"));
    const passwordFile = join(root, "password");
    const configFile = join(root, "opencode.json");
    writeFileSync(passwordFile, "file-password\n", { mode: 0o600 });
    writeFileSync(configFile, '{"agents":{}}');

    try {
      expect(
        resolveServerPassword({ FOUNDRY_PASSWORD_FILE: passwordFile }),
      ).toBe("file-password");
      expect(resolveConfigContent({ FOUNDRY_CONFIG: configFile })).toBe('{"agents":{}}');
      expect(
        resolveConfigContent({ FOUNDRY_CONFIG_CONTENT: '{"mcp":{}}' }),
      ).toBe('{"mcp":{}}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails without a password or config", () => {
    expect(() => resolveServerPassword({})).toThrow();
    expect(() => resolveConfigContent({})).toThrow();
  });

  it("uses the documented relay and proxy socket paths", () => {
    expect(AGENT_SERVER_PORT).toBe(4096);
    expect(AGENT_PROXY_PORT).toBe(4097);
    expect(SERVER_SOCKET_PATH).toBe("/run/foundry/server.sock");
    expect(PROXY_SOCKET_PATH).toBe("/run/foundry/proxy.sock");
    expect(DEFAULT_PROXY_SOCKET).toBe("/run/foundry/proxy.sock");
    expect(CURATED_CONFIG_DIRECTORY).toBe("/opt/foundry/config/curated");
  });

  it("ignores an empty control state directory override", () => {
    expect(resolveControlStateDirectory({})).toBe(CONTROL_STATE_DIRECTORY);
    expect(resolveControlStateDirectory({ FOUNDRY_CONTROL_STATE_DIR: "" })).toBe(
      CONTROL_STATE_DIRECTORY,
    );
    expect(resolveControlStateDirectory({ FOUNDRY_CONTROL_STATE_DIR: "/tmp/state" })).toBe(
      "/tmp/state",
    );
  });
});

describe("relays", () => {
  it("bridges the host Unix server socket and the loopback proxy port", async () => {
    const root = mkdtempSync(join(tmpdir(), "foundry-relay-"));
    const upstreamServer = createNetServer((socket) => socket.pipe(socket));
    const proxyServer = createNetServer((socket) => socket.pipe(socket));
    const serverSocket = join(root, "server.sock");
    const proxySocket = join(root, "proxy.sock");
    const serverPort = await new Promise<number>((resolve) => {
      upstreamServer.listen(0, "127.0.0.1", () => {
        const address = upstreamServer.address();
        if (typeof address === "object" && address !== null) resolve(address.port);
      });
    });
    const proxyPort = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        if (typeof address === "object" && address !== null) {
          const port = address.port;
          probe.close(() => resolve(port));
        }
      });
    });
    await new Promise<void>((resolve) => proxyServer.listen(proxySocket, () => resolve()));
    const relays = await startRelayPair({
      serverPassword: "relay-password",
      serverSocket,
      proxySocket,
      serverPort,
      proxyPort,
      connectAttempts: 10,
      connectIntervalMs: 10,
    });

    try {
      const serverClient = await new Promise<import("node:net").Socket>((resolve, reject) => {
        const socket = netConnect(serverSocket);
        socket.once("error", reject);
        socket.once("connect", () => {
          socket.removeListener("error", reject);
          resolve(socket);
        });
      });
      await expect(
        performClientHandshake(serverClient, "relay-password", "relay-challenge"),
      ).resolves.toBe(true);
      const throughServer = await roundTrip(serverClient, "server-relay");
      expect(throughServer).toBe("server-relay");

      const throughProxy = await roundTrip(
        netConnect({ port: proxyPort, host: "127.0.0.1" }),
        "proxy-relay",
      );
      expect(throughProxy).toBe("proxy-relay");
    } finally {
      await relays.close();
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function roundTrip(socket: import("node:net").Socket, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    socket.on("error", reject);
    socket.once("data", (data) => {
      resolve(data.toString());
      socket.destroy();
    });
    socket.write(payload);
  });
}

function parseNodeVersion(value: string): [number, number] {
  const match = /^(\d+)\.(\d+)/.exec(value);
  if (match === null) throw new Error(`Invalid Node version: ${value}`);
  return [Number(match[1]), Number(match[2])];
}

function compareVersions(left: [number, number], right: [number, number]): number {
  return left[0] === right[0] ? left[1] - right[1] : left[0] - right[0];
}

describe("isolated image", () => {
  it("pins the server, effect and npm build", () => {
    const pkg = JSON.parse(readFileSync(join(isolatedRoot, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      engines: { node: string };
    };
    const dockerfile = readFileSync(join(isolatedRoot, "Dockerfile"), "utf8");
    const mise = readFileSync(join(repoRoot, "mise.toml"), "utf8");

    expect(pkg.dependencies["@opencode/server"]).toBe("2.5.1");
    expect(pkg.dependencies.effect).toBe("4.1.0");
    expect(pkg.scripts.build).toContain("tsc -p tsconfig.json");

    const floor = parseNodeVersion(rootPkg.engines.node.replace(/^>=/, ""));
    const imageVersions = [...dockerfile.matchAll(/^FROM node:(\d+\.\d+)(?:\.\d+)?/gm)].map(
      (match) => parseNodeVersion(match[1]!),
    );
    expect(imageVersions).toHaveLength(2);
    for (const version of imageVersions) {
      expect(compareVersions(version, floor)).toBeGreaterThanOrEqual(0);
    }
    const miseNode = /^node = "([^"]+)"/m.exec(mise)?.[1];
    expect(miseNode).toBeDefined();
    expect(compareVersions(parseNodeVersion(miseNode!), floor)).toBeGreaterThanOrEqual(0);

    expect(dockerfile).toMatch(/npm ci|npm install/);
    expect(dockerfile).toContain("git");
    expect(dockerfile).toContain("ripgrep");
    expect(dockerfile).toContain("command -v rg");
  });

  it("copies both the guard policy and plugin trees into the image", () => {
    const dockerfile = readFileSync(join(isolatedRoot, "Dockerfile"), "utf8");

    expect(dockerfile).toContain("/build/dist/guard /opt/foundry/guard");
    expect(dockerfile).toContain("/build/dist/plugins/guard /opt/foundry/plugins/guard");
    expect(dockerfile).toContain("/build/dist/handshake.js /opt/foundry/handshake.js");
    expect(dockerfile).toContain("/build/dist/control.js /opt/foundry/control.js");
    expect(dockerfile).toContain(
      "/build/dist/capabilityState.js /opt/foundry/capabilityState.js",
    );
    expect(dockerfile).toContain("/build/dist/repoCapture.js /opt/foundry/repoCapture.js");
    expect(dockerfile).toContain("test -f dist/control.js");
    expect(dockerfile).toContain("test -f dist/capabilityState.js");
    expect(dockerfile).toContain("test -f dist/handshake.js");
    expect(dockerfile).toContain("test -f dist/repoCapture.js");
    expect(dockerfile).toContain("test -f /opt/foundry/control.js");
    expect(dockerfile).toContain("test -f /opt/foundry/capabilityState.js");
    expect(dockerfile).toContain("test -f /opt/foundry/handshake.js");
    expect(dockerfile).toContain("test -f /opt/foundry/repoCapture.js");
    expect(dockerfile).toContain("/opt/foundry/config/curated");
    expect(dockerfile).toContain("ARG FOUNDRY_UID");
    expect(dockerfile).toContain("ARG FOUNDRY_GID");
    expect(dockerfile).toContain("USER foundry");
    expect(dockerfile).toContain("FOUNDRY_ROLE=agent");
  });

  it("bakes the OpenCode version for the agent container to report", () => {
    const dockerfile = readFileSync(join(isolatedRoot, "Dockerfile"), "utf8");
    const install = dockerfile.indexOf("npm ci");
    const write = dockerfile.indexOf("writeFileSync('version.json'");
    const copy = dockerfile.indexOf(
      "COPY --from=build /build/version.json /opt/foundry/version.json",
    );
    const runtime = dockerfile.lastIndexOf("FROM node:");

    expect(install).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(install);
    expect(copy).toBeGreaterThan(runtime);
    expect(dockerfile).toContain("findPackageJSON('@opencode/server'");
    expect(dockerfile).toContain("test -r /opt/foundry/version.json");
  });

  it("loads the copied guard package entry with the expected id", async () => {
    const entry = (await import(
      pathToFileURL(join(imageRoot, "opt/foundry/plugins/guard/index.js")).href
    )) as {
      default: { id: string; setup: unknown };
    };

    expect(entry.default.id).toBe(GUARD_PLUGIN_ID);
    expect(entry.default.id).toBe("foundry.guard");
    expect(typeof entry.default.setup).toBe("function");
  });

  it("ships the compiled repo capture module", async () => {
    const module = (await import(
      pathToFileURL(join(imageRoot, "opt/foundry/repoCapture.js")).href
    )) as {
      captureRepoState: unknown;
      RepoCaptureError: unknown;
    };

    expect(typeof module.captureRepoState).toBe("function");
    expect(typeof module.RepoCaptureError).toBe("function");
  });

  it("resolves the control module's repo capture import", async () => {
    const controlPath = join(imageRoot, "opt/foundry/control.js");
    const source = readFileSync(controlPath, "utf8");
    expect(source).toContain("./repoCapture.js");

    const module = (await import(pathToFileURL(controlPath).href)) as {
      startControlServer: unknown;
    };
    expect(typeof module.startControlServer).toBe("function");
  });

  it("adds the isolated-image mise task", () => {
    const mise = readFileSync(join(repoRoot, "mise.toml"), "utf8");
    const block = /\[tasks\.isolated-image\]\n([\s\S]*?)(?=\n\[|$)/.exec(mise)?.[1] ?? "";

    expect(block).toContain("docker build");
    expect(block).toContain("isolated/Dockerfile");
    expect(block).toContain("foundry/isolated:dev");
    expect(block).toContain("build-isolated");
  });

  it("ignores local build output in the Docker context", () => {
    const ignore = readFileSync(join(isolatedRoot, ".dockerignore"), "utf8");
    expect(ignore.split("\n")).toEqual(expect.arrayContaining(["node_modules", "dist"]));
  });
});

async function waitForPath(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`socket did not appear: ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const integration = process.env.FOUNDRY_ISOLATED_INTEGRATION === "1";
const describeIntegration = integration ? describe : describe.skip;

function decodeChunked(body: Buffer): string {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = body.indexOf("\r\n", offset);
    if (lineEnd === -1) break;
    const size = Number.parseInt(body.subarray(offset, lineEnd).toString("ascii"), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = lineEnd + 2;
    chunks.push(body.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseRawResponse(raw: Buffer): { status: number; body: unknown } {
  const headerEnd = raw.indexOf("\r\n\r\n");
  if (headerEnd === -1) throw new Error("response has no header terminator");
  const lines = raw.subarray(0, headerEnd).toString("latin1").split("\r\n");
  const status = Number.parseInt(lines[0]?.split(" ")[1] ?? "0", 10);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon !== -1) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  let body = raw.subarray(headerEnd + 4);
  const transfer = headers["transfer-encoding"]?.toLowerCase();
  const text = transfer === "chunked"
    ? decodeChunked(body)
    : (() => {
        const length = headers["content-length"];
        if (length !== undefined) body = body.subarray(0, Number(length));
        return body.toString("utf8");
      })();
  try {
    return { status, body: JSON.parse(text) as unknown };
  } catch {
    return { status, body: text };
  }
}

function readAll(socket: import("node:net").Socket, label: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("end", () => resolve(Buffer.concat(chunks)));
    socket.once("close", () => resolve(Buffer.concat(chunks)));
    socket.setTimeout(10_000, () => {
      socket.destroy();
      reject(new Error(`request timed out: ${label}`));
    });
  });
}

function unixJSON(
  socketPath: string,
  path: string,
  headers: Record<string, string>,
  options: {
    method?: "GET" | "POST";
    body?: string;
    password?: string;
  } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(socketPath);
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.removeListener("error", fail);
      const proceed = async () => {
        try {
          if (
            options.password !== undefined &&
            !(await performClientHandshake(socket, options.password))
          ) {
            throw new Error("handshake failed");
          }
          const requestHeaders: Record<string, string> = {
            ...headers,
            host: "localhost",
            connection: "close",
          };
          if (options.body !== undefined) {
            requestHeaders["content-type"] = "application/json";
            requestHeaders["content-length"] = String(Buffer.byteLength(options.body));
          }
          const request = [
            `${options.method ?? "GET"} ${path} HTTP/1.1`,
            ...Object.entries(requestHeaders).map(([name, value]) => `${name}: ${value}`),
            "",
            options.body ?? "",
          ].join("\r\n");
          socket.write(request);
          const raw = await readAll(socket, path);
          resolve(parseRawResponse(raw));
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      };
      void proceed();
    });
  });
}

function readinessClient(
  socketPath: string,
  headers: Record<string, string>,
  password: string,
): ReadinessClient {
  const query = "?location%5Bdirectory%5D=%2Fworkspace";
  return {
    agent: {
      list: async () =>
        (await unixJSON(socketPath, `/api/agent${query}`, headers, { password })).body as LocationList<{
          id: string;
        }>,
    },
    plugin: {
      list: async () =>
        (await unixJSON(socketPath, `/api/plugin${query}`, headers, { password })).body as LocationList<{
          id?: string;
          state: { status: "active" | "failed" };
        }>,
    },
    model: {
      list: async () =>
        (await unixJSON(socketPath, `/api/model${query}`, headers, { password })).body as LocationList<{
          providerID: string;
          modelID: string;
        }>,
    },
  } satisfies ReadinessClient;
}

describeIntegration("isolated image smoke", () => {
  it("starts the generated server with Basic auth and the guard active", async () => {
    execFileSync(
      "docker",
      ["build", "-f", join(isolatedRoot, "Dockerfile"), isolatedRoot, "-t", "foundry/isolated:dev"],
      { stdio: "inherit", timeout: 900_000 },
    );

    const workspace = mkdtempSync(join(tmpdir(), "foundry-smoke-workspace-"));
    const model = { providerID: "openai", modelID: "gpt-4o" };
    const policy = {
      tiers: { fast: model, balanced: model, powerful: model },
      defaultTier: "balanced" as const,
    };
    const agents = [
      {
        id: "smoke",
        description: "Smoke agent",
        system: "Reply with the requested text.",
        tools: ["read"],
        mode: "primary" as const,
      },
    ];
    const resolved = resolveIsolatedConfig(
      {
        mode: "isolated",
        workspace,
        image: "foundry/isolated:dev",
        proxy: { credentials: { openai: "smoke-key" } },
      },
      policy,
      agents,
    );
    const manifest = buildManifest(policy, agents);
    const container = await startContainerSet(
      resolved,
      manifest,
      generateOpenCodeConfig(resolved, manifest),
      { commandTimeoutMs: 180_000 },
    );

    try {
      await waitForPath(container.socketPath, 30_000);
      const initialised = await unixJSON(
        container.socketPath,
        "/api/session",
        container.headers,
        {
          method: "POST",
          body: JSON.stringify({ location: { directory: "/workspace" } }),
          password: resolved.serverPassword,
        },
      );
      expect(initialised.status).toBe(200);
      const client = readinessClient(
        container.socketPath,
        container.headers,
        resolved.serverPassword,
      );
      await waitForReadiness(client, manifest, { timeoutMs: 60_000, intervalMs: 250 });

      const info = await unixJSON(container.socketPath, "/api/info", container.headers, {
        password: resolved.serverPassword,
      });
      expect(info.status).toBe(200);

      const agentsList = (await client.agent.list({ location: { directory: "/workspace" } })) as LocationList<{
        id: string;
      }>;
      const agentIDs = agentsList.data?.map((agent) => agent.id) ?? [];
      expect(agentIDs).toEqual(expect.arrayContaining(["smoke"]));

      const plugins = (await client.plugin.list({
        location: { directory: "/workspace" },
      })) as LocationList<{ id?: string; state: { status: string } }>;
      expect(
        plugins.data?.some(
          (plugin) => plugin.id === GUARD_PLUGIN_ID && plugin.state.status === "active",
        ),
      ).toBe(true);

      const models = (await client.model.list({
        location: { directory: "/workspace" },
      })) as LocationList<{ providerID: string; modelID: string }>;
      expect(
        models.data?.map((entry) => `${entry.providerID}/${entry.modelID}`),
      ).toEqual(expect.arrayContaining(["openai/gpt-4o"]));

      const rgPath = execFileSync(
        "docker",
        ["exec", resolved.containerName, "sh", "-c", "command -v rg"],
        { encoding: "utf8" },
      ).trim();
      expect(rgPath).toMatch(/\/rg$/);

      writeFileSync(join(workspace, "smoke.txt"), "hello from the workspace");
      const guardScript = [
        'import plugin from "/opt/foundry/plugins/guard/index.js";',
        "const hooks = {};",
        'const context = { location: { directory: "/workspace" }, tool: { hook: async (_name, callback) => { hooks.tool = callback; return { dispose() {} }; } }, permission: { hook: async (_name, callback) => { hooks.permission = callback; return { dispose() {} }; } }, shell: { hook: async (_name, callback) => { hooks.shell = callback; return { dispose() {} }; } } };',
        "await plugin.setup(context);",
        'const read = { tool: "read", input: { path: "smoke.txt" }, agent: "smoke", sessionID: "ses_smoke" };',
        "await hooks.tool(read);",
        'let write = "allowed";',
        'try { await hooks.tool({ tool: "write", input: { path: "written.txt" }, agent: "smoke", sessionID: "ses_smoke" }); } catch { write = "denied"; }',
        "console.log(JSON.stringify({ read: read.input.path, write }));",
      ].join("\n");
      const guardOutput = execFileSync(
        "docker",
        ["exec", resolved.containerName, "node", "--input-type=module", "-e", guardScript],
        { encoding: "utf8" },
      );
      const guarded = JSON.parse(guardOutput.trim()) as { read: string; write: string };
      expect(guarded.read).toBe("/workspace/smoke.txt");
      expect(guarded.write).toBe("denied");

      const marker = "FOUNDRY_CLAUDE_MARKER_XYZ";
      execFileSync("docker", [
        "exec",
        resolved.containerName,
        "sh",
        "-c",
        `mkdir -p /home/foundry/.claude && printf '%s\\n' '${marker}' > /home/foundry/.claude/CLAUDE.md`,
      ]);
      const created = await unixJSON(container.socketPath, "/api/session", container.headers, {
        method: "POST",
        body: JSON.stringify({ location: { directory: "/workspace" } }),
        password: resolved.serverPassword,
      });
      expect(created.status).toBe(200);
      const sessionID = (created.body as { data?: { id?: string } }).data?.id;
      expect(typeof sessionID).toBe("string");
      const entries = await unixJSON(
        container.socketPath,
        `/api/experimental/session/${sessionID}/instructions/entries`,
        container.headers,
        { password: resolved.serverPassword },
      );
      expect(entries.status).toBe(200);
      expect(JSON.stringify(entries.body)).not.toContain(marker);
    } finally {
      await container.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 900_000);
});

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect as netConnect, createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertHostSocketPath,
  performClientHandshake,
  performMutualClientHandshake,
  performServerHandshake,
} from "../../isolated/src/handshake";
import { performMutualServerHandshake } from "../../src/runtime/isolated/handshake";
import { startRelayPair, type RelayPair } from "../../isolated/src/server";

const PASSWORD = "server-password-secret";

let root: string;
let upstream: ReturnType<typeof createNetServer> | undefined;
let proxyEcho: ReturnType<typeof createNetServer> | undefined;
let relays: RelayPair | undefined;
let serverSocket: string;
let proxySocket: string;
let serverPort: number;
let proxyPort: number;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "foundry-handshake-"));
  serverSocket = join(root, "server.sock");
  proxySocket = join(root, "proxy.sock");
  upstream = createNetServer((socket) => socket.pipe(socket));
  proxyEcho = createNetServer((socket) => socket.pipe(socket));
  serverPort = await listenEphemeral(upstream);
  proxyPort = await freePort();
  await new Promise<void>((resolve) => proxyEcho!.listen(proxySocket, () => resolve()));
});

afterEach(async () => {
  await relays?.close();
  relays = undefined;
  await closeServer(upstream);
  upstream = undefined;
  await closeServer(proxyEcho);
  proxyEcho = undefined;
  rmSync(root, { recursive: true, force: true });
});

function listenEphemeral(server: ReturnType<typeof createNetServer>): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address !== null) resolve(address.port);
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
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
}

function closeServer(server: ReturnType<typeof createNetServer> | undefined): Promise<void> {
  if (server === undefined) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startRelays(
  handshakeTimeoutMs = 1_000,
  overrides: { serverPort?: number; connectAttempts?: number; connectIntervalMs?: number } = {},
): Promise<void> {
  relays = await startRelayPair({
    serverPassword: PASSWORD,
    serverSocket,
    proxySocket,
    serverPort: overrides.serverPort ?? serverPort,
    proxyPort,
    connectAttempts: overrides.connectAttempts ?? 10,
    connectIntervalMs: overrides.connectIntervalMs ?? 10,
    handshakeTimeoutMs,
  });
}

function connect(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(path);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.removeListener("error", reject);
      resolve(socket);
    });
  });
}

function roundTrip(socket: Socket, payload: string): Promise<string> {
  return new Promise((resolve) => {
    socket.once("data", (data) => resolve(data.toString()));
    socket.write(payload);
  });
}

function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

describe("host handshake", () => {
  it("accepts a valid challenge and proxies after the proof", async () => {
    await startRelays();
    const socket = await connect(serverSocket);

    await expect(
      performClientHandshake(socket, PASSWORD, "challenge-123", { timeoutMs: 500 }),
    ).resolves.toBe(true);
    await expect(roundTrip(socket, "hello")).resolves.toBe("hello");
    socket.destroy();
  });

  it("handles sequential handshaken connections", async () => {
    await startRelays();
    for (let index = 0; index < 3; index += 1) {
      const socket = await connect(serverSocket);
      await expect(
        performClientHandshake(socket, PASSWORD, `challenge-${index}`, { timeoutMs: 500 }),
      ).resolves.toBe(true);
      await expect(roundTrip(socket, `hello-${index}`)).resolves.toBe(`hello-${index}`);
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });

  it("handles concurrent handshaken connections", async () => {
    await startRelays();
    const results = await Promise.all(
      [0, 1, 2].map(async (index) => {
        const socket = await connect(serverSocket);
        const ok = await performClientHandshake(socket, PASSWORD, `challenge-${index}`, {
          timeoutMs: 500,
        });
        const echoed = ok ? await roundTrip(socket, `hello-${index}`) : "no";
        socket.destroy();
        return echoed;
      }),
    );
    expect(results).toEqual(["hello-0", "hello-1", "hello-2"]);
  });

  it("closes on a malformed handshake", async () => {
    await startRelays();
    const socket = await connect(serverSocket);

    socket.write("FOUNDRY/2 invalid-proof\n");
    await closed(socket);
  });

  it("rejects a wrong password on the host side and closes the socket", async () => {
    await startRelays();
    const socket = await connect(serverSocket);

    await expect(
      performClientHandshake(socket, "wrong-password", "challenge-123", { timeoutMs: 500 }),
    ).resolves.toBe(false);
    expect(socket.destroyed).toBe(true);
  });

  it("closes the socket when the proof never arrives", async () => {
    const connections = new Set<import("node:net").Socket>();
    const silent = createNetServer((socket) => {
      connections.add(socket);
      socket.on("close", () => connections.delete(socket));
    });
    const socketPath = join(root, "silent.sock");
    await new Promise<void>((resolve) => silent.listen(socketPath, () => resolve()));
    try {
      const socket = await connect(socketPath);
      await expect(
        performClientHandshake(socket, PASSWORD, "challenge-timeout", { timeoutMs: 30 }),
      ).resolves.toBe(false);
      expect(socket.destroyed).toBe(true);
    } finally {
      for (const connection of connections) connection.destroy();
      await closeServer(silent);
    }
  });

  it("closes when no handshake arrives", async () => {
    await startRelays(30);
    const socket = await connect(serverSocket);

    await Promise.race([
      closed(socket),
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("socket stayed open")), 500),
      ),
    ]);
  });

  it("survives a client reset while retrying its upstream", async () => {
    const deadPort = await freePort();
    await startRelays(500, {
      serverPort: deadPort,
      connectAttempts: 50,
      connectIntervalMs: 10,
    });
    const socket = await connect(serverSocket);
    await expect(
      performClientHandshake(socket, PASSWORD, "reset-challenge", { timeoutMs: 500 }),
    ).resolves.toBe(true);
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const second = await connect(serverSocket);
    await expect(
      performClientHandshake(second, PASSWORD, "second-challenge", { timeoutMs: 500 }),
    ).resolves.toBe(true);
    second.destroy();
  });

  it("rejects a symlinked socket path and non-socket files", async () => {
    await startRelays();
    const link = join(root, "server-link.sock");
    symlinkSync(serverSocket, link);
    const regular = join(root, "regular.txt");
    writeFileSync(regular, "not a socket");

    expect(() => assertHostSocketPath(serverSocket)).not.toThrow();
    expect(() => assertHostSocketPath(link)).toThrow(/symlink/);
    expect(() => assertHostSocketPath(regular)).toThrow(/not a socket/);
    expect(() => assertHostSocketPath(join(root, "missing.sock"))).toThrow(/does not exist/);
  });

  it("rejects malformed and oversized handshake lines", async () => {
    const server = createNetServer((socket) => {
      void performServerHandshake(socket, PASSWORD, { timeoutMs: 200 }).then((ok) => {
        socket.end(ok ? "ok" : "denied");
      });
    });
    const socketPath = join(root, "direct.sock");
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));

    try {
      const first = await connect(socketPath);
      let reply = "";
      first.on("data", (chunk) => {
        reply += chunk.toString();
      });
      first.write("FOUNDRY/2 challenge\n");
      await closed(first);
      expect(reply).toBe("denied");

      const second = await connect(socketPath);
      let oversized = "";
      second.on("data", (chunk) => {
        oversized += chunk.toString();
      });
      second.write(`${"x".repeat(2_000)}\n`);
      await closed(second);
      expect(oversized).toBe("denied");
    } finally {
      await closeServer(server);
    }
  });

  it("rejects an overlong line even when it ends with a newline", async () => {
    const server = createNetServer((socket) => {
      void performServerHandshake(socket, PASSWORD, {
        timeoutMs: 200,
        maxBytes: 8,
      }).then((ok) => {
        socket.end(ok ? "ok" : "denied");
      });
    });
    const socketPath = join(root, "bounded.sock");
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));

    try {
      const socket = await connect(socketPath);
      let reply = "";
      socket.on("data", (chunk) => {
        reply += chunk.toString();
      });
      socket.write("FOUNDRY/1 challenge\n");
      await closed(socket);
      expect(reply).toBe("denied");
    } finally {
      await closeServer(server);
    }
  });
});

describe("mutual handshake", () => {
  async function connectMutual(
    hostToken: string,
    clientToken: string,
    socketName: string,
    options: { hostTimeoutMs?: number; clientTimeoutMs?: number } = {},
  ): Promise<{ host: boolean; client: boolean }> {
    const socketPath = join(root, socketName);
    let hostResult: Promise<boolean> | undefined;
    const server = createNetServer((socket) => {
      hostResult = performMutualServerHandshake(socket, hostToken, {
        timeoutMs: options.hostTimeoutMs ?? 300,
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    try {
      const socket = await connect(socketPath);
      const client = await performMutualClientHandshake(socket, clientToken, {
        timeoutMs: options.clientTimeoutMs ?? 300,
      });
      const host = await (hostResult ?? Promise.resolve(false));
      socket.destroy();
      return { host, client };
    } finally {
      await closeServer(server);
    }
  }

  it("authenticates both directions and closes on a wrong token", async () => {
    await expect(connectMutual("shared-secret", "shared-secret", "mutual-ok.sock")).resolves.toEqual({
      host: true,
      client: true,
    });
    await expect(connectMutual("shared-secret", "wrong-secret", "mutual-wrong.sock")).resolves.toEqual({
      host: false,
      client: false,
    });
  });

  it("rejects malformed, oversized and silent peers", async () => {
    for (const [name, payload] of [
      ["mutual-malformed.sock", "FOUNDRY/2 challenge\n"],
      ["mutual-oversized.sock", `${"x".repeat(2_000)}\n`],
    ] as const) {
      const socketPath = join(root, name);
      let hostResult: Promise<boolean> | undefined;
      const server = createNetServer((socket) => {
        hostResult = performMutualServerHandshake(socket, "shared-secret", { timeoutMs: 200 });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
      try {
        const socket = await connect(socketPath);
        socket.resume();
        socket.write(payload);
        await closed(socket);
        await expect(hostResult).resolves.toBe(false);
      } finally {
        await closeServer(server);
      }
    }

    const silentHostPath = join(root, "mutual-silent-client.sock");
    const silentClientSocketPath = join(root, "mutual-silent-host.sock");
    let hostTimeoutResult: Promise<boolean> | undefined;
    const hostServer = createNetServer((socket) => {
      hostTimeoutResult = performMutualServerHandshake(socket, "shared-secret", {
        timeoutMs: 30,
      });
    });
    const silentClientServer = createNetServer((socket) => {
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => hostServer.listen(silentHostPath, () => resolve()));
    await new Promise<void>((resolve) =>
      silentClientServer.listen(silentClientSocketPath, () => resolve()),
    );
    try {
      const silentSocket = await connect(silentHostPath);
      silentSocket.resume();
      await expect(hostTimeoutResult).resolves.toBe(false);
      silentSocket.destroy();

      const waitingSocket = await connect(silentClientSocketPath);
      await expect(
        performMutualClientHandshake(waitingSocket, "shared-secret", { timeoutMs: 30 }),
      ).resolves.toBe(false);
      waitingSocket.destroy();
    } finally {
      await closeServer(hostServer);
      await closeServer(silentClientServer);
    }
  });
});

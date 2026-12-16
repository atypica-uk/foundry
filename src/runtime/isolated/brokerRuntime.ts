import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import type { BrokeredTool, CredentialSource } from "../../plugins/contract";
import type { ToolResult } from "../../descriptors/tool";
import {
  BROKER_DEFAULT_MAX_EGRESS_BYTES,
  BROKER_DEFAULT_MAX_INPUT_BYTES,
  BROKER_DEFAULT_MAX_OUTPUT_BYTES,
  BROKER_MAX_TIMEOUT_MS,
  MAX_BROKER_INPUT_BYTES,
  MAX_BROKER_OUTPUT_BYTES,
} from "../../plugins/limits";
import { FoundryError } from "../errors";
import type { ResolvedIsolatedConfig } from "./config";
import {
  startBrokerServer,
  type BrokerInvocation,
  type BrokerSessionRegistry,
  type RunningBrokerServer,
} from "./broker";
import {
  createContainerRunner,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_PULL_TIMEOUT_MS,
  withCommandTimeout,
  type ContainerRunner,
  type ContainerRunResult,
} from "./containerRunner";
import {
  startEgressRelay,
  type EgressCallHandle,
  type EgressRelayOptions,
  type RunningEgressRelay,
} from "./egressRelay";
import { performMutualServerHandshake } from "./handshake";
import {
  BROKER_IPC_DIRECTORY_PREFIX,
  createIpcDirectory,
  defaultIpcRoots,
} from "./ipc";
import {
  SidecarCredentialStore,
  type SidecarCredentialStoreOptions,
} from "./sidecarCredentials";

const BROKER_SOCKET_DIR_MOUNT = "/run/foundry-broker";
const BROKER_MODULES_MOUNT = "/opt/foundry/broker/modules";
const BROKER_MANIFEST_MOUNT = "/opt/foundry/broker/manifest.json";
const BROKER_TOKEN_MOUNT = "/opt/foundry/broker-sidecar-token";
const BROKER_SOCKET_DIRECTORY = "sockets";
const BROKER_CONTROL_SOCKET = "control.sock";
const BROKER_EGRESS_SOCKET = "egress.sock";
const BROKER_MODULES_DIRECTORY = "modules";
const BROKER_MANIFEST_FILE = "manifest.json";
const BROKER_TOKEN_FILE = "broker-sidecar-token";
const DEFAULT_CONTROL_BOOT_TIMEOUT_MS = 15_000;
const DEFAULT_CONTROL_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_VALIDATION_TIMEOUT_MS = 10_000;
const DEFAULT_CANCEL_GRACE_MS = 1_000;
const MAX_SIDECAR_MODULE_BYTES = 4 * 1024 * 1024;
const HOST_CALL_FRAME_BYTES = 6 * MAX_BROKER_INPUT_BYTES + 192 * 1024;
const HOST_RESULT_FRAME_BYTES = 6 * MAX_BROKER_OUTPUT_BYTES + 64 * 1024;
const MAX_SMALL_CONTROL_FRAME_BYTES = 64 * 1024;
const MAX_PROGRESS_BYTES = 4 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_CONTROL_ID_LENGTH = 128;

/** Options for the lazy host broker sidecar runtime. */
export interface BrokerRuntimeOptions {
  resolved: ResolvedIsolatedConfig;
  tools: readonly BrokeredTool[];
  sessions: BrokerSessionRegistry;
  runner?: ContainerRunner;
  pullRunner?: ContainerRunner;
  ownerPID?: number;
  uid?: number;
  gid?: number;
  commandTimeoutMs?: number;
  pullTimeoutMs?: number;
  ipcRoots?: readonly string[];
  controlHandshakeTimeoutMs?: number;
  controlBootTimeoutMs?: number;
  validationTimeoutMs?: number;
  cancelGraceMs?: number;
  dnsResolveHost?: EgressRelayOptions["resolveHost"];
  tlsCa?: string | readonly string[];
  credentialStoreOptions?: SidecarCredentialStoreOptions;
  onEgressBytes?: (runID: string, bytes: number) => void;
}

/** One sidecar tool invocation request. */
export interface SidecarToolInvocation {
  tool: BrokeredTool;
  input: unknown;
  runID: string;
  sessionID: string;
  agentID: string;
  callID: string;
  timeoutMs: number;
  signal: AbortSignal;
  progress: (status: string) => void;
  onEgressBytes?: (bytes: number) => void;
}

/** The result and accounted egress bytes for one sidecar tool call. */
export interface SidecarToolInvocationResult {
  result: ToolResult;
  egressBytes: number;
}

/** The host-side broker runtime interface used by the executor and workflow invoker. */
export interface BrokerRuntime {
  start(): Promise<void>;
  attachAgentFrontend(socketPath: string): Promise<RunningBrokerServer>;
  invokeSidecarTool(request: SidecarToolInvocation): Promise<SidecarToolInvocationResult>;
  close(): Promise<void>;
}

interface ActiveCallState {
  id: string;
  toolName: string;
  maxOutputBytes: number;
  signal: AbortSignal;
  progress: (status: string) => void;
  onEgressBytes?: (bytes: number) => void;
  egressHandle?: EgressCallHandle;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  removeAbort: () => void;
  ended: boolean;
  cancelStarted: boolean;
  settled: boolean;
  bytesReported: boolean;
  bytes: number;
  cancelAckResolve?: () => void;
  cancelTimer?: ReturnType<typeof setTimeout>;
  resolve: (value: SidecarToolInvocationResult) => void;
  reject: (error: Error) => void;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  settled: boolean;
}

interface ManifestEntry {
  module: string;
  export: string;
  options?: unknown;
  maxOutputBytes: number;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => undefined);
  const value: Deferred = {
    promise,
    settled: false,
    resolve() {
      if (value.settled) return;
      value.settled = true;
      resolve();
    },
    reject(error) {
      if (value.settled) return;
      value.settled = true;
      reject(error);
    },
  };
  return value;
}

function bootFailed(message: string, cause?: unknown): FoundryError {
  return new FoundryError({
    code: "RUNTIME_BOOT_FAILED",
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function runFailed(message: string, cause?: unknown): FoundryError {
  return new FoundryError({
    code: "RUN_FAILED",
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function detail(result: ContainerRunResult): string {
  const text = result.stderr.trim() || result.stdout.trim();
  return text === "" ? `exit code ${result.code}` : clipUtf8(text, 4 * 1024);
}

async function mustRun(
  runner: ContainerRunner,
  args: readonly string[],
  action: string,
): Promise<string> {
  let result: ContainerRunResult;
  try {
    result = await runner(args);
  } catch (error) {
    throw bootFailed(
      `Failed to ${action}: ${clipUtf8(
        error instanceof Error ? error.message : String(error),
        4 * 1024,
      )}`,
      error,
    );
  }
  if (result.code !== 0) throw bootFailed(`Failed to ${action}: ${detail(result)}`);
  return result.stdout;
}

async function bestEffort(runner: ContainerRunner, args: readonly string[]): Promise<void> {
  try {
    await runner(args);
  } catch {
    return;
  }
}

function clipUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  return value.slice(0, end);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listenServer(
  server: Server,
  socketPath: string,
  onError: (error: Error) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onListenError = (error: Error) => reject(error);
    server.once("error", onListenError);
    server.listen(socketPath, () => {
      server.removeListener("error", onListenError);
      server.on("error", onError);
      resolve();
    });
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, milliseconds);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function attachControlFrames(
  socket: Socket,
  onFrame: (value: unknown) => void,
  onError: (error: Error) => void,
): void {
  let buffer: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const marker = buffer.indexOf(0x0a);
      if (marker === -1) {
        if (buffer.length > HOST_RESULT_FRAME_BYTES) {
          onError(new Error("broker sidecar frame is too large"));
        }
        return;
      }
      if (marker > HOST_RESULT_FRAME_BYTES) {
        onError(new Error("broker sidecar frame is too large"));
        return;
      }
      const line = buffer.subarray(0, marker).toString("utf8").replace(/\r$/, "");
      buffer = buffer.subarray(marker + 1);
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        onError(new Error("broker sidecar frame is not valid JSON"));
        return;
      }
      if (
        marker > MAX_SMALL_CONTROL_FRAME_BYTES &&
        !(isRecord(parsed) && parsed.type === "result")
      ) {
        onError(new Error("broker sidecar control frame exceeds 64 KiB"));
        return;
      }
      onFrame(parsed);
    }
  });
}

interface ParsedValidationPair {
  tool: string;
  module: string;
  export: string;
}

function validationPairs(tools: readonly BrokeredTool[]): ParsedValidationPair[] {
  const seen = new Set<string>();
  const pairs: ParsedValidationPair[] = [];
  for (const tool of tools) {
    const sidecar = tool.sidecar;
    if (sidecar === undefined) continue;
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    pairs.push({
      tool: tool.name,
      module: sidecar.module,
      export: sidecar.export,
    });
  }
  return pairs;
}

class BrokerRuntimeController implements BrokerRuntime {
  private readonly resolved: ResolvedIsolatedConfig;
  private readonly tools: readonly BrokeredTool[];
  private readonly sessions: BrokerSessionRegistry;
  private readonly runner: ContainerRunner;
  private readonly pullRunner: ContainerRunner;
  private readonly ownerPID: number;
  private readonly uid: number;
  private readonly gid: number;
  private readonly ipcRoots: readonly string[];
  private readonly controlHandshakeTimeoutMs: number;
  private readonly controlBootTimeoutMs: number;
  private readonly validationTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly credentialStore: SidecarCredentialStore;
  private readonly onEgressBytes?: (runID: string, bytes: number) => void;
  private readonly dnsResolveHost?: EgressRelayOptions["resolveHost"];
  private readonly tlsCa?: string | readonly string[];
  private readonly frontends = new Set<RunningBrokerServer>();
  private readonly activeCalls = new Map<string, ActiveCallState>();
  private readonly pendingControlSockets = new Set<Socket>();
  private controlSocket?: Socket;
  private controlServer?: Server;
  private egressRelay?: RunningEgressRelay;
  private ipcDir?: string;
  private sidecarStartAttempted = false;
  private sidecarContainerStarted = false;
  private controlReadyDeferred?: Deferred;
  private controlReady = false;
  private pendingValidation?: { id: string; deferred: Deferred };
  private startPromise?: Promise<void>;
  private started = false;
  private startFailure?: FoundryError;
  private unavailableError?: FoundryError;
  private closing = false;
  private closingPromise?: Promise<void>;
  private cleaningUp = false;

  constructor(options: BrokerRuntimeOptions) {
    this.resolved = options.resolved;
    this.tools = options.tools;
    this.sessions = options.sessions;
    this.ownerPID = options.ownerPID ?? process.pid;
    this.uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000);
    this.gid = options.gid ?? (typeof process.getgid === "function" ? process.getgid() : 1000);
    this.ipcRoots =
      options.ipcRoots ??
      (this.resolved.ipcRoot === undefined ? defaultIpcRoots() : [this.resolved.ipcRoot]);
    this.controlHandshakeTimeoutMs =
      options.controlHandshakeTimeoutMs ?? DEFAULT_CONTROL_HANDSHAKE_TIMEOUT_MS;
    this.controlBootTimeoutMs =
      options.controlBootTimeoutMs ?? DEFAULT_CONTROL_BOOT_TIMEOUT_MS;
    this.validationTimeoutMs = options.validationTimeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.dnsResolveHost = options.dnsResolveHost;
    this.tlsCa = options.tlsCa;
    this.onEgressBytes = options.onEgressBytes;
    const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const pullTimeoutMs = options.pullTimeoutMs ?? DEFAULT_PULL_TIMEOUT_MS;
    this.runner = withCommandTimeout(
      options.runner ??
        createContainerRunner(this.resolved.command, commandTimeoutMs),
      commandTimeoutMs,
    );
    this.pullRunner = withCommandTimeout(
      options.pullRunner ??
        createContainerRunner(this.resolved.command, pullTimeoutMs),
      pullTimeoutMs,
    );
    const credentialSources: Record<
      string,
      Record<string, string | CredentialSource>
    > = Object.create(null) as Record<string, Record<string, string | CredentialSource>>;
    for (const tool of this.tools) {
      if (tool.sidecar?.credentials !== undefined) {
        credentialSources[tool.name] = tool.sidecar.credentials;
      }
    }
    this.credentialStore = new SidecarCredentialStore(
      credentialSources,
      options.credentialStoreOptions,
    );
  }

  start(): Promise<void> {
    if (this.closing) {
      return Promise.reject(runFailed("Broker runtime is closed"));
    }
    if (this.startFailure !== undefined) return Promise.reject(this.startFailure);
    if (this.started) return Promise.resolve();
    if (this.startPromise !== undefined) return this.startPromise;
    const starting = this.startInternal();
    this.startPromise = starting;
    void starting.catch(() => undefined);
    return starting;
  }

  private async startInternal(): Promise<void> {
    this.controlReadyDeferred = deferred();
    try {
      if (this.closing) throw runFailed("Broker runtime is closed");
      await this.ensureImage();
      const token = this.resolved.sidecarToken;
      if (token === undefined || token === "") {
        throw bootFailed("Brokered tools require a sidecar token");
      }
      if (this.resolved.brokerToken === undefined || this.resolved.brokerToken === "") {
        throw bootFailed("Brokered tools require a broker token");
      }
      await this.credentialStore.resolveInitial();
      if (this.closing) throw runFailed("Broker runtime is closed");
      this.ipcDir = createIpcDirectory({
        workspace: this.resolved.workspace,
        roots: this.ipcRoots,
        ownerPID: this.ownerPID,
        instanceID: this.resolved.instanceID,
        prefix: BROKER_IPC_DIRECTORY_PREFIX,
        socketPaths: [
          path.join(BROKER_SOCKET_DIRECTORY, BROKER_CONTROL_SOCKET),
          path.join(BROKER_SOCKET_DIRECTORY, BROKER_EGRESS_SOCKET),
        ],
      });
      const ipcDir = this.ipcDir;
      const socketsDir = path.join(ipcDir, BROKER_SOCKET_DIRECTORY);
      const modulesDir = path.join(ipcDir, BROKER_MODULES_DIRECTORY);
      mkdirSync(socketsDir, { mode: 0o700 });
      chmodSync(socketsDir, 0o700);
      mkdirSync(modulesDir, { mode: 0o700 });
      chmodSync(modulesDir, 0o700);
      const manifestPath = path.join(ipcDir, BROKER_MANIFEST_FILE);
      const tokenFile = path.join(ipcDir, BROKER_TOKEN_FILE);
      const modules: Record<string, ManifestEntry> = Object.create(null) as Record<
        string,
        ManifestEntry
      >;
      for (const tool of this.tools) {
        const sidecar = tool.sidecar;
        if (sidecar === undefined) {
          throw bootFailed(
            `Brokered tool "${tool.name}" requires a sidecar descriptor in sidecar broker mode`,
          );
        }
        let bytes: Buffer;
        try {
          const info = statSync(sidecar.module);
          if (!info.isFile()) {
            throw new Error("not a regular file");
          }
          if (info.size > MAX_SIDECAR_MODULE_BYTES) {
            throw new Error(`exceeds ${MAX_SIDECAR_MODULE_BYTES} bytes`);
          }
          bytes = readFileSync(sidecar.module);
        } catch (error) {
          throw bootFailed(
            `Brokered tool "${tool.name}" sidecar module is not readable: ${sidecar.module}`,
            error,
          );
        }
        if (bytes.length > MAX_SIDECAR_MODULE_BYTES) {
          throw bootFailed(
            `Brokered tool "${tool.name}" sidecar module exceeds ${MAX_SIDECAR_MODULE_BYTES} bytes`,
          );
        }
        const hash = createHash("sha256").update(bytes).digest("hex");
        const filename = `${hash}.mjs`;
        const destination = path.join(modulesDir, filename);
        try {
          writeFileSync(destination, bytes, { mode: 0o600, flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        modules[tool.name] = {
          module: filename,
          export: sidecar.export,
          ...(sidecar.options === undefined ? {} : { options: sidecar.options }),
          maxOutputBytes: Math.min(
            tool.maxOutputBytes ?? BROKER_DEFAULT_MAX_OUTPUT_BYTES,
            MAX_BROKER_OUTPUT_BYTES,
          ),
        };
      }
      const workerHeapMb = Math.min(
        64,
        Math.max(16, Math.floor((this.resolved.broker.memoryMb * 0.75) / 8)),
      );
      writeFileSync(
        manifestPath,
        `${JSON.stringify({ version: 1, tools: modules, workerHeapMb }, null, 2)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(tokenFile, token, { mode: 0o600 });
      const controlSocketPath = path.join(socketsDir, BROKER_CONTROL_SOCKET);
      const egressSocketPath = path.join(socketsDir, BROKER_EGRESS_SOCKET);
      this.egressRelay = await startEgressRelay({
        socketPath: egressSocketPath,
        ...(this.dnsResolveHost === undefined ? {} : { resolveHost: this.dnsResolveHost }),
        ...(this.tlsCa === undefined ? {} : { ca: this.tlsCa }),
        onUnattributedViolation: (message) => {
          this.handleEgressProtocolViolation(message);
        },
      });
      this.controlServer = createServer((socket) => {
        void this.handleControlConnection(socket, token);
      });
      await listenServer(this.controlServer, controlSocketPath, (error) => {
        this.handleControlServerError(error);
      });
      chmodSync(controlSocketPath, 0o600);
      this.sidecarStartAttempted = true;
      await mustRun(
        this.runner,
        this.brokerRunArgs({
          tokenFile,
          manifestPath,
          modulesDir,
          socketsDir,
        }),
        "start the broker sidecar container",
      );
      this.sidecarContainerStarted = true;
      if (this.closing) throw runFailed("Broker runtime is closed");
      await withTimeout(
        this.controlReadyDeferred.promise,
        this.controlBootTimeoutMs,
        "Broker sidecar did not connect and become ready before the boot timeout",
      );
      const pairs = validationPairs(this.tools).map((pair) => ({
        ...pair,
        module: modules[pair.tool]?.module ?? "",
      }));
      const validationId = randomBytes(12).toString("hex");
      const validation = deferred();
      this.pendingValidation = { id: validationId, deferred: validation };
      const validationFrame = JSON.stringify({
        type: "validate",
        id: validationId,
        pairs,
      });
      if (Buffer.byteLength(validationFrame, "utf8") + 1 > HOST_CALL_FRAME_BYTES) {
        throw bootFailed("Broker sidecar validation frame exceeds the frame limit");
      }
      if (!this.writeControlFrame(validationFrame)) {
        throw bootFailed("Broker sidecar control channel is unavailable");
      }
      await withTimeout(
        validation.promise,
        Math.max(
          this.validationTimeoutMs,
          pairs.length * 5_000 + this.validationTimeoutMs,
        ),
        "Broker sidecar bundle validation timed out",
      );
      this.pendingValidation = undefined;
      this.started = true;
    } catch (error) {
      this.rejectControlWaiters(
        error instanceof Error ? error : new Error(String(error)),
      );
      const failure =
        error instanceof FoundryError &&
        (error.code === "RUNTIME_BOOT_FAILED" || error.code === "INVALID_DESCRIPTOR")
          ? error
          : bootFailed(
              clipUtf8(
                error instanceof Error ? error.message : String(error),
                4 * 1024,
              ),
              error,
            );
      this.startFailure = failure;
      this.pendingValidation = undefined;
      await this.cleanupResources(true);
      throw failure;
    }
  }

  private async ensureImage(): Promise<void> {
    const { image, defaultImage, pull } = this.resolved;
    let result: ContainerRunResult;
    try {
      result = await this.runner(["image", "inspect", image]);
    } catch (error) {
      throw bootFailed(
        `Failed to inspect the container image: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      );
    }
    if (result.code === 0) return;
    if (!defaultImage || !pull) {
      const reason = defaultImage
        ? "pull is disabled; set runtime.pull to true or pull it manually"
        : 'custom images are never pulled; pull it manually or use "mise run isolated-image" for the development image';
      throw bootFailed(`Container image "${image}" is not available locally; ${reason}`);
    }
    let pulled: ContainerRunResult;
    try {
      pulled = await this.pullRunner(["pull", image]);
    } catch (error) {
      throw bootFailed(
        `Failed to pull the container image: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      );
    }
    if (pulled.code !== 0) {
      throw bootFailed(
        `Failed to pull the container image "${image}": ${
          pulled.stderr.trim() || `exit code ${pulled.code}`
        }`,
      );
    }
  }

  private brokerRunArgs(files: {
    tokenFile: string;
    manifestPath: string;
    modulesDir: string;
    socketsDir: string;
  }): string[] {
    const resolved = this.resolved;
    return [
      "run",
      "-d",
      "--name",
      resolved.brokerName,
      "--label",
      `foundry.instance=${resolved.instanceID}`,
      "--label",
      `foundry.owner=${this.ownerPID}`,
      ...Object.entries(resolved.labels).flatMap(([key, value]) => [
        "--label",
        `${key}=${value}`,
      ]),
      "--network",
      "none",
      "--user",
      `${this.uid}:${this.gid}`,
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "--tmpfs",
      "/home/foundry:rw,noexec,nosuid,size=16m,mode=1777",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      `${resolved.broker.memoryMb}m`,
      "--memory-swap",
      `${resolved.broker.memoryMb}m`,
      "--cpus",
      String(resolved.broker.cpus),
      "--pids-limit",
      String(resolved.broker.pidsLimit),
      "--mount",
      `type=bind,source=${files.socketsDir},destination=${BROKER_SOCKET_DIR_MOUNT},readonly`,
      "--mount",
      `type=bind,source=${files.modulesDir},destination=${BROKER_MODULES_MOUNT},readonly`,
      "--mount",
      `type=bind,source=${files.manifestPath},destination=${BROKER_MANIFEST_MOUNT},readonly`,
      "--mount",
      `type=bind,source=${files.tokenFile},destination=${BROKER_TOKEN_MOUNT},readonly`,
      "-e",
      "FOUNDRY_ROLE=broker",
      "-e",
      `FOUNDRY_BROKER_MANIFEST=${BROKER_MANIFEST_MOUNT}`,
      "-e",
      `FOUNDRY_BROKER_TOKEN_FILE=${BROKER_TOKEN_MOUNT}`,
      "-e",
      `FOUNDRY_BROKER_SOCKET_DIR=${BROKER_SOCKET_DIR_MOUNT}`,
      "-e",
      `FOUNDRY_BROKER_MODULES_DIR=${BROKER_MODULES_MOUNT}`,
      "-e",
      "HOME=/home/foundry",
      resolved.image,
    ];
  }

  private async handleControlConnection(socket: Socket, token: string): Promise<void> {
    if (this.closing || this.cleaningUp || this.controlSocket !== undefined) {
      socket.destroy();
      return;
    }
    socket.on("error", (error) => {
      this.handleControlSocketError(socket, error);
    });
    this.pendingControlSockets.add(socket);
    socket.once("close", () => this.pendingControlSockets.delete(socket));
    const authenticated = await performMutualServerHandshake(socket, token, {
      timeoutMs: this.controlHandshakeTimeoutMs,
    });
    if (!authenticated) {
      socket.destroy();
      return;
    }
    if (
      this.closing ||
      this.cleaningUp ||
      this.controlSocket !== undefined ||
      this.startFailure !== undefined
    ) {
      socket.destroy();
      return;
    }
    this.pendingControlSockets.delete(socket);
    this.controlSocket = socket;
    this.controlReady = false;
    attachControlFrames(
      socket,
      (value) => this.handleControlFrame(value),
      () => this.handleControlProtocolError(new Error("Malformed broker sidecar frame")),
    );
    socket.on("close", () => {
      if (this.controlSocket === socket) {
        this.handleControlLoss("Broker sidecar control connection closed");
      }
    });
    socket.resume();
  }

  private handleControlSocketError(socket: Socket, error: Error): void {
    if (this.controlSocket !== socket) {
      socket.destroy();
      return;
    }
    this.controlSocket = undefined;
    socket.destroy();
    this.handleControlLoss(`Broker sidecar control connection failed: ${error.message}`);
  }

  private handleControlServerError(error: Error): void {
    if (this.closing || this.cleaningUp) return;
    const message = `Broker sidecar control server failed: ${error.message}`;
    if (this.controlSocket !== undefined) this.controlSocket.destroy();
    this.controlSocket = undefined;
    this.controlReady = false;
    this.handleControlLoss(message);
  }

  private handleControlFrame(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== "string") {
      this.handleControlProtocolError(new Error("Malformed broker sidecar frame"));
      return;
    }
    if (!this.controlReady) {
      if (value.type !== "ready") {
        this.handleControlProtocolError(new Error("Broker sidecar did not send ready"));
        return;
      }
      this.controlReady = true;
      this.controlReadyDeferred?.resolve();
      return;
    }
    if (value.type === "validated") {
      if (
        typeof value.id !== "string" ||
        this.pendingValidation === undefined ||
        value.id !== this.pendingValidation.id
      ) {
        this.handleControlProtocolError(new Error("Unexpected broker sidecar validation frame"));
        return;
      }
      const pending = this.pendingValidation;
      this.pendingValidation = undefined;
      if (value.ok === true) {
        pending.deferred.resolve();
      } else {
        pending.deferred.reject(
          new Error(
            typeof value.message === "string"
              ? value.message
              : "Broker sidecar bundle validation failed",
          ),
        );
      }
      return;
    }
    if (value.type === "progress") {
      if (typeof value.id !== "string" || typeof value.status !== "string") {
        this.handleControlProtocolError(new Error("Malformed broker sidecar progress frame"));
        return;
      }
      const call = this.activeCalls.get(value.id);
      if (call === undefined || call.ended || call.settled) return;
      try {
        call.progress(clipUtf8(value.status, MAX_PROGRESS_BYTES));
      } catch {}
      return;
    }
    if (value.type === "result") {
      if (typeof value.id !== "string" || !isRecord(value.result)) {
        this.handleControlProtocolError(new Error("Malformed broker sidecar result frame"));
        return;
      }
      const call = this.activeCalls.get(value.id);
      if (call === undefined || call.ended || call.settled) return;
      if (typeof value.result.content !== "string") {
        this.failWithCancel(
          call,
          runFailed(`Brokered tool "${call.toolName}" returned an invalid result`),
        );
        return;
      }
      if (Buffer.byteLength(value.result.content, "utf8") > call.maxOutputBytes) {
        this.failWithCancel(
          call,
          runFailed(
            `Brokered tool "${call.toolName}" output exceeds ${call.maxOutputBytes} bytes`,
          ),
        );
        return;
      }
      this.succeedCall(call, {
        content: value.result.content,
        ...(value.result.isError === true ? { isError: true } : {}),
      });
      return;
    }
    if (value.type === "error") {
      if (typeof value.id !== "string" || typeof value.message !== "string") {
        this.handleControlProtocolError(new Error("Malformed broker sidecar error frame"));
        return;
      }
      const call = this.activeCalls.get(value.id);
      if (call === undefined || call.ended || call.settled) return;
      this.failCall(
        call,
        runFailed(
          `Brokered tool "${call.toolName}" failed: ${clipUtf8(
            value.message,
            MAX_ERROR_BYTES,
          )}`,
        ),
      );
      return;
    }
    if (value.type === "cancelled") {
      if (typeof value.id !== "string") {
        this.handleControlProtocolError(new Error("Malformed broker sidecar cancel frame"));
        return;
      }
      const call = this.activeCalls.get(value.id);
      if (call !== undefined) this.acknowledgeCancel(call);
      return;
    }
    this.handleControlProtocolError(new Error("Unknown broker sidecar frame type"));
  }

  private handleEgressProtocolViolation(message: string): void {
    const error = runFailed(
      `Brokered sidecar egress protocol violation: ${clipUtf8(message, MAX_ERROR_BYTES)}`,
    );
    if (!this.started) {
      this.rejectControlWaiters(error);
      return;
    }
    void this.markUnavailable(error);
  }

  private handleControlProtocolError(error: Error): void {
    this.rejectControlWaiters(error);
    if (this.controlSocket !== undefined) {
      this.controlSocket.destroy();
    } else if (!this.started) {
      this.handleControlLoss(error.message);
    }
  }

  private handleControlLoss(reason: string): void {
    if (this.cleaningUp || this.closing) return;
    this.controlSocket = undefined;
    this.controlReady = false;
    const error = new Error(reason);
    this.rejectControlWaiters(error);
    if (!this.started) return;
    void this.markUnavailable(
      runFailed(`Broker sidecar is unavailable: ${reason}`, error),
    );
  }

  private rejectControlWaiters(error: Error): void {
    this.controlReadyDeferred?.reject(error);
    const pending = this.pendingValidation;
    this.pendingValidation = undefined;
    pending?.deferred.reject(error);
  }

  private acknowledgeCancel(call: ActiveCallState): void {
    const resolve = call.cancelAckResolve;
    if (resolve === undefined) return;
    call.cancelAckResolve = undefined;
    if (call.cancelTimer !== undefined) {
      clearTimeout(call.cancelTimer);
      call.cancelTimer = undefined;
    }
    resolve();
  }

  private reportBytes(call: ActiveCallState): number {
    if (call.bytesReported) return call.bytes;
    call.bytesReported = true;
    const bytes = call.egressHandle?.settle() ?? call.bytes;
    call.bytes = bytes;
    try {
      call.onEgressBytes?.(bytes);
    } catch {}
    return bytes;
  }

  private clearCallTimers(call: ActiveCallState): void {
    if (call.timeoutTimer !== undefined) {
      clearTimeout(call.timeoutTimer);
      call.timeoutTimer = undefined;
    }
    call.removeAbort();
  }

  private finishCall(
    call: ActiveCallState,
    outcome: { result: ToolResult } | { error: Error },
  ): void {
    if (call.settled) return;
    call.settled = true;
    call.ended = true;
    this.clearCallTimers(call);
    const bytes = this.reportBytes(call);
    this.activeCalls.delete(call.id);
    if ("error" in outcome) call.reject(outcome.error);
    else call.resolve({ result: outcome.result, egressBytes: bytes });
  }

  private succeedCall(call: ActiveCallState, result: ToolResult): void {
    this.finishCall(call, { result });
  }

  private failCall(call: ActiveCallState, error: Error): void {
    this.finishCall(call, { error });
  }

  private failWithCancel(call: ActiveCallState, error: Error): void {
    if (call.settled || call.ended) return;
    call.ended = true;
    call.cancelStarted = true;
    if (call.timeoutTimer !== undefined) {
      clearTimeout(call.timeoutTimer);
      call.timeoutTimer = undefined;
    }
    this.reportBytes(call);
    const finish = (): void => {
      if (call.settled) return;
      call.settled = true;
      this.clearCallTimers(call);
      this.activeCalls.delete(call.id);
      call.reject(error);
    };
    if (
      this.controlSocket === undefined ||
      this.controlSocket.destroyed ||
      this.controlSocket.writableEnded
    ) {
      finish();
      return;
    }
    call.cancelAckResolve = () => {
      finish();
    };
    call.cancelTimer = setTimeout(() => {
      call.cancelAckResolve = undefined;
      finish();
      void this.markUnavailable(
        runFailed("Broker sidecar did not acknowledge cancellation"),
      );
    }, this.cancelGraceMs);
    if (!this.writeControlFrame({ type: "cancel", id: call.id })) {
      call.cancelAckResolve = undefined;
      if (call.cancelTimer !== undefined) clearTimeout(call.cancelTimer);
      call.cancelTimer = undefined;
      finish();
    }
  }

  private rejectAllActive(error: Error): void {
    for (const call of [...this.activeCalls.values()]) {
      if (call.cancelAckResolve !== undefined) {
        this.acknowledgeCancel(call);
        continue;
      }
      if (call.settled) continue;
      this.finishCall(call, { error });
    }
  }

  private async markUnavailable(error: FoundryError): Promise<void> {
    if (this.closing || this.cleaningUp) return;
    if (this.unavailableError === undefined) this.unavailableError = error;
    this.rejectAllActive(this.unavailableError);
    await this.cleanupResources(true);
  }

  private writeControlFrame(value: unknown): boolean {
    const frameValue = typeof value === "string" ? value : JSON.stringify(value);
    const line = `${frameValue}\n`;
    if (Buffer.byteLength(line, "utf8") > HOST_CALL_FRAME_BYTES) return false;
    const socket = this.controlSocket;
    if (socket === undefined || socket.destroyed || socket.writableEnded) return false;
    try {
      socket.write(line, (error) => {
        if (error !== null && error !== undefined) {
          this.handleControlSocketError(socket, error);
        }
      });
    } catch {
      return false;
    }
    return true;
  }

  private onAbort(call: ActiveCallState): void {
    if (call.settled || call.ended) return;
    this.failWithCancel(
      call,
      runFailed(`Brokered tool "${call.toolName}" call was cancelled`),
    );
  }

  async invokeSidecarTool(
    request: SidecarToolInvocation,
  ): Promise<SidecarToolInvocationResult> {
    if (this.closing) throw runFailed("Broker runtime is closed");
    if (request.signal.aborted) {
      throw runFailed(`Brokered tool "${request.tool.name}" call was cancelled`);
    }
    try {
      await this.start();
    } catch (error) {
      const message = clipUtf8(
        error instanceof Error ? error.message : String(error),
        4 * 1024,
      );
      throw runFailed(`Broker sidecar failed to start: ${message}`, error);
    }
    if (this.unavailableError !== undefined) throw this.unavailableError;
    if (this.closing) throw runFailed("Broker runtime is closed");
    const tool = this.tools.find((candidate) => candidate.name === request.tool.name);
    if (tool === undefined) {
      throw runFailed(`Brokered tool "${request.tool.name}" is not configured`);
    }
    const sidecar = tool.sidecar;
    if (sidecar === undefined) {
      throw runFailed(
        `Brokered tool "${tool.name}" has no sidecar descriptor in sidecar broker mode`,
      );
    }
    if (!Object.hasOwn(request, "input") || request.input === undefined) {
      throw runFailed(`Brokered tool "${tool.name}" input is missing`);
    }
    let serializedInput: string | undefined;
    try {
      serializedInput = JSON.stringify(request.input);
    } catch (error) {
      throw runFailed(`Brokered tool "${tool.name}" input is not serializable`, error);
    }
    if (serializedInput === undefined) {
      throw runFailed(`Brokered tool "${tool.name}" input is not serializable`);
    }
    const maxInputBytes = Math.min(
      tool.maxInputBytes ?? BROKER_DEFAULT_MAX_INPUT_BYTES,
      MAX_BROKER_INPUT_BYTES,
    );
    if (Buffer.byteLength(serializedInput, "utf8") > maxInputBytes) {
      throw runFailed(
        `Brokered tool "${tool.name}" input exceeds ${maxInputBytes} bytes`,
      );
    }
    if (this.egressRelay === undefined) {
      throw runFailed("Broker egress relay is unavailable");
    }
    const timeoutMs = Math.min(
      Math.max(1, request.timeoutMs),
      BROKER_MAX_TIMEOUT_MS,
    );
    const deadlineAt = Date.now() + timeoutMs;
    const maxEgressBytes = tool.maxEgressBytes ?? BROKER_DEFAULT_MAX_EGRESS_BYTES;
    const maxOutputBytes = Math.min(
      tool.maxOutputBytes ?? BROKER_DEFAULT_MAX_OUTPUT_BYTES,
      MAX_BROKER_OUTPUT_BYTES,
    );
    let credentials: Readonly<Record<string, string>>;
    try {
      credentials = this.credentialStore.valuesForTool(tool.name);
    } catch (error) {
      throw error instanceof Error
        ? error
        : runFailed(`Sidecar credentials for tool "${tool.name}" are unavailable`);
    }
    let resolveCall!: (value: SidecarToolInvocationResult) => void;
    let rejectCall!: (error: Error) => void;
    const resultPromise = new Promise<SidecarToolInvocationResult>((resolve, reject) => {
      resolveCall = resolve;
      rejectCall = reject;
    });
    const call: ActiveCallState = {
      id: "",
      toolName: tool.name,
      maxOutputBytes,
      signal: request.signal,
      progress: request.progress,
      ...(request.onEgressBytes === undefined
        ? {}
        : { onEgressBytes: request.onEgressBytes }),
      removeAbort: () => undefined,
      ended: false,
      cancelStarted: false,
      settled: false,
      bytesReported: false,
      bytes: 0,
      resolve: resolveCall,
      reject: rejectCall,
    };
    let controlId: string;
    do {
      controlId = randomBytes(12).toString("hex");
    } while (this.activeCalls.has(controlId));
    call.id = controlId;
    const onAbort = () => this.onAbort(call);
    call.removeAbort = () => request.signal.removeEventListener("abort", onAbort);
    let egressHandle: EgressCallHandle;
    try {
      egressHandle = this.egressRelay.register({
        tool: tool.name,
        egress: tool.egress,
        maxEgressBytes,
        deadlineAt,
        onViolation: (message) => {
          if (call.settled || call.ended) return;
          this.failWithCancel(
            call,
            runFailed(`Brokered tool "${call.toolName}" failed: ${message}`),
          );
        },
      });
    } catch (error) {
      throw runFailed(
        `Failed to authorize egress for brokered tool "${tool.name}": ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      );
    }
    call.egressHandle = egressHandle;
    this.activeCalls.set(controlId, call);
    request.signal.addEventListener("abort", onAbort, { once: true });
    if (request.signal.aborted) {
      onAbort();
      return resultPromise;
    }
    const callFrame = {
      type: "call",
      id: controlId,
      tool: tool.name,
      input: request.input,
      runID: request.runID,
      sessionID: request.sessionID,
      agentID: request.agentID,
      callID: request.callID,
      credentials,
      egressToken: egressHandle.token,
      deadlineMs: timeoutMs,
    };
    let frameLine: string;
    try {
      frameLine = `${JSON.stringify(callFrame)}\n`;
    } catch (error) {
      this.failWithCancel(
        call,
        runFailed(
          `Brokered tool "${tool.name}" input is not serializable`,
          error,
        ),
      );
      return resultPromise;
    }
    if (Buffer.byteLength(frameLine, "utf8") > HOST_CALL_FRAME_BYTES) {
      this.failCall(
        call,
        runFailed(`Brokered tool "${tool.name}" call frame exceeds the broker frame limit`),
      );
      return resultPromise;
    }
    call.timeoutTimer = setTimeout(() => {
      if (call.settled || call.ended) return;
      this.failWithCancel(
        call,
        runFailed(`Brokered tool "${tool.name}" timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    if (!this.writeControlFrame(frameLine)) {
      this.failCall(
        call,
        runFailed("Broker sidecar control channel is unavailable"),
      );
      return resultPromise;
    }
    return resultPromise;
  }

  async attachAgentFrontend(socketPath: string): Promise<RunningBrokerServer> {
    await this.start();
    if (this.unavailableError !== undefined) throw this.unavailableError;
    if (this.closing) throw runFailed("Broker runtime is closed");
    const token = this.resolved.brokerToken;
    if (token === undefined || token === "") {
      throw bootFailed("Brokered tools require a broker token");
    }
    const server = await startBrokerServer({
      socketPath,
      token,
      tools: this.tools,
      sessions: this.sessions,
      invoke: async (invocation: BrokerInvocation) => {
        const outcome = await this.invokeSidecarTool({
          tool: invocation.tool,
          input: invocation.input,
          runID: invocation.context.runID,
          sessionID: invocation.context.sessionID,
          agentID: invocation.context.agentID,
          callID: invocation.context.callID,
          timeoutMs: invocation.timeoutMs,
          signal: invocation.context.signal,
          progress: invocation.context.progress,
          onEgressBytes: (bytes) => {
            this.onEgressBytes?.(invocation.context.runID, bytes);
          },
        });
        return outcome.result;
      },
    });
    const handle: RunningBrokerServer = {
      socketPath: server.socketPath,
      close: async () => {
        this.frontends.delete(handle);
        await server.close().catch(() => undefined);
      },
    };
    this.frontends.add(handle);
    return handle;
  }

  private async cleanupResources(killContainer: boolean): Promise<void> {
    this.cleaningUp = true;
    this.credentialStore.close();
    const frontends = [...this.frontends];
    this.frontends.clear();
    for (const frontend of frontends) {
      await frontend.close().catch(() => undefined);
    }
    this.rejectControlWaiters(runFailed("Broker runtime is unavailable"));
    const controlSocket = this.controlSocket;
    this.controlSocket = undefined;
    this.controlReady = false;
    if (controlSocket !== undefined) controlSocket.destroy();
    for (const socket of this.pendingControlSockets) socket.destroy();
    this.pendingControlSockets.clear();
    const controlServer = this.controlServer;
    this.controlServer = undefined;
    if (controlServer !== undefined) {
      await new Promise<void>((resolve) => {
        controlServer.close(() => resolve());
      });
    }
    const relay = this.egressRelay;
    this.egressRelay = undefined;
    if (relay !== undefined) await relay.close().catch(() => undefined);
    if (killContainer && (this.sidecarContainerStarted || this.sidecarStartAttempted)) {
      this.sidecarContainerStarted = false;
      this.sidecarStartAttempted = false;
      await bestEffort(this.runner, ["rm", "-f", this.resolved.brokerName]);
    }
    const ipcDir = this.ipcDir;
    this.ipcDir = undefined;
    if (ipcDir !== undefined) {
      try {
        rmSync(ipcDir, { recursive: true, force: true });
      } catch {}
    }
  }

  close(): Promise<void> {
    if (this.closingPromise !== undefined) return this.closingPromise;
    this.closing = true;
    const error = runFailed("Broker runtime is closed");
    this.rejectAllActive(error);
    this.rejectControlWaiters(error);
    this.closingPromise = (async () => {
      const pendingStart = this.startPromise;
      await this.cleanupResources(true);
      if (pendingStart !== undefined) {
        await pendingStart.catch(() => undefined);
      }
      await this.cleanupResources(true);
    })();
    return this.closingPromise;
  }
}

/** Creates the lazy host broker runtime for isolated sidecar mode. */
export function createBrokerRuntime(options: BrokerRuntimeOptions): BrokerRuntime {
  return new BrokerRuntimeController(options);
}

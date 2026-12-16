import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performMutualClientHandshake } from "../handshake.js";

const DEFAULT_SOCKET_DIR = "/run/foundry-broker";
const DEFAULT_MANIFEST_PATH = "/opt/foundry/broker/manifest.json";
const DEFAULT_TOKEN_FILE = "/opt/foundry/broker-sidecar-token";
const DEFAULT_MODULES_DIR = "/opt/foundry/broker/modules";
const DEFAULT_MAX_WORKERS = 8;
const DEFAULT_CANCEL_GRACE_MS = 500;
const DEFAULT_VALIDATION_TIMEOUT_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const MAX_PROGRESS_BYTES = 4 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_HOST_FRAME_BYTES = 6 * 1_048_576 + 192 * 1024;
const MAX_CALL_ID_LENGTH = 128;

interface ManifestTool {
  module: string;
  export: string;
  options?: unknown;
  maxOutputBytes: number;
}

interface Manifest {
  version: 1;
  tools: Record<string, ManifestTool>;
  workerHeapMb: number;
}

interface ValidatePair {
  tool: string;
  module: string;
  export: string;
}

interface CallFrame {
  type: "call";
  id: string;
  tool: string;
  input: unknown;
  runID: string;
  sessionID: string;
  agentID: string;
  callID: string;
  credentials: Record<string, string>;
  egressToken: string;
  deadlineMs: number;
}

interface CancelFrame {
  type: "cancel";
  id: string;
}

interface ValidateFrame {
  type: "validate";
  id: string;
  pairs: ValidatePair[];
}

type HostFrame = CallFrame | CancelFrame | ValidateFrame;

interface WorkerEntry {
  id: string;
  tool: string;
  child?: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
  deadlineMs: number;
  state: "queued" | "active" | "done";
  completed: boolean;
  abortPromise?: Promise<boolean>;
  closed: boolean;
}

/** Construction options for the broker sidecar supervisor. */
export interface SidecarSupervisorOptions {
  socketDir?: string;
  manifestPath?: string;
  tokenFile?: string;
  modulesDir?: string;
  workerScript?: string;
  maxWorkers?: number;
  cancelGraceMs?: number;
  validationTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  connectAttempts?: number;
  connectIntervalMs?: number;
}

interface ResolvedSupervisorOptions {
  socketDir: string;
  manifestPath: string;
  tokenFile: string;
  modulesDir: string;
  workerScript: string;
  maxWorkers: number;
  cancelGraceMs: number;
  validationTimeoutMs: number;
  handshakeTimeoutMs: number;
  connectAttempts: number;
  connectIntervalMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  return value.slice(0, end);
}

function resolveOptions(options: SidecarSupervisorOptions): ResolvedSupervisorOptions {
  const compiledWorker = fileURLToPath(new URL("./worker.js", import.meta.url));
  const sourceWorker = fileURLToPath(new URL("./worker.ts", import.meta.url));
  const workerScript =
    options.workerScript ??
    (existsSync(compiledWorker) ? compiledWorker : sourceWorker);
  return {
    socketDir: options.socketDir ?? DEFAULT_SOCKET_DIR,
    manifestPath: options.manifestPath ?? DEFAULT_MANIFEST_PATH,
    tokenFile: options.tokenFile ?? DEFAULT_TOKEN_FILE,
    modulesDir: options.modulesDir ?? DEFAULT_MODULES_DIR,
    workerScript,
    maxWorkers: options.maxWorkers ?? DEFAULT_MAX_WORKERS,
    cancelGraceMs: options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
    validationTimeoutMs: options.validationTimeoutMs ?? DEFAULT_VALIDATION_TIMEOUT_MS,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    connectAttempts: options.connectAttempts ?? 300,
    connectIntervalMs: options.connectIntervalMs ?? 100,
  };
}

function loadManifest(file: string, modulesDir: string): Manifest {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.tools)) {
    throw new Error("Broker sidecar manifest is malformed");
  }
  const tools: Record<string, ManifestTool> = Object.create(null) as Record<
    string,
    ManifestTool
  >;
  for (const [name, raw] of Object.entries(parsed.tools)) {
    if (
      !isRecord(raw) ||
      typeof raw.module !== "string" ||
      raw.module === "" ||
      raw.module.includes("/") ||
      raw.module.includes("\\") ||
      raw.module.includes("..") ||
      /[\s\u0000-\u001f\u007f]/.test(raw.module) ||
      typeof raw.export !== "string" ||
      !/^(?:default|[A-Za-z_$][A-Za-z0-9_$]*)$/.test(raw.export) ||
      typeof raw.maxOutputBytes !== "number" ||
      !Number.isInteger(raw.maxOutputBytes) ||
      raw.maxOutputBytes < 1 ||
      raw.maxOutputBytes > 4_194_304
    ) {
      throw new Error(`Broker sidecar manifest has an invalid tool entry for "${name}"`);
    }
    const modulePath = path.join(modulesDir, raw.module);
    if (!existsSync(modulePath)) {
      throw new Error(`Broker sidecar module is missing for tool "${name}"`);
    }
    tools[name] = {
      module: raw.module,
      export: raw.export,
      ...(Object.hasOwn(raw, "options") ? { options: raw.options } : {}),
      maxOutputBytes: raw.maxOutputBytes,
    };
  }
  let workerHeapMb = 48;
  if (parsed.workerHeapMb !== undefined) {
    if (
      typeof parsed.workerHeapMb !== "number" ||
      !Number.isInteger(parsed.workerHeapMb) ||
      parsed.workerHeapMb < 16 ||
      parsed.workerHeapMb > 64
    ) {
      throw new Error("Broker sidecar manifest has an invalid workerHeapMb");
    }
    workerHeapMb = parsed.workerHeapMb;
  }
  return { version: 1, tools, workerHeapMb };
}

function frame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function attachFrameReader(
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
        if (buffer.length > MAX_HOST_FRAME_BYTES) onError(new Error("broker frame is too large"));
        return;
      }
      if (marker > MAX_HOST_FRAME_BYTES) {
        onError(new Error("broker frame is too large"));
        return;
      }
      const line = buffer.subarray(0, marker).toString("utf8").replace(/\r$/, "");
      buffer = buffer.subarray(marker + 1);
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        onError(new Error("broker frame is not valid JSON"));
        return;
      }
      onFrame(parsed);
    }
  });
}

function parseValidate(value: unknown): ValidateFrame | undefined {
  if (!isRecord(value) || value.type !== "validate") return undefined;
  if (typeof value.id !== "string" || value.id === "" || value.id.length > MAX_CALL_ID_LENGTH) {
    return undefined;
  }
  if (!Array.isArray(value.pairs) || !value.pairs.every((entry) => isRecord(entry))) {
    return undefined;
  }
  const pairs: ValidatePair[] = [];
  for (const entry of value.pairs) {
    if (
      typeof entry.tool !== "string" ||
      typeof entry.module !== "string" ||
      typeof entry.export !== "string"
    ) {
      return undefined;
    }
    pairs.push({ tool: entry.tool, module: entry.module, export: entry.export });
  }
  return { type: "validate", id: value.id, pairs };
}

function parseCall(value: unknown): CallFrame | undefined {
  if (!isRecord(value) || value.type !== "call") return undefined;
  if (
    typeof value.id !== "string" ||
    value.id === "" ||
    value.id.length > MAX_CALL_ID_LENGTH ||
    typeof value.tool !== "string" ||
    value.tool === "" ||
    typeof value.runID !== "string" ||
    typeof value.sessionID !== "string" ||
    typeof value.agentID !== "string" ||
    typeof value.callID !== "string" ||
    typeof value.egressToken !== "string" ||
    value.egressToken === "" ||
    typeof value.deadlineMs !== "number" ||
    !Number.isFinite(value.deadlineMs) ||
    value.deadlineMs <= 0 ||
    value.deadlineMs > 300_000 ||
    !Object.hasOwn(value, "input") ||
    !isRecord(value.credentials)
  ) {
    return undefined;
  }
  const credentials: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value.credentials)) {
    if (typeof entry !== "string") return undefined;
    credentials[key] = entry;
  }
  return {
    type: "call",
    id: value.id,
    tool: value.tool,
    input: value.input,
    runID: value.runID,
    sessionID: value.sessionID,
    agentID: value.agentID,
    callID: value.callID,
    credentials,
    egressToken: value.egressToken,
    deadlineMs: value.deadlineMs,
  };
}

function parseHostFrame(value: unknown): HostFrame | undefined {
  const validate = parseValidate(value);
  if (validate !== undefined) return validate;
  const call = parseCall(value);
  if (call !== undefined) return call;
  if (
    isRecord(value) &&
    value.type === "cancel" &&
    typeof value.id === "string" &&
    value.id !== "" &&
    value.id.length <= MAX_CALL_ID_LENGTH
  ) {
    return { type: "cancel", id: value.id };
  }
  return undefined;
}

function spawnWorkerProcess(workerScript: string, heapMb: number): ChildProcess {
  return spawn(
    process.execPath,
    [`--max-old-space-size=${heapMb}`, workerScript],
    {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      detached: true,
      env: {},
    },
  );
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function procChildren(pid: number): number[] {
  try {
    const text = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
    if (text === "") return [];
    return text
      .split(/\s+/)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0);
  } catch {
    return [];
  }
}

function collectDescendants(rootPid: number, known: Set<number>): void {
  if (!existsSync("/proc/self")) return;
  const queue = [rootPid, ...known];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of procChildren(current)) {
      if (seen.has(child)) continue;
      seen.add(child);
      known.add(child);
      queue.push(child);
    }
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (existsSync("/proc/self")) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close !== -1) {
        const state = stat.slice(close + 2, close + 3);
        if (state === "Z" || state === "X") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function connectControlSocket(
  socketPath: string,
  attempts: number,
  intervalMs: number,
): Promise<Socket> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = netConnect(socketPath);
        const onError = (error: Error) => {
          socket.destroy();
          reject(error);
        };
        socket.once("error", onError);
        socket.once("connect", () => {
          socket.removeListener("error", onError);
          socket.on("error", () => socket.destroy());
          resolve(socket);
        });
      });
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Cannot connect to ${socketPath}`);
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined) {
    try {
      process.kill(-pid, signal);
    } catch {}
  }
  try {
    child.kill(signal);
  } catch {}
}

function waitForClose(child: ChildProcess, milliseconds: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const done = (closed: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("close", onClose);
      child.removeListener("exit", onExit);
      resolve(closed);
    };
    const onClose = () => done(true);
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), milliseconds);
    child.once("close", onClose);
    child.once("exit", onExit);
  });
}

async function terminateWorkerGroup(
  child: ChildProcess,
  graceMs: number,
): Promise<boolean> {
  const rootPid = child.pid;
  const descendants = new Set<number>();
  if (rootPid !== undefined) collectDescendants(rootPid, descendants);
  const signalAll = (signal: NodeJS.Signals): void => {
    killGroup(child, signal);
    for (const pid of descendants) {
      try {
        process.kill(pid, signal);
      } catch {}
    }
  };
  signalAll("SIGTERM");
  await waitForClose(child, graceMs);
  if (rootPid !== undefined) collectDescendants(rootPid, descendants);
  signalAll("SIGKILL");
  await waitForClose(child, 200);
  const deadline = Date.now() + 300;
  for (;;) {
    if (rootPid !== undefined) collectDescendants(rootPid, descendants);
    const aliveDescendant = [...descendants].some((pid) => processIsAlive(pid));
    const rootAlive =
      child.exitCode === null &&
      child.signalCode === null &&
      (rootPid !== undefined && processIsAlive(rootPid));
    if (!aliveDescendant && !rootAlive) return true;
    if (Date.now() >= deadline) return false;
    for (const pid of descendants) {
      if (!processIsAlive(pid)) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    if (rootAlive) killGroup(child, "SIGKILL");
    await sleep(10);
  }
}

/**
 * Runs the broker sidecar supervisor against a host control socket.
 *
 * The supervisor authenticates mutually with the host, validates sidecar
 * modules, spawns one worker process group per call, enforces worker and
 * cancellation bounds, and exits when the control channel closes.
 */
export async function runBrokerSidecar(
  options: SidecarSupervisorOptions = {},
): Promise<void> {
  const resolved = resolveOptions(options);
  const token = readFileSync(resolved.tokenFile, "utf8").trim();
  if (token === "") throw new Error("Broker sidecar token file is empty");
  const manifest = loadManifest(resolved.manifestPath, resolved.modulesDir);
  const socket = await connectControlSocket(
    path.join(resolved.socketDir, "control.sock"),
    resolved.connectAttempts,
    resolved.connectIntervalMs,
  );
  const authenticated = await performMutualClientHandshake(socket, token, {
    timeoutMs: resolved.handshakeTimeoutMs,
  });
  if (!authenticated) {
    socket.destroy();
    throw new Error("Broker sidecar host authentication failed");
  }

  const active = new Map<string, WorkerEntry>();
  const queue: WorkerEntry[] = [];
  const calls = new Map<string, CallFrame>();
  const validationChildren = new Set<ChildProcess>();
  let closing = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const write = (value: unknown): void => {
    if (socket.destroyed || socket.writableEnded) return;
    socket.write(frame(value));
  };

  const failEntry = (entry: WorkerEntry, message: string): void => {
    if (entry.completed || entry.abortPromise !== undefined) return;
    entry.completed = true;
    entry.state = "done";
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    active.delete(entry.id);
    calls.delete(entry.id);
    write({
      type: "error",
      id: entry.id,
      code: "RUN_FAILED",
      message: clipUtf8(message, MAX_ERROR_BYTES),
    });
    if (entry.child !== undefined) killGroup(entry.child, "SIGKILL");
    startNext();
  };

  const startNext = (): void => {
    if (closing) return;
    while (active.size < resolved.maxWorkers && queue.length > 0) {
      const entry = queue.shift()!;
      if (entry.state !== "queued") continue;
      const frameValue = calls.get(entry.id);
      if (frameValue === undefined) continue;
      startWorker(entry, frameValue);
    }
  };

  const startWorker = (entry: WorkerEntry, call: CallFrame): void => {
    const tool = manifest.tools[call.tool];
    if (tool === undefined) {
      entry.completed = true;
      entry.state = "done";
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      calls.delete(entry.id);
      write({
        type: "error",
        id: entry.id,
        code: "RUN_FAILED",
        message: `Unknown brokered tool "${call.tool}"`,
      });
      startNext();
      return;
    }
    entry.state = "active";
    active.set(entry.id, entry);
    let child: ChildProcess;
    try {
      child = spawnWorkerProcess(resolved.workerScript, manifest.workerHeapMb);
    } catch (error) {
      failEntry(
        entry,
        `Brokered tool "${entry.tool}" worker failed to start: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    entry.child = child;
    child.on("message", (raw: unknown) => {
      if (entry.completed || entry.abortPromise !== undefined) return;
      if (!isRecord(raw) || typeof raw.type !== "string") return;
      if (raw.type === "progress" && typeof raw.status === "string") {
        write({
          type: "progress",
          id: entry.id,
          status: clipUtf8(raw.status, MAX_PROGRESS_BYTES),
        });
        return;
      }
      if (raw.type === "result" && isRecord(raw.result)) {
        if (typeof raw.result.content !== "string") {
          failEntry(entry, `Brokered tool "${entry.tool}" returned an invalid result`);
          return;
        }
        if (Buffer.byteLength(raw.result.content, "utf8") > tool.maxOutputBytes) {
          failEntry(
            entry,
            `Brokered tool "${entry.tool}" output exceeds ${tool.maxOutputBytes} bytes`,
          );
          return;
        }
        entry.completed = true;
        entry.state = "done";
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        active.delete(entry.id);
        calls.delete(entry.id);
        write({
          type: "result",
          id: entry.id,
          result: {
            content: raw.result.content,
            ...(raw.result.isError === true ? { isError: true } : {}),
          },
        });
        killGroup(child, "SIGKILL");
        startNext();
        return;
      }
      if (raw.type === "error") {
        failEntry(
          entry,
          typeof raw.message === "string"
            ? raw.message
            : `Brokered tool "${entry.tool}" failed`,
        );
      }
    });
    child.on("error", (error) => {
      failEntry(
        entry,
        `Brokered tool "${entry.tool}" worker failed to start: ${error.message}`,
      );
    });
    child.on("close", (_code, _signal) => {
      entry.closed = true;
      if (entry.completed || entry.abortPromise !== undefined) return;
      failEntry(
        entry,
        `Brokered tool "${entry.tool}" worker exited unexpectedly`,
      );
    });
    try {
      child.send(
        {
          type: "invoke",
          modulePath: path.join(resolved.modulesDir, tool.module),
          exportName: tool.export,
          options: tool.options,
          input: call.input,
          credentials: call.credentials,
          egressToken: call.egressToken,
          socketPath: path.join(resolved.socketDir, "egress.sock"),
          maxOutputBytes: tool.maxOutputBytes,
          runID: call.runID,
          sessionID: call.sessionID,
          agentID: call.agentID,
          callID: call.callID,
        },
        (error) => {
          if (error !== null && error !== undefined) {
            failEntry(
              entry,
              `Brokered tool "${entry.tool}" worker failed to start: ${error.message}`,
            );
          }
        },
      );
    } catch (error) {
      failEntry(
        entry,
        `Brokered tool "${entry.tool}" worker failed to start: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  const abortEntry = (
    entry: WorkerEntry,
    reason: "cancel" | "timeout",
  ): Promise<boolean> => {
    if (entry.abortPromise !== undefined) return entry.abortPromise;
    if (entry.child === undefined) {
      entry.completed = true;
      entry.state = "done";
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      active.delete(entry.id);
      calls.delete(entry.id);
      write({
        type: reason === "cancel" ? "cancelled" : "error",
        id: entry.id,
        ...(reason === "cancel"
          ? {}
          : {
              code: "RUN_FAILED",
              message: `Brokered tool "${entry.tool}" timed out after ${entry.deadlineMs}ms`,
            }),
      });
      startNext();
      return Promise.resolve(true);
    }
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    const child = entry.child;
    try {
      if (child.connected) child.send({ type: "abort" });
    } catch {}
    const promise = terminateWorkerGroup(child, resolved.cancelGraceMs).then((confirmed) => {
      entry.completed = true;
      entry.state = "done";
      active.delete(entry.id);
      calls.delete(entry.id);
      if (confirmed) {
        if (reason === "cancel") {
          write({ type: "cancelled", id: entry.id });
        } else {
          write({
            type: "error",
            id: entry.id,
            code: "RUN_FAILED",
            message: `Brokered tool "${entry.tool}" timed out after ${entry.deadlineMs}ms`,
          });
        }
        startNext();
      } else {
        shutdown();
      }
      return confirmed;
    });
    entry.abortPromise = promise;
    return promise;
  };

  const handleCancel = (id: string): void => {
    const queuedIndex = queue.findIndex((entry) => entry.id === id);
    if (queuedIndex !== -1) {
      const [entry] = queue.splice(queuedIndex, 1);
      if (entry !== undefined && entry.state === "queued") {
        entry.state = "done";
        entry.completed = true;
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        calls.delete(entry.id);
      }
      write({ type: "cancelled", id });
      return;
    }
    const entry = active.get(id);
    if (entry === undefined) {
      calls.delete(id);
      write({ type: "cancelled", id });
      return;
    }
    if (entry.abortPromise !== undefined) {
      void entry.abortPromise.then((confirmed) => {
        if (confirmed) write({ type: "cancelled", id });
      });
      return;
    }
    void abortEntry(entry, "cancel");
  };

  const handleCall = (callFrame: CallFrame): void => {
    if (closing) return;
    const entry: WorkerEntry = {
      id: callFrame.id,
      tool: callFrame.tool,
      deadlineMs: Math.max(1, Math.floor(callFrame.deadlineMs)),
      state: "queued",
      completed: false,
      closed: false,
    };
    calls.set(entry.id, callFrame);
    entry.timer = setTimeout(() => {
      if (entry.completed || entry.state === "done") return;
      if (entry.state === "queued") {
        const index = queue.indexOf(entry);
        if (index !== -1) queue.splice(index, 1);
        entry.state = "done";
        entry.completed = true;
        calls.delete(entry.id);
        write({
          type: "error",
          id: entry.id,
          code: "RUN_FAILED",
          message: `Brokered tool "${entry.tool}" waited too long for a worker slot`,
        });
        return;
      }
      void abortEntry(entry, "timeout");
    }, entry.deadlineMs);
    queue.push(entry);
    startNext();
  };

  const validatePair = (pair: ValidatePair): Promise<{ ok: boolean; message?: string }> => {
    const tool = manifest.tools[pair.tool];
    if (
      tool === undefined ||
      tool.module !== pair.module ||
      tool.export !== pair.export
    ) {
      return Promise.resolve({
        ok: false,
        message: `Sidecar manifest entry for tool "${pair.tool}" does not match the validated descriptor`,
      });
    }
    let child: ChildProcess;
    try {
      child = spawnWorkerProcess(resolved.workerScript, manifest.workerHeapMb);
      validationChildren.add(child);
    } catch (error) {
      return Promise.resolve({
        ok: false,
        message: `Failed to start validation worker: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: { ok: boolean; message?: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        validationChildren.delete(child);
        killGroup(child, "SIGKILL");
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({
          ok: false,
          message: `Sidecar bundle validation timed out after ${resolved.validationTimeoutMs}ms`,
        });
      }, resolved.validationTimeoutMs);
      child.on("message", (raw: unknown) => {
        if (!isRecord(raw) || raw.type !== "validated") return;
        if (raw.ok === true) {
          finish({ ok: true });
        } else {
          finish({
            ok: false,
            message:
              typeof raw.message === "string"
                ? clipUtf8(raw.message, MAX_ERROR_BYTES)
                : "Sidecar bundle validation failed",
          });
        }
      });
      child.on("error", (error) => {
        finish({ ok: false, message: `Validation worker failed: ${error.message}` });
      });
      child.on("close", () => {
        finish({ ok: false, message: "Validation worker exited before replying" });
      });
      try {
        child.send(
          {
            type: "validate",
            modulePath: path.join(resolved.modulesDir, tool.module),
            exportName: tool.export,
          },
          (error) => {
            if (error !== null && error !== undefined) {
              finish({ ok: false, message: `Validation worker send failed: ${error.message}` });
            }
          },
        );
      } catch (error) {
        finish({
          ok: false,
          message: `Validation worker send failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      }
    });
  };

  const handleValidate = async (validateFrame: ValidateFrame): Promise<void> => {
    const seen = new Set<string>();
    for (const pair of validateFrame.pairs) {
      const key = `${pair.module}\u0000${pair.export}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const result = await validatePair(pair);
      if (!result.ok) {
        write({
          type: "validated",
          id: validateFrame.id,
          ok: false,
          message: result.message ?? "Sidecar bundle validation failed",
        });
        return;
      }
    }
    write({ type: "validated", id: validateFrame.id, ok: true });
  };

  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    for (const entry of queue) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.completed = true;
      entry.state = "done";
    }
    queue.length = 0;
    for (const entry of active.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      if (entry.child !== undefined) killGroup(entry.child, "SIGKILL");
      entry.completed = true;
    }
    for (const child of validationChildren) killGroup(child, "SIGKILL");
    validationChildren.clear();
    active.clear();
    calls.clear();
    socket.destroy();
    resolveClosed();
  };

  const onFrame = (raw: unknown): void => {
    const parsed = parseHostFrame(raw);
    if (parsed === undefined) {
      shutdown();
      return;
    }
    if (parsed.type === "validate") {
      void handleValidate(parsed);
      return;
    }
    if (parsed.type === "call") {
      handleCall(parsed);
      return;
    }
    handleCancel(parsed.id);
  };

  attachFrameReader(socket, onFrame, () => shutdown());
  socket.on("close", () => shutdown());
  socket.on("error", () => shutdown());
  const onSignal = (): void => shutdown();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  socket.resume();
  write({ type: "ready" });
  await closed;
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
}

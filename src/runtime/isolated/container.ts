import { randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { GATE_OUTPUT_LIMIT_BYTES } from "../command";
import { FoundryError, isFoundryError } from "../errors";
import type { ResolvedIsolatedConfig } from "./config";
import type { BrokeredTool, ExecutorEvent, ExecutorStep } from "../../plugins/contract";
import {
  BROKER_MANIFEST_MOUNT,
  BROKER_SOCKET_NAME,
  BROKER_TOKEN_MOUNT,
  createBrokerSessionRegistry,
  generateBrokerToolManifest,
  startBrokerServer,
  type BrokerSessionRegistry,
  type RunningBrokerServer,
} from "./broker";
import { BROKER_PLUGIN_ID, GUARD_PLUGIN_ID } from "./configFile";
import { createControlClient } from "./controlClient";
import {
  resolveCredentialValues,
  startCredentialRefresh,
  type CredentialRefresher,
} from "./credentials";
import type {
  ExecInput,
  ExecOutput,
  Executor,
  ReadinessClient,
  ReadinessList,
  ReadinessPlugin,
} from "./executor";
import type { AgentManifest } from "./manifest";

/** The label carrying the per-instance identifier. */
export const FOUNDRY_INSTANCE_LABEL = "foundry.instance";

/** The label carrying the owning host process identifier. */
export const FOUNDRY_OWNER_LABEL = "foundry.owner";

/** The prefix for host IPC directories containing sockets and proxy secrets. */
export const IPC_DIRECTORY_PREFIX = "foundry-ipc-";

/** The file in each IPC directory that records the owning host PID. */
export const IPC_OWNER_FILE = "owner";

const MAX_UNIX_SOCKET_PATH_BYTES = 100;

const CREDENTIALS_SOCKET_DIR = "secrets";
const CONTAINER_CREDENTIALS_FILE = "/run/foundry-secrets/credentials.json";
const CREDENTIAL_RESOLUTION_TIMEOUT_MS = 30_000;

/** The workspace mount and readiness directory inside the agent container. */
export const CONTAINER_WORKSPACE = "/workspace";

/** The agent server port inside the container. */
export const CONTAINER_PORT = 4096;

/** The shared socket directory inside both containers. */
export const CONTAINER_IPC_DIR = "/run/foundry";

/** The host-facing server socket name inside the IPC directory. */
export const SERVER_SOCKET_NAME = "server.sock";

/** The proxy socket name inside the IPC directory. */
export const PROXY_SOCKET_NAME = "proxy.sock";

/** The control socket name inside the IPC directory. */
export const CONTROL_SOCKET_NAME = "control.sock";

/** The read-only control token mount inside the agent container. */
export const CONTROL_TOKEN_MOUNT = "/opt/foundry/secrets/control-token";

/** The writable capability state tmpfs inside the agent container. */
export const CONTROL_STATE_MOUNT = "/run/foundry/state";

/** The default readiness poll interval. */
export const READINESS_INTERVAL_MS = 100;

/** The default readiness deadline. */
export const READINESS_TIMEOUT_MS = 10_000;

/** The default deadline for one container CLI invocation. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

/** The image pull deadline; pulls run outside the normal command timeout. */
export const DEFAULT_PULL_TIMEOUT_MS = 300_000;

const CONTROL_PROBE_TIMEOUT_MS = 1_000;

const CONTAINER_UID_FALLBACK = 1000;
const CONTAINER_GID_FALLBACK = 1000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Options for one injected container CLI invocation. */
export interface ContainerRunOptions {
  env?: Record<string, string>;
}

/** The captured result of one container CLI invocation. */
export interface ContainerRunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** The injected seam over the container CLI; failures are returned, not thrown. */
export type ContainerRunner = (
  args: readonly string[],
  options?: ContainerRunOptions,
) => Promise<ContainerRunResult>;

/** The injected seam over command execution inside the agent container. */
export type ContainerExec = (input: ExecInput) => Promise<ExecOutput>;

/** A live container set and its Unix-socket server. */
export interface IsolatedContainer {
  baseURL: string;
  headers: Record<string, string>;
  serverPassword: string;
  controlToken: string;
  ipcDir: string;
  socketPath: string;
  controlSocketPath: string;
  networkName: string;
  waitReady(client: ReadinessClient): Promise<void>;
  exec(input: ExecInput): Promise<ExecOutput>;
  close(): Promise<void>;
}

/** Probes the control `/health` endpoint as part of readiness. */
export type ControlProbe = (socketPath: string, controlToken: string) => Promise<void>;

/** Timing seams for readiness polling. */
export interface ReadinessOptions {
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

/** A signal source seam so tests can drive teardown without real signals. */
export interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void | Promise<void>): () => void;
}

/** Construction seams for a container set. */
export interface ContainerSetOptions {
  runner?: ContainerRunner;
  exec?: ContainerExec;
  ownerPID?: number;
  uid?: number;
  gid?: number;
  signals?: SignalSource;
  readiness?: ReadinessOptions;
  commandTimeoutMs?: number;
  ipcRoots?: readonly string[];
  proxySocketTimeoutMs?: number;
  proxySocketIntervalMs?: number;
  controlProbe?: ControlProbe;
  /** Brokered tools to advertise; the broker starts only when this is non-empty. */
  brokeredTools?: readonly BrokeredTool[];
  /** The host's active-run map used to resolve brokered calls. */
  brokerSessions?: BrokerSessionRegistry;
  onEvent?: (event: ExecutorEvent) => void;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

function bootFailed(message: string, cause?: unknown): FoundryError {
  return new FoundryError({
    code: "RUNTIME_BOOT_FAILED",
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function normalizeBoot(error: unknown): FoundryError {
  if (isFoundryError(error)) return error;
  return bootFailed(error instanceof Error ? error.message : String(error), error);
}

function createStepRunner(
  executorID: string,
  onEvent?: (event: ExecutorEvent) => void,
): <T>(step: ExecutorStep, run: () => Promise<T>) => Promise<T> {
  return async <T>(step: ExecutorStep, run: () => Promise<T>): Promise<T> => {
    if (onEvent === undefined) return run();
    const started = Date.now();
    onEvent({ type: "executor.step.started", executorID, step });
    try {
      const value = await run();
      onEvent({
        type: "executor.step.completed",
        executorID,
        step,
        durationMs: Date.now() - started,
      });
      return value;
    } catch (error) {
      onEvent({
        type: "executor.step.failed",
        executorID,
        step,
        durationMs: Date.now() - started,
        error: normalizeBoot(error),
      });
      throw error;
    }
  };
}

function detail(result: ContainerRunResult): string {
  const text = result.stderr.trim() || result.stdout.trim();
  return text === "" ? `exit code ${result.code}` : text;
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
      `Failed to ${action}: ${error instanceof Error ? error.message : String(error)}`,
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

/**
 * Creates the default container runner for a container CLI executable.
 *
 * Non-zero exits are returned as results; only process-level failures reject.
 */
export function createContainerRunner(
  command: string,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
): ContainerRunner {
  return (args, options = {}) =>
    new Promise<ContainerRunResult>((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          encoding: "utf8",
          maxBuffer: MAX_OUTPUT_BYTES,
          killSignal: "SIGKILL",
          ...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
          ...(options.env === undefined ? {} : { env: options.env }),
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ stdout, stderr, code: 0 });
            return;
          }
          if (error.killed) {
            reject(new Error(`command timed out after ${timeoutMs}ms`));
            return;
          }
          const code = (error as NodeJS.ErrnoException).code;
          if (typeof code === "number") {
            resolve({ stdout, stderr, code });
            return;
          }
          reject(error);
        },
      );
    });
}

interface ExecCapture {
  push(chunk: Buffer): void;
  text(): string;
  readonly truncated: boolean;
}

function createExecCapture(): ExecCapture {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (bytes >= GATE_OUTPUT_LIMIT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = GATE_OUTPUT_LIMIT_BYTES - bytes;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        bytes += chunk.length;
        return;
      }
      chunks.push(chunk.subarray(0, remaining));
      bytes = GATE_OUTPUT_LIMIT_BYTES;
      truncated = true;
    },
    text: () => Buffer.concat(chunks).toString("utf8"),
    get truncated() {
      return truncated;
    },
  };
}

function execFailed(message: string, cause?: unknown): FoundryError {
  return new FoundryError({
    code: "COMMAND_FAILED",
    kind: "environment",
    retryable: false,
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Builds the argv for one command executed inside the agent container.
 *
 * Without a `commandID` the argv is passed directly to the container CLI. With
 * one, a small shell wrapper records its PID so the host can kill the command
 * group on timeout/abort without tearing down the agent container.
 */
export function buildExecArgs(
  resolved: ResolvedIsolatedConfig,
  input: Pick<ExecInput, "command" | "args" | "cwd">,
  commandID?: string,
): string[] {
  const base = ["exec", "-w", input.cwd, resolved.containerName];
  if (commandID === undefined) return [...base, input.command, ...input.args];
  return [
    ...base,
    "sh",
    "-c",
    "printf '%s' \"$$\" > \"$1.tmp\"; mv \"$1.tmp\" \"$1\"; shift; exec \"$@\"",
    "sh",
    commandPidFile(commandID),
    input.command,
    ...input.args,
  ];
}

function commandPidFile(commandID: string): string {
  return `${CONTROL_STATE_MOUNT}/command-${commandID}.pid`;
}

const COMMAND_KILL_SCRIPT = [
  'file="$1"',
  "i=0",
  'while [ ! -s "$file" ] && [ "$i" -lt 20 ]; do sleep 0.01; i=$((i+1)); done',
  'pid=$(cat "$file" 2>/dev/null)',
  'case "$pid" in',
  "  ''|*[!0-9]*) ;;",
  '  *) kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null ;;',
  "esac",
  'rm -f "$file"',
].join("; ");

async function runCommandCleanup(
  resolved: ResolvedIsolatedConfig,
  commandID: string,
  script: string,
): Promise<void> {
  const pidFile = commandPidFile(commandID);
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const child = spawn(
      resolved.command,
      ["exec", resolved.containerName, "sh", "-c", script, "sh", pidFile],
      { stdio: "ignore" },
    );
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      done();
    }, 1_000);
    child.once("error", done);
    child.once("close", done);
  });
}

async function killCommandGroup(
  resolved: ResolvedIsolatedConfig,
  commandID: string,
): Promise<void> {
  await runCommandCleanup(resolved, commandID, COMMAND_KILL_SCRIPT);
}

function removeCommandPidFile(
  resolved: ResolvedIsolatedConfig,
  commandID: string,
): void {
  void runCommandCleanup(resolved, commandID, 'rm -f "$1"').catch(() => undefined);
}

function createContainerExec(resolved: ResolvedIsolatedConfig): ContainerExec {
  return (input) =>
    new Promise<ExecOutput>((resolve, reject) => {
      if (input.signal?.aborted) {
        reject(new DOMException("The command was aborted", "AbortError"));
        return;
      }

      const startedAt = Date.now();
      const commandID = randomBytes(8).toString("hex");
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(resolved.command, buildExecArgs(resolved, input, commandID), {
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        reject(
          execFailed(
            `Failed to execute command "${input.command}" in the agent container`,
            error,
          ),
        );
        return;
      }

      const stdout = createExecCapture();
      const stderr = createExecCapture();
      let settled = false;
      let stopping = false;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
      };

      const finish = (output: ExecOutput) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(output);
      };

      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const kill = () => {
        try {
          child.kill("SIGKILL");
        } catch {}
      };

      const onAbort = () => {
        if (settled || stopping) return;
        stopping = true;
        kill();
        void killCommandGroup(resolved, commandID)
          .catch(() => undefined)
          .finally(() =>
            fail(new DOMException("The command was aborted", "AbortError")),
          );
      };

      const timer = setTimeout(() => {
        if (settled || stopping) return;
        stopping = true;
        kill();
        void killCommandGroup(resolved, commandID)
          .catch(() => undefined)
          .finally(() =>
            finish({
              command: input.command,
              args: [...input.args],
              exitCode: null,
              signal: null,
              timedOut: true,
              stdout: stdout.text(),
              stderr: stderr.text(),
              truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
              durationMs: Date.now() - startedAt,
            }),
          );
      }, input.timeoutMs);

      input.signal?.addEventListener("abort", onAbort, { once: true });
      if (input.signal?.aborted) {
        onAbort();
        return;
      }

      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

      child.on("error", (error) => {
        if (stopping) return;
        fail(
          execFailed(
            `Failed to execute command "${input.command}" in the agent container`,
            error,
          ),
        );
      });

      child.on("close", (code, signal) => {
        if (stopping) return;
        removeCommandPidFile(resolved, commandID);
        if (code === 125 || code === 126 || code === 127) {
          const text = stderr.text().trim() || stdout.text().trim();
          const reason = text === "" ? `exit code ${code}` : text;
          fail(
            execFailed(
              `Failed to execute command "${input.command}" in the agent container: ${reason}`,
            ),
          );
          return;
        }
        finish({
          command: input.command,
          args: [...input.args],
          exitCode: code,
          signal,
          timedOut: false,
          stdout: stdout.text(),
          stderr: stderr.text(),
          truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
          durationMs: Date.now() - startedAt,
        });
      });
    });
}

/**
 * Bounds every runner invocation with a deadline.
 *
 * A timeout rejects the call so `mustRun` can map it to `RUNTIME_BOOT_FAILED`
 * and startup/teardown can proceed instead of waiting forever.
 */
export function withCommandTimeout(
  runner: ContainerRunner,
  timeoutMs: number,
): ContainerRunner {
  if (timeoutMs <= 0) return runner;
  return (args, options) =>
    new Promise<ContainerRunResult>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      let pending: Promise<ContainerRunResult>;
      try {
        pending = runner(args, options);
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        reject(error);
        return;
      }
      pending.then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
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

function processSignalSource(): SignalSource {
  return {
    on(signal, listener) {
      let fired = false;
      const handler = () => {
        if (fired) return;
        fired = true;
        void Promise.resolve()
          .then(listener)
          .catch(() => undefined)
          .finally(() => {
            process.removeListener(signal, handler);
            try {
              process.kill(process.pid, signal);
            } catch {
              return;
            }
          });
      };
      process.on(signal, handler);
      return () => {
        process.removeListener(signal, handler);
      };
    },
  };
}

function installSignals(
  listener: () => void | Promise<void>,
  source: SignalSource,
): () => void {
  const removers = SIGNALS.map((signal) => source.on(signal, listener));
  return () => {
    for (const remove of removers) remove();
  };
}

function instanceID(networkName: string): string {
  const prefix = "foundry-";
  return networkName.startsWith(prefix) ? networkName.slice(prefix.length) : networkName;
}

function realDirectory(candidate: string | undefined): string | undefined {
  if (candidate === undefined || candidate.trim() === "") return undefined;
  try {
    const real = realpathSync(path.resolve(candidate));
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

/** Returns candidate roots for IPC directories, preferring runtime and temp dirs. */
export function defaultIpcRoots(): string[] {
  const roots: Array<string | undefined> = [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR];
  try {
    roots.push(tmpdir());
  } catch {
    roots.push(undefined);
  }
  roots.push("/var/tmp", "/tmp");
  try {
    roots.push(homedir());
  } catch {
    roots.push(undefined);
  }
  return roots.filter((root): root is string => root !== undefined && root.trim() !== "");
}

function createIpcDirectory(
  workspace: string,
  roots: readonly string[],
  ownerPID: number,
  instanceID: string,
): string {
  let workspaceReal: string;
  try {
    workspaceReal = realpathSync(workspace);
  } catch (error) {
    throw bootFailed(
      `Workspace is not accessible for IPC isolation: ${workspace}`,
      error,
    );
  }

  const seen = new Set<string>();
  for (const candidate of roots) {
    const root = realDirectory(candidate);
    if (root === undefined || seen.has(root)) continue;
    seen.add(root);
    if (isInside(root, workspaceReal)) continue;

    let directory: string;
    try {
      directory = mkdtempSync(
        path.join(root, `${IPC_DIRECTORY_PREFIX}${instanceID}-`),
      );
    } catch {
      continue;
    }

    try {
      const real = realpathSync(directory);
      if (isInside(real, workspaceReal)) {
        rmSync(directory, { recursive: true, force: true });
        continue;
      }
      const socketPathLength = Math.max(
        ...[SERVER_SOCKET_NAME, PROXY_SOCKET_NAME, CONTROL_SOCKET_NAME].map((name) =>
          Buffer.byteLength(path.join(real, "sockets", name)),
        ),
      );
      if (socketPathLength > MAX_UNIX_SOCKET_PATH_BYTES) {
        rmSync(directory, { recursive: true, force: true });
        continue;
      }
      chmodSync(real, 0o700);
      const ownerFile = path.join(real, IPC_OWNER_FILE);
      writeFileSync(`${ownerFile}.tmp`, `${ownerPID}\n`, { mode: 0o600 });
      renameSync(`${ownerFile}.tmp`, ownerFile);
      return real;
    } catch {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  throw new FoundryError({
    code: "INVALID_DESCRIPTOR",
    message: `No IPC directory outside the workspace with a short enough socket path is available: ${workspaceReal}`,
  });
}

function labelArgs(resolved: ResolvedIsolatedConfig, ownerPID: number): string[] {
  const instance = instanceID(resolved.networkName);
  return [
    "--label",
    `${FOUNDRY_INSTANCE_LABEL}=${instance}`,
    "--label",
    `${FOUNDRY_OWNER_LABEL}=${ownerPID}`,
    ...Object.entries(resolved.labels).flatMap(([key, value]) => [
      "--label",
      `${key}=${value}`,
    ]),
  ];
}

function proxyRunArgs(
  resolved: ResolvedIsolatedConfig,
  ownerPID: number,
  uid: number,
  gid: number,
  envFile: string,
  socketsDir: string,
  secretsDir: string,
): string[] {
  return [
    "run",
    "-d",
    "--name",
    resolved.proxyName,
    ...labelArgs(resolved, ownerPID),
    "--network",
    resolved.networkName,
    "--add-host",
    "host.docker.internal:host-gateway",
    "--user",
    `${uid}:${gid}`,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--tmpfs",
    "/home/foundry:rw,noexec,nosuid,size=64m,mode=1777",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--mount",
    `type=bind,source=${socketsDir},destination=${CONTAINER_IPC_DIR}`,
    "--mount",
    `type=bind,source=${secretsDir},destination=/run/foundry-secrets,readonly`,
    "--env-file",
    envFile,
    "-e",
    "HOME=/home/foundry",
    resolved.image,
  ];
}

function proxyLivenessArgs(resolved: ResolvedIsolatedConfig): string[] {
  return [
    "inspect",
    "--format",
    "{{.State.Running}}",
    resolved.proxyName,
  ];
}

function networkCreateArgs(resolved: ResolvedIsolatedConfig, ownerPID: number): string[] {
  return ["network", "create", ...labelArgs(resolved, ownerPID), resolved.networkName];
}

function agentRunArgs(
  resolved: ResolvedIsolatedConfig,
  ownerPID: number,
  uid: number,
  gid: number,
  files: {
    config: string;
    curated: string;
    manifest: string;
    password: string;
    controlToken: string;
    brokerToken?: string;
    brokerManifest?: string;
    sockets: string;
  },
): string[] {
  return [
    "run",
    "-d",
    "--name",
    resolved.containerName,
    ...labelArgs(resolved, ownerPID),
    "--network",
    "none",
    "--user",
    `${uid}:${gid}`,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--tmpfs",
    "/home/foundry:rw,noexec,nosuid,size=64m,mode=1777",
    "--tmpfs",
    "/home/foundry/.cache:rw,noexec,nosuid,size=64m,mode=1777",
    "--tmpfs",
    "/home/foundry/.config:rw,noexec,nosuid,size=16m,mode=1777",
    "--tmpfs",
    "/home/foundry/.local/share:rw,noexec,nosuid,size=64m,mode=1777",
    "--tmpfs",
    "/home/foundry/.local/state:rw,noexec,nosuid,size=16m,mode=1777",
    "--tmpfs",
    `${CONTROL_STATE_MOUNT}:rw,noexec,nosuid,size=8m,mode=0700,uid=${uid},gid=${gid}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--mount",
    `type=bind,source=${files.sockets},destination=${CONTAINER_IPC_DIR}`,
    "--mount",
    `type=bind,source=${resolved.workspace},destination=${CONTAINER_WORKSPACE}${
      resolved.workspaceReadOnly ? ",readonly" : ""
    }`,
    ...(resolved.skills ?? []).flatMap((skill) => [
      "--mount",
      `type=bind,source=${skill.source},destination=${skill.target},readonly`,
    ]),
    "--mount",
    `type=bind,source=${files.config},destination=/opt/foundry/config/opencode.json,readonly`,
    "--mount",
    `type=bind,source=${files.curated},destination=/opt/foundry/config/curated,readonly`,
    "--mount",
    `type=bind,source=${files.manifest},destination=/opt/foundry/manifest.json,readonly`,
    "--mount",
    `type=bind,source=${files.password},destination=/opt/foundry/secrets/server-password,readonly`,
    "--mount",
    `type=bind,source=${files.controlToken},destination=${CONTROL_TOKEN_MOUNT},readonly`,
    ...(files.brokerToken === undefined
      ? []
      : [
          "--mount",
          `type=bind,source=${files.brokerToken},destination=${BROKER_TOKEN_MOUNT},readonly`,
        ]),
    ...(files.brokerManifest === undefined
      ? []
      : [
          "--mount",
          `type=bind,source=${files.brokerManifest},destination=${BROKER_MANIFEST_MOUNT},readonly`,
        ]),
    "-e",
    "FOUNDRY_ROLE=agent",
    "-e",
    "FOUNDRY_CONFIG=/opt/foundry/config/opencode.json",
    "-e",
    "FOUNDRY_CONFIG_DIR=/opt/foundry/config/curated",
    "-e",
    "FOUNDRY_MANIFEST=/opt/foundry/manifest.json",
    "-e",
    "FOUNDRY_PASSWORD_FILE=/opt/foundry/secrets/server-password",
    "-e",
    `FOUNDRY_CONTROL_TOKEN_FILE=${CONTROL_TOKEN_MOUNT}`,
    ...(files.brokerToken === undefined
      ? []
      : ["-e", `FOUNDRY_BROKER_TOKEN_FILE=${BROKER_TOKEN_MOUNT}`]),
    ...(files.brokerManifest === undefined
      ? []
      : ["-e", `FOUNDRY_BROKER_MANIFEST=${BROKER_MANIFEST_MOUNT}`]),
    "-e",
    "HOME=/home/foundry",
    "-e",
    "XDG_CONFIG_HOME=/home/foundry/.config",
    "-e",
    "XDG_DATA_HOME=/home/foundry/.local/share",
    "-e",
    "XDG_CACHE_HOME=/home/foundry/.cache",
    "-e",
    "XDG_STATE_HOME=/home/foundry/.local/state",
    resolved.image,
  ];
}

async function ensureImage(
  runner: ContainerRunner,
  pullRunner: ContainerRunner,
  image: string,
  pull: boolean,
  defaultImage: boolean,
): Promise<void> {
  let result: ContainerRunResult;
  try {
    result = await runner(["image", "inspect", image]);
  } catch (error) {
    throw bootFailed(
      `Failed to inspect the container image: ${error instanceof Error ? error.message : String(error)}`,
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
    pulled = await pullRunner(["pull", image]);
  } catch (error) {
    throw bootFailed(
      `Failed to pull the container image: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  if (pulled.code !== 0) {
    throw bootFailed(
      `Failed to pull the container image "${image}": ${pulled.stderr.trim() || `exit code ${pulled.code}`}`,
    );
  }
}

/**
 * Builds the proxy env-file content from the resolved runtime configuration.
 *
 * Provider keys and the proxy token live only in this file, which is never
 * mounted into the agent container.
 */
export function generateProxyEnvironment(resolved: ResolvedIsolatedConfig): string {
  const routes = Object.fromEntries(Object.entries(resolved.routes));
  return [
    "FOUNDRY_ROLE=proxy",
    `FOUNDRY_PROXY_TOKEN=${resolved.proxyToken}`,
    `FOUNDRY_ROUTES=${JSON.stringify(routes)}`,
    `FOUNDRY_CREDENTIALS_FILE=${CONTAINER_CREDENTIALS_FILE}`,
  ]
    .map((line) => `${line}\n`)
    .join("");
}

function hostIdentity(): { uid: number; gid: number } {
  return {
    uid: typeof process.getuid === "function" ? process.getuid() : CONTAINER_UID_FALLBACK,
    gid: typeof process.getgid === "function" ? process.getgid() : CONTAINER_GID_FALLBACK,
  };
}

function unwrapList<T>(value: ReadinessList<T>): readonly T[] {
  if ("data" in value) return value.data;
  return value;
}

function pluginIsActive(plugins: readonly ReadinessPlugin[], id: string): boolean {
  return plugins.some((plugin) => plugin.id === id && plugin.state.status === "active");
}

function unwrapError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readinessFailure(
  client: ReadinessClient,
  manifest: AgentManifest,
  controlProbe?: () => Promise<void>,
): Promise<string | undefined> {
  const control =
    controlProbe === undefined
      ? Promise.resolve(undefined)
      : controlProbe().then(
          () => undefined,
          (error: unknown) => `control health failed: ${unwrapError(error)}`,
        );
  return Promise.all([
    client.agent.list({ location: { directory: CONTAINER_WORKSPACE } }),
    client.plugin.list({ location: { directory: CONTAINER_WORKSPACE } }),
    client.model.list({ location: { directory: CONTAINER_WORKSPACE } }),
    control,
  ]).then(
    ([agents, plugins, models, controlFailure]) => {
      try {
        if (controlFailure !== undefined) return controlFailure;
        const missing: string[] = [];
        const agentIDs = new Set(unwrapList(agents).map((agent) => agent.id));
        for (const id of Object.keys(manifest.agents)) {
          if (!agentIDs.has(id)) missing.push(`agent ${id}`);
        }
        const pluginList = unwrapList(plugins);
        for (const plugin of pluginList) {
          if (!plugin.state || typeof plugin.state.status !== "string") {
            throw new TypeError("plugin entry is missing state");
          }
        }
        if (!pluginIsActive(pluginList, GUARD_PLUGIN_ID)) {
          missing.push("guard plugin is not active");
        }
        if (
          (manifest.brokeredTools?.length ?? 0) > 0 &&
          !pluginIsActive(pluginList, BROKER_PLUGIN_ID)
        ) {
          missing.push("broker plugin is not active");
        }
        const listed = new Set(
          unwrapList(models).map((model) => `${model.providerID}/${model.modelID}`),
        );
        for (const [providerID, modelIDs] of Object.entries(manifest.models)) {
          for (const modelID of modelIDs) {
            const key = `${providerID}/${modelID}`;
            if (!listed.has(key)) missing.push(`model ${key}`);
          }
        }
        return missing.length === 0 ? undefined : missing.join(", ");
      } catch (error) {
        return `readiness request failed: ${unwrapError(error)}`;
      }
    },
    (error: unknown) => `readiness request failed: ${unwrapError(error)}`,
  );
}

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const defaultControlProbe: ControlProbe = async (socketPath, controlToken) => {
  await createControlClient({
    controlSocketPath: socketPath,
    controlToken,
    timeoutMs: CONTROL_PROBE_TIMEOUT_MS,
    handshakeTimeoutMs: CONTROL_PROBE_TIMEOUT_MS,
  }).health();
};

async function waitForProxySocket(
  socketPath: string,
  timeoutMs: number,
  intervalMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (statSync(socketPath).isSocket()) return;
    } catch {}
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await defaultSleep(Math.min(intervalMs, remaining));
  }
  throw bootFailed(`Proxy socket did not appear: ${socketPath}`);
}

const READINESS_TIMEOUT_MESSAGE = "readiness request timed out";

function probeWithDeadline(
  client: ReadinessClient,
  manifest: AgentManifest,
  deadline: number,
  now: () => number,
  controlProbe?: () => Promise<void>,
): Promise<string | undefined> {
  const remaining = deadline - now();
  if (remaining <= 0) return Promise.resolve(READINESS_TIMEOUT_MESSAGE);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(READINESS_TIMEOUT_MESSAGE), remaining);
  });
  return Promise.race([readinessFailure(client, manifest, controlProbe), timedOut]).finally(
    () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  );
}

/**
 * Polls the authenticated server until the guard, agents and models are ready.
 *
 * Every configured agent must appear, the guard plugin must be active and every
 * configured model must be listed. The default deadline is 10 s; failure throws
 * `RUNTIME_BOOT_FAILED`.
 */
export async function waitForReadiness(
  client: ReadinessClient,
  manifest: AgentManifest,
  options: ReadinessOptions = {},
  controlProbe?: () => Promise<void>,
): Promise<void> {
  const intervalMs = options.intervalMs ?? READINESS_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;
  let lastFailure: string | undefined;
  let timedOut = false;

  for (;;) {
    const failure =
      (await probeWithDeadline(client, manifest, deadline, now, controlProbe)) ?? "";
    if (failure === "") return;
    if (failure === READINESS_TIMEOUT_MESSAGE) timedOut = true;
    else lastFailure = failure;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
  }

  const detail =
    lastFailure ?? (timedOut ? READINESS_TIMEOUT_MESSAGE : "readiness probe has not run");
  const suffix = timedOut && lastFailure ? `; ${READINESS_TIMEOUT_MESSAGE}` : "";
  throw bootFailed(`Isolated agent did not become ready: ${detail}${suffix}`);
}

/**
 * Starts the proxy and agent containers over a Unix-socket IPC directory.
 *
 * The IPC directory is created mode 0700 outside the workspace; the agent has
 * no network, and only the shared socket subdirectory is mounted into both
 * containers. Any failure tears the whole set down and throws
 * `RUNTIME_BOOT_FAILED`.
 */
export async function startContainerSet(
  resolved: ResolvedIsolatedConfig,
  manifest: AgentManifest,
  configContent: string,
  options: ContainerSetOptions = {},
): Promise<IsolatedContainer> {
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const runner = withCommandTimeout(
    options.runner ?? createContainerRunner(resolved.command, commandTimeoutMs),
    commandTimeoutMs,
  );
  const pullRunner = withCommandTimeout(
    options.runner ??
      createContainerRunner(resolved.command, DEFAULT_PULL_TIMEOUT_MS),
    DEFAULT_PULL_TIMEOUT_MS,
  );
  const exec = options.exec ?? createContainerExec(resolved);
  const ownerPID = options.ownerPID ?? process.pid;
  const identity = hostIdentity();
  const uid = options.uid ?? identity.uid;
  const gid = options.gid ?? identity.gid;
  const signals = options.signals ?? processSignalSource();
  const ipcRoots =
    options.ipcRoots ??
    (resolved.ipcRoot === undefined ? defaultIpcRoots() : [resolved.ipcRoot]);
  const ipcDir = createIpcDirectory(
    resolved.workspace,
    ipcRoots,
    ownerPID,
    resolved.instanceID,
  );
  const socketsDir = path.join(ipcDir, "sockets");
  const configFile = path.join(ipcDir, "opencode.json");
  const curatedDir = path.join(ipcDir, "curated");
  const manifestFile = path.join(ipcDir, "manifest.json");
  const passwordFile = path.join(ipcDir, "server-password");
  const controlTokenFile = path.join(ipcDir, "control-token");
  const envFile = path.join(ipcDir, "proxy.env");
  const secretsDir = path.join(ipcDir, CREDENTIALS_SOCKET_DIR);
  const credentialsFile = path.join(secretsDir, "credentials.json");
  const controlSocketPath = path.join(socketsDir, CONTROL_SOCKET_NAME);
  const controlProbe = options.controlProbe ?? defaultControlProbe;
  const brokeredTools = options.brokeredTools ?? [];
  const brokerActive = brokeredTools.length > 0;
  const brokerTokenFile = path.join(ipcDir, "broker-token");
  const brokerManifestFile = path.join(ipcDir, "broker-tools.json");
  const brokerSocketPath = path.join(socketsDir, BROKER_SOCKET_NAME);
  const brokerSessions =
    options.brokerSessions ?? createBrokerSessionRegistry();
  const runStep = createStepRunner(resolved.instanceID, options.onEvent);

  let closed: Promise<void> | undefined;
  let broker: RunningBrokerServer | undefined;
  let refresher: CredentialRefresher | undefined;
  let networkCreated = false;
  let removeSignals: (() => void) | undefined;
  let startupComplete = false;
  let markStartupComplete: () => void = () => undefined;
  const startupDone = new Promise<void>((resolve) => {
    markStartupComplete = resolve;
  });

  const finishStartup = (): void => {
    if (startupComplete) return;
    startupComplete = true;
    markStartupComplete();
  };

  const close = (): Promise<void> => {
    if (closed !== undefined) return closed;
    closed = (async () => {
      refresher?.close();
      refresher = undefined;
      await broker?.close().catch(() => undefined);
      broker = undefined;
      await bestEffort(runner, ["rm", "-f", resolved.containerName]);
      await bestEffort(runner, ["rm", "-f", resolved.proxyName]);
      if (networkCreated) {
        await bestEffort(runner, ["network", "rm", resolved.networkName]);
        networkCreated = false;
      }
      try {
        rmSync(ipcDir, { recursive: true, force: true });
      } catch {
        removeSignals?.();
        removeSignals = undefined;
        return;
      }
      removeSignals?.();
      removeSignals = undefined;
    })();
    return closed;
  };

  try {
    removeSignals = installSignals(
      () => (startupComplete ? close() : startupDone.then(() => close())),
      signals,
    );
  } catch (error) {
    rmSync(ipcDir, { recursive: true, force: true });
    throw normalizeBoot(error);
  }

  try {
    mkdirSync(socketsDir, { mode: 0o700 });
    chmodSync(socketsDir, 0o700);
    mkdirSync(secretsDir, { mode: 0o700 });
    chmodSync(secretsDir, 0o700);
    mkdirSync(curatedDir, { mode: 0o700 });
    writeFileSync(configFile, configContent, { mode: 0o600 });
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(passwordFile, resolved.serverPassword, { mode: 0o600 });
    writeFileSync(controlTokenFile, resolved.controlToken, { mode: 0o600 });
    if (brokerActive) {
      if (resolved.brokerToken === undefined || resolved.brokerToken === "") {
        throw bootFailed("Brokered tools require a broker token");
      }
      writeFileSync(brokerTokenFile, resolved.brokerToken, { mode: 0o600 });
      writeFileSync(brokerManifestFile, generateBrokerToolManifest(brokeredTools), {
        mode: 0o600,
      });
    }

    const initialCredentials = await resolveCredentialValues(resolved.credentials, {
      signal: AbortSignal.timeout(CREDENTIAL_RESOLUTION_TIMEOUT_MS),
    });
    const writeCredentials = (values: Record<string, string>): void => {
      const temporary = path.join(
        secretsDir,
        `.credentials.${randomBytes(6).toString("hex")}.tmp`,
      );
      writeFileSync(temporary, JSON.stringify(values), { mode: 0o600, flag: "wx" });
      renameSync(temporary, credentialsFile);
    };
    writeCredentials(initialCredentials.values);
    refresher = startCredentialRefresh({
      sources: resolved.credentials,
      values: initialCredentials.values,
      expiries: initialCredentials.expiries,
      write: writeCredentials,
    });

    writeFileSync(envFile, generateProxyEnvironment(resolved), { mode: 0o600 });

    await runStep("image", () =>
      ensureImage(
        runner,
        pullRunner,
        resolved.image,
        resolved.pull,
        resolved.defaultImage,
      ),
    );
    await runStep("network", async () => {
      await mustRun(
        runner,
        networkCreateArgs(resolved, ownerPID),
        "create the proxy network",
      );
      networkCreated = true;
    });
    await runStep("proxy", async () => {
      await mustRun(
        runner,
        proxyRunArgs(resolved, ownerPID, uid, gid, envFile, socketsDir, secretsDir),
        "start the proxy container",
      );
      const running = (
        await mustRun(runner, proxyLivenessArgs(resolved), "inspect the proxy container")
      ).trim();
      if (running !== "true") {
        throw bootFailed(`Proxy container "${resolved.proxyName}" is not running`);
      }
      await waitForProxySocket(
        path.join(socketsDir, PROXY_SOCKET_NAME),
        options.proxySocketTimeoutMs ?? READINESS_TIMEOUT_MS,
        options.proxySocketIntervalMs ?? READINESS_INTERVAL_MS,
      );
    });
    if (brokerActive) {
      await runStep("broker", async () => {
        broker = await startBrokerServer({
          socketPath: brokerSocketPath,
          token: resolved.brokerToken!,
          tools: brokeredTools,
          sessions: brokerSessions,
        });
        if (!statSync(brokerSocketPath).isSocket()) {
          throw bootFailed(`Broker socket did not appear: ${brokerSocketPath}`);
        }
      });
    }
    await runStep("agent", () =>
      mustRun(
        runner,
        agentRunArgs(resolved, ownerPID, uid, gid, {
          config: configFile,
          curated: curatedDir,
          manifest: manifestFile,
          password: passwordFile,
          controlToken: controlTokenFile,
          ...(brokerActive
            ? { brokerToken: brokerTokenFile, brokerManifest: brokerManifestFile }
            : {}),
          sockets: socketsDir,
        }),
        "start the agent container",
      ),
    );

    finishStartup();

    const waitReady = async (client: ReadinessClient): Promise<void> => {
      try {
        await runStep("readiness", () =>
          waitForReadiness(client, manifest, options.readiness, () =>
            controlProbe(controlSocketPath, resolved.controlToken),
          ),
        );
      } catch (error) {
        await close();
        throw error;
      }
    };

    return {
      baseURL: "http://unix",
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${resolved.serverPassword}`).toString("base64")}`,
      },
      serverPassword: resolved.serverPassword,
      controlToken: resolved.controlToken,
      ipcDir,
      socketPath: path.join(socketsDir, SERVER_SOCKET_NAME),
      controlSocketPath,
      networkName: resolved.networkName,
      waitReady,
      exec,
      close,
    };
  } catch (error) {
    finishStartup();
    await close();
    throw normalizeBoot(error);
  }
}

/**
 * Creates the runtime executor over one lazily started container set.
 *
 * Concurrent starts share one start promise; close is idempotent and a closed
 * executor refuses to start again.
 */
export function createExecutor(
  resolved: ResolvedIsolatedConfig,
  manifest: AgentManifest,
  configContent: string,
  options: ContainerSetOptions = {},
): Executor {
  let starting: Promise<IsolatedContainer> | undefined;
  let container: IsolatedContainer | undefined;
  let closing: Promise<void> | undefined;

  const ensureStarted = (): Promise<IsolatedContainer> => {
    if (starting === undefined) {
      starting = startContainerSet(resolved, manifest, configContent, options).then(
        (value) => {
          container = value;
          return value;
        },
        (error: unknown) => {
          starting = undefined;
          throw error;
        },
      );
    }
    return starting;
  };

  return {
    async start() {
      if (closing !== undefined) {
        throw bootFailed("Isolated executor is closed");
      }
      const current = await ensureStarted();
      return {
        baseURL: current.baseURL,
        headers: current.headers,
        serverPassword: current.serverPassword,
        controlToken: current.controlToken,
        ipcDir: current.ipcDir,
        socketPath: current.socketPath,
        controlSocketPath: current.controlSocketPath,
        networkName: current.networkName,
        waitReady: async (client) => {
          try {
            await current.waitReady(client);
          } catch (error) {
            if (container === current) {
              container = undefined;
              starting = undefined;
            }
            throw error;
          }
        },
      };
    },
    async exec(input) {
      if (closing !== undefined) {
        throw bootFailed("Isolated executor is closed");
      }
      const current = await ensureStarted();
      return current.exec(input);
    },
    close() {
      if (closing === undefined) {
        closing = (async () => {
          if (container !== undefined) {
            await container.close();
            return;
          }
          if (starting !== undefined) {
            try {
              const pending = await starting;
              await pending.close();
            } catch {
              return;
            }
          }
        })();
      }
      return closing;
    },
  };
}

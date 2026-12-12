import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import type { HostCaptureOptions } from "../config/config";
import { FoundryError } from "./errors";
import {
  createContainerRunner,
  type ContainerRunResult,
  type ContainerRunner,
} from "./isolated/container";
import { DEFAULT_CONTAINER_COMMAND, LOCAL_ISOLATED_IMAGE } from "./isolated/config";
import { isRepoState, type RepoCapture, type RepoState } from "./repoState";

/** The default total capture timeout for the host-side sandbox. */
export const DEFAULT_HOST_CAPTURE_TIMEOUT_MS = 15_000;

/** The maximum accepted host-side capture timeout. */
export const MAX_HOST_CAPTURE_TIMEOUT_MS = 120_000;

const CONTAINER_STARTUP_ALLOWANCE_MS = 15_000;
const CAPTURE_CONTAINER_DIRECTORY = "/workspace";
const CAPTURE_CLI = "/opt/foundry/captureCli.js";
const CAPTURE_DETAIL_LIMIT = 4_096;

function clipDetail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= CAPTURE_DETAIL_LIMIT
    ? trimmed
    : `${trimmed.slice(0, CAPTURE_DETAIL_LIMIT)}…`;
}

/** The resolved one-shot capture sandbox configuration. */
export interface ResolvedHostCaptureConfig {
  command: string;
  image: string;
  timeoutMs: number;
}

/**
 * A request to capture repository state in a one-shot sandbox container.
 *
 * `directory` is mounted read-only at `/workspace`; the capture CLI runs with
 * no network, no capabilities and a fixed read-only Git configuration.
 */
export interface HostCaptureRequest {
  directory: string;
  capture: RepoCapture[] | "all";
  config: ResolvedHostCaptureConfig;
  signal?: AbortSignal;
  runner?: ContainerRunner;
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function captureFailure(message: string, cause?: unknown): FoundryError {
  return new FoundryError({
    code: "REPO_STATE_FAILED",
    kind: "environment",
    retryable: false,
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function abortError(): DOMException {
  return new DOMException("Repository capture was aborted", "AbortError");
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) && error.name === "AbortError"
  );
}

/**
 * Validates and resolves the host-side capture sandbox configuration.
 *
 * Defaults to the `docker` CLI and the locally built isolated image. Throws
 * `INVALID_DESCRIPTOR` for empty commands or images and out-of-range timeouts.
 */
export function resolveHostCaptureConfig(
  options: HostCaptureOptions = {},
): ResolvedHostCaptureConfig {
  const command = options.containerCommand ?? DEFAULT_CONTAINER_COMMAND;
  const image = options.image ?? LOCAL_ISOLATED_IMAGE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HOST_CAPTURE_TIMEOUT_MS;
  if (typeof command !== "string" || command.trim() === "") {
    invalid("Host capture containerCommand must be a non-empty string");
  }
  if (typeof image !== "string" || image.trim() === "") {
    invalid("Host capture image must be a non-empty string");
  }
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_HOST_CAPTURE_TIMEOUT_MS
  ) {
    invalid(
      `Host capture timeoutMs must be an integer between 1 and ${MAX_HOST_CAPTURE_TIMEOUT_MS}`,
    );
  }
  return { command, image, timeoutMs };
}

/**
 * Builds the argv for one capture container.
 *
 * The repository is mounted read-only, the container has no network and no
 * capabilities, and the entrypoint is the capture CLI rather than the server.
 */
export function hostCaptureArgs(
  directory: string,
  capture: RepoCapture[] | "all",
  config: ResolvedHostCaptureConfig,
  containerName: string,
  uid?: number,
  gid?: number,
): string[] {
  const identity = uid !== undefined && gid !== undefined ? [`--user`, `${uid}:${gid}`] : [];
  return [
    "run",
    "--rm",
    "--pull=never",
    "--label",
    "foundry.capture=true",
    "--name",
    containerName,
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "128",
    ...identity,
    "--entrypoint",
    "node",
    "-v",
    `${directory}:${CAPTURE_CONTAINER_DIRECTORY}:ro`,
    "-w",
    CAPTURE_CONTAINER_DIRECTORY,
    config.image,
    CAPTURE_CLI,
    JSON.stringify(capture),
    CAPTURE_CONTAINER_DIRECTORY,
    String(config.timeoutMs),
  ];
}

async function runWithAbort(
  runner: ContainerRunner,
  args: readonly string[],
  containerName: string,
  signal: AbortSignal | undefined,
): Promise<ContainerRunResult> {
  if (signal?.aborted) throw abortError();
  const running = runner(args);
  void running.catch(() => {});
  if (signal === undefined) return running;

  let listener: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = () => {
      void runner(["kill", containerName]).catch(() => {});
      reject(abortError());
    };
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([running, aborted]);
  } finally {
    if (listener !== undefined) signal.removeEventListener("abort", listener);
  }
}

/**
 * Captures repository state in a one-shot, networkless, read-only container.
 *
 * Used by embedded and client modes, where the host must not run Git on an
 * agent-written worktree. The container CLI, image and total timeout come from
 * `config`; any failure (missing CLI/image, non-zero exit, timeout, invalid
 * output) rejects with `REPO_STATE_FAILED`. Aborting `signal` rejects with an
 * `AbortError` and best-effort kills the container.
 */
export async function captureRepoStateInSandbox(
  request: HostCaptureRequest,
): Promise<RepoState> {
  if (request.signal?.aborted) throw abortError();

  let directory: string;
  try {
    directory = realpathSync(request.directory);
  } catch (error) {
    throw captureFailure(
      `Repository directory is not accessible: ${request.directory}`,
      error,
    );
  }

  const containerName = `foundry-capture-${randomBytes(8).toString("hex")}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
  const args = hostCaptureArgs(
    directory,
    request.capture,
    request.config,
    containerName,
    uid,
    gid,
  );
  const runner =
    request.runner ??
    createContainerRunner(
      request.config.command,
      request.config.timeoutMs + CONTAINER_STARTUP_ALLOWANCE_MS,
    );

  let result: ContainerRunResult;
  try {
    result = await runWithAbort(runner, args, containerName, request.signal);
  } catch (error) {
    if (isAbortError(error)) throw error;
    void runner(["kill", containerName]).catch(() => {});
    throw captureFailure(
      `Repository capture sandbox failed: ${clipDetail(
        error instanceof Error ? error.message : String(error),
      )}`,
      error,
    );
  }
  if (request.signal?.aborted) throw abortError();
  if (result.code !== 0) {
    const detail = clipDetail(result.stderr) || clipDetail(result.stdout);
    throw captureFailure(
      `Repository capture failed in the sandbox: ${detail === "" ? `exit code ${result.code}` : detail}`,
    );
  }

  let state: unknown;
  try {
    state = JSON.parse(result.stdout);
  } catch (error) {
    throw captureFailure("Repository capture returned invalid JSON", error);
  }
  if (!isRepoState(state)) {
    throw captureFailure("Repository capture returned an invalid repository state");
  }
  return state;
}

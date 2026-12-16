import { execFile } from "node:child_process";

/** The default deadline for one container CLI invocation. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

/** The image pull deadline; pulls run outside the normal command timeout. */
export const DEFAULT_PULL_TIMEOUT_MS = 300_000;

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


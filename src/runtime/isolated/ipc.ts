import { chmodSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { FoundryError } from "../errors";

/** The prefix for host IPC directories containing agent sockets and proxy secrets. */
export const IPC_DIRECTORY_PREFIX = "foundry-ipc-";

/** The prefix for host IPC directories owned by the broker sidecar runtime. */
export const BROKER_IPC_DIRECTORY_PREFIX = "foundry-broker-";

/** The file in each IPC directory that records the owning host PID. */
export const IPC_OWNER_FILE = "owner";

const MAX_UNIX_SOCKET_PATH_BYTES = 100;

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

/** Options for creating one safe IPC directory outside the workspace. */
export interface CreateIpcDirectoryOptions {
  workspace: string;
  roots: readonly string[];
  ownerPID: number;
  instanceID: string;
  prefix: string;
  /** Socket paths relative to the IPC directory, used for the path-length check. */
  socketPaths: readonly string[];
}

/**
 * Creates a mode-0700 IPC directory outside the workspace whose owner file and
 * socket paths fit Unix limits.
 */
export function createIpcDirectory(options: CreateIpcDirectoryOptions): string {
  let workspaceReal: string;
  try {
    workspaceReal = realpathSync(options.workspace);
  } catch (error) {
    throw new FoundryError({
      code: "RUNTIME_BOOT_FAILED",
      message: `Workspace is not accessible for IPC isolation: ${options.workspace}`,
      cause: error,
    });
  }

  const seen = new Set<string>();
  for (const candidate of options.roots) {
    const root = realDirectory(candidate);
    if (root === undefined || seen.has(root)) continue;
    seen.add(root);
    if (isInside(root, workspaceReal)) continue;

    let directory: string;
    try {
      directory = mkdtempSync(
        path.join(root, `${options.prefix}${options.instanceID}-`),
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
        ...options.socketPaths.map((name) =>
          Buffer.byteLength(path.join(real, name)),
        ),
      );
      if (socketPathLength > MAX_UNIX_SOCKET_PATH_BYTES) {
        rmSync(directory, { recursive: true, force: true });
        continue;
      }
      chmodSync(real, 0o700);
      const ownerFile = path.join(real, IPC_OWNER_FILE);
      writeFileSync(`${ownerFile}.tmp`, `${options.ownerPID}\n`, { mode: 0o600 });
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

import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { FoundryError } from "../errors";
import { createContainerRunner, type ContainerRunner } from "./containerRunner";
import {
  BROKER_IPC_DIRECTORY_PREFIX,
  defaultIpcRoots,
  IPC_DIRECTORY_PREFIX,
} from "./ipc";

/** The default deadline for one cleanup command. */
export const CLEANUP_COMMAND_TIMEOUT_MS = 30_000;

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Options for removing one isolated executor's resources. */
export interface RemoveIsolatedResourcesOptions {
  /** The per-instance ID exposed by `Foundry.instanceID`. */
  instanceID: string;
  /** The container CLI executable; defaults to `docker`. */
  containerCommand?: string;
  /**
   * Roots to scan for `foundry-ipc-<instanceID>-*` and
   * `foundry-broker-<instanceID>-*` directories; defaults to the executor roots.
   */
  ipcRoots?: readonly string[];
  /** The per-command deadline; defaults to 30 seconds. */
  commandTimeoutMs?: number;
}

/** The resources a cleanup call attempted to remove. */
export interface RemovedIsolatedResources {
  containers: string[];
  networks: string[];
  ipcDirs: string[];
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

async function remove(
  runner: ContainerRunner,
  args: readonly string[],
): Promise<boolean> {
  try {
    const result = await runner(args);
    return result.code === 0;
  } catch {
    return false;
  }
}

/**
 * Removes one isolated executor's containers, network and IPC directories.
 *
 * This is the standalone cleanup path for a watchdog in another thread or
 * process: it uses only the instance ID and the container CLI, and is
 * best-effort and idempotent. Call it after the owning host is known to be dead;
 * it does not check whether the owner is still alive.
 */
export async function removeIsolatedResources(
  options: RemoveIsolatedResourcesOptions,
): Promise<RemovedIsolatedResources> {
  if (!INSTANCE_ID_PATTERN.test(options.instanceID)) {
    invalid(`Invalid isolated instance id: ${JSON.stringify(options.instanceID)}`);
  }
  const command = options.containerCommand ?? "docker";
  if (command.trim() === "") {
    invalid("Container command must be a non-empty string");
  }
  const timeoutMs = options.commandTimeoutMs ?? CLEANUP_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    invalid("Cleanup command timeout must be a positive number");
  }

  const runner = createContainerRunner(command, timeoutMs);
  const instanceID = options.instanceID;
  const containers = [
    `foundry-${instanceID}-agent`,
    `foundry-${instanceID}-proxy`,
    `foundry-${instanceID}-broker`,
  ];
  const networkName = `foundry-${instanceID}`;
  const removedContainers: string[] = [];
  for (const container of containers) {
    if (await remove(runner, ["rm", "-f", container])) removedContainers.push(container);
  }

  const removedNetworks: string[] = [];
  if (await remove(runner, ["network", "rm", networkName])) {
    removedNetworks.push(networkName);
  }

  const removedIpcDirs: string[] = [];
  const prefixes = [
    `${IPC_DIRECTORY_PREFIX}${instanceID}-`,
    `${BROKER_IPC_DIRECTORY_PREFIX}${instanceID}-`,
  ];
  for (const root of options.ipcRoots ?? defaultIpcRoots()) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !prefixes.some((prefix) => entry.name.startsWith(prefix))
      ) {
        continue;
      }
      const target = path.join(root, entry.name);
      try {
        rmSync(target, { recursive: true, force: true });
        removedIpcDirs.push(target);
      } catch {}
    }
  }

  return {
    containers: removedContainers,
    networks: removedNetworks,
    ipcDirs: removedIpcDirs,
  };
}

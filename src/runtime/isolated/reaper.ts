import { readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  withCommandTimeout,
  type ContainerRunner,
} from "./containerRunner";
import {
  BROKER_IPC_DIRECTORY_PREFIX,
  IPC_DIRECTORY_PREFIX,
  IPC_OWNER_FILE,
  defaultIpcRoots,
} from "./ipc";
import { FOUNDRY_INSTANCE_LABEL, FOUNDRY_OWNER_LABEL } from "./container";

const CONTAINER_FORMAT = `{{.Names}}\t{{.Label "${FOUNDRY_INSTANCE_LABEL}"}}\t{{.Label "${FOUNDRY_OWNER_LABEL}"}}\t{{.CreatedAt}}`;
const NETWORK_FORMAT = `{{.ID}}\t{{.Name}}\t{{.Label "${FOUNDRY_INSTANCE_LABEL}"}}\t{{.Label "${FOUNDRY_OWNER_LABEL}"}}`;

/** Timing and liveness seams for orphan reaping. */
export interface ReaperOptions {
  now?: () => number;
  isProcessAlive?: (pid: number) => boolean;
  commandTimeoutMs?: number;
  /** Roots to scan for `foundry-ipc-*` directories; defaults to the executor roots. */
  ipcRoots?: readonly string[];
  /** The active workspace; never reap it or a directory containing it. */
  workspace?: string;
}

/** The resources removed by one reap pass. */
export interface ReapResult {
  containers: string[];
  networks: string[];
  ipcDirs: string[];
}

type ResolvedReaperOptions = {
  now: () => number;
  isProcessAlive: (pid: number) => boolean;
  commandTimeoutMs: number;
  ipcRoots: readonly string[];
  workspace?: string;
};

interface LabelledResource {
  name: string;
  owner?: number;
  createdAt?: number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseOwner(value: string | undefined): number | undefined {
  const trimmed = (value ?? "").trim();
  if (trimmed === "" || trimmed === "<no value>") return undefined;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function parseCreatedAt(value: string | undefined): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? ([+-]\d{4})/.exec(
    (value ?? "").trim(),
  );
  if (!match) return undefined;
  const iso = `${match[1]}T${match[2]}${match[3]!.slice(0, 3)}:${match[3]!.slice(3)}`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function parseRFC3339(value: string | undefined): number | undefined {
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(
      (value ?? "").trim(),
    );
  if (!match) return undefined;
  const parsed = Date.parse(`${match[1]}${match[2]}`);
  return Number.isNaN(parsed) ? undefined : parsed;
}

async function listLines(runner: ContainerRunner, args: readonly string[]): Promise<string[]> {
  try {
    const result = await runner(args);
    if (result.code !== 0) return [];
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== "");
  } catch {
    return [];
  }
}

function parseContainers(lines: readonly string[]): LabelledResource[] {
  const resources: LabelledResource[] = [];
  for (const line of lines) {
    const columns = line.split("\t");
    if (columns.length < 2) continue;
    const name = columns[0]!.trim();
    if (name === "") continue;
    resources.push({
      name,
      owner: parseOwner(columns[2]),
      createdAt: parseCreatedAt(columns[3]),
    });
  }
  return resources;
}

function parseNetworks(lines: readonly string[]): LabelledResource[] {
  const resources: LabelledResource[] = [];
  for (const line of lines) {
    const columns = line.split("\t");
    if (columns.length < 3) continue;
    const name = columns[1]!.trim();
    if (name === "") continue;
    resources.push({ name, owner: parseOwner(columns[3]) });
  }
  return resources;
}

async function fillNetworkAge(
  runner: ContainerRunner,
  networks: readonly LabelledResource[],
): Promise<void> {
  for (const network of networks) {
    if (network.owner !== undefined) continue;
    try {
      const result = await runner([
        "network",
        "inspect",
        "--format",
        "{{.Created}}",
        network.name,
      ]);
      if (result.code === 0) network.createdAt = parseRFC3339(result.stdout);
    } catch {
      continue;
    }
  }
}

function shouldReap(
  resource: LabelledResource,
  ownerPID: number,
  olderThanMs: number,
  options: ResolvedReaperOptions,
): boolean {
  if (resource.owner === ownerPID) return false;
  if (resource.owner !== undefined) return !options.isProcessAlive(resource.owner);
  if (resource.createdAt === undefined) return false;
  return options.now() - resource.createdAt > olderThanMs;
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

function readIpcOwner(directory: string): number | undefined {
  try {
    const ownerFile = path.join(directory, IPC_OWNER_FILE);
    const stats = statSync(ownerFile);
    if (!stats.isFile() || stats.size > 64) return undefined;
    return parseOwner(readFileSync(ownerFile, "utf8"));
  } catch {
    return undefined;
  }
}

function contains(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

const IPC_MARKER_FILES = [
  "proxy.env",
  "opencode.json",
  "manifest.json",
  "server-password",
  "control-token",
  "broker-sidecar-token",
];

function isFoundryIpcDirectory(directory: string): boolean {
  try {
    if (!statSync(path.join(directory, "sockets")).isDirectory()) return false;
    for (const marker of IPC_MARKER_FILES) {
      try {
        if (statSync(path.join(directory, marker)).isFile()) return true;
      } catch {}
    }
    return false;
  } catch {
    return false;
  }
}

function shouldReapIpc(
  directory: string,
  ownerPID: number,
  olderThanMs: number,
  options: ResolvedReaperOptions,
): boolean {
  const owner = readIpcOwner(directory);
  if (owner !== undefined) {
    if (owner === ownerPID) return false;
    return !options.isProcessAlive(owner);
  }
  try {
    const stats = statSync(directory);
    return options.now() - stats.mtimeMs > olderThanMs;
  } catch {
    return false;
  }
}

function reapIpcDirectories(
  ownerPID: number,
  olderThanMs: number,
  options: ResolvedReaperOptions,
): string[] {
  const removed: string[] = [];
  const seen = new Set<string>();
  const roots = options.ipcRoots;
  let workspaceReal: string | undefined;
  if (options.workspace !== undefined) {
    try {
      workspaceReal = realpathSync(path.resolve(options.workspace));
    } catch {
      workspaceReal = undefined;
    }
  }

  for (const candidate of roots) {
    let root: string;
    try {
      root = realpathSync(path.resolve(candidate));
      if (!statSync(root).isDirectory()) continue;
    } catch {
      continue;
    }
    if (seen.has(root)) continue;
    seen.add(root);

    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        (!entry.name.startsWith(IPC_DIRECTORY_PREFIX) &&
          !entry.name.startsWith(BROKER_IPC_DIRECTORY_PREFIX))
      ) {
        continue;
      }
      let real: string;
      try {
        real = realpathSync(path.join(root, entry.name));
      } catch {
        continue;
      }
      if (path.dirname(real) !== root) continue;
      if (
        workspaceReal !== undefined &&
        (contains(real, workspaceReal) || contains(workspaceReal, real))
      ) {
        continue;
      }
      if (!isFoundryIpcDirectory(real)) continue;
      let stats;
      try {
        stats = statSync(real);
      } catch {
        continue;
      }
      if (!stats.isDirectory()) continue;
      if (!shouldReapIpc(real, ownerPID, olderThanMs, options)) continue;
      try {
        rmSync(real, { recursive: true, force: true });
        removed.push(real);
      } catch {
        continue;
      }
    }
  }

  return removed;
}

/**
 * Removes labelled containers and networks left by crashed runs, plus
 * `foundry-ipc-*` directories holding sockets and proxy secrets.
 *
 * A container or network is removed only when its `foundry.owner` PID is dead.
 * Resources whose owner label is missing or unparseable are removed only when
 * their creation time is older than `olderThanMs` (normally 24 h). An IPC
 * directory must contain its `sockets/` directory and a Foundry marker file to
 * be considered; it is removed when its recorded owner is dead, or when it has
 * no valid owner file and is older than `olderThanMs`. The active workspace and
 * the current owner's resources are never removed. Listing and removal failures
 * are tolerated.
 */
export async function reapOrphans(
  runner: ContainerRunner,
  ownerPID: number,
  olderThanMs: number,
  options: ReaperOptions = {},
): Promise<ReapResult> {
  const resolvedOptions: ResolvedReaperOptions = {
    now: options.now ?? Date.now,
    isProcessAlive: options.isProcessAlive ?? processAlive,
    commandTimeoutMs: options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    ipcRoots: options.ipcRoots ?? defaultIpcRoots(),
    ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
  };
  const call = withCommandTimeout(runner, resolvedOptions.commandTimeoutMs);

  const containers = parseContainers(
    await listLines(call, [
      "ps",
      "-a",
      "--filter",
      `label=${FOUNDRY_INSTANCE_LABEL}`,
      "--format",
      CONTAINER_FORMAT,
    ]),
  );
  const networks = parseNetworks(
    await listLines(call, [
      "network",
      "ls",
      "--filter",
      `label=${FOUNDRY_INSTANCE_LABEL}`,
      "--format",
      NETWORK_FORMAT,
    ]),
  );
  await fillNetworkAge(call, networks);

  const result: ReapResult = { containers: [], networks: [], ipcDirs: [] };

  for (const container of containers) {
    if (!shouldReap(container, ownerPID, olderThanMs, resolvedOptions)) continue;
    if (await remove(call, ["rm", "-f", container.name])) {
      result.containers.push(container.name);
    }
  }

  for (const network of networks) {
    if (!shouldReap(network, ownerPID, olderThanMs, resolvedOptions)) continue;
    if (await remove(call, ["network", "rm", network.name])) {
      result.networks.push(network.name);
    }
  }

  result.ipcDirs = reapIpcDirectories(ownerPID, olderThanMs, resolvedOptions);

  return result;
}

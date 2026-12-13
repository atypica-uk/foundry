import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/** The stable id the guard plugin exposes to readiness. */
export const GUARD_PLUGIN_ID = "foundry.guard";

/** The marker the guard plugin exposes alongside its id. */
export const GUARD_MARKER = "foundry.guard.active";

/** The root the isolated workspace is mounted at inside the agent container. */
export const WORKSPACE_ROOT = "/workspace";

const SAFE_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "shell",
  "git_log",
  "git_show",
  "git_diff",
  "git_blame",
]);

const PATH_PERMISSION_ACTIONS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "telnet",
  "ftp",
  "lftp",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "aria2c",
  "http",
  "httpie",
  "dig",
  "nslookup",
  "host",
  "ping",
  "traceroute",
  "tracepath",
]);

const DESTRUCTIVE_COMMANDS: ReadonlySet<string> = new Set([
  "mkfs",
  "fdisk",
  "parted",
  "sfdisk",
  "dd",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "init",
  "telinit",
  "mount",
  "umount",
  "iptables",
  "ip6tables",
  "nft",
  "nsenter",
  "unshare",
  "docker",
  "podman",
  "nerdctl",
  "ctr",
  "runc",
]);

const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "env",
  "command",
  "exec",
  "nohup",
  "time",
  "builtin",
  "timeout",
  "nice",
  "ionice",
  "stdbuf",
]);

const SUDO_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-u",
  "-g",
  "-p",
  "-h",
  "-C",
  "-T",
  "-r",
  "-t",
]);

const CREDENTIAL_PREFIXES: readonly string[] = [
  "AWS_",
  "AZURE_",
  "GOOGLE_",
  "GCP_",
  "OPENAI_",
  "ANTHROPIC_",
  "MISTRAL_",
  "OPENROUTER_",
  "GROQ_",
  "GITHUB_",
  "GH_",
  "GITLAB_",
  "NPM_",
  "YARN_",
  "PNPM_",
  "DOCKER_",
  "FOUNDRY_",
];

const CREDENTIAL_SUFFIXES: readonly string[] = [
  "_TOKEN",
  "_KEY",
  "_SECRET",
  "_PASSWORD",
  "_PASSWD",
  "_CREDENTIALS",
  "_CREDENTIAL",
];

/** The error thrown when the guard rejects a tool call, path, command or workdir. */
export class GuardViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardViolationError";
  }
}

/** Returns whether the tool is denied: only the safe file and shell tools pass. */
export function isToolDenied(tool: string): boolean {
  return !SAFE_TOOLS.has(tool);
}

/** Returns whether a permission action's resources are paths confined by path capabilities. */
export function isPathPermissionAction(action: string): boolean {
  return PATH_PERMISSION_ACTIONS.has(action);
}

/** Validates that a search pattern is a non-empty string without a null byte. */
export function requireSearchPattern(pattern: unknown): string {
  if (typeof pattern !== "string" || pattern === "") {
    throw new GuardViolationError("search pattern must be a non-empty string");
  }
  if (pattern.includes("\0")) {
    throw new GuardViolationError("search pattern contains a null byte");
  }
  return pattern;
}

/** Validates that a glob pattern cannot escape its search root. */
export function requireGlobPattern(pattern: unknown): string {
  const value = requireSearchPattern(pattern);
  const segments = value.split(/[\\/]+/);
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || segments.includes("..")) {
    throw new GuardViolationError(`search pattern escapes its root: ${value}`);
  }
  return value;
}

/** Patch is always denied in isolated phase 1. */
export function patchDenied(): boolean {
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return String((error as { code: unknown }).code);
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function isWithin(base: string, target: string): boolean {
  if (target === base) return true;
  const relative = path.relative(base, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function realpathLoose(target: string, depth = 0): string {
  if (depth > 64) throw new GuardViolationError("path has too many symbolic links");
  const absolute = path.isAbsolute(target) ? target : path.resolve(target);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    let info;
    try {
      info = lstatSync(next);
    } catch (error) {
      if (!isMissing(error)) throw error;
      return path.resolve(current, ...parts.slice(index));
    }
    if (info.isSymbolicLink()) {
      const link = readlinkSync(next);
      const resolved = path.isAbsolute(link) ? link : `${path.dirname(next)}${path.sep}${link}`;
      const remaining = parts.slice(index + 1);
      const combined =
        remaining.length === 0 ? resolved : `${resolved}${path.sep}${remaining.join(path.sep)}`;
      return realpathLoose(combined, depth + 1);
    }
    current = next;
  }
  return current;
}

function canonicalDirectory(directory: string, label: string): string {
  const absolute = path.isAbsolute(directory) ? directory : path.resolve(directory);
  const resolved = realpathLoose(absolute);
  let info;
  try {
    info = statSync(resolved);
  } catch {
    throw new GuardViolationError(`${label} does not exist: ${directory}`);
  }
  if (!info.isDirectory()) throw new GuardViolationError(`${label} is not a directory: ${directory}`);
  return resolved;
}

function resolveWithin(base: string, boundary: string, inputPath: string): string {
  if (inputPath.length === 0) throw new GuardViolationError("path must not be empty");
  if (inputPath.includes("\0")) throw new GuardViolationError("path contains a null byte");
  const raw = path.isAbsolute(inputPath) ? inputPath : `${base}${path.sep}${inputPath}`;
  const resolved = realpathLoose(raw);
  if (!isWithin(boundary, resolved)) {
    throw new GuardViolationError(`path escapes its allowed root: ${inputPath}`);
  }
  return resolved;
}

function canonicalCapabilityRoot(
  session: string,
  root: string,
  workspaceRoot: string,
): string {
  if (root.length === 0) throw new GuardViolationError("capability path must not be empty");
  if (root.includes("\0")) {
    throw new GuardViolationError("capability path contains a null byte");
  }
  const absolute = path.isAbsolute(root) ? root : path.resolve(session, root);
  const resolved = realpathLoose(absolute);
  if (!isWithin(session, resolved)) {
    throw new GuardViolationError(`capability path escapes the session directory: ${root}`);
  }
  if (!isWithin(workspaceRoot, resolved)) {
    throw new GuardViolationError(`capability path escapes the workspace root: ${root}`);
  }
  return resolved;
}

function resolveToolPathInRoots(
  session: string,
  workspaceRoot: string,
  roots: readonly string[],
  inputPath: string,
): string {
  if (roots.length === 0) {
    throw new GuardViolationError("file tools are denied by the session capabilities");
  }
  const allowed = roots.map((root) =>
    canonicalCapabilityRoot(session, root, workspaceRoot),
  );
  if (inputPath.length === 0) throw new GuardViolationError("path must not be empty");
  if (inputPath.includes("\0")) throw new GuardViolationError("path contains a null byte");
  const raw = path.isAbsolute(inputPath) ? inputPath : `${session}${path.sep}${inputPath}`;
  const resolved = realpathLoose(raw);
  if (!allowed.some((root) => isWithin(root, resolved))) {
    throw new GuardViolationError(`path escapes its allowed root: ${inputPath}`);
  }
  return resolved;
}

/** Resolves a tool input's `path` under one of the capability roots. */
export function resolveToolPathRoots(
  sessionDir: string,
  input: unknown,
  roots: readonly string[] | undefined,
  workspaceRoot: string = WORKSPACE_ROOT,
): string {
  const root = canonicalDirectory(workspaceRoot, "workspace root");
  const session = canonicalDirectory(sessionDir, "session directory");
  if (!isWithin(root, session)) {
    throw new GuardViolationError("session directory is outside the workspace root");
  }
  if (!isRecord(input) || typeof input.path !== "string") {
    throw new GuardViolationError("a path is required");
  }
  return resolveToolPathInRoots(session, root, roots ?? [session], input.path);
}

/**
 * Resolves a tool input's `path` to its real path and requires it to stay under
 * the session directory, which itself must stay under the workspace root.
 */
export function resolveToolPath(
  sessionDir: string,
  input: unknown,
  workspaceRoot: string = WORKSPACE_ROOT,
): string {
  const root = canonicalDirectory(workspaceRoot, "workspace root");
  const session = canonicalDirectory(sessionDir, "session directory");
  if (!isWithin(root, session)) {
    throw new GuardViolationError("session directory is outside the workspace root");
  }
  if (!isRecord(input) || typeof input.path !== "string") {
    throw new GuardViolationError("a path is required");
  }
  return resolveWithin(session, session, input.path);
}

/**
 * Resolves a shell workdir against the session directory and requires it to
 * stay under the workspace root. A missing workdir defaults to the session.
 */
export function resolveShellWorkdir(
  sessionDir: string,
  workdir: unknown,
  workspaceRoot: string = WORKSPACE_ROOT,
): string {
  const root = canonicalDirectory(workspaceRoot, "workspace root");
  const session = canonicalDirectory(sessionDir, "session directory");
  if (!isWithin(root, session)) {
    throw new GuardViolationError("session directory is outside the workspace root");
  }
  if (workdir === undefined || workdir === null || workdir === "") return session;
  if (typeof workdir !== "string") throw new GuardViolationError("workdir must be a string");
  return resolveWithin(session, root, workdir);
}

function isCredentialName(name: string): boolean {
  const upper = name.toUpperCase();
  if (upper.startsWith("GIT_") || upper.startsWith("SSH_")) return true;
  if (upper.endsWith("_PROXY")) return true;
  if (CREDENTIAL_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return CREDENTIAL_SUFFIXES.some((suffix) => upper.endsWith(suffix));
}

/** Removes Git, SSH, proxy and credential variables from a shell environment. */
export function scrubEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = Object.create(null);
  for (const [name, value] of Object.entries(env)) {
    if (!isCredentialName(name)) clean[name] = value;
  }
  return clean;
}

/** Returns the hardened Git configuration injected into every shell. */
export function gitEnv(): Record<string, string> {
  return {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_CONFIG_KEY_2: "core.fsmonitor",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "credential.helper",
    GIT_CONFIG_VALUE_3: "",
  };
}

function tokenize(segment: string): { tokens: string[]; singleQuoted: boolean[] } {
  const tokens: string[] = [];
  const singleQuoted: boolean[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(segment)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]!);
    singleQuoted.push(match[2] !== undefined);
  }
  return { tokens, singleQuoted };
}

function commandAt(
  tokens: string[],
  singleQuoted: boolean[],
): {
  name: string;
  args: string[];
  argSingleQuoted: boolean[];
} | undefined {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (token === "!" || token === "then" || token === "do" || token === "else") {
      index += 1;
      continue;
    }
    const name = path.basename(token);
    if (name === "sudo") {
      index += 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const option = tokens[index]!;
        index += 1;
        if (SUDO_VALUE_OPTIONS.has(option) && index < tokens.length) index += 1;
      }
      continue;
    }
    if (COMMAND_WRAPPERS.has(name)) {
      index += 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) index += 1;
      if (name === "timeout" && /^\d/.test(tokens[index] ?? "")) index += 1;
      continue;
    }
    return {
      name,
      args: tokens.slice(index + 1),
      argSingleQuoted: singleQuoted.slice(index + 1),
    };
  }
  return undefined;
}

/** The effective cwd, session root and workspace root used to judge shell deletes. */
export interface ShellDenyContext {
  cwd?: string;
  sessionDir?: string;
  workspaceRoot?: string;
}

function deniesRm(
  args: string[],
  context: ShellDenyContext,
  singleQuoted: readonly boolean[] = [],
): boolean {
  const recursive = args.some(
    (argument) => /^-[A-Za-z]*[rR]/.test(argument) || argument === "--recursive",
  );
  if (!recursive) return false;
  if (args.includes("--no-preserve-root")) return true;

  const workspaceRoot = path.resolve(context.workspaceRoot ?? WORKSPACE_ROOT);
  const sessionDir = path.resolve(context.sessionDir ?? context.cwd ?? workspaceRoot);
  const cwd = path.resolve(context.cwd ?? sessionDir);

  const separator = args.indexOf("--");
  const targets: Array<{ value: string; singleQuoted: boolean }> = [];
  const pushTarget = (index: number): void => {
    targets.push({ value: args[index]!, singleQuoted: singleQuoted[index] === true });
  };
  if (separator === -1) {
    for (let index = 0; index < args.length; index += 1) {
      if (!args[index]!.startsWith("-")) pushTarget(index);
    }
  } else {
    for (let index = 0; index < separator; index += 1) {
      if (!args[index]!.startsWith("-")) pushTarget(index);
    }
    for (let index = separator + 1; index < args.length; index += 1) pushTarget(index);
  }
  return targets.some(({ value: target, singleQuoted: literal }) => {
    if (
      target === "~" ||
      target === "~/*" ||
      target.startsWith("~/") ||
      target.split("/").includes("..")
    ) {
      return true;
    }
    if (/[*?\[]/.test(target)) return true;
    if ((target.includes("$") || target.includes("`")) && !literal) return true;
    const resolved = path.isAbsolute(target) ? path.normalize(target) : path.resolve(cwd, target);
    if (resolved === "/") return true;
    if (resolved === workspaceRoot) return true;
    if (path.dirname(resolved) === workspaceRoot) return true;
    if (resolved === sessionDir) return true;
    if (path.isAbsolute(target) && !isWithin(workspaceRoot, resolved)) return true;
    return false;
  });
}

function deniesGit(args: string[]): boolean {
  const subcommand = args.find((argument) => !argument.startsWith("-"));
  return (
    subcommand === "push" ||
    subcommand === "remote" ||
    subcommand === "send-email" ||
    subcommand === "daemon" ||
    (subcommand === "archive" && args.includes("--remote"))
  );
}

function innerShell(segment: string): string | undefined {
  const shell = /(?:^|[\s;])(?:ba|z|da|k)?sh\s+-c\s+(.+)$/.exec(segment);
  const evaluate = /(?:^|[\s;])eval\s+(.+)$/.exec(segment);
  const raw = shell?.[1] ?? evaluate?.[1];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Best-effort deny-list for obvious destructive and exfiltration commands.
 *
 * Recursive `rm` targets containing glob characters or shell expansion are
 * denied deliberately: callers must use explicit paths. This is best-effort,
 * not a boundary — for example `find -delete` is out of scope, and shell access
 * is arbitrary code inside the container.
 */
export function isShellDenied(
  command: string,
  depth = 0,
  context: ShellDenyContext = {},
): boolean {
  if (typeof command !== "string" || command.trim() === "") return false;
  if (depth > 8) return false;
  if (/:\(\)\s*\{/.test(command)) return true;

  const backtick = /`([^`]*)`/g;
  let substitution: RegExpExecArray | null;
  while ((substitution = backtick.exec(command)) !== null) {
    if (substitution[1] !== command && isShellDenied(substitution[1], depth + 1, context)) {
      return true;
    }
  }

  for (const segment of command.split(/[;&|\n()]+/)) {
    if (segment.trim() === "") continue;
    const { tokens, singleQuoted } = tokenize(segment);
    const parsed = commandAt(tokens, singleQuoted);
    if (parsed !== undefined) {
      if (
        NETWORK_COMMANDS.has(parsed.name) ||
        DESTRUCTIVE_COMMANDS.has(parsed.name) ||
        parsed.name.startsWith("mkfs.")
      ) {
        return true;
      }
      if (parsed.name === "rm" && deniesRm(parsed.args, context, parsed.argSingleQuoted)) return true;
      if (parsed.name === "git" && deniesGit(parsed.args)) return true;
    }
    const inner = innerShell(segment);
    if (inner !== undefined && inner !== command && isShellDenied(inner, depth + 1, context)) {
      return true;
    }
  }
  return false;
}

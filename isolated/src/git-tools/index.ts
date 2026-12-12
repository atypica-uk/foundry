import { execFile } from "node:child_process";
import path from "node:path";
import {
  Error as ToolError,
  type Info as PromiseToolInfo,
  type Result as PromiseToolResult,
  type ToolContext,
} from "@opencode/plugin/promise/tool";
import { gitEnv, scrubEnv } from "../guard/policy.js";

/** The stable id the git-tools plugin exposes. */
export const GIT_TOOLS_PLUGIN_ID = "foundry.git-tools";

/** The marker the git-tools plugin exposes alongside its id. */
export const GIT_TOOLS_MARKER = "foundry.git-tools.active";

export const DEFAULT_GIT_TIMEOUT_MS = 15_000;
export const DEFAULT_GIT_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_LOG_LIMIT = 200;
const MAX_BLAME_LINES = 200;
const MAX_ERROR_CHARS = 2_000;

/** Construction options for the local Git tools. */
export interface GitToolsOptions {
  /** Workspace to run Git in; defaults to the OpenCode session directory. */
  workspace?: string;
  /** Git executable; defaults to `git`. */
  gitBinary?: string;
  /** Per-command deadline in milliseconds. */
  timeoutMs?: number;
  /** Maximum captured stdout/stderr bytes. */
  maxOutputBytes?: number;
}

/** The subset of the OpenCode plugin context the git tools need. */
export interface GitToolsPluginContext {
  location: { directory: string };
  tool: {
    transform(
      callback: (editor: GitToolEditor) => void,
    ): Promise<{ dispose(): void | Promise<void> }>;
  };
}

/** The tool editor the git tools register into. */
export interface GitToolEditor {
  add(tool: PromiseToolInfo): void;
}

/** The plugin definition the OpenCode loader expects. */
export interface GitToolsPlugin {
  id: string;
  marker: string;
  setup(context: GitToolsPluginContext): Promise<(() => void | Promise<void>) | void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputError(message: string): never {
  throw new ToolError({ message });
}

function requiredString(name: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    inputError(`git tools: ${name} must be a non-empty string`);
  }
  return value;
}

function safePath(value: unknown, name = "path"): string | undefined {
  if (value === undefined) return undefined;
  const candidate = requiredString(name, value);
  if (
    candidate.includes("\u0000") ||
    candidate.startsWith("/") ||
    candidate.startsWith(":") ||
    candidate.split("/").includes("..")
  ) {
    inputError(`git tools: ${name} must be a relative path inside the workspace`);
  }
  return candidate;
}

function safeRef(value: unknown, fallback?: string): string {
  if (value === undefined) {
    if (fallback === undefined) inputError("git tools: ref is required");
    return fallback;
  }
  const candidate = requiredString("ref", value);
  if (candidate.startsWith("-") || /\s/.test(candidate) || candidate.includes("\u0000")) {
    inputError("git tools: ref must not start with '-' or contain whitespace");
  }
  return candidate;
}

function boundedInteger(
  name: string,
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    inputError(`git tools: ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function truncate(value: string): string {
  return value.length > MAX_ERROR_CHARS ? `${value.slice(0, MAX_ERROR_CHARS)}…` : value;
}

function runGit(
  workspace: string,
  args: readonly string[],
  signal: AbortSignal,
  options: Required<Pick<GitToolsOptions, "gitBinary" | "timeoutMs" | "maxOutputBytes">>,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      options.gitBinary,
      ["-C", workspace, "--no-pager", ...args],
      {
        env: {
          ...scrubEnv(process.env),
          ...gitEnv(),
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          LC_ALL: "C",
        },
        encoding: "utf8",
        maxBuffer: options.maxOutputBytes,
        timeout: options.timeoutMs,
        signal,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          if (signal.aborted) {
            reject(new ToolError({ message: "git tools: command was cancelled" }));
            return;
          }
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(
              new ToolError({
                message: `git tools: output exceeded ${options.maxOutputBytes} bytes`,
              }),
            );
            return;
          }
          if (error.killed === true) {
            reject(
              new ToolError({
                message: `git tools: command timed out after ${options.timeoutMs}ms`,
              }),
            );
            return;
          }
          const detail = stderr.trim() !== "" ? stderr.trim() : error.message;
          reject(
            new ToolError({
              message: `git tools: ${args[0] ?? "git"} failed: ${truncate(detail)}`,
            }),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function content(value: string): string {
  const trimmed = value.trimEnd();
  return trimmed === "" ? "(no output)" : trimmed;
}

function schema(input: Record<string, unknown>): PromiseToolInfo["input"] {
  return input as unknown as PromiseToolInfo["input"];
}

function createTools(
  workspace: string,
  options: Required<Pick<GitToolsOptions, "gitBinary" | "timeoutMs" | "maxOutputBytes">>,
): PromiseToolInfo[] {
  const run = (args: readonly string[], signal: AbortSignal) =>
    runGit(workspace, args, signal, options);

  const log: PromiseToolInfo = {
    name: "git_log",
    description:
      "List recent commits in the workspace. Read-only: no shell, no writes. Optionally filter by a path or ref/range.",
    input: schema({
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: MAX_LOG_LIMIT },
        path: { type: "string" },
        ref: { type: "string" },
      },
    }),
    execute: async (input, context): Promise<PromiseToolResult> => {
      if (!isRecord(input)) inputError("git_log: input must be an object");
      const limit = boundedInteger("limit", input.limit, 20, 1, MAX_LOG_LIMIT);
      const ref = safeRef(input.ref, "HEAD");
      const pathspec = safePath(input.path);
      void context.progress({ status: "git_log" }).catch(() => undefined);
      const args = [
        "log",
        `--max-count=${limit}`,
        "--date=iso-strict",
        "--format=%H%x09%an%x09%ad%x09%s",
        ref,
      ];
      if (pathspec !== undefined) args.push("--", pathspec);
      return { content: content(await run(args, context.signal)) };
    },
  };

  const show: PromiseToolInfo = {
    name: "git_show",
    description:
      "Show one commit, including its metadata and patch or stat. Read-only: no shell, no writes.",
    input: schema({
      type: "object",
      additionalProperties: false,
      required: ["ref"],
      properties: {
        ref: { type: "string" },
        stat: { type: "boolean" },
      },
    }),
    execute: async (input, context): Promise<PromiseToolResult> => {
      if (!isRecord(input)) inputError("git_show: input must be an object");
      const ref = safeRef(input.ref);
      const stat = input.stat === true;
      void context.progress({ status: "git_show" }).catch(() => undefined);
      return {
        content: content(
          await run(
            ["show", "--no-ext-diff", "--no-color", stat ? "--stat" : "--patch", ref],
            context.signal,
          ),
        ),
      };
    },
  };

  const diff: PromiseToolInfo = {
    name: "git_diff",
    description:
      "Diff the workspace against a base ref (default HEAD), optionally staged or for one path. Read-only: no shell, no writes.",
    input: schema({
      type: "object",
      additionalProperties: false,
      properties: {
        base: { type: "string" },
        path: { type: "string" },
        staged: { type: "boolean" },
      },
    }),
    execute: async (input, context): Promise<PromiseToolResult> => {
      if (!isRecord(input)) inputError("git_diff: input must be an object");
      const base = safeRef(input.base, "HEAD");
      const pathspec = safePath(input.path);
      const staged = input.staged === true;
      void context.progress({ status: "git_diff" }).catch(() => undefined);
      const args = [
        "diff",
        "--no-ext-diff",
        "--no-color",
        ...(staged ? ["--cached"] : []),
        base,
      ];
      if (pathspec !== undefined) args.push("--", pathspec);
      return { content: content(await run(args, context.signal)) };
    },
  };

  const blame: PromiseToolInfo = {
    name: "git_blame",
    description:
      "Show line attribution for a file, optionally limited to a line range. Read-only: no shell, no writes.",
    input: schema({
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string" },
        start: { type: "integer", minimum: 1 },
        end: { type: "integer", minimum: 1 },
      },
    }),
    execute: async (input, context): Promise<PromiseToolResult> => {
      if (!isRecord(input)) inputError("git_blame: input must be an object");
      const pathspec = safePath(input.path);
      if (pathspec === undefined) inputError("git_blame: path is required");
      const start =
        input.start === undefined
          ? undefined
          : boundedInteger("start", input.start, 1, 1, 1_000_000);
      const end =
        input.end === undefined
          ? undefined
          : boundedInteger("end", input.end, start ?? 1, 1, 1_000_000);
      if (start !== undefined && end !== undefined && end < start) {
        inputError("git_blame: end must be greater than or equal to start");
      }
      void context.progress({ status: "git_blame" }).catch(() => undefined);
      const args = ["blame", "--date=short"];
      if (start !== undefined) {
        const last = end ?? start + MAX_BLAME_LINES - 1;
        args.push("-L", `${start},${last}`);
      }
      args.push("--", pathspec);
      return { content: content(await run(args, context.signal)) };
    },
  };

  return [log, show, diff, blame];
}

/**
 * Creates the container-side, read-only Git tools plugin.
 *
 * The tools run `git` inside the agent container against the mounted workspace;
 * the host never runs Git on the worktree. They are bounded, have no shell and
 * never write the index, worktree or history.
 */
export function createGitToolsPlugin(options: GitToolsOptions = {}): GitToolsPlugin {
  const resolved = {
    gitBinary: options.gitBinary ?? "git",
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_GIT_MAX_OUTPUT_BYTES,
  };
  if (!Number.isInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0) {
    throw new Error("git tools: timeoutMs must be a positive integer");
  }
  if (!Number.isInteger(resolved.maxOutputBytes) || resolved.maxOutputBytes <= 0) {
    throw new Error("git tools: maxOutputBytes must be a positive integer");
  }

  return {
    id: GIT_TOOLS_PLUGIN_ID,
    marker: GIT_TOOLS_MARKER,
    async setup(context) {
      const workspace = options.workspace ?? context.location?.directory;
      if (typeof workspace !== "string" || !path.isAbsolute(workspace)) {
        throw new Error("git tools: workspace must be an absolute path");
      }
      const tools = createTools(workspace, resolved);
      const registration = await context.tool.transform((editor) => {
        for (const tool of tools) editor.add(tool);
      });
      return () => registration.dispose();
    },
  };
}

const plugin = createGitToolsPlugin();

export default plugin;

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGitToolsPlugin,
  type GitToolEditor,
} from "../../isolated/src/git-tools/index";

type RegisteredTool = Parameters<GitToolEditor["add"]>[0];
type ToolContext = Parameters<RegisteredTool["execute"]>[1];

const roots: string[] = [];
const SHORT_TMP = realpathSync("/tmp");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const root = mkdtempSync(path.join(SHORT_TMP, "foundry-git-tools-"));
  roots.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test User"]);
  writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "initial"]);
  writeFileSync(path.join(root, "a.txt"), "one\nchanged\n");
  return root;
}

async function register(
  workspace: string,
  options: { maxOutputBytes?: number } = {},
): Promise<Map<string, RegisteredTool>> {
  const tools = new Map<string, RegisteredTool>();
  const plugin = createGitToolsPlugin({
    workspace,
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
  });
  await plugin.setup({
    location: { directory: workspace },
    tool: {
      transform: async (callback) => {
        callback({
          add: (tool) => {
            tools.set(tool.name, tool);
          },
        });
        return { dispose: () => undefined };
      },
    },
  });
  return tools;
}

function context(): ToolContext {
  return {
    signal: new AbortController().signal,
    progress: async () => undefined,
  } as unknown as ToolContext;
}

async function call(tool: RegisteredTool, input: unknown): Promise<string> {
  const result = await (
    tool.execute as (
      input: unknown,
      context: unknown,
    ) => Promise<{ content?: string }>
  )(input, context());
  return result.content ?? "";
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("git tools", () => {
  it("lists commits with a bound and a ref", async () => {
    const tools = await register(makeRepo());
    const output = await call(tools.get("git_log")!, { limit: 1 });

    expect(output).toContain("initial");
    expect(output).toContain("Test User");
  });

  it("shows a commit as a patch or stat", async () => {
    const tools = await register(makeRepo());
    const output = await call(tools.get("git_show")!, {
      ref: "HEAD",
      stat: true,
    });

    expect(output).toContain("initial");
    expect(output).toContain("a.txt");
  });

  it("diffs the workspace against a base ref", async () => {
    const tools = await register(makeRepo());
    const output = await call(tools.get("git_diff")!, { base: "HEAD" });

    expect(output).toContain("-two");
    expect(output).toContain("+changed");
  });

  it("blames a bounded line range", async () => {
    const tools = await register(makeRepo());
    const output = await call(tools.get("git_blame")!, {
      path: "a.txt",
      start: 1,
      end: 1,
    });

    expect(output).toContain("Test User");
    expect(output).toContain("one");
  });

  it("rejects malformed input", async () => {
    const tools = await register(makeRepo());
    const log = tools.get("git_log")!;
    const show = tools.get("git_show")!;
    const blame = tools.get("git_blame")!;

    await expect(call(log, { limit: 0 })).rejects.toThrow(/limit/);
    await expect(call(log, { path: "../outside" })).rejects.toThrow(
      /relative path/,
    );
    await expect(call(log, { ref: "--all" })).rejects.toThrow(/ref/);
    await expect(call(show, {})).rejects.toThrow(/ref/);
    await expect(call(blame, { path: "a.txt", start: 2, end: 1 })).rejects.toThrow(
      /end/,
    );
  });

  it("bounds captured output", async () => {
    const tools = await register(makeRepo(), { maxOutputBytes: 32 });
    await expect(
      call(tools.get("git_show")!, { ref: "HEAD" }),
    ).rejects.toThrow(/exceeded/);
  });
});

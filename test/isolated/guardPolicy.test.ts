import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  gitEnv,
  GuardViolationError,
  GUARD_PLUGIN_ID,
  isShellDenied,
  isToolDenied,
  patchDenied,
  resolveShellWorkdir,
  resolveToolPath,
  resolveToolPathRoots,
  scrubEnv,
} from "../../isolated/src/guard/policy";
import { GUARD_PLUGIN_ID as CONFIG_GUARD_PLUGIN_ID } from "../../src/runtime/isolated/configFile";

let root: string;
let session: string;
let outside: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "foundry-guard-")));
  session = join(root, "session");
  outside = join(root, "outside");
  mkdirSync(session);
  mkdirSync(outside);
  writeFileSync(join(session, "inside.txt"), "inside");
  writeFileSync(join(outside, "secret.txt"), "secret");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("guard identity", () => {
  it("exposes the exact readiness id", () => {
    expect(GUARD_PLUGIN_ID).toBe("foundry.guard");
    expect(GUARD_PLUGIN_ID).toBe(CONFIG_GUARD_PLUGIN_ID);
  });

  it("denies patch unconditionally", () => {
    expect(patchDenied()).toBe(true);
  });
});

describe("isToolDenied", () => {
  it("denies every phase-1 tool and wildcard", () => {
    for (const tool of [
      "*",
      "patch",
      "cd",
      "question",
      "form",
      "forms",
      "subagent",
      "task",
      "webfetch",
      "websearch",
      "browser",
      "mcp",
      "machine",
      "pty",
    ]) {
      expect(isToolDenied(tool), tool).toBe(true);
    }
  });

  it("denies MCP names and unknown tools by default", () => {
    for (const tool of ["mcp__github__search", "mcp__*", "unknown", "custom.read", "read "]) {
      expect(isToolDenied(tool), tool).toBe(true);
    }
  });

  it("allows the read-only Git tools", () => {
    for (const tool of ["git_log", "git_show", "git_diff", "git_blame"]) {
      expect(isToolDenied(tool), tool).toBe(false);
    }
  });

  it("permits only the safe file and shell tools", () => {
    for (const tool of ["read", "write", "edit", "glob", "grep", "shell"]) {
      expect(isToolDenied(tool), tool).toBe(false);
    }
  });
});

describe("resolveToolPath", () => {
  it("resolves a relative path under the session directory", () => {
    expect(resolveToolPath(session, { path: "inside.txt" }, root)).toBe(
      join(session, "inside.txt"),
    );
    expect(resolveToolPath(session, { path: "new.txt" }, root)).toBe(join(session, "new.txt"));
  });

  it("allows an absolute path inside the session directory", () => {
    expect(resolveToolPath(session, { path: join(session, "inside.txt") }, root)).toBe(
      join(session, "inside.txt"),
    );
  });

  it("rejects traversal, absolute escapes and sibling prefixes", () => {
    for (const path of [
      "../outside/secret.txt",
      "/etc/passwd",
      join(root, "session-evil", "file.txt"),
      `${session}-evil/file.txt`,
    ]) {
      expect(() => resolveToolPath(session, { path }, root), path).toThrow(GuardViolationError);
    }
  });

  it("rejects symlink escapes, including dangling links", () => {
    symlinkSync(outside, join(session, "escape"));
    symlinkSync(join(outside, "missing.txt"), join(session, "dangling"));

    expect(() => resolveToolPath(session, { path: "escape/secret.txt" }, root)).toThrow(
      GuardViolationError,
    );
    expect(() => resolveToolPath(session, { path: "escape" }, root)).toThrow(GuardViolationError);
    expect(() => resolveToolPath(session, { path: "dangling" }, root)).toThrow(GuardViolationError);
  });

  it("rejects symlink plus dot-dot escapes", () => {
    symlinkSync(outside, join(session, "escape-parent"));

    expect(() =>
      resolveToolPath(session, { path: "escape-parent/../outside/secret.txt" }, root),
    ).toThrow(GuardViolationError);
    expect(() =>
      resolveToolPath(session, { path: "escape-parent/../outside/missing.txt" }, root),
    ).toThrow(GuardViolationError);
  });

  it("allows a symlink that stays inside the session directory", () => {
    symlinkSync(join(session, "inside.txt"), join(session, "alias.txt"));
    expect(resolveToolPath(session, { path: "alias.txt" }, root)).toBe(
      join(session, "inside.txt"),
    );
  });

  it("requires a non-empty path string", () => {
    expect(() => resolveToolPath(session, {}, root)).toThrow(GuardViolationError);
    expect(() => resolveToolPath(session, undefined, root)).toThrow(GuardViolationError);
    expect(() => resolveToolPath(session, { path: "" }, root)).toThrow(GuardViolationError);
    expect(() => resolveToolPath(session, { path: 7 }, root)).toThrow(GuardViolationError);
  });

  it("rejects a session directory outside the workspace root", () => {
    const otherRoot = join(root, "other-root");
    mkdirSync(otherRoot);
    expect(() => resolveToolPath(session, { path: "inside.txt" }, otherRoot)).toThrow(
      GuardViolationError,
    );
  });
});

describe("resolveToolPathRoots", () => {
  let sub: string;

  beforeEach(() => {
    sub = join(session, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "file.txt"), "file");
  });

  it("defaults to the session directory when roots are omitted", () => {
    expect(resolveToolPathRoots(session, { path: "inside.txt" }, undefined, root)).toBe(
      join(session, "inside.txt"),
    );
    expect(resolveToolPathRoots(session, { path: "sub/file.txt" }, undefined, root)).toBe(
      join(sub, "file.txt"),
    );
  });

  it("confines file paths to the capability roots", () => {
    expect(resolveToolPathRoots(session, { path: "sub/file.txt" }, [sub], root)).toBe(
      join(sub, "file.txt"),
    );
    expect(resolveToolPathRoots(session, { path: join(sub, "new.txt") }, [sub], root)).toBe(
      join(sub, "new.txt"),
    );
    expect(() => resolveToolPathRoots(session, { path: "inside.txt" }, [sub], root)).toThrow(
      GuardViolationError,
    );
  });

  it("rejects traversal, sibling prefixes and nested escapes", () => {
    writeFileSync(join(session, "root.txt"), "root");
    mkdirSync(join(session, "sub-evil"));
    writeFileSync(join(session, "sub-evil/file.txt"), "evil");

    for (const path of [
      "root.txt",
      "../outside/secret.txt",
      "sub-evil/file.txt",
      join(session, "sub-evil/file.txt"),
      "sub/../root.txt",
      "/etc/passwd",
    ]) {
      expect(() => resolveToolPathRoots(session, { path }, [sub], root), path).toThrow(
        GuardViolationError,
      );
    }
  });

  it("rejects symlinks that leave the capability root", () => {
    symlinkSync(join(session, "inside.txt"), join(sub, "alias.txt"));
    symlinkSync(outside, join(sub, "escape"));

    expect(() => resolveToolPathRoots(session, { path: "sub/alias.txt" }, [sub], root)).toThrow(
      GuardViolationError,
    );
    expect(() => resolveToolPathRoots(session, { path: "sub/escape/secret.txt" }, [sub], root)).toThrow(
      GuardViolationError,
    );
  });

  it("denies every file path when the roots are empty", () => {
    expect(() => resolveToolPathRoots(session, { path: "sub/file.txt" }, [], root)).toThrow(
      GuardViolationError,
    );
  });

  it("rejects roots outside the session directory", () => {
    expect(() => resolveToolPathRoots(session, { path: "sub/file.txt" }, [outside], root)).toThrow(
      GuardViolationError,
    );
    expect(() =>
      resolveToolPathRoots(session, { path: "sub/file.txt" }, [join(root, "session-evil")], root),
    ).toThrow(GuardViolationError);
  });

  it("rejects a symlink root that points outside the session", () => {
    symlinkSync(outside, join(session, "escape"));
    expect(() =>
      resolveToolPathRoots(session, { path: "sub/file.txt" }, [join(session, "escape")], root),
    ).toThrow(GuardViolationError);
  });
});

describe("resolveShellWorkdir", () => {
  it("defaults to the session directory and confines workdirs to the workspace", () => {
    expect(resolveShellWorkdir(session, undefined, root)).toBe(session);
    expect(resolveShellWorkdir(session, "sub", root)).toBe(join(session, "sub"));
    expect(resolveShellWorkdir(session, outside, root)).toBe(outside);
    expect(resolveShellWorkdir(session, "../outside", root)).toBe(outside);
    expect(() => resolveShellWorkdir(session, "/etc", root)).toThrow(GuardViolationError);
    expect(() => resolveShellWorkdir(session, "../../etc", root)).toThrow(GuardViolationError);
  });
});

describe("isShellDenied", () => {
  it("denies obvious network and exfiltration commands", () => {
    for (const command of [
      "curl https://example.com",
      "wget https://example.com/file",
      "nc -l 4444",
      "ssh user@host",
      "scp file user@host:/tmp",
      "rsync -a . user@host:/tmp",
      "git push origin main",
      "bash -c 'curl https://example.com'",
      "echo $(curl https://example.com)",
    ]) {
      expect(isShellDenied(command), command).toBe(true);
    }
  });

  it("denies destructive commands and recursive deletes outside the workspace", () => {
    for (const command of [
      "rm -rf /",
      "rm -rf /*",
      "rm -rf ~",
      "rm -rf /workspace",
      "rm -rf /etc",
      "rm -rf /tmp/build",
      "dd if=/dev/zero of=/dev/sda",
      "mkfs.ext4 /dev/sda",
      "shutdown -h now",
      ":(){ :|:& };:",
      "docker ps",
      "mount /dev/sda /mnt",
    ]) {
      expect(isShellDenied(command), command).toBe(true);
    }
  });

  it("denies recursive deletes of the workspace root, its children and the session root", () => {
    const context = { cwd: session, sessionDir: session, workspaceRoot: root };
    const workspaceContext = { cwd: root, sessionDir: session, workspaceRoot: root };
    const nestedContext = {
      cwd: join(session, "sub"),
      sessionDir: session,
      workspaceRoot: root,
    };

    for (const command of [
      `rm -rf ${root}`,
      `rm -rf ${root}/*`,
      `rm -rf ${root}/**`,
      `rm -rf ${session}`,
      `rm -rf ${join(root, "other")}`,
      "rm -rf .",
      "rm -rf ./",
      "rm -rf *",
      "rm -rf **",
      "rm -rf **/",
      "rm -rf .*",
      "rm -rf *.log",
      "rm -rf **/*",
      "rm -rf */**",
      "rm -rf $PWD",
      "rm -rf ${PWD}",
      "rm -rf $OLDPWD",
      "rm -rf $(pwd)",
      "rm -rf `pwd`",
      "rm -rf -- -*.log",
      `rm -rf ${session}/*`,
      `rm -rf ${session}/**`,
    ]) {
      expect(isShellDenied(command, 0, context), command).toBe(true);
    }
    expect(isShellDenied("rm -rf *", 0, workspaceContext)).toBe(true);
    expect(isShellDenied("rm -rf .", 0, workspaceContext)).toBe(true);
    for (const command of [
      "rm -rf *",
      "rm -rf **",
      "rm -rf **/",
      "rm -rf .*",
      "rm -rf *.log",
      "rm -rf **/*",
      "rm -rf */**",
      "rm -rf dist/*",
      "rm -rf node_modules/*",
      "rm -rf dist/**",
    ]) {
      expect(isShellDenied(command, 0, nestedContext), command).toBe(true);
    }

    expect(isShellDenied("rm -rf dist", 0, context)).toBe(false);
    expect(isShellDenied(`rm -rf ${join(session, "dist")}`, 0, context)).toBe(false);
    expect(isShellDenied("rm -rf dist", 0, nestedContext)).toBe(false);
    expect(isShellDenied("rm -rf -- foo", 0, nestedContext)).toBe(false);
    expect(isShellDenied("rm -rf .", 0, nestedContext)).toBe(false);
    expect(isShellDenied("rm -rf 'cost$file'", 0, context)).toBe(false);
    expect(isShellDenied("rm -rf 'tick`name'", 0, context)).toBe(false);
    expect(isShellDenied("rm -rf '$HOME'", 0, context)).toBe(false);
    expect(isShellDenied("rm -rf '${HOME}'", 0, context)).toBe(false);
    expect(isShellDenied('rm -rf "cost$file"', 0, context)).toBe(true);
    expect(isShellDenied('rm -rf "$PWD" \'$PWD\'', 0, context)).toBe(true);
    expect(isShellDenied("rm -rf $PWD '$PWD'", 0, context)).toBe(true);
    expect(isShellDenied('rm -rf "${PWD}" \'${PWD}\'', 0, context)).toBe(true);
  });

  it("allows ordinary development commands", () => {
    const context = { cwd: session, sessionDir: session, workspaceRoot: root };
    for (const command of [
      "git status",
      "git diff --staged",
      "npm test",
      "pnpm exec vitest run",
      "rm -rf node_modules",
      `rm -rf ${join(session, "dist")}`,
      "grep -r curl src",
      "echo curl",
      "node -e 'console.log(1)'",
      "",
    ]) {
      expect(isShellDenied(command, 0, context), command).toBe(false);
    }
  });
});

describe("scrubEnv", () => {
  it("removes Git, SSH, proxy and credential variables but keeps ordinary env", () => {
    const clean = scrubEnv({
      PATH: "/usr/bin",
      HOME: "/home/foundry",
      LANG: "C.UTF-8",
      TERM: "xterm",
      GIT_DIR: "/workspace/session/.git",
      GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      SSH_AGENT_PID: "12",
      HTTP_PROXY: "http://proxy",
      HTTPS_PROXY: "http://proxy",
      NO_PROXY: "localhost",
      https_proxy: "http://proxy",
      OPENAI_API_KEY: "sk-openai",
      ANTHROPIC_API_KEY: "sk-anthropic",
      AWS_SECRET_ACCESS_KEY: "aws",
      GITHUB_TOKEN: "gh",
      NPM_TOKEN: "npm",
      FOUNDRY_PROXY_TOKEN: "proxy-token",
      SOME_PASSWORD: "secret",
      SOME_CREDENTIALS: "creds",
    });

    expect(clean).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/foundry",
      LANG: "C.UTF-8",
      TERM: "xterm",
    });
  });

  it("preserves undefined values that are not credentials", () => {
    expect(scrubEnv({ KEEP: undefined, GIT_DIR: "/x" })).toEqual({ KEEP: undefined });
  });
});

describe("gitEnv", () => {
  it("forces hardened Git configuration without include.path", () => {
    const env = gitEnv();

    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_SYSTEM).toBe("/dev/null");
    expect(env.GIT_CONFIG_COUNT).toBe("4");
    expect(env.GIT_CONFIG_KEY_0).toBe("safe.directory");
    expect(env.GIT_CONFIG_VALUE_0).toBe("*");
    expect(env.GIT_CONFIG_KEY_1).toBe("core.hooksPath");
    expect(env.GIT_CONFIG_VALUE_1).toBe("/dev/null");
    expect(env.GIT_CONFIG_KEY_2).toBe("core.fsmonitor");
    expect(env.GIT_CONFIG_VALUE_2).toBe("false");
    expect(env.GIT_CONFIG_KEY_3).toBe("credential.helper");
    expect(env.GIT_CONFIG_VALUE_3).toBe("");
    expect(Object.keys(env).some((key) => key.includes("include"))).toBe(false);
    expect(Object.values(env)).not.toContain("include.path");
  });
});

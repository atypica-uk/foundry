import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTROL_STATE_DIRECTORY } from "../../isolated/src/control";
import {
  createGuard,
  DEFAULT_CAPABILITY_STATE_DIRECTORY,
  GUARD_MARKER,
  GUARD_PLUGIN_ID,
  type GuardHookContext,
} from "../../isolated/src/guard";
import { GuardViolationError } from "../../isolated/src/guard/policy";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

const MANIFEST = {
  agents: {
    worker: {
      tools: { allow: ["read", "write", "edit", "glob", "grep", "shell"] },
    },
    readonly: { tools: { allow: ["read"] } },
    engineer: {
      tools: { allow: ["read", "write", "edit", "glob", "grep", "shell"] },
    },
  },
};

const BASELINE_SESSION = "ses_baseline";

type Hook = (event: Record<string, unknown>) => void | Promise<void>;

interface HookStore {
  tool?: Hook;
  permission?: Hook;
  shell?: Hook;
}

function makeContext(directory: string, store: HookStore): GuardHookContext {
  const register = (slot: keyof HookStore) => async (name: string, callback: Hook) => {
    expect(name).toBe(
      slot === "tool" ? "execute.before" : slot === "permission" ? "evaluate" : "create.before",
    );
    store[slot] = callback;
    return { dispose: async () => {} };
  };
  return {
    location: { directory },
    tool: { hook: register("tool") },
    permission: { hook: register("permission") },
    shell: { hook: register("shell") },
  } as unknown as GuardHookContext;
}

let root: string;
let session: string;
let outside: string;
let stateRoot: string;
let store: HookStore;
let guard: ReturnType<typeof createGuard>;

function capsDirectory(): string {
  return join(stateRoot, "caps");
}

function capsFile(sessionID: string): string {
  return join(capsDirectory(), `${sessionID}.json`);
}

function writeCapabilities(sessionID: string, capabilities: unknown): void {
  mkdirSync(capsDirectory(), { recursive: true });
  writeFileSync(capsFile(sessionID), JSON.stringify(capabilities));
}

function writeRawCapabilities(sessionID: string, contents: string): void {
  mkdirSync(capsDirectory(), { recursive: true });
  writeFileSync(capsFile(sessionID), contents);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "foundry-guard-plugin-")));
  session = join(root, "session");
  outside = join(root, "outside");
  stateRoot = join(root, "state");
  mkdirSync(session);
  mkdirSync(outside);
  store = {};
  guard = createGuard({ workspaceRoot: root, manifest: MANIFEST, stateDirectory: stateRoot });
});

describe("guard plugin", () => {
  it("exposes the readiness id and a marker", () => {
    expect(guard.id).toBe(GUARD_PLUGIN_ID);
    expect(guard.id).toBe("foundry.guard");
    expect(guard.marker).toBe(GUARD_MARKER);
  });

  it("reads the same capability state directory as the control server", () => {
    expect(DEFAULT_CAPABILITY_STATE_DIRECTORY).toBe(CONTROL_STATE_DIRECTORY);
    expect(DEFAULT_CAPABILITY_STATE_DIRECTORY).toBe("/run/foundry/state");
  });

  it("registers all three hooks through the plugin API and disposes them", async () => {
    const context = makeContext(session, store);
    const cleanup = await guard.setup(context);

    expect(typeof store.tool).toBe("function");
    expect(typeof store.permission).toBe("function");
    expect(typeof store.shell).toBe("function");
    expect(typeof cleanup).toBe("function");
    await cleanup?.();
  });

  it("denies unknown, network and mutating tools in execute.before", async () => {
    await guard.setup(makeContext(session, store));

    for (const tool of ["webfetch", "browser", "mcp__github__search", "unknown", "patch", "cd"]) {
      await expect(
        store.tool!({ tool, input: {}, agent: "worker", sessionID: BASELINE_SESSION }),
      ).rejects.toThrow(GuardViolationError);
    }
  });

  it("enforces per-agent allowlists and defaults unknown agents to deny", async () => {
    await guard.setup(makeContext(session, store));

    await expect(
      store.tool!({
        tool: "write",
        input: { path: "x.txt" },
        agent: "readonly",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "edit",
        input: { path: "x.txt" },
        agent: "readonly",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "shell",
        input: { command: "echo hi" },
        agent: "readonly",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({ tool: "read", input: { path: "x.txt" }, sessionID: BASELINE_SESSION }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "read",
        input: { path: "x.txt" },
        agent: "absent",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);

    const readEvent = {
      tool: "read",
      input: { path: "x.txt" },
      agent: "readonly",
      sessionID: BASELINE_SESSION,
    };
    await store.tool!(readEvent);
    expect(readEvent.input).toEqual({ path: join(session, "x.txt") });

    const engineerEvent = {
      tool: "write",
      input: { path: "x.txt" },
      agent: "engineer",
      sessionID: BASELINE_SESSION,
    };
    await store.tool!(engineerEvent);
    expect(engineerEvent.input).toEqual({ path: join(session, "x.txt") });
  });

  it("rewrites permitted file paths to their confined real path", async () => {
    await guard.setup(makeContext(session, store));
    const event = {
      tool: "read",
      input: { path: "inside.txt", offset: 1 },
      agent: "worker",
      sessionID: BASELINE_SESSION,
    };

    await store.tool!(event);

    expect(event.input).toEqual({ path: join(session, "inside.txt"), offset: 1 });
  });

  it("rejects file escapes, missing paths and symlinks", async () => {
    await guard.setup(makeContext(session, store));
    symlinkSync(outside, join(session, "escape"));

    await expect(
      store.tool!({
        tool: "write",
        input: { path: "../outside" },
        agent: "worker",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({ tool: "glob", input: {}, agent: "worker", sessionID: BASELINE_SESSION }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "grep",
        input: { pattern: "x" },
        agent: "worker",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "edit",
        input: { path: "escape/secret.txt" },
        agent: "worker",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
  });

  it("enforces shell commands and workdirs in execute.before", async () => {
    await guard.setup(makeContext(session, store));

    await expect(
      store.tool!({
        tool: "shell",
        input: { command: "curl https://example.com" },
        agent: "worker",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "shell",
        input: { command: "git status", workdir: "/etc" },
        agent: "worker",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);

    const event = {
      tool: "shell",
      input: { command: "git status" },
      agent: "worker",
      sessionID: BASELINE_SESSION,
    };
    await store.tool!(event);
    expect(event.input).toEqual({ command: "git status", workdir: session });
  });

  it("maps ask to allow or deny and never leaves ask", async () => {
    await guard.setup(makeContext(session, store));

    const denied = {
      action: "webfetch",
      effect: "ask",
      resources: [],
      sessionID: BASELINE_SESSION,
    };
    await store.permission!(denied);
    expect(denied.effect).toBe("deny");
    expect(denied).toHaveProperty("message");

    const allowed = {
      action: "read",
      effect: "ask",
      resources: [],
      sessionID: BASELINE_SESSION,
    };
    await store.permission!(allowed);
    expect(allowed.effect).toBe("deny");

    const alreadyDenied = {
      action: "read",
      effect: "deny",
      resources: [],
      sessionID: BASELINE_SESSION,
    };
    await store.permission!(alreadyDenied);
    expect(alreadyDenied.effect).toBe("deny");

    for (const action of ["read", "write", "edit", "glob", "grep", "shell", "browser", "unknown"]) {
      const event = { action, effect: "ask", resources: [], sessionID: BASELINE_SESSION };
      await store.permission!(event);
      expect(event.effect, action).not.toBe("ask");
      expect(["allow", "deny"]).toContain(event.effect);
    }
  });

  it("enforces shell creation workdir, command and environment", async () => {
    await guard.setup(makeContext(session, store));

    await expect(
      store.shell!({ command: "curl https://example.com", cwd: session, env: {} }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.shell!({ command: "git status", cwd: "/etc", env: {} }),
    ).rejects.toThrow(GuardViolationError);

    const event: Record<string, unknown> = {
      command: "git status",
      cwd: join(session, "sub"),
      env: {
        PATH: "/usr/bin",
        GIT_DIR: "/workspace/session/.git",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
        HTTPS_PROXY: "http://proxy",
        OPENAI_API_KEY: "sk",
      },
    };
    await store.shell!(event);

    expect(event.cwd).toBe(join(session, "sub"));
    const env = event.env as Record<string, string>;
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_SYSTEM).toBe("/dev/null");
    expect(env.GIT_CONFIG_KEY_1).toBe("core.hooksPath");
    expect(env.GIT_CONFIG_VALUE_1).toBe("/dev/null");
    expect(env.GIT_CONFIG_KEY_2).toBe("core.fsmonitor");
    expect(env.GIT_CONFIG_VALUE_2).toBe("false");
    expect(env.GIT_CONFIG_KEY_3).toBe("credential.helper");
    expect(env.GIT_CONFIG_VALUE_3).toBe("");
    expect(Object.keys(env).some((key) => key.includes("include"))).toBe(false);
  });
});

describe("guard extra plugin tools", () => {
  const EXTRA = {
    agents: {
      worker: { tools: { allow: ["read", "security_scan"] } },
      readonly: { tools: { allow: ["read"] } },
    },
    extraTools: ["security_scan"],
  };

  it("allows a declared extra tool and its permission action", async () => {
    const local = createGuard({
      workspaceRoot: root,
      manifest: EXTRA,
      stateDirectory: stateRoot,
    });
    await local.setup(makeContext(session, store));

    const tool = {
      tool: "security_scan",
      input: {},
      agent: "worker",
      sessionID: BASELINE_SESSION,
    };
    await expect(store.tool!(tool)).resolves.toBeUndefined();

    const permission = {
      action: "security_scan",
      effect: "allow" as const,
      resources: ["*"],
      agent: "worker",
      sessionID: BASELINE_SESSION,
    };
    await store.permission!(permission);
    expect(permission.effect).toBe("allow");
  });

  it("denies an extra tool the agent does not declare", async () => {
    const local = createGuard({
      workspaceRoot: root,
      manifest: EXTRA,
      stateDirectory: stateRoot,
    });
    await local.setup(makeContext(session, store));

    await expect(
      store.tool!({
        tool: "security_scan",
        input: {},
        agent: "readonly",
        sessionID: BASELINE_SESSION,
      }),
    ).rejects.toThrow(GuardViolationError);
  });
});

describe("guard brokered tools", () => {
  const BROKERED = {
    agents: {
      worker: { tools: { allow: ["read", "lookup"] } },
      readonly: { tools: { allow: ["read"] } },
    },
    brokeredTools: [
      {
        name: "lookup",
        namespace: "docs",
        aliases: ["lookup", "docs.lookup", "docs_lookup"],
      },
      {
        name: "search",
        aliases: ["search"],
      },
    ],
  };

  function brokeredGuard(rootDirectory: string, stateDirectory: string) {
    return createGuard({
      workspaceRoot: rootDirectory,
      manifest: BROKERED,
      stateDirectory,
    });
  }

  it("allows declared brokered tools and their aliases without path rewriting", async () => {
    const local = brokeredGuard(root, stateRoot);
    await local.setup(makeContext(session, store));

    for (const tool of ["lookup", "docs.lookup", "docs_lookup"]) {
      const event = {
        tool,
        input: { query: "foundry" },
        agent: "worker",
        sessionID: BASELINE_SESSION,
      };
      await store.tool!(event);
      expect(event.input, tool).toEqual({ query: "foundry" });
    }
  });

  it("denies brokered tools the agent does not declare", async () => {
    const local = brokeredGuard(root, stateRoot);
    await local.setup(makeContext(session, store));

    for (const tool of ["search", "unknown"]) {
      await expect(
        store.tool!({
          tool,
          input: {},
          agent: "worker",
          sessionID: BASELINE_SESSION,
        }),
      ).rejects.toThrow(GuardViolationError);
    }
  });

  it("intersects brokered aliases with session capabilities", async () => {
    const local = brokeredGuard(root, stateRoot);
    await local.setup(makeContext(session, store));
    writeCapabilities("ses_broker", { tools: ["lookup"] });

    await store.tool!({
      tool: "docs_lookup",
      input: {},
      agent: "worker",
      sessionID: "ses_broker",
    });
    await expect(
      store.tool!({
        tool: "read",
        input: { path: "inside.txt" },
        agent: "worker",
        sessionID: "ses_broker",
      }),
    ).rejects.toThrow(GuardViolationError);
  });

  it("does not deny brokered tool permission actions", async () => {
    const local = brokeredGuard(root, stateRoot);
    await local.setup(makeContext(session, store));

    for (const action of ["lookup", "docs.lookup", "docs"]) {
      const event = {
        action,
        effect: "allow" as const,
        resources: [],
        sessionID: BASELINE_SESSION,
      };
      await store.permission!(event);
      expect(event.effect, action).toBe("allow");
    }
  });
});

describe("guard capabilities", () => {
  it("intersects the manifest allowlist with the session tools", async () => {
    await guard.setup(makeContext(session, store));
    writeCapabilities("ses_read", { tools: ["read"] });

    const read = {
      tool: "read",
      input: { path: "inside.txt" },
      agent: "worker",
      sessionID: "ses_read",
    };
    await store.tool!(read);
    expect(read.input).toEqual({ path: join(session, "inside.txt") });

    await expect(
      store.tool!({
        tool: "write",
        input: { path: "new.txt" },
        agent: "worker",
        sessionID: "ses_read",
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "shell",
        input: { command: "echo hi" },
        agent: "worker",
        sessionID: "ses_read",
      }),
    ).rejects.toThrow(GuardViolationError);

    writeCapabilities("ses_empty", { tools: [] });
    await expect(
      store.tool!({
        tool: "read",
        input: { path: "inside.txt" },
        agent: "worker",
        sessionID: "ses_empty",
      }),
    ).rejects.toThrow(GuardViolationError);

    writeCapabilities("ses_widen", { tools: ["read", "webfetch"] });
    await expect(
      store.tool!({
        tool: "webfetch",
        input: {},
        agent: "worker",
        sessionID: "ses_widen",
      }),
    ).rejects.toThrow(GuardViolationError);

    await store.tool!({
      tool: "write",
      input: { path: "new.txt" },
      agent: "worker",
      sessionID: "ses_baseline",
    });
  });

  it("denies shell when allowShell is false without widening the manifest", async () => {
    await guard.setup(makeContext(session, store));
    writeCapabilities("ses_no_shell", { allowShell: false });

    await expect(
      store.tool!({
        tool: "shell",
        input: { command: "git status" },
        agent: "worker",
        sessionID: "ses_no_shell",
      }),
    ).rejects.toThrow(GuardViolationError);
    await store.tool!({
      tool: "read",
      input: { path: "inside.txt" },
      agent: "worker",
      sessionID: "ses_no_shell",
    });

    writeCapabilities("ses_shell", { allowShell: true });
    const shell = {
      tool: "shell",
      input: { command: "git status" },
      agent: "worker",
      sessionID: "ses_shell",
    };
    await store.tool!(shell);
    expect(shell.input).toEqual({ command: "git status", workdir: session });

    await expect(
      store.tool!({
        tool: "shell",
        input: { command: "git status" },
        agent: "readonly",
        sessionID: "ses_shell",
      }),
    ).rejects.toThrow(GuardViolationError);
  });

  it("confines file tools to capability roots", async () => {
    await guard.setup(makeContext(session, store));
    const sub = join(session, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "file.txt"), "file");
    writeCapabilities("ses_sub", { paths: [sub] });

    const allowed = {
      tool: "read",
      input: { path: "sub/file.txt" },
      agent: "worker",
      sessionID: "ses_sub",
    };
    await store.tool!(allowed);
    expect(allowed.input).toEqual({ path: join(sub, "file.txt") });

    const absolute = {
      tool: "write",
      input: { path: join(sub, "new.txt") },
      agent: "worker",
      sessionID: "ses_sub",
    };
    await store.tool!(absolute);
    expect(absolute.input).toEqual({ path: join(sub, "new.txt") });

    mkdirSync(join(session, "sub-evil"));
    writeFileSync(join(session, "sub-evil/file.txt"), "evil");
    for (const path of [
      "inside.txt",
      "../outside/secret.txt",
      "sub-evil/file.txt",
      join(session, "sub-evil/file.txt"),
      "sub/../inside.txt",
    ]) {
      await expect(
        store.tool!({
          tool: "read",
          input: { path },
          agent: "worker",
          sessionID: "ses_sub",
        }),
        path,
      ).rejects.toThrow(GuardViolationError);
    }

    const shell = {
      tool: "shell",
      input: { command: `cat ${join(session, "inside.txt")}` },
      agent: "worker",
      sessionID: "ses_sub",
    };
    await store.tool!(shell);
    expect(shell.input).toEqual({
      command: `cat ${join(session, "inside.txt")}`,
      workdir: session,
    });
  });

  it("rejects symlinks that leave a capability root", async () => {
    await guard.setup(makeContext(session, store));
    const sub = join(session, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "file.txt"), "file");
    symlinkSync(join(session, "inside.txt"), join(sub, "alias.txt"));
    symlinkSync(outside, join(sub, "escape"));
    writeCapabilities("ses_symlink", { paths: [sub] });

    for (const path of ["sub/alias.txt", "sub/escape/secret.txt"]) {
      await expect(
        store.tool!({
          tool: "read",
          input: { path },
          agent: "worker",
          sessionID: "ses_symlink",
        }),
        path,
      ).rejects.toThrow(GuardViolationError);
    }
  });

  it("denies file tools but not shell for empty paths", async () => {
    await guard.setup(makeContext(session, store));
    writeCapabilities("ses_no_paths", { paths: [] });

    for (const tool of ["read", "write", "edit", "glob", "grep"]) {
      await expect(
        store.tool!({
          tool,
          input: { path: "inside.txt", pattern: "x" },
          agent: "worker",
          sessionID: "ses_no_paths",
        }),
        tool,
      ).rejects.toThrow(GuardViolationError);
    }

    const shell = {
      tool: "shell",
      input: { command: `cat ${join(session, "inside.txt")}` },
      agent: "worker",
      sessionID: "ses_no_paths",
    };
    await store.tool!(shell);
    expect(shell.input).toEqual({
      command: `cat ${join(session, "inside.txt")}`,
      workdir: session,
    });
  });

  it("treats an empty state object as the manifest baseline", async () => {
    await guard.setup(makeContext(session, store));
    writeCapabilities("ses_empty_state", {});

    const read = {
      tool: "read",
      input: { path: "inside.txt" },
      agent: "worker",
      sessionID: "ses_empty_state",
    };
    await store.tool!(read);
    expect(read.input).toEqual({ path: join(session, "inside.txt") });

    const shell = {
      tool: "shell",
      input: { command: "git status" },
      agent: "worker",
      sessionID: "ses_empty_state",
    };
    await store.tool!(shell);
    expect(shell.input).toEqual({ command: "git status", workdir: session });
  });

  it("denies all tools and permission paths for malformed or unknown state", async () => {
    await guard.setup(makeContext(session, store));

    writeRawCapabilities("ses_bad_json", "{ not json");
    writeCapabilities("ses_bad_type", { tools: "read" });
    writeCapabilities("ses_unknown", { network: true });

    for (const sessionID of ["ses_bad_json", "ses_bad_type", "ses_unknown"]) {
      await expect(
        store.tool!({
          tool: "read",
          input: { path: "inside.txt" },
          agent: "worker",
          sessionID,
        }),
        sessionID,
      ).rejects.toThrow(GuardViolationError);
      await expect(
        store.tool!({
          tool: "shell",
          input: { command: "git status" },
          agent: "worker",
          sessionID,
        }),
        sessionID,
      ).rejects.toThrow(GuardViolationError);

      const permission = {
        action: "read",
        effect: "allow" as const,
        resources: [join(session, "inside.txt")],
        sessionID,
      };
      await store.permission!(permission);
      expect(permission.effect, sessionID).toBe("deny");
      expect(permission, sessionID).toHaveProperty("message");
    }
  });

  it("reads a missing state file fresh and evicts on delete", async () => {
    await guard.setup(makeContext(session, store));
    const sessionID = "ses_cache";
    const event = () => ({
      tool: "read",
      input: { path: "inside.txt" },
      agent: "worker",
      sessionID,
    });

    await store.tool!(event());
    writeCapabilities(sessionID, { tools: ["read"] });
    await store.tool!(event());

    writeCapabilities(sessionID, { tools: [] });
    await expect(store.tool!(event())).rejects.toThrow(GuardViolationError);

    unlinkSync(capsFile(sessionID));
    await store.tool!(event());
  });

  it("re-reads state after malformed JSON is corrected", async () => {
    await guard.setup(makeContext(session, store));
    const sessionID = "ses_corrected";
    const event = () => ({
      tool: "read",
      input: { path: "inside.txt" },
      agent: "worker",
      sessionID,
    });

    writeRawCapabilities(sessionID, "{ not json");
    await expect(store.tool!(event())).rejects.toThrow(GuardViolationError);

    writeCapabilities(sessionID, { tools: ["read"] });
    await store.tool!(event());
  });

  it("keeps capability state isolated between sessions", async () => {
    await guard.setup(makeContext(session, store));
    writeCapabilities("ses_a", { tools: [] });
    writeCapabilities("ses_b", { allowShell: false });
    writeCapabilities("ses_c", { tools: ["shell"] });

    await expect(
      store.tool!({
        tool: "read",
        input: { path: "inside.txt" },
        agent: "worker",
        sessionID: "ses_a",
      }),
    ).rejects.toThrow(GuardViolationError);

    await store.tool!({
      tool: "read",
      input: { path: "inside.txt" },
      agent: "worker",
      sessionID: "ses_b",
    });
    await expect(
      store.tool!({
        tool: "shell",
        input: { command: "git status" },
        agent: "worker",
        sessionID: "ses_b",
      }),
    ).rejects.toThrow(GuardViolationError);

    await store.tool!({
      tool: "shell",
      input: { command: "git status" },
      agent: "worker",
      sessionID: "ses_c",
    });
    await expect(
      store.tool!({
        tool: "read",
        input: { path: "inside.txt" },
        agent: "worker",
        sessionID: "ses_c",
      }),
    ).rejects.toThrow(GuardViolationError);
  });

  it("denies missing, empty and invalid session ids", async () => {
    await guard.setup(makeContext(session, store));

    for (const sessionID of [undefined, "", "../escape"]) {
      await expect(
        store.tool!({
          tool: "read",
          input: { path: "inside.txt" },
          agent: "worker",
          ...(sessionID === undefined ? {} : { sessionID }),
        }),
        String(sessionID),
      ).rejects.toThrow(GuardViolationError);

      const permission = {
        action: "read",
        effect: "allow" as const,
        resources: [join(session, "inside.txt")],
        ...(sessionID === undefined ? {} : { sessionID }),
      };
      await store.permission!(permission);
      expect(permission.effect, String(sessionID)).toBe("deny");
      expect(permission, String(sessionID)).toHaveProperty("message");
    }
  });

  it("rejects glob patterns that escape their search root", async () => {
    await guard.setup(makeContext(session, store));

    for (const pattern of [
      undefined,
      "",
      "/etc/**",
      "../outside/**",
      "sub/../inside.txt",
      "..\\outside\\file.txt",
    ]) {
      await expect(
        store.tool!({
          tool: "glob",
          input: { pattern, path: "." },
          agent: "worker",
          sessionID: "ses_pattern",
        }),
        String(pattern),
      ).rejects.toThrow(GuardViolationError);
    }

    for (const pattern of ["**/*.ts", "src/**/*.tsx"]) {
      await store.tool!({
        tool: "glob",
        input: { pattern, path: "." },
        agent: "worker",
        sessionID: "ses_pattern",
      });
    }
  });

  it("allows path-like grep regexes while confining the grep search path", async () => {
    await guard.setup(makeContext(session, store));
    const sub = join(session, "sub");
    mkdirSync(sub);
    writeCapabilities("ses_grep", { paths: [sub] });

    for (const pattern of [
      "/etc/passwd",
      "../outside/.*",
      "sub/../inside.txt",
      "..\\outside\\file.txt",
      "C:\\Windows\\file",
      "TODO",
    ]) {
      await store.tool!({
        tool: "grep",
        input: { pattern, path: "sub" },
        agent: "worker",
        sessionID: "ses_grep",
      });
    }

    await expect(
      store.tool!({
        tool: "grep",
        input: { pattern: "TODO", path: "." },
        agent: "worker",
        sessionID: "ses_grep",
      }),
    ).rejects.toThrow(GuardViolationError);
    await expect(
      store.tool!({
        tool: "grep",
        input: { pattern: "", path: "sub" },
        agent: "worker",
        sessionID: "ses_grep",
      }),
    ).rejects.toThrow(GuardViolationError);
  });

  it("narrows permission file resources to capability roots", async () => {
    await guard.setup(makeContext(session, store));
    const sub = join(session, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "file.txt"), "file");
    writeCapabilities("ses_perm", { paths: [sub] });

    const inside = {
      action: "read",
      effect: "allow" as const,
      resources: [join(sub, "file.txt")],
      sessionID: "ses_perm",
    };
    await store.permission!(inside);
    expect(inside.effect).toBe("allow");

    const outsideRoot = {
      action: "write",
      effect: "allow" as const,
      resources: [join(session, "inside.txt")],
      sessionID: "ses_perm",
    };
    await store.permission!(outsideRoot);
    expect(outsideRoot.effect).toBe("deny");
    expect(outsideRoot).toHaveProperty("message");

    for (const resource of ["*", "https://example.com/file", join(session, "*.txt")]) {
      const notPathShaped = {
        action: "read",
        effect: "allow" as const,
        resources: [resource],
        sessionID: "ses_perm",
      };
      await store.permission!(notPathShaped);
      expect(notPathShaped.effect, resource).toBe("allow");
    }

    for (const [action, resource] of [
      ["glob", "README.md"],
      ["grep", "TODO"],
      ["glob", join(session, "README.md")],
    ] as const) {
      const search = {
        action,
        effect: "allow" as const,
        resources: [resource],
        sessionID: "ses_perm",
      };
      await store.permission!(search);
      expect(search.effect, `${action}:${resource}`).toBe("allow");
    }

    const shell = {
      action: "shell",
      effect: "allow" as const,
      resources: [join(session, "inside.txt")],
      sessionID: "ses_perm",
    };
    await store.permission!(shell);
    expect(shell.effect).toBe("allow");

    const notNarrowedByTools = {
      action: "write",
      effect: "allow" as const,
      resources: [join(sub, "file.txt")],
      sessionID: "ses_perm_tools",
    };
    writeCapabilities("ses_perm_tools", { tools: ["read"] });
    await store.permission!(notNarrowedByTools);
    expect(notNarrowedByTools.effect).toBe("allow");
  });

  it("denies malformed permission resources when path caps apply", async () => {
    await guard.setup(makeContext(session, store));
    writeCapabilities("ses_perm_bad", { paths: [session] });

    for (const resources of [[42], [null], [""], ["bad\0path"]]) {
      const event = {
        action: "read",
        effect: "allow" as const,
        resources: resources as unknown as string[],
        sessionID: "ses_perm_bad",
      };
      await store.permission!(event);
      expect(event.effect, JSON.stringify(resources)).toBe("deny");
      expect(event, JSON.stringify(resources)).toHaveProperty("message");
    }

    const missing = {
      action: "read",
      effect: "allow" as const,
      resources: undefined as unknown as string[],
      sessionID: "ses_perm_bad",
    };
    await store.permission!(missing);
    expect(missing.effect).toBe("deny");
    expect(missing).toHaveProperty("message");
  });

  it("denies permission file paths for empty paths", async () => {
    await guard.setup(makeContext(session, store));
    writeCapabilities("ses_perm_empty", { paths: [] });

    const event = {
      action: "read",
      effect: "allow" as const,
      resources: [join(session, "inside.txt")],
      sessionID: "ses_perm_empty",
    };
    await store.permission!(event);
    expect(event.effect).toBe("deny");
    expect(event).toHaveProperty("message");
  });
});

describe("built plugin package", () => {
  let built: string;
  let previousManifest: string | undefined;

  beforeAll(() => {
    built = mkdtempSync(join(tmpdir(), "foundry-guard-build-"));
    execFileSync(
      process.execPath,
      [
        join(repoRoot, "node_modules/typescript/bin/tsc"),
        "-p",
        join(repoRoot, "isolated/tsconfig.json"),
        "--outDir",
        built,
      ],
      { cwd: repoRoot, stdio: "pipe" },
    );
    mkdirSync(join(built, "plugins/guard"), { recursive: true });
    copyFileSync(
      join(repoRoot, "isolated/src/guard/package.json"),
      join(built, "guard/package.json"),
    );
    copyFileSync(
      join(repoRoot, "isolated/src/plugins/guard/package.json"),
      join(built, "plugins/guard/package.json"),
    );
    copyFileSync(
      join(repoRoot, "isolated/src/plugins/guard/index.js"),
      join(built, "plugins/guard/index.js"),
    );
    const manifestPath = join(built, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(MANIFEST));
    previousManifest = process.env.FOUNDRY_MANIFEST;
    process.env.FOUNDRY_MANIFEST = manifestPath;
  });

  afterAll(() => {
    if (previousManifest === undefined) delete process.env.FOUNDRY_MANIFEST;
    else process.env.FOUNDRY_MANIFEST = previousManifest;
    rmSync(built, { recursive: true, force: true });
  });

  it("loads its package entry and installs the same guard", async () => {
    const entry = (await import(pathToFileURL(join(built, "plugins/guard/index.js")).href)) as {
      default: { id: string; marker: string; setup: (context: GuardHookContext) => Promise<unknown> };
    };
    const plugin = entry.default;

    expect(plugin.id).toBe(GUARD_PLUGIN_ID);
    expect(plugin.marker).toBe(GUARD_MARKER);
    expect(typeof plugin.setup).toBe("function");

    const builtStore: HookStore = {};
    const builtRoot = realpathSync(mkdtempSync(join(tmpdir(), "foundry-guard-built-")));
    const builtSession = join(builtRoot, "session");
    mkdirSync(builtSession);
    writeFileSync(join(builtSession, "file.txt"), "x");
    try {
      const context = makeContext(builtSession, builtStore);
      await plugin.setup(context);
      expect(typeof builtStore.tool).toBe("function");
      expect(typeof builtStore.permission).toBe("function");
      expect(typeof builtStore.shell).toBe("function");
    } finally {
      rmSync(builtRoot, { recursive: true, force: true });
    }
  });
});

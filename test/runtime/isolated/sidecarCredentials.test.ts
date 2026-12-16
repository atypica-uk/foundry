import { describe, expect, it } from "vitest";
import type { CredentialSource } from "../../../src/plugins/contract";
import { FoundryError } from "../../../src/runtime/errors";
import {
  SidecarCredentialStore,
  type SidecarCredentialStoreOptions,
} from "../../../src/runtime/isolated/sidecarCredentials";

function scheduler(): {
  options: SidecarCredentialStoreOptions;
  timers: Array<{ callback: () => void; delayMs: number; cleared: boolean }>;
  now: { value: number };
  runNext(): void;
  flush(): Promise<void>;
} {
  const timers: Array<{ callback: () => void; delayMs: number; cleared: boolean }> = [];
  const now = { value: 1_000 };
  return {
    now,
    timers,
    options: {
      now: () => now.value,
      minDelayMs: 10,
      timeoutMs: 100,
      setTimer(callback, milliseconds) {
        const timer = { callback, delayMs: milliseconds, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer(handle) {
        (handle as { cleared: boolean }).cleared = true;
      },
    },
    runNext() {
      const timer = timers.find((entry) => !entry.cleared);
      if (timer === undefined) throw new Error("no timer");
      timer.cleared = true;
      timer.callback();
    },
    async flush() {
      for (let index = 0; index < 8; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
  };
}

describe("SidecarCredentialStore", () => {
  it("resolves static and sourced credentials in memory and isolates reads per tool", async () => {
    const store = new SidecarCredentialStore({
      lookup: {
        API_KEY: "static-secret",
        REFRESH: { getToken: async () => ({ token: "fresh-token", expiresAt: new Date(Date.now() + 60_000) }) },
      },
      other: { OTHER_KEY: "other-secret" },
      none: {},
    });
    await store.resolveInitial();

    const lookup = store.valuesForTool("lookup");
    expect(lookup).toEqual({ API_KEY: "static-secret", REFRESH: "fresh-token" });
    expect(Object.isFrozen(lookup)).toBe(true);
    expect(store.valuesForTool("other")).toEqual({ OTHER_KEY: "other-secret" });
    expect(store.valuesForTool("none")).toEqual({});
    expect(Object.isFrozen(store.valuesForTool("none"))).toBe(true);
    expect(store.valuesForTool("missing")).toEqual({});
    store.close();
    expect(() => store.valuesForTool("lookup")).toThrow(/unavailable/);
    expect(() => store.valuesForTool("none")).toThrow(/unavailable/);
    expect(() => store.valuesForTool("missing")).toThrow(/unavailable/);
  });

  it("does not expose static or sourced credentials before or after failed initial resolution", async () => {
    const store = new SidecarCredentialStore({
      lookup: {
        STATIC: "static-secret",
        FAILED: {
          getToken: async () => {
            throw new Error("source failure");
          },
        },
      },
      other: { OTHER_KEY: "other-secret" },
    });
    expect(() => store.valuesForTool("lookup")).toThrow(/unavailable/);
    expect(() => store.valuesForTool("other")).toThrow(/unavailable/);
    expect(() => store.valuesForTool("missing")).toThrow(/unavailable/);
    await expect(store.resolveInitial()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
    });
    expect(() => store.valuesForTool("lookup")).toThrow(/unavailable/);
    expect(() => store.valuesForTool("other")).toThrow(/unavailable/);
    store.close();
  });

  it("fails initial resolution as RUNTIME_BOOT_FAILED naming tool and key without credential values", async () => {
    for (const source of [
      { getToken: async () => ({ token: "" }) },
      { getToken: async () => ({ token: "x".repeat(4097) }) },
      { getToken: async () => { throw new Error("source leaked secret-value"); } },
    ] as CredentialSource[]) {
      const store = new SidecarCredentialStore({ lookup: { BAD: source } });
      try {
        await store.resolveInitial();
      } catch (error) {
        expect(error).toBeInstanceOf(FoundryError);
        const foundry = error as FoundryError;
        expect(foundry.code).toBe("RUNTIME_BOOT_FAILED");
        expect(foundry.message).toContain('"BAD"');
        expect(foundry.message).toContain('"lookup"');
        expect(foundry.message).not.toContain("secret-value");
        expect(foundry.message).not.toContain("xxxxxxxx");
        expect(foundry.cause).toBeUndefined();
      }
      store.close();
    }

    const oversizedStatic = new SidecarCredentialStore({ lookup: { BAD: "x".repeat(4097) } });
    await expect(oversizedStatic.resolveInitial()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
    });
    const emptyStatic = new SidecarCredentialStore({ lookup: { BAD: "   " } });
    await expect(emptyStatic.resolveInitial()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
    });
  });

  it("refreshes at half-life without disk writes and removes failed credentials", async () => {
    const clock = scheduler();
    let call = 0;
    let mode: "ok" | "fail" = "ok";
    const store = new SidecarCredentialStore(
      {
        lookup: {
          REFRESH: {
            getToken: async () => {
              call += 1;
              if (mode === "fail") throw new Error("refresh leaked secret-value");
              if (call === 1) return { token: "token-one", expiresAt: new Date(clock.now.value + 2_000) };
              return { token: "token-two", expiresAt: new Date(clock.now.value + 4_000) };
            },
          },
          STATIC: { getToken: async () => ({ token: "static" }) },
        },
        other: { KEY: "keep" },
      },
      clock.options,
    );
    await store.resolveInitial();
    expect(store.valuesForTool("lookup")).toEqual({ REFRESH: "token-one", STATIC: "static" });
    const timer = clock.timers.find((entry) => !entry.cleared);
    expect(timer?.delayMs).toBe(1_000);

    clock.runNext();
    await clock.flush();
    expect(store.valuesForTool("lookup")).toEqual({ REFRESH: "token-two", STATIC: "static" });
    expect(clock.timers.filter((entry) => !entry.cleared).at(-1)?.delayMs).toBe(2_000);

    mode = "fail";
    clock.runNext();
    await clock.flush();
    expect(() => store.valuesForTool("lookup")).toThrow(/credential "REFRESH".*unavailable/i);
    expect(store.valuesForTool("other")).toEqual({ KEY: "keep" });

    store.close();
    expect(clock.timers.every((entry) => entry.cleared)).toBe(true);
  });

  it("enforces the per-tool total credential bound at initial resolution", async () => {
    const values = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`KEY_${index}`, "x".repeat(4096)]),
      );
    const exact = new SidecarCredentialStore({ lookup: values(16) });
    await expect(exact.resolveInitial()).resolves.toBeUndefined();
    expect(exact.valuesForTool("lookup").KEY_0).toHaveLength(4096);
    exact.close();

    const oversized = new SidecarCredentialStore({ lookup: values(17) });
    await expect(oversized.resolveInitial()).rejects.toMatchObject({
      code: "RUNTIME_BOOT_FAILED",
      message: expect.stringContaining('"credentials"'),
    });
    oversized.close();
  });

  it("resolves once across concurrent initial requests", async () => {
    let calls = 0;
    const store = new SidecarCredentialStore({
      lookup: {
        TOKEN: {
          getToken: async () => {
            calls += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            return { token: "shared-token" };
          },
        },
      },
    });
    await Promise.all([store.resolveInitial(), store.resolveInitial()]);
    expect(calls).toBe(1);
    expect(store.valuesForTool("lookup")).toEqual({ TOKEN: "shared-token" });
    store.close();
  });

  it("aborts a pending initial resolution when closed without committing values", async () => {
    let release!: (credential: { token: string; expiresAt: Date }) => void;
    const gate = new Promise<{ token: string; expiresAt: Date }>((resolve) => {
      release = resolve;
    });
    let sourceSignal: AbortSignal | undefined;
    let signalReady!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>((resolve) => {
      signalReady = resolve;
    });
    const store = new SidecarCredentialStore({
      lookup: {
        TOKEN: {
          getToken: async (context) => {
            sourceSignal = context.signal;
            signalReady(context.signal);
            return gate;
          },
        },
      },
    });
    const pending = store.resolveInitial();
    const captured = await ready;
    store.close();
    expect(captured.aborted).toBe(true);
    expect(sourceSignal?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "RUNTIME_BOOT_FAILED" });
    release({ token: "late-secret", expiresAt: new Date(Date.now() + 60_000) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(() => store.valuesForTool("lookup")).toThrow(/unavailable/);
  });

  it("aborts a pending refresh and clears credentials on close", async () => {
    const clock = scheduler();
    let calls = 0;
    let release!: (credential: { token: string; expiresAt: Date }) => void;
    let refreshSignal: AbortSignal | undefined;
    const store = new SidecarCredentialStore(
      {
        lookup: {
          TOKEN: {
            getToken: async (context) => {
              calls += 1;
              if (calls > 1) {
                refreshSignal = context.signal;
                return new Promise<{ token: string; expiresAt: Date }>((resolve) => {
                  release = resolve;
                });
              }
              return {
                token: "initial-token",
                expiresAt: new Date(clock.now.value + 1_000),
              };
            },
          },
        },
      },
      clock.options,
    );
    await store.resolveInitial();
    clock.runNext();
    for (let index = 0; index < 8 && refreshSignal === undefined; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(refreshSignal).toBeDefined();
    store.close();
    expect(refreshSignal?.aborted).toBe(true);
    release({ token: "late-refresh", expiresAt: new Date(clock.now.value + 5_000) });
    await clock.flush();
    expect(() => store.valuesForTool("lookup")).toThrow(/unavailable/);
    expect(clock.timers.filter((entry) => !entry.cleared)).toEqual([]);
  });

  it("removes a refreshed value that pushes a tool over the total bound", async () => {
    const clock = scheduler();
    let calls = 0;
    const credentials: Record<string, string | CredentialSource> = {};
    for (let index = 0; index < 15; index += 1) {
      credentials[`BIG_${index}`] = "x".repeat(4096);
    }
    credentials.TINY = "x";
    credentials.REFRESH = {
      getToken: async () => {
        calls += 1;
        if (calls === 1) {
          return { token: "y", expiresAt: new Date(clock.now.value + 1_000) };
        }
        return { token: "z".repeat(4096), expiresAt: new Date(clock.now.value + 5_000) };
      },
    };
    const store = new SidecarCredentialStore({ lookup: credentials }, clock.options);
    await store.resolveInitial();
    expect(store.valuesForTool("lookup").REFRESH).toBe("y");

    clock.runNext();
    await clock.flush();
    expect(() => store.valuesForTool("lookup")).toThrow(/credential "REFRESH".*unavailable/i);
    expect(clock.timers.filter((entry) => !entry.cleared)).toEqual([]);
    store.close();
  });

  it("drops refreshed values that exceed the per-value bound", async () => {
    const clock = scheduler();
    let count = 0;
    const store = new SidecarCredentialStore(
      {
        lookup: {
          TOKEN: {
            getToken: async () => {
              count += 1;
              return count === 1
                ? { token: "small", expiresAt: new Date(clock.now.value + 100) }
                : { token: "x".repeat(4097), expiresAt: new Date(clock.now.value + 100) };
            },
          },
        },
      },
      clock.options,
    );
    await store.resolveInitial();
    clock.runNext();
    await clock.flush();
    expect(() => store.valuesForTool("lookup")).toThrow(/unavailable/);
    store.close();
  });
});

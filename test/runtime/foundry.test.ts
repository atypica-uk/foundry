import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createFoundry } from "../../src/runtime/foundry";
import { defineAgent } from "../../src/descriptors/agent";
import { definePlugin } from "../../src/plugins/definePlugin";
import type { SinkEvent } from "../../src/plugins/contract";
import type { FoundryConfig } from "../../src/config/config";
import type { FoundryEvent } from "../../src/runtime/events";
import { FoundryError } from "../../src/runtime/errors";
import type { SessionUsage, SessionUsageEntry } from "../../src/runtime/usage";

const policy = {
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    powerful: { providerID: "openrouter", modelID: "big" },
  },
  defaultTier: "balanced" as const,
};

const agents = [defineAgent({ id: "architect", description: "d", system: "s" })];

const defaultModels = [
  { providerID: "ollama", modelID: "llama3.2" },
  { providerID: "anthropic", modelID: "claude-sonnet-4" },
  { providerID: "openrouter", modelID: "big" },
];

interface FakeStep {
  event: Record<string, unknown>;
  afterMs?: number;
}

interface FakeBehavior {
  script?: FakeStep[];
  waitAfter?: number | "end" | "never";
  neverEnd?: boolean;
  switchAgentError?: unknown;
  switchModelError?: unknown;
  promptError?: unknown;
  removeError?: unknown;
  onPrompt?: () => void | Promise<void>;
  onSwitchModel?: () => void;
  onRemove?: () => void | Promise<void>;
}

interface FakeHostOptions {
  sessionID?: string;
  raw?: Array<Record<string, unknown>>;
  script?: FakeStep[];
  waitAfter?: number | "end" | "never";
  neverEnd?: boolean;
  calls?: string[];
  models?: Array<{ providerID: string; modelID: string }> | Error;
  createIDs?: string[];
  behaviors?: Record<string, FakeBehavior>;
  usage?: (input: { sessionID: string }) => SessionUsage | undefined;
  children?: (input: { parentID: string }) => SessionUsageEntry[] | Promise<SessionUsageEntry[]>;
  onCreate?: () => void | Promise<void>;
  interrupt?: (input: { sessionID: string }) => void | Promise<void>;
}

function fakeHost(override: FakeHostOptions = {}) {
  const sessionID = override.sessionID ?? "ses_1";
  const calls = override.calls ?? [];
  const script: FakeStep[] =
    override.script ??
    (
      override.raw ?? [
        { type: "session.text.delta", data: { sessionID, delta: "hi" } },
        { type: "session.text.delta", data: { sessionID, delta: " there" } },
      ]
    ).map((event) => ({ event }));
  const waitMode = override.waitAfter ?? "end";
  const modelList = override.models ?? defaultModels;
  const created: string[] = [];
  const removed: string[] = [];
  const modelInputs: Array<{ location: { directory: string }; signal?: AbortSignal }> = [];
  const switchModelInputs: Array<{
    sessionID: string;
    model: { providerID: string; id: string };
  }> = [];
  let currentSession = sessionID;
  let streamEnded: Promise<void> = Promise.resolve();

  const behaviorOf = (id: string): FakeBehavior => override.behaviors?.[id] ?? {};
  const scriptOf = (id: string): FakeStep[] => behaviorOf(id).script ?? script;
  const waitModeOf = (id: string) => behaviorOf(id).waitAfter ?? waitMode;
  const neverEndOf = (id: string) =>
    behaviorOf(id).neverEnd ?? override.neverEnd ?? false;

  const host = {
    sessions: {
      create: async () => {
        calls.push("create");
        await override.onCreate?.();
        const id = override.createIDs?.[created.length] ?? sessionID;
        created.push(id);
        return { id };
      },
      prompt: async () => {
        calls.push("prompt");
        const behavior = behaviorOf(currentSession);
        if (behavior.promptError !== undefined) throw behavior.promptError;
        await behavior.onPrompt?.();
      },
      switchAgent: async (input: { sessionID: string }) => {
        calls.push("switchAgent");
        currentSession = input.sessionID;
        const behavior = behaviorOf(currentSession);
        if (behavior.switchAgentError !== undefined) throw behavior.switchAgentError;
      },
      switchModel: async (input: {
        sessionID: string;
        model: { providerID: string; id: string };
      }) => {
        calls.push("switchModel");
        switchModelInputs.push(input);
        currentSession = input.sessionID;
        const behavior = behaviorOf(currentSession);
        if (behavior.switchModelError !== undefined) throw behavior.switchModelError;
        behavior.onSwitchModel?.();
      },
      wait: async () => {
        calls.push("wait");
        const mode = waitModeOf(currentSession);
        if (mode === "end") return streamEnded;
        if (mode === "never") return new Promise<never>(() => {});
        await new Promise<void>((resolve) => setTimeout(resolve, mode));
      },
      remove: async (input: { sessionID: string }) => {
        calls.push("remove");
        removed.push(input.sessionID);
        const behavior = behaviorOf(input.sessionID);
        if (behavior.removeError !== undefined) throw behavior.removeError;
        await behavior.onRemove?.();
      },
      ...(override.usage
        ? {
            get: async (input: { sessionID: string }) => {
              calls.push("get");
              return override.usage!(input);
            },
          }
        : {}),
      ...(override.children
        ? {
            list: async (input: { parentID: string }) => {
              calls.push("list");
              return await override.children!(input);
            },
          }
        : {}),
      ...(override.interrupt
        ? {
            interrupt: async (input: { sessionID: string }) => {
              calls.push("interrupt");
              await override.interrupt!(input);
            },
          }
        : {}),
    },
    models: {
      list: async (input: { location: { directory: string }; signal?: AbortSignal }) => {
        calls.push("models");
        modelInputs.push(input);
        if (modelList instanceof Error) throw modelList;
        return modelList;
      },
    },
    events: {
      subscribe: () => {
        calls.push("subscribe");
        const id = currentSession;
        const steps = scriptOf(id);
        const neverEnd = neverEndOf(id);
        let resolveStreamEnded: () => void = () => {};
        streamEnded = new Promise<void>((resolve) => {
          resolveStreamEnded = resolve;
        });
        return {
          async *[Symbol.asyncIterator]() {
            for (const step of steps) {
              if (step.afterMs !== undefined) {
                await new Promise<void>((resolve) => setTimeout(resolve, step.afterMs));
              }
              yield step.event;
            }
            resolveStreamEnded();
            if (neverEnd) {
              await new Promise<void>(() => {});
            }
          },
        };
      },
    },
    async close() {},
  };

  return { host, calls, created, removed, modelInputs, switchModelInputs };
}

async function makeFoundry(
  host: unknown,
  config: Partial<FoundryConfig> = {},
  internals: Record<string, unknown> = {},
) {
  return createFoundry(
    { modelPolicy: policy, agents, ...config },
    { __host: host, ...internals } as never,
  );
}

async function collect(iterable: AsyncIterable<FoundryEvent>): Promise<FoundryEvent[]> {
  const events: FoundryEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function executionEvent(type: string, data: Record<string, unknown>): Record<string, unknown> {
  return { type: `session.execution.${type}`, data: { sessionID: "ses_1", ...data } };
}

function startedEvent(): Record<string, unknown> {
  return executionEvent("started", {});
}

function succeededEvent(): Record<string, unknown> {
  return executionEvent("succeeded", {});
}

function interruptedEvent(reason: string): Record<string, unknown> {
  return executionEvent("interrupted", { reason });
}

function failedEvent(): Record<string, unknown> {
  return executionEvent("failed", {
    error: { type: "provider.no-route", message: "Model unavailable: nope/nope-404" },
  });
}

const transientError = { type: "provider.timeout", message: "fetch failed" };
const unavailableError = {
  type: "provider.no-route",
  message: "Model unavailable: nope/nope-404",
};

function deltaEvent(sessionID: string, text: string): Record<string, unknown> {
  return { type: "session.text.delta", data: { sessionID, delta: text } };
}

function toolEvent(sessionID: string, name = "read"): Record<string, unknown> {
  return { type: "session.tool.input.started", data: { sessionID, id: "t1", name } };
}

function failureEvent(
  sessionID: string,
  error: Record<string, unknown>,
): Record<string, unknown> {
  return { type: "session.execution.failed", data: { sessionID, error } };
}

function retryEvents(events: FoundryEvent[]) {
  return events.filter(
    (event): event is Extract<FoundryEvent, { type: "run.retrying" }> =>
      event.type === "run.retrying",
  );
}

function fallbackEvents(events: FoundryEvent[]) {
  return events.filter(
    (event): event is Extract<FoundryEvent, { type: "run.fallback" }> =>
      event.type === "run.fallback",
  );
}

function failedTerminal(events: FoundryEvent[]) {
  const terminal = events.at(-1);
  if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
  return terminal.error;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createFoundry (embedded via injected host)", () => {
  it("builds an agent catalog keyed by id", async () => {
    const { host } = fakeHost();
    const foundry = await makeFoundry(host);
    expect([...foundry.agents.keys()]).toEqual(["architect"]);
  });

  it("streams text deltas then a completed result", async () => {
    const { host } = fakeHost();
    const foundry = await makeFoundry(host);

    const events: FoundryEvent[] = [];
    for await (const event of foundry.stream("architect", { prompt: "design" })) {
      events.push(event);
    }

    expect(events[0].type).toBe("run.started");
    expect(events.filter((e) => e.type === "text.delta")).toHaveLength(2);
    const last = events.at(-1);
    expect(last?.type).toBe("run.completed");
  });

  it("run() resolves to the final result with joined output", async () => {
    const { host } = fakeHost();
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", { prompt: "design" });
    expect(result.status).toBe("completed");
    expect(result.output).toBe("hi there");
    expect(result.sessionID).toBe("ses_1");
  });

  it("uses a per-run model override", async () => {
    const { host, switchModelInputs } = fakeHost();
    const foundry = await makeFoundry(host);

    await foundry.run("architect", {
      prompt: "design",
      model: { providerID: "openrouter", modelID: "big" },
    });

    expect(switchModelInputs.at(-1)?.model).toEqual({
      providerID: "openrouter",
      id: "big",
    });
  });

  it("passes a selected model variant to the host", async () => {
    const { host, switchModelInputs } = fakeHost();
    const foundry = await makeFoundry(host);

    await foundry.run("architect", {
      prompt: "design",
      model: { providerID: "openrouter", modelID: "big", variant: "fast" },
    });

    expect(switchModelInputs.at(-1)?.model).toEqual({
      providerID: "openrouter",
      id: "big",
      variant: "fast",
    });
  });

  it("resolves a tier model override through the policy", async () => {
    const { host, switchModelInputs } = fakeHost();
    const foundry = await makeFoundry(host);

    await foundry.run("architect", { prompt: "design", model: { tier: "powerful" } });

    expect(switchModelInputs.at(-1)?.model).toEqual({
      providerID: "openrouter",
      id: "big",
    });
  });

  it("fails INVALID_DESCRIPTOR for an invalid per-run model override", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "design", model: { tier: "nope" } as never }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    const terminal = events[0];
    if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
    expect(terminal.error.code).toBe("INVALID_DESCRIPTOR");
    expect(terminal.error.message).toContain("Invalid model override");
    expect(calls).not.toContain("create");
  });

  it("fails INVALID_DESCRIPTOR for an unknown model set override", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host, {
      modelSets: { find: [{ providerID: "openai", modelID: "gpt-4o" }] },
    });

    const events = await collect(
      foundry.stream("architect", { prompt: "design", model: { set: "missing" } }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    const terminal = events[0];
    if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
    expect(terminal.error.code).toBe("INVALID_DESCRIPTOR");
    expect(terminal.error.message).toContain('Unknown model set "missing"');
    expect(calls).not.toContain("create");
  });

  it("throws UNKNOWN_AGENT for an unknown id", async () => {
    const { host } = fakeHost();
    const foundry = await makeFoundry(host);
    await expect(foundry.run("nope", { prompt: "x" })).rejects.toThrowError(/nope/);
  });

  it("ignores events from other sessions", async () => {
    const { host } = fakeHost({
      sessionID: "ses_1",
      raw: [
        { type: "session.text.delta", data: { sessionID: "other", delta: "nope" } },
        { type: "session.text.delta", data: { sessionID: "ses_1", delta: "yes" } },
      ],
    });
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", { prompt: "x" });
    expect(result.output).toBe("yes");
  });

  it("completes when session.wait resolves even if the event stream never ends", async () => {
    let yielded = 0;
    const host = {
      sessions: {
        create: async () => ({ id: "ses_1" }),
        prompt: async () => {},
        switchAgent: async () => {},
        switchModel: async () => {},
        wait: async () => {
          while (yielded < 3) await new Promise((resolve) => setTimeout(resolve, 1));
        },
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            for (;;) {
              yielded += 1;
              yield { type: "session.text.delta", data: { sessionID: "ses_1", delta: "x" } };
              await new Promise((resolve) => setImmediate(resolve));
            }
          },
        }),
      },
      async close() {},
    };
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", { prompt: "loop" });
    expect(result.status).toBe("completed");
    expect(yielded).toBeGreaterThanOrEqual(3);
  });

  it("reports aborted status when the signal aborts mid-run", async () => {
    const controller = new AbortController();
    const host = {
      sessions: {
        create: async () => ({ id: "ses_1" }),
        prompt: async () => {
          controller.abort();
        },
        switchAgent: async () => {},
        switchModel: async () => {},
        wait: () => new Promise<never>(() => {}),
      },
      events: {
        subscribe: (input?: { signal?: AbortSignal }) => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "session.text.delta", data: { sessionID: "ses_1", delta: "partial" } };
            if (input?.signal?.aborted) return;
          },
        }),
      },
      async close() {},
    };
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", { prompt: "x", signal: controller.signal });
    expect(result.status).toBe("aborted");
  });

  it("forwards input files to the prompt", async () => {
    let seenFiles: unknown;
    const host = {
      sessions: {
        create: async () => ({ id: "ses_1" }),
        prompt: async (input: { files?: unknown }) => {
          seenFiles = input.files;
        },
        switchAgent: async () => {},
        switchModel: async () => {},
        wait: async () => {},
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "session.text.delta", data: { sessionID: "ses_1", delta: "ok" } };
          },
        }),
      },
      async close() {},
    };
    const foundry = await makeFoundry(host);

    await foundry.run("architect", { prompt: "x", files: [{ uri: "file:///a.md" }] });
    expect(seenFiles).toEqual([{ uri: "file:///a.md" }]);
  });

  describe("execution events", () => {
    it("fails with a classified error from an execution.failed event", async () => {
      const { host } = fakeHost({ script: [{ event: failedEvent() }] });
      const foundry = await makeFoundry(host);

      const events = await collect(foundry.stream("architect", { prompt: "x" }));
      expect(events.some((event) => event.type === "run.completed")).toBe(false);
      const terminal = events.at(-1);
      expect(terminal?.type).toBe("run.failed");
      if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
      expect(terminal.error.code).toBe("MODEL_UNAVAILABLE");
      expect(terminal.error.message).toBe("Model unavailable: nope/nope-404");
    });

    it("run() rejects with the classified execution failure", async () => {
      const { host } = fakeHost({ script: [{ event: failedEvent() }] });
      const foundry = await makeFoundry(host);

      await expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "MODEL_UNAVAILABLE",
        message: "Model unavailable: nope/nope-404",
      });
    });

    it("completes on session.execution.succeeded", async () => {
      const { host } = fakeHost({
        script: [{ event: succeededEvent() }],
        waitAfter: 0,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      const result = await foundry.run("architect", { prompt: "x" });
      expect(result.status).toBe("completed");
    });

    it("reports aborted status for session.execution.interrupted", async () => {
      const { host } = fakeHost({
        script: [{ event: interruptedEvent("user") }],
        waitAfter: 0,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      const result = await foundry.run("architect", { prompt: "x" });
      expect(result.status).toBe("aborted");
    });

    it("captures a failure event that arrives after wait resolves", async () => {
      const { host } = fakeHost({
        script: [{ event: failedEvent(), afterMs: 20 }],
        waitAfter: 0,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      await expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "MODEL_UNAVAILABLE",
        message: "Model unavailable: nope/nope-404",
      });
    });

    it("subscribes before prompting", async () => {
      const calls: string[] = [];
      const { host } = fakeHost({ calls });
      const foundry = await makeFoundry(host);

      await foundry.run("architect", { prompt: "x" });
      expect(calls).toContain("subscribe");
      expect(calls.indexOf("subscribe")).toBeLessThan(calls.indexOf("prompt"));
    });

    it("completes a legacy host with no execution events", async () => {
      const { host } = fakeHost({
        raw: [{ type: "session.text.delta", data: { sessionID: "ses_1", delta: "ok" } }],
        waitAfter: 0,
      });
      const foundry = await makeFoundry(host);

      const result = await foundry.run("architect", { prompt: "x" });
      expect(result.status).toBe("completed");
      expect(result.output).toBe("ok");
    });

    it("fails closed when execution starts and the stream ends without a terminal event", async () => {
      const { host } = fakeHost({ script: [{ event: startedEvent() }] });
      const foundry = await makeFoundry(host);

      await expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "RUN_FAILED",
        message: "runtime ended without a terminal execution event",
      });
    });

    it("reports aborted when the signal is aborted and the stream ends without a terminal event", async () => {
      const controller = new AbortController();
      controller.abort();
      const { host } = fakeHost({ raw: [], waitAfter: "never" });
      const foundry = await makeFoundry(host);

      const result = await foundry.run("architect", {
        prompt: "x",
        signal: controller.signal,
      });
      expect(result.status).toBe("aborted");
    });

    it("streams text deltas before an execution failure", async () => {
      const { host } = fakeHost({
        script: [
          {
            event: { type: "session.text.delta", data: { sessionID: "ses_1", delta: "partial" } },
          },
          { event: failedEvent() },
        ],
      });
      const foundry = await makeFoundry(host);

      const events = await collect(foundry.stream("architect", { prompt: "x" }));
      expect(events.map((event) => event.type)).toEqual([
        "run.started",
        "text.delta",
        "run.failed",
      ]);
    });

    it("starts reading before prompt so an early execution failure is not dropped", async () => {
      const queue: Array<Record<string, unknown>> = [];
      let active = false;
      let dropped = 0;
      let ended = false;
      let notify: (() => void) | undefined;

      const host = {
        sessions: {
          create: async () => ({ id: "ses_1" }),
          prompt: async () => {
            if (!active) dropped += 1;
            else queue.push(failedEvent());
            ended = true;
            notify?.();
          },
          switchAgent: async () => {},
          switchModel: async () => {},
          wait: () => new Promise<never>(() => {}),
        },
        events: {
          subscribe: () => ({
            [Symbol.asyncIterator]() {
              return this;
            },
            next(): Promise<IteratorResult<Record<string, unknown>>> {
              active = true;
              const queued = queue.shift();
              if (queued) return Promise.resolve({ done: false, value: queued });
              if (ended) return Promise.resolve({ done: true, value: undefined });
              return new Promise((resolve) => {
                notify = () => {
                  const event = queue.shift();
                  if (event) resolve({ done: false, value: event });
                  else resolve({ done: true, value: undefined });
                };
              });
            },
          }),
        },
        async close() {},
      };

      const foundry = await makeFoundry(host);
      await expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "MODEL_UNAVAILABLE",
      });
      expect(dropped).toBe(0);
    });

    it("fails with a fallback message when execution.failed has no error", async () => {
      const { host } = fakeHost({
        script: [
          { event: { type: "session.execution.failed", data: { sessionID: "ses_1" } } },
        ],
      });
      const foundry = await makeFoundry(host);

      await expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "RUN_FAILED",
        message: "Execution failed",
      });
    });

    it("ignores an execution.failed event from another session", async () => {
      const { host } = fakeHost({
        script: [
          {
            event: {
              type: "session.execution.failed",
              data: {
                sessionID: "other",
                error: { message: "Model unavailable: nope/nope-404" },
              },
            },
          },
        ],
        waitAfter: 0,
      });
      const foundry = await makeFoundry(host);

      const result = await foundry.run("architect", { prompt: "x" });
      expect(result.status).toBe("completed");
    });
  });

  describe("execution deadlines", () => {
    it("completes via the final deadline when the stream goes silent after wait", async () => {
      vi.useFakeTimers();
      const { host } = fakeHost({ raw: [], waitAfter: 0, neverEnd: true });
      const foundry = await makeFoundry(host);

      let settled = false;
      const running = foundry.run("architect", { prompt: "x" }).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);

      const result = await running;
      expect(result.status).toBe("completed");
    });

    it("re-arms the final deadline while events keep arriving", async () => {
      vi.useFakeTimers();
      const { host } = fakeHost({
        script: [
          { event: startedEvent(), afterMs: 2500 },
          { event: succeededEvent(), afterMs: 3500 },
        ],
        waitAfter: 0,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      const running = foundry.run("architect", { prompt: "x" });
      await vi.advanceTimersByTimeAsync(2500);
      await vi.advanceTimersByTimeAsync(3500);

      const result = await running;
      expect(result.status).toBe("completed");
    });

    it("aborts a silent non-ending stream when wait never settles", async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const { host } = fakeHost({ raw: [], waitAfter: "never", neverEnd: true });
      const foundry = await makeFoundry(host);

      const running = foundry.run("architect", { prompt: "x", signal: controller.signal });
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);

      const result = await running;
      expect(result.status).toBe("aborted");
    });

    it("prefers an execution terminal event over the legacy recency rule", async () => {
      vi.useFakeTimers();
      const { host } = fakeHost({
        script: [
          { event: startedEvent(), afterMs: 100 },
          { event: failedEvent(), afterMs: 200 },
        ],
        waitAfter: 0,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      const running = expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "MODEL_UNAVAILABLE",
        message: "Model unavailable: nope/nope-404",
      });
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(50);

      await running;
    });

    it("captures an execution.failed event after the hint deadline without a started event", async () => {
      vi.useFakeTimers();
      const { host } = fakeHost({
        script: [{ event: failedEvent(), afterMs: 300 }],
        waitAfter: 0,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      const running = expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "MODEL_UNAVAILABLE",
      });
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(50);
      await running;
    });

    it("captures a terminal event after wait when execution.started arrived before wait", async () => {
      vi.useFakeTimers();
      const { host } = fakeHost({
        script: [
          { event: startedEvent(), afterMs: 0 },
          { event: succeededEvent(), afterMs: 400 },
        ],
        waitAfter: 100,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      const running = foundry.run("architect", { prompt: "x" });
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(50);

      const result = await running;
      expect(result.status).toBe("completed");
    });

    it("fails after the final deadline when execution started and no terminal event arrives", async () => {
      vi.useFakeTimers();
      const { host } = fakeHost({
        script: [{ event: startedEvent(), afterMs: 0 }],
        waitAfter: 0,
        neverEnd: true,
      });
      const foundry = await makeFoundry(host);

      const running = expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
        code: "RUN_FAILED",
        message: "runtime ended without a terminal execution event",
      });
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(5000);
      await running;
    });
  });

  describe("model validation", () => {
    const modelCalls = (calls: string[]) => calls.filter((call) => call === "models").length;

    it("checks every tier and fails naming a missing model", async () => {
      const { host } = fakeHost({
        models: defaultModels.filter((model) => model.modelID !== "llama3.2"),
      });
      const foundry = await makeFoundry(host);

      const events = await collect(foundry.stream("architect", { prompt: "x" }));
      expect(events.map((event) => event.type)).toEqual(["run.failed"]);
      const terminal = events[0];
      if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
      expect(terminal.error.code).toBe("MODEL_UNAVAILABLE");
      expect(terminal.error.kind).toBe("environment");
      expect(terminal.error.message).toContain("ollama/llama3.2");
      expect(terminal.error.details).toEqual({ missing: ["ollama/llama3.2"] });
    });

    it("checks an explicit agent override even when that agent is not the one running", async () => {
      const catalog = [
        defineAgent({ id: "architect", description: "d", system: "s" }),
        defineAgent({
          id: "reviewer",
          description: "d",
          system: "s",
          model: { providerID: "openai", modelID: "gpt-404" },
        }),
      ];
      const { host } = fakeHost({ models: defaultModels });
      const foundry = await makeFoundry(host, { agents: catalog });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));
      expect(events.map((event) => event.type)).toEqual(["run.failed"]);
      const terminal = events[0];
      if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
      expect(terminal.error.code).toBe("MODEL_UNAVAILABLE");
      expect(terminal.error.details).toEqual({ missing: ["openai/gpt-404"] });
    });

    it("completes when every configured model is listed and caches per directory", async () => {
      const { host, calls } = fakeHost();
      const foundry = await makeFoundry(host);

      await foundry.run("architect", { prompt: "x", directory: "/tmp/foundry-cache" });
      await foundry.run("architect", { prompt: "x", directory: "/tmp/foundry-cache" });

      expect(modelCalls(calls)).toBe(1);
    });

    it("caches per directory rather than globally", async () => {
      const { host, calls } = fakeHost();
      const foundry = await makeFoundry(host);

      await foundry.run("architect", { prompt: "x", directory: "/tmp/foundry-a" });
      await foundry.run("architect", { prompt: "x", directory: "/tmp/foundry-b" });

      expect(modelCalls(calls)).toBe(2);
    });

    it("forwards the run signal to models.list", async () => {
      const { host, modelInputs } = fakeHost();
      const foundry = await makeFoundry(host);
      const controller = new AbortController();

      await foundry.run("architect", { prompt: "x", signal: controller.signal });

      expect(modelInputs).toHaveLength(1);
      expect(modelInputs[0]?.signal).toBe(controller.signal);
    });

    it("completes when the host does not expose models.list", async () => {
      const { host, calls } = fakeHost();
      const foundry = await makeFoundry({ ...host, models: undefined });

      const result = await foundry.run("architect", { prompt: "x" });

      expect(result.status).toBe("completed");
      expect(calls).not.toContain("models");
    });

    it("fails with INVALID_DESCRIPTOR when a policy resolves to no models", async () => {
      const emptyPolicy = {
        tiers: { fast: [], balanced: [], powerful: [] },
        defaultTier: "balanced" as const,
      };
      const { host, calls } = fakeHost();
      const foundry = await createFoundry(
        { modelPolicy: emptyPolicy as never, agents },
        { __host: host } as never,
      );

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(events.map((event) => event.type)).toEqual(["run.failed"]);
      const terminal = events[0];
      if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
      expect(terminal.error.code).toBe("INVALID_DESCRIPTOR");
      expect(calls).not.toContain("models");
    });

    it("proceeds without caching when the list is empty", async () => {
      const { host, calls } = fakeHost({ models: [] });
      const foundry = await makeFoundry(host);

      const first = await foundry.run("architect", { prompt: "x" });
      const second = await foundry.run("architect", { prompt: "x" });

      expect(first.status).toBe("completed");
      expect(second.status).toBe("completed");
      expect(modelCalls(calls)).toBe(2);
    });

    it.each([
      ["throws", new Error("list failed")],
      ["aborts", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ])("proceeds without caching when the list %s", async (_label, error) => {
      const { host, calls } = fakeHost({ models: error });
      const foundry = await makeFoundry(host);

      const first = await foundry.run("architect", { prompt: "x" });
      const second = await foundry.run("architect", { prompt: "x" });

      expect(first.status).toBe("completed");
      expect(second.status).toBe("completed");
      expect(modelCalls(calls)).toBe(2);
    });

    it("does not call models.list when validation is disabled", async () => {
      const { host, calls } = fakeHost();
      const foundry = await makeFoundry(host, { validateModels: false });

      await foundry.run("architect", { prompt: "x" });
      expect(calls).not.toContain("models");
    });

    it("skips validation when the caller supplies a session", async () => {
      const { host, calls } = fakeHost();
      const foundry = await makeFoundry(host);

      const result = await foundry.run("architect", {
        prompt: "x",
        sessionID: "ses_existing",
      });

      expect(result.sessionID).toBe("ses_existing");
      expect(calls).not.toContain("models");
    });

    it("fails before run.started without prompting or creating a session", async () => {
      const { host, calls } = fakeHost({
        models: defaultModels.filter((model) => model.modelID !== "big"),
      });
      const foundry = await makeFoundry(host);

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(events.map((event) => event.type)).toEqual(["run.failed"]);
      expect(calls).not.toContain("create");
      expect(calls).not.toContain("prompt");
      expect(calls).not.toContain("subscribe");
    });

    it("lists every missing model without duplicates", async () => {
      const missingPolicy = {
        tiers: {
          fast: [
            { providerID: "ollama", modelID: "gone" },
            { providerID: "ollama", modelID: "gone" },
          ],
          balanced: { providerID: "ollama", modelID: "gone" },
          powerful: [{ providerID: "anthropic", modelID: "claude-sonnet-4" }],
        },
        defaultTier: "balanced" as const,
      };
      const catalog = [
        defineAgent({ id: "architect", description: "d", system: "s" }),
        defineAgent({
          id: "reviewer",
          description: "d",
          system: "s",
          model: { providerID: "openai", modelID: "nope" },
        }),
      ];
      const { host } = fakeHost({
        models: [{ providerID: "anthropic", modelID: "claude-sonnet-4" }],
      });
      const foundry = await createFoundry(
        { modelPolicy: missingPolicy, agents: catalog },
        { __host: host } as never,
      );

      const events = await collect(foundry.stream("architect", { prompt: "x" }));
      const terminal = events[0];
      if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
      const details = terminal.error.details as { missing: string[] };
      expect(details.missing).toHaveLength(2);
      expect(new Set(details.missing)).toEqual(new Set(["ollama/gone", "openai/nope"]));
      expect(terminal.error.message).toContain("ollama/gone");
      expect(terminal.error.message).toContain("openai/nope");
    });
  });

  describe("retry and fallback", () => {
    const retry = { attempts: 3, baseDelayMs: 20, maxDelayMs: 20 };
    const fallbackPolicy = {
      tiers: {
        fast: { providerID: "ollama", modelID: "llama3.2" },
        balanced: [
          { providerID: "anthropic", modelID: "claude-sonnet-4" },
          { providerID: "openrouter", modelID: "big" },
        ],
        powerful: { providerID: "openrouter", modelID: "big" },
      },
      defaultTier: "balanced" as const,
    };
    const first = { providerID: "anthropic", modelID: "claude-sonnet-4" };
    const second = { providerID: "openrouter", modelID: "big" };

    it("retries a transient failure before output after the backoff delay", async () => {
      const { host, created } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", transientError) }] },
          ses_2: { script: [{ event: deltaEvent("ses_2", "recovered") }] },
        },
      });
      const foundry = await makeFoundry(host, { retry });

      let startedAt: number | undefined;
      let retriedAt: number | undefined;
      const events: FoundryEvent[] = [];
      for await (const event of foundry.stream("architect", { prompt: "x" })) {
        if (event.type === "run.started") startedAt = Date.now();
        if (event.type === "run.retrying") retriedAt = Date.now();
        events.push(event);
      }

      expect(created).toEqual(["ses_1", "ses_2"]);
      expect(events.filter((event) => event.type === "run.started")).toHaveLength(1);
      expect(events.findIndex((event) => event.type === "run.started")).toBeLessThan(
        events.findIndex((event) => event.type === "run.retrying"),
      );
      expect(startedAt).toBeDefined();
      expect(retriedAt).toBeDefined();
      expect(retriedAt! - startedAt!).toBeGreaterThanOrEqual(15);

      const retrying = retryEvents(events)[0];
      expect(retrying?.type).toBe("run.retrying");
      if (retrying?.type !== "run.retrying") throw new Error("expected run.retrying");
      expect(retrying.attempt).toBe(2);
      expect(retrying.delayMs).toBe(20);
      expect(retrying.model).toEqual(first);
      expect(fallbackEvents(events)).toHaveLength(0);

      const terminal = events.at(-1);
      expect(terminal?.type).toBe("run.completed");
      if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
      expect(terminal.result.output).toBe("recovered");
      expect(terminal.result.sessionID).toBe("ses_2");
    });

    it("falls back through a named model set", async () => {
      const { host, created, switchModelInputs } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", unavailableError) }] },
          ses_2: { script: [{ event: deltaEvent("ses_2", "recovered") }] },
        },
      });
      const foundry = await makeFoundry(host, {
        modelPolicy: fallbackPolicy,
        modelSets: { review: [first, second] },
        retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
      });

      const events = await collect(
        foundry.stream("architect", { prompt: "x", model: { set: "review" } }),
      );

      expect(created).toEqual(["ses_1", "ses_2"]);
      expect(switchModelInputs.map((input) => input.model)).toEqual([
        { providerID: first.providerID, id: first.modelID },
        { providerID: second.providerID, id: second.modelID },
      ]);
      expect(fallbackEvents(events)).toHaveLength(1);
      expect(events.at(-1)?.type).toBe("run.completed");
    });

    it("does not retry after emitting text", async () => {
      const { host, created } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: {
            script: [
              { event: deltaEvent("ses_1", "partial") },
              { event: failureEvent("ses_1", transientError) },
            ],
          },
          ses_2: { script: [{ event: deltaEvent("ses_2", "unused") }] },
        },
      });
      const foundry = await makeFoundry(host, { retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1"]);
      expect(retryEvents(events)).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual([
        "run.started",
        "text.delta",
        "run.failed",
      ]);
      expect(failedTerminal(events).message).toBe("fetch failed");
    });

    it("does not retry a retryable failure after a tool event", async () => {
      const { host, created } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: {
            script: [
              { event: toolEvent("ses_1") },
              { event: failureEvent("ses_1", transientError) },
            ],
          },
          ses_2: { script: [{ event: deltaEvent("ses_2", "unused") }] },
        },
      });
      const foundry = await makeFoundry(host, { retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1"]);
      expect(retryEvents(events)).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual([
        "run.started",
        "tool.started",
        "run.failed",
      ]);
      const error = failedTerminal(events);
      expect(error.code).toBe("RUN_FAILED");
      expect(error.message).toBe("fetch failed");
      expect(error.kind).toBe("retryable");
      expect(error.details).toEqual({ attempts: 1, models: [first] });
    });

    it("does not fall back after a tool event", async () => {
      const { host, created } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: {
            script: [
              { event: toolEvent("ses_1", "bash") },
              { event: failureEvent("ses_1", unavailableError) },
            ],
          },
          ses_2: { script: [{ event: deltaEvent("ses_2", "unused") }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1"]);
      expect(retryEvents(events)).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual([
        "run.started",
        "tool.started",
        "run.failed",
      ]);
      const error = failedTerminal(events);
      expect(error.code).toBe("MODEL_UNAVAILABLE");
      expect(error.kind).toBe("model_unavailable");
      expect(error.details).toEqual({ attempts: 1, models: [first] });
    });

    it("reports the exponential backoff before it clamps to the ceiling", async () => {
      const { host, created } = fakeHost({
        createIDs: ["ses_1", "ses_2", "ses_3"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", transientError) }] },
          ses_2: { script: [{ event: failureEvent("ses_2", transientError) }] },
          ses_3: { script: [{ event: failureEvent("ses_3", transientError) }] },
        },
      });
      const foundry = await makeFoundry(host, {
        retry: { attempts: 3, baseDelayMs: 10, maxDelayMs: 40 },
      });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1", "ses_2", "ses_3"]);
      const retrying = retryEvents(events);
      expect(retrying.map((event) => event.attempt)).toEqual([2, 3]);
      expect(retrying.map((event) => event.delayMs)).toEqual([10, 20]);
      const error = failedTerminal(events);
      expect(error.kind).toBe("retryable");
      expect(error.retryable).toBe(true);
      expect(error.details).toEqual({ attempts: 3, models: [first] });
    });

    it("does not retry or fall back for a caller-supplied session", async () => {
      const { host, created, removed, calls } = fakeHost({
        sessionID: "ses_existing",
        behaviors: {
          ses_existing: { script: [{ event: failureEvent("ses_existing", transientError) }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(
        foundry.stream("architect", { prompt: "x", sessionID: "ses_existing" }),
      );

      expect(created).toEqual([]);
      expect(removed).toEqual([]);
      expect(calls.filter((call) => call === "prompt")).toHaveLength(1);
      expect(retryEvents(events)).toHaveLength(0);

      const failed = events.at(-1);
      expect(failed?.type).toBe("run.failed");
      if (failed?.type !== "run.failed") throw new Error("expected run.failed");
      expect(failed.error.code).toBe("RUN_FAILED");
      expect(failed.error.details).toEqual({ attempts: 1, models: [first] });
    });

    it("does not fall back for a caller-supplied session when the model is unavailable", async () => {
      const { host, created, removed, calls } = fakeHost({
        sessionID: "ses_existing",
        behaviors: {
          ses_existing: { script: [{ event: failureEvent("ses_existing", unavailableError) }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(
        foundry.stream("architect", { prompt: "x", sessionID: "ses_existing" }),
      );

      expect(created).toEqual([]);
      expect(removed).toEqual([]);
      expect(calls.filter((call) => call === "prompt")).toHaveLength(1);
      expect(retryEvents(events)).toHaveLength(0);

      const error = failedTerminal(events);
      expect(error.code).toBe("MODEL_UNAVAILABLE");
      expect(error.kind).toBe("model_unavailable");
      expect(error.details).toEqual({ attempts: 1, models: [first] });
    });

    it("does not fall back when a caller session cannot switch models", async () => {
      const { host, created, removed, calls } = fakeHost({
        sessionID: "ses_existing",
        behaviors: {
          ses_existing: {
            switchModelError: { status: 404, message: "Model not found" },
          },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(
        foundry.stream("architect", { prompt: "x", sessionID: "ses_existing" }),
      );

      expect(created).toEqual([]);
      expect(removed).toEqual([]);
      expect(calls.filter((call) => call === "prompt")).toHaveLength(0);
      expect(retryEvents(events)).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual(["run.failed"]);
      expect(failedTerminal(events).code).toBe("MODEL_UNAVAILABLE");
    });

    it("reports the per-model attempt count and only tried models when exhausted", async () => {
      const { host, created, removed } = fakeHost({
        createIDs: ["ses_1", "ses_2", "ses_3", "ses_4"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", unavailableError) }] },
          ses_2: { script: [{ event: failureEvent("ses_2", transientError) }] },
          ses_3: { script: [{ event: failureEvent("ses_3", transientError) }] },
          ses_4: { script: [{ event: failureEvent("ses_4", transientError) }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toHaveLength(4);
      expect(removed).toEqual(["ses_1", "ses_2", "ses_3", "ses_4"]);

      const retrying = retryEvents(events);
      expect(retrying.map((event) => event.attempt)).toEqual([2, 3]);
      expect(retrying.map((event) => event.delayMs)).toEqual([20, 20]);
      expect(retrying.map((event) => event.model)).toEqual([second, second]);
      const fallback = fallbackEvents(events);
      expect(fallback).toHaveLength(1);
      expect(fallback[0]?.from).toEqual(first);
      expect(fallback[0]?.to).toEqual(second);

      const error = failedTerminal(events);
      expect(error.code).toBe("RUN_FAILED");
      expect(error.message).toBe("fetch failed");
      expect(error.kind).toBe("retryable");
      expect(error.retryable).toBe(true);
      expect(error.details).toEqual({ attempts: 3, models: [first, second] });
    });

    it("falls back to the next model when one is unavailable", async () => {
      const { host, created, removed } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", unavailableError) }] },
          ses_2: { script: [{ event: deltaEvent("ses_2", "ok") }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1", "ses_2"]);
      expect(removed).toEqual(["ses_1"]);
      const fallback = fallbackEvents(events);
      expect(fallback).toHaveLength(1);
      const event = fallback[0];
      if (event?.type !== "run.fallback") throw new Error("expected run.fallback");
      expect(event.from).toEqual(first);
      expect(event.to).toEqual(second);
      expect(event.error.kind).toBe("model_unavailable");
      expect(retryEvents(events)).toHaveLength(0);

      const terminal = events.at(-1);
      expect(terminal?.type).toBe("run.completed");
      if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
      expect(terminal.result.sessionID).toBe("ses_2");
      expect(terminal.result.output).toBe("ok");
    });

    it("falls back when a created session cannot switch models", async () => {
      const { host, created, removed } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: { switchModelError: { status: 404, message: "Model not found" } },
          ses_2: { script: [{ event: deltaEvent("ses_2", "ok") }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1", "ses_2"]);
      expect(removed).toEqual(["ses_1"]);
      const fallback = fallbackEvents(events);
      expect(fallback).toHaveLength(1);
      const event = fallback[0];
      if (event?.type !== "run.fallback") throw new Error("expected run.fallback");
      expect(event.from).toEqual(first);
      expect(event.to).toEqual(second);
      expect(retryEvents(events)).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual([
        "run.fallback",
        "run.started",
        "text.delta",
        "run.completed",
      ]);
      expect(events.filter((event) => event.type === "run.started")).toHaveLength(1);
    });

    it("fails with MODEL_UNAVAILABLE when every model is unavailable", async () => {
      const { host, created, removed } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", unavailableError) }] },
          ses_2: { script: [{ event: failureEvent("ses_2", unavailableError) }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1", "ses_2"]);
      expect(removed).toEqual(["ses_1", "ses_2"]);
      const error = failedTerminal(events);
      expect(error.code).toBe("MODEL_UNAVAILABLE");
      expect(error.kind).toBe("model_unavailable");
      expect(error.retryable).toBe(false);
      expect(error.details).toEqual({ attempts: 1, models: [first, second] });
    });

    it("does not fall back after emitting text", async () => {
      const { host, created } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: {
            script: [
              { event: deltaEvent("ses_1", "partial") },
              { event: failureEvent("ses_1", unavailableError) },
            ],
          },
          ses_2: { script: [{ event: deltaEvent("ses_2", "unused") }] },
        },
      });
      const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1"]);
      expect(retryEvents(events)).toHaveLength(0);
      expect(failedTerminal(events).code).toBe("MODEL_UNAVAILABLE");
    });

    it("does not retry a non-retryable prepare failure and removes the session", async () => {
      const { host, created, removed, calls } = fakeHost({
        createIDs: ["ses_1"],
        behaviors: {
          ses_1: { switchModelError: { status: 401, message: "unauthorized" } },
        },
      });
      const foundry = await makeFoundry(host, { retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1"]);
      expect(removed).toEqual(["ses_1"]);
      expect(calls.filter((call) => call === "prompt")).toHaveLength(0);
      expect(retryEvents(events)).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual(["run.failed"]);
      const error = failedTerminal(events);
      expect(error.code).toBe("RUN_FAILED");
      expect(error.kind).toBe("environment");
      expect(error.details).toEqual({ attempts: 1, models: [first] });
    });

    it("does not retry a retryable prepare failure", async () => {
      const { host, created, removed, calls } = fakeHost({
        createIDs: ["ses_1"],
        behaviors: {
          ses_1: { switchModelError: { status: 503, message: "gateway" } },
        },
      });
      const foundry = await makeFoundry(host, { retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1"]);
      expect(removed).toEqual(["ses_1"]);
      expect(calls.filter((call) => call === "prompt")).toHaveLength(0);
      expect(retryEvents(events)).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual(["run.failed"]);
      const error = failedTerminal(events);
      expect(error.code).toBe("RUN_FAILED");
      expect(error.kind).toBe("retryable");
      expect(error.details).toEqual({ attempts: 1, models: [first] });
    });

    it("aborts after preparation without prompting when the signal fires before run.started", async () => {
      const controller = new AbortController();
      const { host, created, removed, calls } = fakeHost({
        behaviors: {
          ses_1: { onSwitchModel: () => controller.abort() },
        },
      });
      const foundry = await makeFoundry(host);

      const events = await collect(
        foundry.stream("architect", { prompt: "x", signal: controller.signal }),
      );

      expect(created).toEqual(["ses_1"]);
      expect(removed).toEqual(["ses_1"]);
      expect(calls).not.toContain("prompt");
      expect(calls).not.toContain("subscribe");
      expect(events.map((event) => event.type)).toEqual(["run.started", "run.completed"]);
      const terminal = events[1];
      if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
      expect(terminal.result.status).toBe("aborted");
    });

    it("aborts during backoff without announcing a retry", async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const { host, created } = fakeHost({
        createIDs: ["ses_1"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", transientError) }] },
        },
      });
      const foundry = await makeFoundry(host, { retry });

      const events: FoundryEvent[] = [];
      let settled = false;
      const collecting = (async () => {
        for await (const event of foundry.stream("architect", {
          prompt: "x",
          signal: controller.signal,
        })) {
          events.push(event);
        }
        settled = true;
      })();

      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(19);
      expect(settled).toBe(false);
      expect(retryEvents(events)).toHaveLength(0);

      controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      await collecting;

      expect(created).toEqual(["ses_1"]);
      expect(events.map((event) => event.type)).toEqual(["run.started", "run.completed"]);
      const terminal = events.at(-1);
      if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
      expect(terminal.result.status).toBe("aborted");
    });

    it("removes a failed attempt's session but not the successful one", async () => {
      const { host, created, removed } = fakeHost({
        createIDs: ["ses_1", "ses_2"],
        behaviors: {
          ses_1: { script: [{ event: failureEvent("ses_1", transientError) }] },
          ses_2: { script: [{ event: deltaEvent("ses_2", "ok") }] },
        },
      });
      const foundry = await makeFoundry(host, { retry });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      expect(created).toEqual(["ses_1", "ses_2"]);
      expect(removed).toEqual(["ses_1"]);
      expect(events.at(-1)?.type).toBe("run.completed");
    });

    it("keeps the original error when removing a failed session throws", async () => {
      const { host } = fakeHost({
        createIDs: ["ses_1"],
        behaviors: {
          ses_1: {
            script: [{ event: failureEvent("ses_1", transientError) }],
            removeError: new Error("remove failed"),
          },
        },
      });
      const foundry = await makeFoundry(host, { retry: { attempts: 1 } });

      const events = await collect(foundry.stream("architect", { prompt: "x" }));

      const failed = events.at(-1);
      expect(failed?.type).toBe("run.failed");
      if (failed?.type !== "run.failed") throw new Error("expected run.failed");
      expect(failed.error.code).toBe("RUN_FAILED");
      expect(failed.error.message).toBe("fetch failed");
    });
  });
});

describe("budgets and usage", () => {
  const retry = { attempts: 3, baseDelayMs: 0, maxDelayMs: 0 };
  const fallbackPolicy = {
    tiers: {
      fast: { providerID: "ollama", modelID: "llama3.2" },
      balanced: [
        { providerID: "anthropic", modelID: "claude-sonnet-4" },
        { providerID: "openrouter", modelID: "big" },
      ],
      powerful: { providerID: "openrouter", modelID: "big" },
    },
    defaultTier: "balanced" as const,
  };
  const first = { providerID: "anthropic", modelID: "claude-sonnet-4" };
  const second = { providerID: "openrouter", modelID: "big" };

  function usageEvent(
    sessionID: string,
    input: number,
    output = 0,
    cost = 0,
  ): Record<string, unknown> {
    return {
      type: "session.usage.updated",
      data: {
        sessionID,
        cost,
        tokens: {
          input,
          output,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
    };
  }

  function stepStarted(
    sessionID: string,
    providerID = "anthropic",
    id = "claude-sonnet-4",
  ): Record<string, unknown> {
    return { type: "session.step.started", data: { sessionID, model: { providerID, id } } };
  }

  function sessionUsage(input: number): SessionUsage {
    return {
      cost: 0,
      tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
  }

  function budgetDetails(error: FoundryError) {
    return error.details as {
      dimension: string;
      limit: number;
      output: string;
      usage: {
        totalTokens: number;
        turns?: number;
        reported?: boolean;
        durationMs?: number;
        attempts?: number;
      };
    };
  }

  it("fails with BUDGET_EXCEEDED when tokens cross the limit", async () => {
    const { host, calls } = fakeHost({
      script: [
        { event: deltaEvent("ses_1", "partial") },
        { event: usageEvent("ses_1", 5) },
        { event: succeededEvent() },
      ],
      interrupt: () => {},
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTokens: 5 } }),
    );

    expect(events.some((event) => event.type === "run.completed")).toBe(false);
    const failed = events.at(-1);
    if (failed?.type !== "run.failed") throw new Error("expected run.failed");
    expect(failed.error.code).toBe("BUDGET_EXCEEDED");
    expect(failed.error.kind).toBe("environment");
    expect(failed.error.retryable).toBe(false);

    const details = budgetDetails(failed.error);
    expect(details.dimension).toBe("maxTokens");
    expect(details.limit).toBe(5);
    expect(details.output).toBe("partial");
    expect(details.usage.totalTokens).toBe(5);
    expect(details.usage.reported).toBe(true);

    expect(failed.usage?.totalTokens).toBe(5);
    expect(failed.usage?.reported).toBe(true);
    expect(failed.usage?.attempts).toBe(1);
    expect(typeof failed.usage?.durationMs).toBe("number");
    expect(calls.filter((call) => call === "interrupt")).toHaveLength(1);
  });

  it("fails with BUDGET_EXCEEDED when cost crosses the limit", async () => {
    const { host } = fakeHost({
      script: [
        { event: deltaEvent("ses_1", "spent") },
        { event: usageEvent("ses_1", 1, 0, 0.5) },
        { event: succeededEvent() },
      ],
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxCost: 0.25 } }),
    );

    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.dimension).toBe("maxCost");
    expect(details.limit).toBe(0.25);
    expect(details.output).toBe("spent");
    expect((details.usage as { cost?: number }).cost).toBe(0.5);
  });

  it("trips maxTurns on the first step and does not retry", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      script: [
        { event: stepStarted("ses_1") },
        { event: failureEvent("ses_1", transientError) },
      ],
    });
    const foundry = await makeFoundry(host, { retry });

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTurns: 1 } }),
    );

    expect(created).toEqual(["ses_1"]);
    expect(retryEvents(events)).toHaveLength(0);
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.dimension).toBe("maxTurns");
    expect(details.usage.turns).toBe(1);
  });

  it("wakes a duration trip promptly without waiting for the stream deadline", async () => {
    const { host, calls } = fakeHost({
      neverEnd: true,
      raw: [],
      interrupt: () => {},
    });
    const foundry = await makeFoundry(host);

    const startedAt = Date.now();
    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxDurationMs: 20 } }),
    );
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeLessThan(1000);
    expect(calls.filter((call) => call === "interrupt")).toHaveLength(1);
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.dimension).toBe("maxDurationMs");
    expect(details.usage.durationMs).toBeGreaterThanOrEqual(20);
  });

  it("counts descendant session usage in the run budget", async () => {
    let gets = 0;
    let lists = 0;
    const { host } = fakeHost({
      usage: () => {
        gets += 1;
        return gets === 1 ? undefined : sessionUsage(10);
      },
      children: ({ parentID }) => {
        lists += 1;
        return lists === 0
          ? []
          : [{ id: "ses_child", parentID, usage: sessionUsage(5) }];
      },
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTokens: 12 } }),
    );

    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.dimension).toBe("maxTokens");
    expect(details.usage.totalTokens).toBe(15);
  });

  it("wakes a duration trip when session preparation hangs", async () => {
    const { host, calls } = fakeHost({
      onCreate: () => new Promise<void>(() => {}),
    });
    const foundry = await makeFoundry(host);

    const startedAt = Date.now();
    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxDurationMs: 20 } }),
    );

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(calls).toContain("create");
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(budgetDetails(error).dimension).toBe("maxDurationMs");
  });

  it("wakes a duration trip when the baseline session usage hangs", async () => {
    const { host, calls, removed } = fakeHost({
      usage: () => new Promise<never>(() => {}) as never,
    });
    const foundry = await makeFoundry(host);

    const startedAt = Date.now();
    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxDurationMs: 20 } }),
    );

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(calls).toContain("get");
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(budgetDetails(error).dimension).toBe("maxDurationMs");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(removed).toContain("ses_1");
  });

  it("wakes a duration trip when the final session usage hangs", async () => {
    let gets = 0;
    const { host } = fakeHost({
      usage: () => {
        gets += 1;
        return gets === 1 ? undefined : (new Promise<never>(() => {}) as never);
      },
    });
    const foundry = await makeFoundry(host);

    const startedAt = Date.now();
    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxDurationMs: 20 } }),
    );

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(gets).toBe(2);
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    expect(budgetDetails(error).dimension).toBe("maxDurationMs");
  });

  it("does not let a hung session removal delay a failure", async () => {
    const failure = {
      type: "run.failed",
      error: new FoundryError({ code: "RUN_FAILED", message: "boom" }),
    } as const;
    const { host } = fakeHost({
      script: [failure as never],
      behaviors: { ses_1: { onRemove: () => new Promise<void>(() => {}) } },
    });
    const foundry = await makeFoundry(host);

    const startedAt = Date.now();
    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxDurationMs: 20 } }),
    );

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    const error = failedTerminal(events);
    expect(error.code).toBe("RUN_FAILED");
  });

  it("fails before starting when the budget is already exhausted", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxCost: 0 } }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.dimension).toBe("maxCost");
    expect(details.limit).toBe(0);
    expect(details.usage.attempts).toBe(0);
    expect((error.details as { attempts?: number }).attempts).toBe(0);
    expect(calls).toEqual([]);
  });

  it("fails with BUDGET_EXCEEDED when the prompt exceeds the duration budget", async () => {
    const { host, calls } = fakeHost({
      neverEnd: true,
      raw: [],
      interrupt: () => {},
      behaviors: { ses_1: { onPrompt: () => new Promise<void>(() => {}) } },
    });
    const foundry = await makeFoundry(host);

    const startedAt = Date.now();
    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxDurationMs: 20 } }),
    );

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(calls.filter((call) => call === "interrupt")).toHaveLength(1);
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.dimension).toBe("maxDurationMs");
    expect(details.usage.attempts).toBe(1);
  });

  it("fails with BUDGET_EXCEEDED when a retry backoff exceeds the duration budget", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      script: [{ event: failureEvent("ses_1", transientError) }],
    });
    const foundry = await makeFoundry(host, {
      retry: { attempts: 2, baseDelayMs: 5000, maxDelayMs: 5000 },
    });

    const startedAt = Date.now();
    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxDurationMs: 20 } }),
    );

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(created).toEqual(["ses_1"]);
    expect(retryEvents(events)).toHaveLength(0);
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.dimension).toBe("maxDurationMs");
  });

  it("clears the run deadline when a consumer abandons the stream", async () => {
    vi.useFakeTimers();
    const { host } = fakeHost({
      neverEnd: true,
      raw: [{ type: "session.text.delta", data: { sessionID: "ses_1", delta: "hi" } }],
    });
    const foundry = await makeFoundry(host);

    const seen: string[] = [];
    const consumer = (async () => {
      for await (const event of foundry.stream("architect", {
        prompt: "x",
        budget: { maxDurationMs: 10_000 },
      })) {
        seen.push(event.type);
        if (event.type === "text.delta") break;
      }
    })();

    await vi.advanceTimersByTimeAsync(0);
    await consumer;

    expect(seen).toContain("text.delta");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores usage and step events from other sessions", async () => {
    const { host } = fakeHost({
      script: [
        { event: usageEvent("ses_other", 100) },
        { event: stepStarted("ses_other", "openrouter", "big") },
        { event: deltaEvent("ses_1", "ok") },
      ],
    });
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", {
      prompt: "x",
      budget: { maxTokens: 5, maxTurns: 1 },
    });

    expect(result.status).toBe("completed");
    expect(result.usage).toMatchObject({
      totalTokens: 0,
      turns: 0,
      reported: false,
    });
  });

  it("ignores a later execution interruption after a budget trip", async () => {
    const { host } = fakeHost({
      script: [
        { event: usageEvent("ses_1", 5) },
        { event: interruptedEvent("budget") },
      ],
      interrupt: () => {},
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTokens: 5 } }),
    );

    expect(events.some((event) => event.type === "run.completed")).toBe(false);
    expect(failedTerminal(events).code).toBe("BUDGET_EXCEEDED");
  });

  it.each([
    ["a completed attempt", undefined],
    ["a budget trip", { maxTokens: 5 }],
  ] as const)(
    "reports aborted when the signal aborts during reconcile after %s",
    async (_label, budget) => {
      const controller = new AbortController();
      let gets = 0;
      const { host } = fakeHost({
        script: budget
          ? [{ event: usageEvent("ses_1", 5) }]
          : [{ event: deltaEvent("ses_1", "done") }],
        interrupt: () => {},
        usage: () => {
          gets += 1;
          if (gets === 2) controller.abort();
          return undefined;
        },
      });
      const foundry = await makeFoundry(host);

      const events = await collect(
        foundry.stream("architect", {
          prompt: "x",
          signal: controller.signal,
          budget,
        }),
      );

      expect(gets).toBe(2);
      const terminal = events.at(-1);
      expect(terminal?.type).toBe("run.completed");
      if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
      expect(terminal.result.status).toBe("aborted");
      expect(terminal.result.usage).toBeDefined();
    },
  );

  it("stamps the run attempt count into the tripping usage", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      behaviors: {
        ses_1: { script: [{ event: failureEvent("ses_1", transientError) }] },
        ses_2: { script: [{ event: stepStarted("ses_2") }] },
      },
    });
    const foundry = await makeFoundry(host, {
      retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    });

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTurns: 1 } }),
    );

    expect(created).toEqual(["ses_1", "ses_2"]);
    const error = failedTerminal(events);
    expect(error.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error);
    expect(details.usage.turns).toBe(1);
    expect((error.details as { attempts?: number }).attempts).toBe(2);
    expect(details.usage.attempts).toBe(2);
  });

  it("preserves non-object error details", async () => {
    const original = new FoundryError({
      code: "RUN_FAILED",
      message: "bad",
      details: "boom",
    });
    const { host } = fakeHost({
      behaviors: { ses_1: { switchModelError: original } },
    });
    const foundry = await makeFoundry(host, { retry: { attempts: 1 } });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    const error = failedTerminal(events);
    expect(error.details).toEqual({ details: "boom", attempts: 1, models: [first] });
  });

  it("ignores a later execution success after a budget trip", async () => {
    const { host } = fakeHost({
      script: [
        { event: usageEvent("ses_1", 5) },
        { event: succeededEvent() },
      ],
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTokens: 5 } }),
    );

    expect(events.some((event) => event.type === "run.completed")).toBe(false);
    expect(failedTerminal(events).code).toBe("BUDGET_EXCEEDED");
  });

  it("reports aborted when the caller aborts during a budget trip", async () => {
    const controller = new AbortController();
    const { host } = fakeHost({
      script: [{ event: usageEvent("ses_1", 5) }, { event: succeededEvent() }],
      interrupt: () => controller.abort(),
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        signal: controller.signal,
        budget: { maxTokens: 5 },
      }),
    );

    const terminal = events.at(-1);
    expect(terminal?.type).toBe("run.completed");
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.status).toBe("aborted");
    expect(terminal.result.usage).toBeDefined();
  });

  it("calls interrupt once and swallows its rejection", async () => {
    const { host, calls } = fakeHost({
      script: [{ event: usageEvent("ses_1", 5) }],
      interrupt: async () => {
        throw new Error("interrupt failed");
      },
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTokens: 5 } }),
    );

    expect(calls.filter((call) => call === "interrupt")).toHaveLength(1);
    expect(failedTerminal(events).code).toBe("BUDGET_EXCEEDED");
  });

  it("preserves budget details for run() callers", async () => {
    const { host } = fakeHost({
      script: [
        { event: deltaEvent("ses_1", "partial") },
        { event: usageEvent("ses_1", 5) },
      ],
    });
    const foundry = await makeFoundry(host);

    const error = await foundry
      .run("architect", { prompt: "x", budget: { maxTokens: 5 } })
      .then(
        () => undefined,
        (reason: unknown) => reason as FoundryError,
      );

    expect(error?.code).toBe("BUDGET_EXCEEDED");
    const details = budgetDetails(error!);
    expect(details.output).toBe("partial");
    expect(details.usage.totalTokens).toBe(5);
    expect((error!.details as { attempts?: number }).attempts).toBe(1);
    expect((error!.details as { models?: unknown }).models).toEqual([first]);
  });

  it("accumulates usage across a retry and reports run-scoped attempts", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      behaviors: {
        ses_1: {
          script: [
            { event: usageEvent("ses_1", 2) },
            { event: failureEvent("ses_1", transientError) },
          ],
        },
        ses_2: {
          script: [
            { event: usageEvent("ses_2", 3) },
            { event: deltaEvent("ses_2", "ok") },
          ],
        },
      },
    });
    const foundry = await makeFoundry(host, { retry });

    const result = await foundry.run("architect", { prompt: "x" });

    expect(created).toEqual(["ses_1", "ses_2"]);
    expect(result.usage).toMatchObject({
      totalTokens: 5,
      attempts: 2,
      reported: true,
    });
  });

  it("accumulates usage across model fallback", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      behaviors: {
        ses_1: {
          script: [
            { event: stepStarted("ses_1") },
            { event: usageEvent("ses_1", 3) },
            { event: failureEvent("ses_1", unavailableError) },
          ],
        },
        ses_2: {
          script: [
            { event: stepStarted("ses_2", "openrouter", "big") },
            { event: usageEvent("ses_2", 4) },
            { event: deltaEvent("ses_2", "ok") },
          ],
        },
      },
    });
    const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

    const result = await foundry.run("architect", { prompt: "x" });

    expect(created).toEqual(["ses_1", "ses_2"]);
    expect(result.usage).toMatchObject({
      totalTokens: 7,
      turns: 2,
      attempts: 2,
      reported: true,
      model: second,
    });
  });

  it("uses sessions.get as the baseline for a reused session", async () => {
    let gets = 0;
    const { host } = fakeHost({
      sessionID: "ses_existing",
      script: [
        { event: usageEvent("ses_existing", 103) },
        { event: deltaEvent("ses_existing", "ok") },
      ],
      usage: () => {
        gets += 1;
        return sessionUsage(gets === 1 ? 100 : 104);
      },
    });
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", {
      prompt: "x",
      sessionID: "ses_existing",
    });

    expect(gets).toBe(2);
    expect(result.usage?.totalTokens).toBe(4);
    expect(result.usage?.reported).toBe(true);
  });

  it("uses a baseline state machine when the host has no sessions.get", async () => {
    const { host } = fakeHost({
      sessionID: "ses_existing",
      script: [
        { event: usageEvent("ses_existing", 50) },
        { event: usageEvent("ses_existing", 55) },
        { event: deltaEvent("ses_existing", "ok") },
      ],
    });
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", {
      prompt: "x",
      sessionID: "ses_existing",
    });

    expect(result.usage?.totalTokens).toBe(5);
    expect(result.usage?.reported).toBe(true);
  });

  it("counts turns and total tokens across two model steps", async () => {
    const { host } = fakeHost({
      script: [
        { event: stepStarted("ses_1") },
        { event: stepStarted("ses_1", "openrouter", "big") },
        {
          event: {
            type: "session.usage.updated",
            data: {
              sessionID: "ses_1",
              cost: 0,
              tokens: {
                input: 3,
                output: 4,
                reasoning: 1,
                cache: { read: 1, write: 1 },
              },
            },
          },
        },
      ],
    });
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", { prompt: "x" });

    expect(result.usage?.turns).toBe(2);
    expect(result.usage?.totalTokens).toBe(10);
    expect(result.usage?.model).toEqual(second);
  });

  it("records usage on a pre-attempt failure", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", budget: { maxTokens: 0 } }),
    );

    expect(events).toHaveLength(1);
    const terminal = events[0];
    if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
    expect(terminal.error.code).toBe("INVALID_DESCRIPTOR");
    expect(terminal.usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      reported: false,
      attempts: 0,
    });
    expect(calls).toEqual([]);
  });

  it("emits one run.usage.unpriced event for a token-using unpriced model", async () => {
    const { host } = fakeHost({
      script: [
        { event: stepStarted("ses_1", "vertex", "mystery") },
        { event: usageEvent("ses_1", 100) },
        { event: deltaEvent("ses_1", "ok") },
      ],
    });
    const foundry = await makeFoundry(host);

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]).toMatchObject({
      models: [{ providerID: "vertex", modelID: "mystery" }],
    });
    expect(events.at(-1)?.type).toBe("run.completed");
    expect(events.indexOf(unpriced[0]!)).toBe(events.length - 2);
  });

  it("does not emit run.usage.unpriced when cost is estimated", async () => {
    const { host } = fakeHost({
      script: [
        { event: stepStarted("ses_1") },
        { event: usageEvent("ses_1", 100, 0, 1) },
        { event: deltaEvent("ses_1", "ok") },
      ],
    });
    const foundry = await makeFoundry(host);

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    expect(events.some((event) => event.type === "run.usage.unpriced")).toBe(false);
    const terminal = events.at(-1);
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.usage?.costSource).toBe("estimated");
  });

  it("does not emit run.usage.unpriced when the run used no tokens", async () => {
    const { host } = fakeHost({
      script: [
        { event: stepStarted("ses_1", "vertex", "mystery") },
        { event: deltaEvent("ses_1", "ok") },
      ],
    });
    const foundry = await makeFoundry(host);

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    expect(events.some((event) => event.type === "run.usage.unpriced")).toBe(false);
    const terminal = events.at(-1);
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.usage?.costSource).toBeUndefined();
  });

  it("emits run.usage.unpriced when only final reconciliation reports unpriced tokens", async () => {
    let gets = 0;
    const { host } = fakeHost({
      script: [
        { event: stepStarted("ses_1", "vertex", "mystery") },
        { event: deltaEvent("ses_1", "ok") },
      ],
      usage: () => {
        gets += 1;
        return sessionUsage(gets === 1 ? 0 : 100);
      },
    });
    const foundry = await makeFoundry(host);

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    const terminal = events.at(-1);
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.usage).toMatchObject({
      totalTokens: 100,
      cost: 0,
      costSource: "unreported",
    });
  });

  it("does not warn for live zero-cost tokens when final reconciliation supplies a cost", async () => {
    let gets = 0;
    const { host } = fakeHost({
      script: [
        { event: stepStarted("ses_1", "vertex", "mystery") },
        { event: usageEvent("ses_1", 100) },
        { event: deltaEvent("ses_1", "ok") },
      ],
      usage: () => {
        gets += 1;
        return { ...sessionUsage(gets === 1 ? 0 : 100), cost: gets === 1 ? 0 : 0.25 };
      },
    });
    const foundry = await makeFoundry(host);

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    expect(events.some((event) => event.type === "run.usage.unpriced")).toBe(false);
    const terminal = events.at(-1);
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.usage).toMatchObject({
      totalTokens: 100,
      cost: 0.25,
      costSource: "estimated",
    });
  });

  it("emits run.usage.unpriced for both an original prompt and its unpriced repair", async () => {
    const behaviors: Record<string, FakeBehavior> = {
      ses_1: {
        script: [
          { event: stepStarted("ses_1", "vertex", "mystery") },
          { event: usageEvent("ses_1", 100) },
          { event: deltaEvent("ses_1", "not json") },
        ],
        onPrompt: () => {
          behaviors.ses_1!.script = [
            { event: stepStarted("ses_1", "vertex", "mystery") },
            { event: usageEvent("ses_1", 200) },
            { event: deltaEvent("ses_1", '{"answer":"fixed"}') },
          ];
        },
      },
    };
    const { host, calls } = fakeHost({ behaviors });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        output: { schema: z.object({ answer: z.string() }) },
      }),
    );

    expect(calls.filter((call) => call === "prompt")).toHaveLength(2);
    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(2);
    expect(unpriced[0]?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    expect(unpriced[1]?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    const repairIndex = events.findIndex((event) => event.type === "run.repair");
    expect(events.indexOf(unpriced[0]!)).toBeLessThan(repairIndex);
    expect(events.indexOf(unpriced[1]!)).toBeGreaterThan(repairIndex);
    expect(events.indexOf(unpriced[1]!)).toBe(events.length - 2);
    expect(events.at(-1)?.type).toBe("run.completed");
  });

  it("retains the original unpriced warning when its repair fails before a step", async () => {
    const behaviors: Record<string, FakeBehavior> = {
      ses_1: {
        script: [
          { event: stepStarted("ses_1", "vertex", "mystery") },
          { event: usageEvent("ses_1", 100) },
          { event: deltaEvent("ses_1", "not json") },
        ],
        onPrompt: () => {
          behaviors.ses_1!.script = [{ event: failureEvent("ses_1", transientError) }];
        },
      },
    };
    const { host, calls } = fakeHost({ behaviors });
    const foundry = await makeFoundry(host, { retry: { attempts: 1 } });

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        output: { schema: z.object({ answer: z.string() }) },
      }),
    );

    expect(calls.filter((call) => call === "prompt")).toHaveLength(2);
    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    expect(events.indexOf(unpriced[0]!)).toBeLessThan(
      events.findIndex((event) => event.type === "run.repair"),
    );
    expect(events.at(-1)?.type).toBe("run.failed");
  });

  it("uses the repair delta rather than an earlier estimated prompt for unpriced warnings", async () => {
    const behaviors: Record<string, FakeBehavior> = {
      ses_1: {
        script: [
          { event: stepStarted("ses_1", "vertex", "mystery") },
          { event: usageEvent("ses_1", 100, 0, 1) },
          { event: deltaEvent("ses_1", "not json") },
        ],
        onPrompt: () => {
          behaviors.ses_1!.script = [
            { event: stepStarted("ses_1", "vertex", "mystery") },
            { event: usageEvent("ses_1", 200, 0, 1) },
            { event: deltaEvent("ses_1", '{"answer":"fixed"}') },
          ];
        },
      },
    };
    const { host, calls } = fakeHost({ behaviors });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        output: { schema: z.object({ answer: z.string() }) },
      }),
    );

    expect(calls.filter((call) => call === "prompt")).toHaveLength(2);
    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    expect(events.indexOf(unpriced[0]!)).toBeGreaterThan(
      events.findIndex((event) => event.type === "run.repair"),
    );
    expect(events.at(-1)?.type).toBe("run.completed");
  });

  it("emits run.usage.unpriced for each attempt that used an unpriced model", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      behaviors: {
        ses_1: {
          script: [
            { event: stepStarted("ses_1", "vertex", "mystery") },
            { event: usageEvent("ses_1", 100) },
            { event: failureEvent("ses_1", transientError) },
          ],
        },
        ses_2: {
          script: [
            { event: stepStarted("ses_2", "vertex", "mystery") },
            { event: usageEvent("ses_2", 100) },
            { event: deltaEvent("ses_2", "ok") },
          ],
        },
      },
    });
    const foundry = await makeFoundry(host, { retry });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    expect(created).toEqual(["ses_1", "ses_2"]);
    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(2);
    expect(unpriced[0]?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    expect(unpriced[1]?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    expect(events.at(-1)?.type).toBe("run.completed");
  });

  it("names only the models of an attempt when a run falls back to another model", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      behaviors: {
        ses_1: {
          script: [
            { event: stepStarted("ses_1") },
            { event: usageEvent("ses_1", 300) },
            { event: failureEvent("ses_1", unavailableError) },
          ],
        },
        ses_2: {
          script: [
            { event: stepStarted("ses_2", "openrouter", "big") },
            { event: usageEvent("ses_2", 400) },
            { event: deltaEvent("ses_2", "ok") },
          ],
        },
      },
    });
    const foundry = await makeFoundry(host, { modelPolicy: fallbackPolicy, retry });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    expect(created).toEqual(["ses_1", "ses_2"]);
    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(2);
    expect(unpriced[0]?.models).toEqual([
      { providerID: "anthropic", modelID: "claude-sonnet-4" },
    ]);
    expect(unpriced[1]?.models).toEqual([{ providerID: "openrouter", modelID: "big" }]);
  });

  it("does not emit run.usage.unpriced for an attempt whose cost is estimated", async () => {
    const { host, created } = fakeHost({
      createIDs: ["ses_1", "ses_2"],
      behaviors: {
        ses_1: {
          script: [
            { event: stepStarted("ses_1", "vertex", "mystery") },
            { event: usageEvent("ses_1", 100) },
            { event: failureEvent("ses_1", transientError) },
          ],
        },
        ses_2: {
          script: [
            { event: stepStarted("ses_2") },
            { event: usageEvent("ses_2", 100, 0, 1) },
            { event: deltaEvent("ses_2", "ok") },
          ],
        },
      },
    });
    const foundry = await makeFoundry(host, { retry });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    expect(created).toEqual(["ses_1", "ses_2"]);
    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    const pricedModels = { providerID: "anthropic", modelID: "claude-sonnet-4" };
    expect(unpriced.every((event) => !event.models.includes(pricedModels))).toBe(true);
    expect(unpriced.at(0)?.models).toEqual([{ providerID: "vertex", modelID: "mystery" }]);
    expect(unpriced).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("run.completed");
  });

  it("emits run.usage.unpriced before a terminal run.failed", async () => {
    const { host } = fakeHost({
      script: [
        { event: stepStarted("ses_1", "vertex", "mystery") },
        { event: usageEvent("ses_1", 100) },
        { event: failureEvent("ses_1", transientError) },
      ],
    });
    const foundry = await makeFoundry(host, { retry: { attempts: 1 } });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    const unpriced = events.filter((event) => event.type === "run.usage.unpriced");
    expect(unpriced).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("run.failed");
    expect(events.indexOf(unpriced[0]!)).toBe(events.length - 2);
  });

  it("records usage on a completed run", async () => {
    const { host } = fakeHost({ script: [{ event: deltaEvent("ses_1", "ok") }] });
    const foundry = await makeFoundry(host);

    const result = await foundry.run("architect", { prompt: "x" });

    expect(result.status).toBe("completed");
    expect(result.usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      reported: false,
      attempts: 1,
    });
    expect(typeof result.usage?.durationMs).toBe("number");
  });

  it("records usage on an aborted run", async () => {
    const controller = new AbortController();
    const { host } = fakeHost({
      behaviors: { ses_1: { onPrompt: () => controller.abort() } },
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", signal: controller.signal }),
    );

    const terminal = events.at(-1);
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.status).toBe("aborted");
    expect(terminal.result.usage).toMatchObject({ reported: false, attempts: 1 });
  });

  it("records usage on an ordinary failure", async () => {
    const { host } = fakeHost({
      script: [{ event: failureEvent("ses_1", transientError) }],
    });
    const foundry = await makeFoundry(host, { retry: { attempts: 1 } });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    const terminal = events.at(-1);
    if (terminal?.type !== "run.failed") throw new Error("expected run.failed");
    expect(terminal.error.code).toBe("RUN_FAILED");
    expect(terminal.usage).toMatchObject({ reported: false, attempts: 1 });
  });

  it("records usage on a setup abort", async () => {
    const controller = new AbortController();
    const { host } = fakeHost({
      behaviors: { ses_1: { onSwitchModel: () => controller.abort() } },
    });
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", signal: controller.signal }),
    );

    const terminal = events.at(-1);
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.status).toBe("aborted");
    expect(terminal.result.usage).toBeDefined();
  });
});

describe("createFoundry capabilities rejection", () => {
  it("rejects capabilities in embedded mode before any host work", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", capabilities: { tools: ["read"] } }),
    );

    const error = failedTerminal(events);
    expect(error.code).toBe("INVALID_DESCRIPTOR");
    expect(error.message).toMatch(/isolated/i);
    expect(calls).toEqual([]);
  });

  it("rejects capabilities in client mode before any host work", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host, {
      runtime: { mode: "client", baseURL: "http://127.0.0.1:1" },
    });

    const events = await collect(
      foundry.stream("architect", { prompt: "x", capabilities: { paths: ["/workspace"] } }),
    );

    const error = failedTerminal(events);
    expect(error.code).toBe("INVALID_DESCRIPTOR");
    expect(error.message).toMatch(/isolated/i);
    expect(calls).toEqual([]);
  });

  it("rejects invalid capabilities in isolated mode before run.started", async () => {
    const { host, calls } = fakeHost();
    const model = { providerID: "anthropic", modelID: "claude-sonnet-4" };
    const foundry = await makeFoundry(host, {
      modelPolicy: { tiers: { fast: model, balanced: model, powerful: model }, defaultTier: "balanced" },
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
      },
    });

    const events = await collect(
      foundry.stream("architect", { prompt: "x", capabilities: { tools: ["nope"] } as never }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    const error = failedTerminal(events);
    expect(error.code).toBe("INVALID_DESCRIPTOR");
    expect(calls).toEqual([]);
  });
});

describe("createFoundry pricing onUnknownCost", () => {
  const model = { providerID: "anthropic", modelID: "claude-sonnet-4" };
  const singleModelPolicy = {
    tiers: { fast: model, balanced: model, powerful: model },
    defaultTier: "balanced" as const,
  };

  function isolatedWith(
    pricing: { onUnknownCost?: "warn" | "fail" } | undefined,
    override: Partial<FoundryConfig> = {},
  ) {
    return makeFoundry(fakeHost().host, {
      modelPolicy: singleModelPolicy,
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
        ...(pricing === undefined ? {} : { pricing }),
      },
      ...override,
    });
  }

  it("fails setup before any call when a selected model is unpriced under fail", async () => {
    const { host, calls, created, removed } = fakeHost();
    const foundry = await makeFoundry(host, {
      modelPolicy: singleModelPolicy,
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
        pricing: { onUnknownCost: "fail" },
      },
    });

    await expect(foundry.run("architect", { prompt: "x" })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      message: expect.stringContaining("anthropic/claude-sonnet-4"),
    });
    expect(calls).toEqual([]);
    expect(created).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("passes setup with a priced primary and an unpriced fallback under fail", async () => {
    const fallback = { providerID: "openai", modelID: "gpt-4o" };
    const { host, calls } = fakeHost({ models: [...defaultModels, fallback] });
    const foundry = await makeFoundry(host, {
      modelPolicy: {
        tiers: {
          fast: model,
          balanced: [model, fallback],
          powerful: model,
        },
        defaultTier: "balanced",
      },
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: {
          credentials: { anthropic: "test-key", openai: "test-key" },
        },
        pricing: { onUnknownCost: "fail" },
        modelMetadata: {
          anthropic: [
            {
              id: "claude-sonnet-4",
              contextWindow: 200_000,
              maxOutputTokens: 8_192,
              pricing: { input: 3, output: 15 },
            },
          ],
          openai: [
            {
              id: "gpt-4o",
              contextWindow: 128_000,
              maxOutputTokens: 16_384,
            },
          ],
        },
      },
    });

    const result = await foundry.run("architect", { prompt: "x" });

    expect(result.status).toBe("completed");
    expect(calls).toContain("prompt");
  });

  it("checks a per-run model override under fail", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host, {
      modelPolicy: singleModelPolicy,
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key", openai: "test-key" } },
        pricing: { onUnknownCost: "fail" },
        modelMetadata: {
          anthropic: [
            {
              id: "claude-sonnet-4",
              contextWindow: 200_000,
              maxOutputTokens: 8_192,
              pricing: { input: 3, output: 15 },
            },
          ],
          openai: [{ id: "gpt-4o", contextWindow: 128_000, maxOutputTokens: 16_384 }],
        },
      },
    });

    const result = await foundry.run("architect", { prompt: "x" });
    expect(result.status).toBe("completed");
    expect(calls).toContain("prompt");

    calls.length = 0;
    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        model: { providerID: "openai", modelID: "gpt-4o" },
      }),
    );
    const error = failedTerminal(events);
    expect(error.code).toBe("INVALID_DESCRIPTOR");
    expect(error.message).toContain("openai/gpt-4o");
    expect(error.message).not.toContain("anthropic/claude-sonnet-4");
    expect(calls).toEqual([]);
  });

  it("accepts a per-run override the route prices outside every policy tier", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host, {
      modelPolicy: singleModelPolicy,
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
        pricing: { onUnknownCost: "fail" },
        modelMetadata: {
          anthropic: [
            {
              id: "claude-sonnet-4",
              contextWindow: 200_000,
              maxOutputTokens: 8_192,
              pricing: { input: 3, output: 15 },
            },
            {
              id: "claude-opus-4-5",
              contextWindow: 200_000,
              maxOutputTokens: 8_192,
              pricing: { input: 15, output: 75 },
            },
          ],
        },
      },
    });

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        model: { providerID: "anthropic", modelID: "claude-opus-4-5" },
      }),
    );

    expect(events.some((event) => event.type === "run.failed")).toBe(false);
    expect(calls).toContain("prompt");
  });

  it("accepts an aliased model whose route declares its price", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host, {
      modelPolicy: singleModelPolicy,
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
        pricing: { onUnknownCost: "fail" },
        modelMetadata: {
          anthropic: [
            {
              id: "canonical-sonnet",
              aliases: ["claude-sonnet-4"],
              contextWindow: 200_000,
              maxOutputTokens: 8_192,
              pricing: { input: 3, output: 15 },
            },
          ],
        },
      },
    });

    const result = await foundry.run("architect", { prompt: "x" });
    expect(result.status).toBe("completed");
    expect(calls).toContain("prompt");
  });

  it("passes a declared-free model under fail without an unpriced warning", async () => {
    const { host, calls } = fakeHost({
      script: [
        {
          event: {
            type: "session.step.started",
            data: {
              sessionID: "ses_1",
              model: { providerID: "anthropic", id: "claude-sonnet-4" },
            },
          },
        },
        {
          event: {
            type: "session.usage.updated",
            data: {
              sessionID: "ses_1",
              cost: 0,
              tokens: {
                input: 100,
                output: 10,
                reasoning: 0,
                cache: { read: 0, write: 0 },
              },
            },
          },
        },
        { event: deltaEvent("ses_1", "ok") },
      ],
    });
    const foundry = await makeFoundry(host, {
      modelPolicy: singleModelPolicy,
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
        pricing: { onUnknownCost: "fail" },
        modelMetadata: {
          anthropic: [
            {
              id: "claude-sonnet-4",
              contextWindow: 200_000,
              maxOutputTokens: 8_192,
              pricing: { input: 0, output: 0 },
            },
          ],
        },
      },
    });

    const events = await collect(foundry.stream("architect", { prompt: "x" }));

    expect(calls).toContain("prompt");
    expect(events.some((event) => event.type === "run.usage.unpriced")).toBe(false);
    const terminal = events.at(-1);
    if (terminal?.type !== "run.completed") throw new Error("expected run.completed");
    expect(terminal.result.usage).toMatchObject({
      totalTokens: 110,
      cost: 0,
      costSource: "estimated",
    });
  });

  it("keeps warn as the default and runs an unpriced model", async () => {
    const foundry = await isolatedWith(undefined);
    const result = await foundry.run("architect", { prompt: "x" });
    expect(result.status).toBe("completed");

    const explicit = await isolatedWith({ onUnknownCost: "warn" });
    const warned = await explicit.run("architect", { prompt: "x" });
    expect(warned.status).toBe("completed");
  });

  it("does not enforce the policy in embedded or client mode", async () => {
    const embedded = await makeFoundry(fakeHost().host);
    const result = await embedded.run("architect", { prompt: "x" });
    expect(result.status).toBe("completed");

    const client = await makeFoundry(fakeHost().host, {
      runtime: { mode: "client", baseURL: "http://127.0.0.1:1", pricing: { onUnknownCost: "fail" } } as never,
    });
    const clientResult = await client.run("architect", { prompt: "x" });
    expect(clientResult.status).toBe("completed");
  });
});

describe("createFoundry mode", () => {
  it("reports embedded by default", async () => {
    const { host } = fakeHost();
    const foundry = await makeFoundry(host);

    expect(foundry.mode).toBe("embedded");
  });

  it("reports client from the runtime configuration", async () => {
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, {
      runtime: { mode: "client", baseURL: "http://127.0.0.1:1" },
    });

    expect(foundry.mode).toBe("client");
  });

  it("reports isolated from the runtime configuration", async () => {
    const { host } = fakeHost();
    const model = { providerID: "anthropic", modelID: "claude-sonnet-4" };
    const foundry = await makeFoundry(host, {
      modelPolicy: {
        tiers: { fast: model, balanced: model, powerful: model },
        defaultTier: "balanced",
      },
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
      },
    });

    expect(foundry.mode).toBe("isolated");
  });
});

describe("createFoundry host capture", () => {
  const repo = { dirty: true, status: " M a", changedFiles: ["a"] };

  it.each<[string, Partial<FoundryConfig>]>([
    ["embedded", {}],
    [
      "client",
      { runtime: { mode: "client", baseURL: "http://127.0.0.1:1" } },
    ],
  ])("captures in %s mode through the host sandbox", async (_label, config) => {
    const { host, calls, removed } = fakeHost();
    const requests: unknown[] = [];
    const foundry = await makeFoundry(host, config, {
      __captureRepoState: async (request: unknown) => {
        requests.push(request);
        return repo;
      },
    });

    const result = await foundry.run("architect", { prompt: "x", capture: ["head"] });

    expect(result.repo).toEqual(repo);
    expect(requests).toEqual([
      expect.objectContaining({
        capture: ["head"],
        config: { command: "docker", image: "foundry/isolated:dev", timeoutMs: 15_000 },
      }),
    ]);
    expect(calls).toContain("create");
    expect(removed).toEqual([]);
  });

  it("resolves captureSandbox overrides from the runtime config", async () => {
    const { host } = fakeHost();
    const requests: Array<{ config: unknown }> = [];
    const foundry = await makeFoundry(
      host,
      {
        runtime: {
          mode: "embedded",
          captureSandbox: {
            containerCommand: "podman",
            image: "example/capture:1",
            timeoutMs: 2_000,
          },
        },
      },
      {
        __captureRepoState: async (request: { config: unknown }) => {
          requests.push(request);
          return repo;
        },
      },
    );

    await foundry.run("architect", { prompt: "x", capture: "all" });

    expect(requests[0]?.config).toEqual({
      command: "podman",
      image: "example/capture:1",
      timeoutMs: 2_000,
    });
  });

  it("rejects an invalid captureSandbox config before any host work", async () => {
    const { host, calls } = fakeHost();

    await expect(
      makeFoundry(host, {
        runtime: { mode: "embedded", captureSandbox: { timeoutMs: 0 } },
      }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
    expect(calls).toEqual([]);
  });

  it("maps a host sandbox failure to REPO_STATE_FAILED and removes the session", async () => {
    const { host, removed } = fakeHost();
    const foundry = await makeFoundry(host, {}, {
      __captureRepoState: async () => {
        throw new FoundryError({
          code: "REPO_STATE_FAILED",
          kind: "environment",
          message: "sandbox failed",
        });
      },
    });

    const events = await collect(
      foundry.stream("architect", { prompt: "x", capture: "all" }),
    );

    expect(events.some((event) => event.type === "run.completed")).toBe(false);
    const error = failedTerminal(events);
    expect(error.code).toBe("REPO_STATE_FAILED");
    expect(error.kind).toBe("environment");
    expect(removed).toEqual(["ses_1"]);
  });

  it("rejects an invalid capture selection in embedded mode before run.started", async () => {
    const { host, calls } = fakeHost();
    const foundry = await makeFoundry(host);

    const events = await collect(
      foundry.stream("architect", { prompt: "x", capture: ["nope"] as never }),
    );

    expect(events.map((event) => event.type)).toEqual(["run.failed"]);
    const error = failedTerminal(events);
    expect(error.code).toBe("INVALID_DESCRIPTOR");
    expect(calls).toEqual([]);
  });
});

describe("createFoundry capture without a control channel", () => {
  it("fails with REPO_STATE_FAILED instead of silently skipping capture", async () => {
    const { host, calls, removed } = fakeHost();
    const model = { providerID: "anthropic", modelID: "claude-sonnet-4" };
    const foundry = await makeFoundry(host, {
      modelPolicy: {
        tiers: { fast: model, balanced: model, powerful: model },
        defaultTier: "balanced",
      },
      runtime: {
        mode: "isolated",
        workspace: process.cwd(),
        proxy: { credentials: { anthropic: "test-key" } },
      },
    });

    const events = await collect(
      foundry.stream("architect", { prompt: "x", capture: "all" }),
    );

    expect(events.some((event) => event.type === "run.completed")).toBe(false);
    const error = failedTerminal(events);
    expect(error.code).toBe("REPO_STATE_FAILED");
    expect(error.kind).toBe("environment");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("control channel");
    expect(calls).toContain("create");
    expect(removed).toEqual(["ses_1"]);
  });
});

describe("plugin run sinks", () => {
  function sinkPlugin(seen: SinkEvent[], id = "atypica.test") {
    return definePlugin({
      id,
      apiVersion: 1,
      sinks: [{ id: "sink", onEvent: (event) => seen.push(event) }],
    });
  }

  it("delivers run events with a run id and the same event objects", async () => {
    const seen: SinkEvent[] = [];
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, { plugins: [sinkPlugin(seen)] });

    const streamed: FoundryEvent[] = [];
    for await (const event of foundry.stream("architect", { prompt: "x" })) {
      streamed.push(event);
    }

    const runEvents = seen.filter(
      (event): event is Extract<SinkEvent, { scope: "run" }> => event.scope === "run",
    );
    expect(runEvents.map((event) => event.event.type)).toEqual(
      streamed.map((event) => event.type),
    );
    expect(runEvents.every((event) => event.runID === runEvents[0]?.runID)).toBe(true);
    runEvents.forEach((event, index) => expect(event.event).toBe(streamed[index]));

    const started = runEvents.find((event) => event.event.type === "run.started");
    if (started?.event.type !== "run.started") throw new Error("missing run.started");
    expect(started.runID).toBe(started.event.runID);
  });

  it("does not change a completed run when a sink throws", async () => {
    const errors: unknown[] = [];
    const plugin = definePlugin({
      id: "atypica.throw",
      apiVersion: 1,
      sinks: [
        {
          id: "thrower",
          onEvent: () => {
            throw new Error("boom");
          },
          onError: (error) => errors.push(error),
        },
      ],
    });
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, { plugins: [plugin] });

    const result = await foundry.run("architect", { prompt: "x" });

    expect(result.status).toBe("completed");
    expect(result.output).toBe("hi there");
    expect(errors.length).toBeGreaterThan(0);
  });

  it("gives sequential and concurrent runs distinct run ids", async () => {
    const seen: SinkEvent[] = [];
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, { plugins: [sinkPlugin(seen)] });

    await foundry.run("architect", { prompt: "first" });
    await foundry.run("architect", { prompt: "second" });
    await Promise.all([
      foundry.run("architect", { prompt: "third" }),
      foundry.run("architect", { prompt: "fourth" }),
    ]);

    const runIDs = new Set(
      seen
        .filter((event): event is Extract<SinkEvent, { scope: "run" }> => event.scope === "run")
        .map((event) => event.runID),
    );
    expect(runIDs.size).toBe(4);
  });

  it("stops sink delivery when a stream is abandoned", async () => {
    const seen: SinkEvent[] = [];
    const { host } = fakeHost({
      script: [
        {
          event: { type: "session.text.delta", data: { sessionID: "ses_1", delta: "late" } },
          afterMs: 25,
        },
        { event: succeededEvent() },
      ],
    });
    const foundry = await makeFoundry(host, { plugins: [sinkPlugin(seen)] });

    const iterator = foundry.stream("architect", { prompt: "x" })[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    const delivered = seen.length;
    await new Promise((resolve) => setTimeout(resolve, 70));

    expect(seen.length).toBe(delivered);
  });

  it("delivers a run.failed with a run id before run.started", async () => {
    const seen: SinkEvent[] = [];
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, { plugins: [sinkPlugin(seen)] });

    const events = await collect(
      foundry.stream("architect", {
        prompt: "x",
        capabilities: { tools: ["read"] },
      }),
    );

    expect(events[0]?.type).toBe("run.failed");
    const runEvents = seen.filter(
      (event): event is Extract<SinkEvent, { scope: "run" }> => event.scope === "run",
    );
    expect(runEvents).toHaveLength(1);
    expect(runEvents[0]?.event.type).toBe("run.failed");
    expect(runEvents[0]?.runID.length).toBeGreaterThan(0);
  });

  it("rejects provider routes in embedded mode before using the host", async () => {
    const { host } = fakeHost();
    const plugin = definePlugin({
      id: "atypica.route",
      apiVersion: 1,
      providerRoutes: [
        {
          providerID: "custom",
          baseURL: "https://api.example.com/v1",
          modelPaths: ["/chat/completions"],
          auth: { type: "bearer" },
          credential: "key",
        },
      ],
    });

    await expect(makeFoundry(host, { plugins: [plugin] })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
    });
  });
});

describe("plugin sink close", () => {
  function closePlugin(closed: string[], thrower = false) {
    return definePlugin({
      id: "atypica.close",
      apiVersion: 1,
      sinks: [
        {
          id: "a",
          onEvent: () => {},
          close: () => {
            closed.push("a");
            if (thrower) throw new Error("close boom");
          },
        },
        {
          id: "b",
          onEvent: () => {},
          close: () => {
            closed.push("b");
          },
        },
      ],
    });
  }

  it("closes sinks in config order even when no run happened", async () => {
    const closed: string[] = [];
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, { plugins: [closePlugin(closed)] });

    await foundry.close();

    expect(closed).toEqual(["a", "b"]);
  });

  it("closes sinks once when close is called twice", async () => {
    const closed: string[] = [];
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, { plugins: [closePlugin(closed)] });

    await foundry.close();
    await foundry.close();

    expect(closed).toEqual(["a", "b"]);
  });

  it("closes sinks when the host close throws", async () => {
    const closed: string[] = [];
    const { host } = fakeHost();
    host.close = async () => {
      throw new Error("host boom");
    };
    const foundry = await makeFoundry(host, { plugins: [closePlugin(closed)] });

    await expect(foundry.close()).rejects.toThrow("host boom");

    expect(closed).toEqual(["a", "b"]);
  });

  it("isolates a sink close error and still closes later sinks", async () => {
    const closed: string[] = [];
    const { host } = fakeHost();
    const foundry = await makeFoundry(host, { plugins: [closePlugin(closed, true)] });

    await expect(foundry.close()).resolves.toBeUndefined();

    expect(closed).toEqual(["a", "b"]);
  });

  it("delivers no sink events after close", async () => {
    const seen: SinkEvent[] = [];
    const { host } = fakeHost();
    const plugin = definePlugin({
      id: "atypica.after",
      apiVersion: 1,
      sinks: [{ id: "s", onEvent: (event) => seen.push(event) }],
    });
    const foundry = await makeFoundry(host, { plugins: [plugin] });

    await foundry.close();
    await foundry.run("architect", { prompt: "x" });

    expect(seen).toHaveLength(0);
  });
});

import { describe, expect, it } from "vitest";
import type { RawEvent, RunUsage } from "../../src/runtime/events";
import {
  addRunUsage,
  createAttemptUsageTracker,
  emptyRunUsage,
  sessionUsageFromInfo,
  usageToJson,
  type SessionUsage,
} from "../../src/runtime/usage";

function tokens(
  overrides: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  } = {},
): SessionUsage["tokens"] {
  return {
    input: overrides.input ?? 0,
    output: overrides.output ?? 0,
    reasoning: overrides.reasoning ?? 0,
    cache: { read: overrides.cache?.read ?? 0, write: overrides.cache?.write ?? 0 },
  };
}

function sessionUsage(cost = 0, value = tokens()): SessionUsage {
  return { cost, tokens: value };
}

function updated(cost: number, value = tokens()) {
  return { type: "session.usage.updated", data: { sessionID: "ses_1", cost, tokens: value } };
}

function recorded(cost: number, value = tokens()) {
  return { type: "session.usage.recorded", data: { sessionID: "ses_1", cost, tokens: value } };
}

function stepStarted(providerID = "anthropic", id = "claude-sonnet") {
  return {
    type: "session.step.started",
    data: { sessionID: "ses_1", model: { providerID, id } },
  };
}

function stepEnded(cost: number, value = tokens()) {
  return { type: "session.step.ended", data: { sessionID: "ses_1", cost, tokens: value } };
}

function stepFailed(cost?: number, value?: SessionUsage["tokens"]) {
  return { type: "session.step.failed", data: { sessionID: "ses_1", cost, tokens: value } };
}

function toolStarted(id: string, name: string) {
  return { type: "session.tool.input.started", data: { sessionID: "ses_1", id, name } };
}

function toolSuccess(id: string) {
  return { type: "session.tool.success", data: { sessionID: "ses_1", id } };
}

function toolFailed(id: string) {
  return { type: "session.tool.failed", data: { sessionID: "ses_1", id } };
}

describe("sessionUsageFromInfo", () => {
  it("maps a valid SessionInfo cost and token shape", () => {
    expect(
      sessionUsageFromInfo({
        id: "ses_1",
        cost: 1.25,
        tokens: tokens({ input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } }),
        extra: "ignored",
      }),
    ).toEqual({
      cost: 1.25,
      tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } },
    });
  });

  it("accepts zero cost and zero tokens", () => {
    expect(sessionUsageFromInfo({ cost: 0, tokens: tokens() })).toEqual(sessionUsage());
  });

  it("rejects non-objects", () => {
    for (const value of [undefined, null, "session", 42, true, [], ["cost"]]) {
      expect(sessionUsageFromInfo(value)).toBeUndefined();
    }
  });

  it("rejects a missing or non-finite cost", () => {
    expect(sessionUsageFromInfo({ tokens: tokens() })).toBeUndefined();
    expect(sessionUsageFromInfo({ cost: Number.NaN, tokens: tokens() })).toBeUndefined();
    expect(sessionUsageFromInfo({ cost: Number.POSITIVE_INFINITY, tokens: tokens() })).toBeUndefined();
    expect(sessionUsageFromInfo({ cost: "1.25", tokens: tokens() })).toBeUndefined();
  });

  it("rejects missing or malformed tokens", () => {
    expect(sessionUsageFromInfo({ cost: 1 })).toBeUndefined();
    expect(sessionUsageFromInfo({ cost: 1, tokens: null })).toBeUndefined();
    expect(sessionUsageFromInfo({ cost: 1, tokens: [] })).toBeUndefined();
    expect(
      sessionUsageFromInfo({ cost: 1, tokens: { input: 1, output: 2, reasoning: 3 } }),
    ).toBeUndefined();
    expect(
      sessionUsageFromInfo({
        cost: 1,
        tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4 } },
      }),
    ).toBeUndefined();
  });

  it("rejects non-finite or non-numeric token fields", () => {
    for (const field of ["input", "output", "reasoning"] as const) {
      expect(
        sessionUsageFromInfo({
          cost: 1,
          tokens: { ...tokens(), [field]: Number.NaN },
        }),
      ).toBeUndefined();
      expect(
        sessionUsageFromInfo({
          cost: 1,
          tokens: { ...tokens(), [field]: "1" },
        }),
      ).toBeUndefined();
    }
    for (const field of ["read", "write"] as const) {
      expect(
        sessionUsageFromInfo({
          cost: 1,
          tokens: { ...tokens(), cache: { ...tokens().cache, [field]: Number.POSITIVE_INFINITY } },
        }),
      ).toBeUndefined();
    }
  });
});

describe("emptyRunUsage", () => {
  it("returns zero usage that is not reported", () => {
    expect(emptyRunUsage()).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      cost: 0,
      turns: 0,
      reported: false,
    });
  });

  it("returns a fresh object each time", () => {
    const first = emptyRunUsage();
    first.inputTokens = 5;
    expect(emptyRunUsage().inputTokens).toBe(0);
  });
});

describe("addRunUsage", () => {
  const total: RunUsage = {
    inputTokens: 1,
    outputTokens: 2,
    reasoningTokens: 3,
    cacheReadTokens: 4,
    cacheWriteTokens: 5,
    cost: 1,
    turns: 1,
    durationMs: 100,
    model: { providerID: "anthropic", modelID: "claude-sonnet" },
    attempts: 1,
    tools: { read: { started: 1, completed: 0, failed: 0 } },
    reported: true,
  };

  const delta: RunUsage = {
    inputTokens: 10,
    outputTokens: 20,
    cost: 2,
    turns: 2,
    durationMs: 200,
    model: { providerID: "openai", modelID: "gpt" },
    attempts: 2,
    tools: {
      read: { started: 0, completed: 1, failed: 0 },
      write: { started: 1, completed: 0, failed: 1 },
    },
    reported: false,
  };

  it("sums token, cost, turn, attempt and tool fields and keeps the later model", () => {
    expect(addRunUsage(total, delta)).toEqual({
      inputTokens: 11,
      outputTokens: 22,
      reasoningTokens: 3,
      cacheReadTokens: 4,
      cacheWriteTokens: 5,
      totalTokens: 45,
      cost: 3,
      turns: 3,
      attempts: 3,
      model: { providerID: "openai", modelID: "gpt" },
      tools: {
        read: { started: 1, completed: 1, failed: 0 },
        write: { started: 1, completed: 0, failed: 1 },
      },
      reported: true,
    });
  });

  it("ignores durationMs", () => {
    expect(addRunUsage(total, delta).durationMs).toBeUndefined();
  });

  it("keeps the earlier model when the delta has none", () => {
    expect(addRunUsage(total, { ...delta, model: undefined }).model).toEqual(total.model);
  });

  it("defaults missing optional numeric fields to zero", () => {
    expect(
      addRunUsage({ inputTokens: 1, outputTokens: 2, cost: 0 }, { inputTokens: 3, outputTokens: 4, cost: 0 }),
    ).toEqual({
      inputTokens: 4,
      outputTokens: 6,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 10,
      cost: 0,
      turns: 0,
      attempts: 0,
      reported: false,
    });
  });

  it("or-combines reported and does not mutate its inputs", () => {
    const left: RunUsage = { inputTokens: 0, outputTokens: 0, cost: 0, reported: true };
    const right: RunUsage = { inputTokens: 0, outputTokens: 0, cost: 0, reported: false };
    expect(addRunUsage(left, right).reported).toBe(true);

    const tools = { read: { started: 1, completed: 0, failed: 0 } };
    addRunUsage({ inputTokens: 0, outputTokens: 0, cost: 0, tools }, {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      tools: { read: { started: 0, completed: 1, failed: 0 } },
    });
    expect(tools).toEqual({ read: { started: 1, completed: 0, failed: 0 } });
  });

  it("folds costSource worst-wins in addRunUsage", () => {
    const unreported = { ...emptyRunUsage(), inputTokens: 5, costSource: "unreported" as const };
    const estimated = { ...emptyRunUsage(), inputTokens: 5, cost: 1, costSource: "estimated" as const };
    expect(addRunUsage(unreported, estimated).costSource).toBe("unreported");
    expect(addRunUsage(estimated, unreported).costSource).toBe("unreported");
  });

  it("keeps costSource undefined when no source was seen", () => {
    expect(addRunUsage(emptyRunUsage(), emptyRunUsage()).costSource).toBeUndefined();
  });
});

describe("usageToJson", () => {
  it("serializes every defined field including nested tool counts", () => {
    const usage: RunUsage = {
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 1,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
      totalTokens: 21,
      cost: 0.5,
      turns: 2,
      durationMs: 1000,
      model: { providerID: "anthropic", modelID: "claude-sonnet" },
      attempts: 1,
      tools: { read: { started: 2, completed: 1, failed: 0 } },
      reported: true,
      wrapUp: true,
    };
    expect(usageToJson(usage)).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 1,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
      totalTokens: 21,
      cost: 0.5,
      turns: 2,
      durationMs: 1000,
      model: { providerID: "anthropic", modelID: "claude-sonnet" },
      attempts: 1,
      tools: { read: { started: 2, completed: 1, failed: 0 } },
      reported: true,
      wrapUp: true,
    });
  });

  it("preserves costSource", () => {
    expect(
      usageToJson({ inputTokens: 1, outputTokens: 2, cost: 0, costSource: "unreported" }),
    ).toMatchObject({ costSource: "unreported" });
  });

  it("omits absent optional fields and computes a missing total", () => {
    expect(usageToJson({ inputTokens: 1, outputTokens: 2, cost: 0 })).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      cost: 0,
      reported: false,
    });
  });
});

describe("AttemptUsageTracker", () => {
  it("uses an explicit zero baseline and reports zero before any value", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    expect(tracker.snapshot()).toEqual(emptyRunUsage());
  });

  it("keeps the latest cumulative value instead of summing updates", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(updated(0.5, tokens({ input: 10 })));
    tracker.observe(updated(0.8, tokens({ input: 20 })));
    expect(tracker.snapshot()).toMatchObject({ cost: 0.8, inputTokens: 20, reported: true });
  });

  it("does not regress when a later cumulative value is lower", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(updated(0.4, tokens({ input: 100 })));
    tracker.observe(updated(0.3, tokens({ input: 80 })));
    expect(tracker.snapshot()).toMatchObject({
      cost: 0.4,
      inputTokens: 100,
      totalTokens: 100,
      reported: true,
    });
  });

  it("subtracts an explicit reused-session baseline", () => {
    const tracker = createAttemptUsageTracker(
      sessionUsage(2, tokens({ input: 100, output: 50, cache: { read: 10 } })),
    );
    tracker.observe(
      updated(2.5, tokens({ input: 130, output: 60, cache: { read: 15 } })),
    );
    expect(tracker.snapshot()).toMatchObject({
      cost: 0.5,
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 5,
      totalTokens: 45,
      reported: true,
    });
  });

  it("treats the first cumulative value as the baseline when none is supplied", () => {
    const tracker = createAttemptUsageTracker(undefined);
    expect(tracker.snapshot()).toEqual(emptyRunUsage());

    tracker.observe(updated(5, tokens({ input: 100 })));
    expect(tracker.snapshot()).toEqual({
      ...emptyRunUsage(),
      reported: true,
    });

    tracker.observe(updated(5.5, tokens({ input: 120 })));
    expect(tracker.snapshot()).toMatchObject({
      cost: 0.5,
      inputTokens: 20,
      totalTokens: 20,
      reported: true,
    });
  });

  it("reports true for a zero cumulative value", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(updated(0, tokens()));
    expect(tracker.snapshot()).toEqual({ ...emptyRunUsage(), reported: true });
  });

  it("falls back to step and recorded events when cumulative events are absent", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(recorded(1, tokens({ input: 4 })));
    tracker.observe(stepFailed(2, tokens({ input: 6 })));
    tracker.observe(stepEnded(3, tokens({ output: 8, reasoning: 2 })));
    expect(tracker.snapshot()).toMatchObject({
      cost: 6,
      inputTokens: 10,
      outputTokens: 8,
      reasoningTokens: 2,
      totalTokens: 20,
      reported: true,
    });
  });

  it("does not report a failed step without cost or tokens", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(stepFailed());
    expect(tracker.snapshot()).toEqual(emptyRunUsage());
  });

  it("reports a zero-valued fallback source", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(stepEnded(0, tokens()));
    expect(tracker.snapshot()).toEqual({ ...emptyRunUsage(), reported: true });
  });

  it("counts turns and maps the latest step model", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(stepStarted("anthropic", "claude-sonnet"));
    tracker.observe(stepStarted("openai", "gpt"));
    expect(tracker.snapshot()).toMatchObject({
      turns: 2,
      model: { providerID: "openai", modelID: "gpt" },
    });
  });

  it("takes the monotonic maximum of cumulative, fallback and final values", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(stepEnded(0.4, tokens({ input: 100 })));
    tracker.observe(updated(0.1, tokens({ input: 10 })));
    expect(tracker.snapshot()).toMatchObject({ cost: 0.4, inputTokens: 100 });

    expect(tracker.reconcile(sessionUsage(0.05, tokens({ input: 5 })))).toMatchObject({
      cost: 0.4,
      inputTokens: 100,
      reported: true,
    });
  });

  it("lets a cumulative delta above the fallback win", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(stepEnded(0.1, tokens({ input: 10 })));
    tracker.observe(updated(0.4, tokens({ input: 100 })));
    expect(tracker.snapshot()).toMatchObject({
      cost: 0.4,
      inputTokens: 100,
      totalTokens: 100,
      reported: true,
    });
  });

  it("keeps reconciled values in a later snapshot", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(updated(0.4, tokens({ input: 100 })));
    expect(tracker.reconcile(sessionUsage(0.8, tokens({ input: 200 })))).toMatchObject({
      cost: 0.8,
      inputTokens: 200,
      reported: true,
    });
    expect(tracker.snapshot()).toMatchObject({
      cost: 0.8,
      inputTokens: 200,
      totalTokens: 200,
      reported: true,
    });
  });

  it("reconciles to the final cumulative delta when it is higher", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(updated(0.5, tokens({ input: 10 })));
    expect(tracker.reconcile(sessionUsage(0.8, tokens({ input: 20 })))).toMatchObject({
      cost: 0.8,
      inputTokens: 20,
      reported: true,
    });
  });

  it("uses the snapshot when the final value is unavailable", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(updated(0.5, tokens({ input: 10 })));
    expect(tracker.reconcile(undefined)).toMatchObject({ cost: 0.5, inputTokens: 10 });
  });

  it("records zeros when neither the live nor the final source is available", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    expect(tracker.reconcile(undefined)).toEqual(emptyRunUsage());
  });

  it("uses the final value as the baseline when no cumulative value ever arrived", () => {
    const tracker = createAttemptUsageTracker(undefined);
    expect(tracker.reconcile(sessionUsage(5, tokens({ input: 100 })))).toEqual({
      ...emptyRunUsage(),
      reported: true,
    });
  });

  it("keeps fallback usage when the final value is the first baseline", () => {
    const tracker = createAttemptUsageTracker(undefined);
    tracker.observe(stepEnded(0.2, tokens({ input: 10 })));
    expect(tracker.reconcile(sessionUsage(5, tokens({ input: 100 })))).toMatchObject({
      cost: 0.2,
      inputTokens: 10,
      reported: true,
    });
  });

  it("computes totalTokens across two steps", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(stepEnded(1, tokens({ input: 10, output: 5 })));
    tracker.observe(
      stepEnded(
        2,
        tokens({ input: 20, output: 7, reasoning: 1, cache: { read: 2, write: 3 } }),
      ),
    );
    const usage = tracker.reconcile(undefined);
    expect(usage).toMatchObject({ cost: 3, totalTokens: 48 });
    expect(usage.totalTokens).toBe(
      usage.inputTokens +
        usage.outputTokens +
        (usage.reasoningTokens ?? 0) +
        (usage.cacheReadTokens ?? 0) +
        (usage.cacheWriteTokens ?? 0),
    );
  });

  it("deduplicates tool counts by call id and phase", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(toolStarted("t1", "read"));
    tracker.observe(toolStarted("t1", "read"));
    tracker.observe(toolSuccess("t1"));
    tracker.observe(toolSuccess("t1"));
    tracker.observe(toolStarted("t2", "write"));
    tracker.observe(toolFailed("t2"));

    expect(tracker.snapshot().tools).toEqual({
      read: { started: 1, completed: 1, failed: 0 },
      write: { started: 1, completed: 0, failed: 1 },
    });
  });

  it("counts distinct call ids separately", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(toolStarted("t1", "read"));
    tracker.observe(toolStarted("t2", "read"));
    tracker.observe(toolSuccess("t1"));
    expect(tracker.snapshot().tools).toEqual({
      read: { started: 2, completed: 1, failed: 0 },
    });
  });

  it("does not count tool parts in content updates again", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(toolStarted("t1", "read"));
    tracker.observe({
      type: "session.message.content.updated",
      data: {
        sessionID: "ses_1",
        content: [
          {
            type: "tool",
            id: "t1",
            name: "read",
            state: { status: "completed", content: [] },
          },
        ],
      },
    });
    tracker.observe(toolSuccess("t1"));
    expect(tracker.snapshot().tools).toEqual({
      read: { started: 1, completed: 1, failed: 0 },
    });
  });

  it("attributes a completion without a start to an unknown tool", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(toolSuccess("orphan"));
    expect(tracker.snapshot().tools).toEqual({
      unknown: { started: 0, completed: 1, failed: 0 },
    });
  });

  it("marks a token-using step with non-zero cost as estimated", () => {
    const t = createAttemptUsageTracker(undefined);
    t.observe({ type: "session.step.started", data: { model: { providerID: "vertex", id: "claude-sonnet-5-5" } } } as RawEvent);
    t.observe(updated(0, tokens()));
    t.observe(updated(0.42, tokens({ input: 100, output: 10 })));
    expect(t.snapshot().costSource).toBe("estimated");
  });

  it("marks tokens with zero cost as unreported", () => {
    const t = createAttemptUsageTracker(undefined);
    t.observe({ type: "session.step.started", data: { model: { providerID: "vertex", id: "mystery" } } } as RawEvent);
    t.observe(updated(0, tokens()));
    t.observe(updated(0, tokens({ input: 100, output: 10 })));
    expect(t.snapshot().costSource).toBe("unreported");
  });

  it("marks declared-free zero-cost tokens as estimated", () => {
    const t = createAttemptUsageTracker(undefined, new Set(["vertex/free"]));
    t.observe(stepStarted("vertex", "free"));
    t.observe(updated(0, tokens()));
    t.observe(updated(0, tokens({ input: 100, output: 10 })));
    expect(t.snapshot()).toMatchObject({ cost: 0, costSource: "estimated" });
  });

  it("uses the current declared-free model for fallback usage", () => {
    const t = createAttemptUsageTracker(sessionUsage(), new Set(["vertex/free"]));
    t.observe(stepStarted("vertex", "free"));
    t.observe(stepEnded(0, tokens({ input: 100, output: 10 })));
    expect(t.snapshot()).toMatchObject({ cost: 0, costSource: "estimated" });
  });

  it("keeps non-zero cost estimated for a declared-free model", () => {
    const t = createAttemptUsageTracker(undefined, new Set(["vertex/free"]));
    t.observe(stepStarted("vertex", "free"));
    t.observe(updated(0, tokens()));
    t.observe(updated(0.25, tokens({ input: 100, output: 10 })));
    expect(t.snapshot()).toMatchObject({ cost: 0.25, costSource: "estimated" });
  });

  it("leaves costSource undefined for a run with no tokens", () => {
    const t = createAttemptUsageTracker(undefined);
    t.observe(updated(0, tokens()));
    expect(t.snapshot().costSource).toBeUndefined();
  });

  it("leaves costSource undefined when the delta carries no tokens", () => {
    const t = createAttemptUsageTracker(undefined);
    t.observe(updated(5, tokens({ input: 100, output: 10 })));
    expect(t.snapshot().costSource).toBeUndefined();
  });

  it("keeps turns and tools independent of usage reporting", () => {
    const tracker = createAttemptUsageTracker(sessionUsage());
    tracker.observe(stepStarted());
    tracker.observe(toolStarted("t1", "read"));
    expect(tracker.snapshot()).toMatchObject({
      turns: 1,
      reported: false,
      tools: { read: { started: 1, completed: 0, failed: 0 } },
    });
  });
});

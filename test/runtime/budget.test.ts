import { describe, expect, it } from "vitest";
import {
  approachingDimension,
  composeBudgets,
  divideBudget,
  exceededDimension,
  isBudgetExhausted,
  remainingBudget,
  validateBudget,
  type Budget,
} from "../../src/runtime/budget";
import { type RunUsage } from "../../src/runtime/events";
import { FoundryError } from "../../src/runtime/errors";
import { emptyRunUsage } from "../../src/runtime/usage";

function expectInvalid(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(FoundryError);
    expect((error as FoundryError).code).toBe("INVALID_DESCRIPTOR");
    return;
  }
  throw new Error("expected INVALID_DESCRIPTOR");
}

function usage(overrides: Partial<RunUsage> = {}): RunUsage {
  return { inputTokens: 0, outputTokens: 0, cost: 0, ...overrides };
}

describe("validateBudget", () => {
  it("accepts a single dimension", () => {
    expect(validateBudget({ maxCost: 1.5 })).toEqual({ maxCost: 1.5 });
    expect(validateBudget({ maxTokens: 100 })).toEqual({ maxTokens: 100 });
    expect(validateBudget({ maxTurns: 3 })).toEqual({ maxTurns: 3 });
    expect(validateBudget({ maxDurationMs: 60_000 })).toEqual({ maxDurationMs: 60_000 });
  });

  it("accepts all dimensions together", () => {
    const budget = { maxCost: 2, maxTokens: 1000, maxTurns: 5, maxDurationMs: 30_000 };
    expect(validateBudget(budget)).toEqual(budget);
  });

  it("accepts maxCost: 0 (no spend)", () => {
    expect(validateBudget({ maxCost: 0 })).toEqual({ maxCost: 0 });
  });

  it("rejects an empty object", () => {
    expectInvalid(() => validateBudget({}));
  });

  it("rejects budgets whose dimensions are all explicitly undefined", () => {
    expectInvalid(() => validateBudget({ maxCost: undefined }));
    expectInvalid(() =>
      validateBudget({
        maxCost: undefined,
        maxTokens: undefined,
        maxTurns: undefined,
        maxDurationMs: undefined,
      }),
    );
  });

  it("rejects prototype keys and inherited dimensions", () => {
    expectInvalid(() => validateBudget(JSON.parse('{"__proto__":{"maxCost":-1}}')));
    expectInvalid(() => validateBudget(Object.create({ maxCost: 1 })));
  });

  it("rejects non-object inputs", () => {
    for (const input of [undefined, null, "budget", 42, true, [], ["maxCost"]]) {
      expectInvalid(() => validateBudget(input));
    }
  });

  it("rejects unknown keys", () => {
    expectInvalid(() => validateBudget({ maxSpend: 1 }));
    expectInvalid(() => validateBudget({ maxCost: 1, extra: true }));
  });

  it("rejects non-finite values", () => {
    expectInvalid(() => validateBudget({ maxCost: Number.NaN }));
    expectInvalid(() => validateBudget({ maxCost: Number.POSITIVE_INFINITY }));
    expectInvalid(() => validateBudget({ maxCost: Number.NEGATIVE_INFINITY }));
    expectInvalid(() => validateBudget({ maxTokens: Number.POSITIVE_INFINITY }));
    expectInvalid(() => validateBudget({ maxTurns: Number.NaN }));
    expectInvalid(() => validateBudget({ maxDurationMs: Number.NEGATIVE_INFINITY }));
  });

  it("rejects negative cost values", () => {
    expectInvalid(() => validateBudget({ maxCost: -0.01 }));
  });

  it("rejects non-number values", () => {
    expectInvalid(() => validateBudget({ maxCost: "1" }));
    expectInvalid(() => validateBudget({ maxTokens: "100" }));
    expectInvalid(() => validateBudget({ maxTurns: null }));
    expectInvalid(() => validateBudget({ maxDurationMs: true }));
  });

  it("rejects zero, negative and non-integer token limits", () => {
    expectInvalid(() => validateBudget({ maxTokens: 0 }));
    expectInvalid(() => validateBudget({ maxTokens: -1 }));
    expectInvalid(() => validateBudget({ maxTokens: 1.5 }));
  });

  it("rejects zero, negative and non-integer turn limits", () => {
    expectInvalid(() => validateBudget({ maxTurns: 0 }));
    expectInvalid(() => validateBudget({ maxTurns: -1 }));
    expectInvalid(() => validateBudget({ maxTurns: 1.5 }));
  });

  it("rejects zero, negative and non-integer duration limits", () => {
    expectInvalid(() => validateBudget({ maxDurationMs: 0 }));
    expectInvalid(() => validateBudget({ maxDurationMs: -1 }));
    expectInvalid(() => validateBudget({ maxDurationMs: 1.5 }));
  });
});

describe("composeBudgets", () => {
  it("returns undefined when no budget is defined", () => {
    expect(composeBudgets()).toBeUndefined();
    expect(composeBudgets(undefined, undefined)).toBeUndefined();
    expect(composeBudgets({}, undefined)).toBeUndefined();
  });

  it("returns the single defined budget", () => {
    const budget: Budget = { maxCost: 5, maxTurns: 2 };
    expect(composeBudgets(budget)).toEqual(budget);
    expect(composeBudgets(undefined, budget)).toEqual(budget);
  });

  it("takes the minimum per dimension across two budgets", () => {
    expect(
      composeBudgets(
        { maxCost: 5, maxTokens: 1000, maxTurns: 4 },
        { maxCost: 2, maxTokens: 2000, maxDurationMs: 1000 },
      ),
    ).toEqual({ maxCost: 2, maxTokens: 1000, maxTurns: 4, maxDurationMs: 1000 });
  });

  it("takes the minimum per dimension across three budgets including undefined", () => {
    expect(
      composeBudgets(
        { maxCost: 10, maxTokens: 500 },
        undefined,
        { maxCost: 3, maxTokens: 900, maxTurns: 7 },
        { maxDurationMs: 5000, maxTurns: 2 },
      ),
    ).toEqual({ maxCost: 3, maxTokens: 500, maxTurns: 2, maxDurationMs: 5000 });
  });

  it("keeps a zero limit as the minimum", () => {
    expect(composeBudgets({ maxCost: 0 }, { maxCost: 5 })).toEqual({ maxCost: 0 });
    expect(composeBudgets({ maxCost: 0 }, { maxTokens: 5 })).toEqual({
      maxCost: 0,
      maxTokens: 5,
    });
  });
});

describe("divideBudget", () => {
  it("splits additive dimensions and leaves duration shared", () => {
    expect(
      divideBudget(
        { maxCost: 10, maxTokens: 100, maxTurns: 8, maxDurationMs: 5_000 },
        4,
      ),
    ).toEqual({ maxCost: 2.5, maxTokens: 25, maxTurns: 2, maxDurationMs: 5_000 });
  });

  it("keeps zero token and turn shares", () => {
    expect(divideBudget({ maxTokens: 2, maxTurns: 1 }, 4)).toEqual({
      maxTokens: 0,
      maxTurns: 0,
    });
  });

  it("returns the original budget for one consumer or undefined", () => {
    const budget = { maxTokens: 10 };
    expect(divideBudget(budget, 1)).toBe(budget);
    expect(divideBudget(undefined, 4)).toBeUndefined();
  });
});

describe("exceededDimension", () => {
  it("trips maxCost at or over the limit, including a zero limit at zero use", () => {
    expect(exceededDimension({ maxCost: 0 }, usage())).toBe("maxCost");
    expect(exceededDimension({ maxCost: 1 }, usage({ cost: 0.99 }))).toBeUndefined();
    expect(exceededDimension({ maxCost: 1 }, usage({ cost: 1 }))).toBe("maxCost");
    expect(exceededDimension({ maxCost: 1 }, usage({ cost: 1.01 }))).toBe("maxCost");
  });

  it("does not trip maxCost on an unreported cost", () => {
    const used = {
      ...emptyRunUsage(),
      inputTokens: 1_000,
      cost: 0,
      costSource: "unreported" as const,
    };
    expect(exceededDimension({ maxCost: 0.01 }, used)).toBeUndefined();
  });

  it("still refuses with maxCost 0 when cost is unreported", () => {
    const used = {
      ...emptyRunUsage(),
      inputTokens: 1_000,
      cost: 0,
      costSource: "unreported" as const,
    };
    expect(exceededDimension({ maxCost: 0 }, used)).toBe("maxCost");
  });

  it("trips maxCost normally when cost is estimated", () => {
    const used = { ...emptyRunUsage(), cost: 0.5, costSource: "estimated" as const };
    expect(exceededDimension({ maxCost: 0.1 }, used)).toBe("maxCost");
  });

  it("skips maxCost on unreported cost even when the recorded cost clears the limit", () => {
    const used = { ...emptyRunUsage(), cost: 0.5, costSource: "unreported" as const };
    expect(exceededDimension({ maxCost: 0.1 }, used)).toBeUndefined();
  });

  it("keeps the existing maxCost behaviour when costSource is absent", () => {
    expect(exceededDimension({ maxCost: 0.1 }, usage({ cost: 0.05 }))).toBeUndefined();
    expect(exceededDimension({ maxCost: 0.1 }, usage({ cost: 0.1 }))).toBe("maxCost");
    expect(exceededDimension({ maxCost: 0 }, usage())).toBe("maxCost");
  });

  it("trips maxTokens at or over the limit", () => {
    expect(exceededDimension({ maxTokens: 10 }, usage({ inputTokens: 9 }))).toBeUndefined();
    expect(exceededDimension({ maxTokens: 10 }, usage({ inputTokens: 10 }))).toBe("maxTokens");
    expect(exceededDimension({ maxTokens: 10 }, usage({ inputTokens: 11 }))).toBe("maxTokens");
  });

  it("trips maxTurns at or over the limit", () => {
    expect(exceededDimension({ maxTurns: 2 }, usage({ turns: 1 }))).toBeUndefined();
    expect(exceededDimension({ maxTurns: 2 }, usage({ turns: 2 }))).toBe("maxTurns");
    expect(exceededDimension({ maxTurns: 2 }, usage())).toBeUndefined();
  });

  it("trips maxDurationMs at or over the limit", () => {
    expect(exceededDimension({ maxDurationMs: 1000 }, usage({ durationMs: 999 }))).toBeUndefined();
    expect(exceededDimension({ maxDurationMs: 1000 }, usage({ durationMs: 1000 }))).toBe(
      "maxDurationMs",
    );
    expect(exceededDimension({ maxDurationMs: 1000 }, usage())).toBeUndefined();
  });

  it("uses totalTokens when present and otherwise sums every token field", () => {
    const used = usage({
      inputTokens: 1,
      outputTokens: 2,
      reasoningTokens: 3,
      cacheReadTokens: 4,
      cacheWriteTokens: 5,
    });
    expect(exceededDimension({ maxTokens: 15 }, used)).toBe("maxTokens");
    expect(exceededDimension({ maxTokens: 16 }, used)).toBeUndefined();
    expect(exceededDimension({ maxTokens: 4 }, { ...used, totalTokens: 4 })).toBe("maxTokens");
    expect(exceededDimension({ maxTokens: 5 }, { ...used, totalTokens: 4 })).toBeUndefined();
  });

  it("treats missing optional token fields as zero", () => {
    expect(exceededDimension({ maxTokens: 3 }, usage({ inputTokens: 1, outputTokens: 2 }))).toBe(
      "maxTokens",
    );
    expect(exceededDimension({ maxTokens: 4 }, usage({ inputTokens: 1, outputTokens: 2 }))).toBe(
      undefined,
    );
  });

  it("reports the first dimension in cost, token, turn, duration order", () => {
    expect(
      exceededDimension(
        { maxCost: 1, maxTokens: 1, maxTurns: 1, maxDurationMs: 1 },
        usage({ cost: 1, inputTokens: 1, turns: 1, durationMs: 1 }),
      ),
    ).toBe("maxCost");
    expect(
      exceededDimension(
        { maxTokens: 1, maxTurns: 1, maxDurationMs: 1 },
        usage({ inputTokens: 1, turns: 1, durationMs: 1 }),
      ),
    ).toBe("maxTokens");
  });
});

describe("remainingBudget", () => {
  it("returns undefined when there is no budget or no dimension", () => {
    expect(remainingBudget(undefined, usage())).toBeUndefined();
    expect(remainingBudget({}, usage())).toBeUndefined();
  });

  it("subtracts and clamps each dimension at zero", () => {
    expect(
      remainingBudget(
        { maxCost: 5, maxTokens: 100, maxTurns: 4, maxDurationMs: 10_000 },
        usage({ cost: 2, inputTokens: 30, turns: 1, durationMs: 2500 }),
      ),
    ).toEqual({ maxCost: 3, maxTokens: 70, maxTurns: 3, maxDurationMs: 7500 });
    expect(
      remainingBudget(
        { maxCost: 5, maxTokens: 100, maxTurns: 4, maxDurationMs: 10_000 },
        usage({ cost: 6, inputTokens: 200, turns: 9, durationMs: 20_000 }),
      ),
    ).toEqual({ maxCost: 0, maxTokens: 0, maxTurns: 0, maxDurationMs: 0 });
  });

  it("uses totalTokens when present and otherwise sums every token field", () => {
    const used = usage({
      inputTokens: 1,
      outputTokens: 2,
      reasoningTokens: 3,
      cacheReadTokens: 4,
      cacheWriteTokens: 5,
    });
    expect(remainingBudget({ maxTokens: 20 }, used)).toEqual({ maxTokens: 5 });
    expect(remainingBudget({ maxTokens: 20 }, { ...used, totalTokens: 6 })).toEqual({
      maxTokens: 14,
    });
  });

  it("keeps a zero limit at zero remaining", () => {
    expect(remainingBudget({ maxCost: 0 }, usage())).toEqual({ maxCost: 0 });
  });

  it("returns full turn and duration limits when usage omits them", () => {
    expect(remainingBudget({ maxTurns: 4, maxDurationMs: 10_000 }, usage())).toEqual({
      maxTurns: 4,
      maxDurationMs: 10_000,
    });
  });
});

describe("isBudgetExhausted", () => {
  it("is true when any dimension is at or over its limit", () => {
    expect(isBudgetExhausted({ maxCost: 0 }, usage())).toBe(true);
    expect(isBudgetExhausted({ maxTokens: 5 }, usage({ inputTokens: 5 }))).toBe(true);
    expect(isBudgetExhausted({ maxTurns: 1 }, usage({ turns: 1 }))).toBe(true);
    expect(isBudgetExhausted({ maxDurationMs: 1 }, usage({ durationMs: 1 }))).toBe(true);
  });

  it("is false when every dimension is under its limit", () => {
    expect(
      isBudgetExhausted(
        { maxCost: 5, maxTokens: 100, maxTurns: 4, maxDurationMs: 10_000 },
        usage({ cost: 1, inputTokens: 10, turns: 1, durationMs: 1000 }),
      ),
    ).toBe(false);
    expect(isBudgetExhausted({}, usage())).toBe(false);
  });
});

describe("budget wrap-up", () => {
  it("validates the threshold and prompt", () => {
    expect(validateBudget({ maxDurationMs: 1000, wrapUp: { at: 0.85 } })).toEqual({
      maxDurationMs: 1000,
      wrapUp: { at: 0.85 },
    });
    expect(
      validateBudget({
        maxCost: 1,
        wrapUp: { at: 0.5, prompt: "finish now" },
      }),
    ).toEqual({ maxCost: 1, wrapUp: { at: 0.5, prompt: "finish now" } });

    for (const wrapUp of [
      { at: 0 },
      { at: 1 },
      { at: -0.1 },
      { at: 1.1 },
      { at: Number.NaN },
      { at: 0.5, prompt: "" },
      { at: 0.5, extra: true },
      "early",
    ]) {
      expectInvalid(() => validateBudget({ maxCost: 1, wrapUp }));
    }
  });

  it("composes the earliest wrap-up and preserves it when dividing", () => {
    expect(
      composeBudgets(
        { maxCost: 1, wrapUp: { at: 0.8 } },
        { maxTokens: 100, wrapUp: { at: 0.6, prompt: "stop" } },
      ),
    ).toEqual({
      maxCost: 1,
      maxTokens: 100,
      wrapUp: { at: 0.6, prompt: "stop" },
    });

    expect(divideBudget({ maxCost: 2, wrapUp: { at: 0.85 } }, 2)).toEqual({
      maxCost: 1,
      wrapUp: { at: 0.85 },
    });
  });

  it("reports the first dimension approaching the threshold", () => {
    const budget = {
      maxCost: 1,
      maxTokens: 100,
      maxTurns: 10,
      maxDurationMs: 1000,
    };
    expect(
      approachingDimension(
        budget,
        usage({ cost: 0.9, totalTokens: 10, turns: 1, durationMs: 100 }),
        0.85,
      ),
    ).toBe("maxCost");
    expect(
      approachingDimension(
        budget,
        usage({ cost: 0.1, totalTokens: 90, turns: 1, durationMs: 100 }),
        0.85,
      ),
    ).toBe("maxTokens");
    expect(
      approachingDimension(
        budget,
        usage({ cost: 0.1, totalTokens: 10, turns: 9, durationMs: 100 }),
        0.85,
      ),
    ).toBe("maxTurns");
    expect(
      approachingDimension(
        budget,
        usage({ cost: 0.1, totalTokens: 10, turns: 1, durationMs: 900 }),
        0.85,
      ),
    ).toBe("maxDurationMs");
    expect(
      approachingDimension(
        budget,
        usage({ cost: 0.1, totalTokens: 10, turns: 1, durationMs: 100 }),
        0.85,
      ),
    ).toBeUndefined();
    expect(
      approachingDimension({ maxCost: 0 }, usage({ cost: 0 }), 0.85),
    ).toBeUndefined();
  });
});

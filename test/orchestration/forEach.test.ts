import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAgent } from "../../src/descriptors/agent";
import type { FoundryEvent, RunInput, RunUsage } from "../../src/runtime/events";
import { FoundryError } from "../../src/runtime/errors";
import type { Foundry } from "../../src/runtime/foundry";
import { defineWorkflow } from "../../src/orchestration/workflow";
import { runWorkflow, streamWorkflow } from "../../src/orchestration/run";
import type { WorkflowEvent } from "../../src/orchestration/events";

type Handler = (input: RunInput) => FoundryEvent[] | Promise<FoundryEvent[]>;

function completed(output: string, usage?: RunUsage): FoundryEvent[] {
  return [
    { type: "text.delta", text: output },
    {
      type: "run.completed",
      result: { runID: "r", sessionID: "ses", output, status: "completed", ...(usage ? { usage } : {}) },
    },
  ];
}

function usage(totalTokens: number): RunUsage {
  return { inputTokens: totalTokens, outputTokens: 0, cost: 0, totalTokens, turns: 1, reported: true };
}

function fakeFoundry(
  handlers: Record<string, Handler>,
  mode: Foundry["mode"] = "embedded",
): { foundry: Foundry; prompts: Record<string, string[]> } {
  const prompts: Record<string, string[]> = {};
  const agents = new Map(
    Object.keys(handlers).map((id) => [
      id,
      defineAgent({ id, description: "d", system: "s" }),
    ]),
  );
  const foundry: Foundry = {
    mode,
    instanceID: undefined,
    agents,
    run: async () => {
      throw new Error("not used");
    },
    runCommand: async () => {
      throw new Error("not used");
    },
    subscribeExecutor: () => () => {},
    stream: (agent, input) => {
      const id = String(agent);
      (prompts[id] ??= []).push(input.prompt);
      return (async function* () {
        for (const event of await handlers[id]!(input)) yield event;
      })();
    },
    close: async () => {},
  };
  return { foundry, prompts };
}

function workflowForBody(
  body: Array<Record<string, unknown>>,
  produces = "results",
  seedSchema: z.ZodType = z.array(z.unknown()),
  concurrency?: number,
  budget?: RunInput["budget"],
) {
  return defineWorkflow({
    id: "w",
    steps: [
      {
        id: "seed",
        agent: "seed",
        produces: { name: "items", schema: seedSchema },
        prompt: () => "seed",
      },
      {
        id: "each",
        type: "forEach",
        items: "items",
        produces: { name: produces },
        ...(concurrency === undefined ? {} : { concurrency }),
        ...(budget === undefined ? {} : { budget }),
        steps: body as never,
      },
    ],
  });
}

describe("forEach", () => {
  it("iterates items in order, isolates body artifacts and collects results", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([{ id: "a" }, { id: "b" }])),
      worker: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "work",
        agent: "worker",
        produces: { name: "out" },
        prompt: (ctx: { item: { id: string }; index: number; total: number }) =>
          `${ctx.item.id}:${ctx.index}/${ctx.total}`,
      },
    ]);

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(result?.artifacts.results).toEqual([
      { index: 0, item: { id: "a" }, artifacts: { out: "a:0/2" } },
      { index: 1, item: { id: "b" }, artifacts: { out: "b:1/2" } },
    ]);
    expect(events.filter((event) => event.type === "forEach.started")).toEqual([
      expect.objectContaining({ forEachID: "each", items: 2 }),
    ]);
    expect(events.filter((event) => event.type === "forEach.item.started")).toEqual([
      expect.objectContaining({ forEachID: "each", index: 0, total: 2 }),
      expect.objectContaining({ forEachID: "each", index: 1, total: 2 }),
    ]);
    const workStarted = events.filter(
      (event) => event.type === "step.started" && event.stepID === "work",
    );
    expect(workStarted).toEqual([
      expect.objectContaining({ forEachID: "each", itemIndex: 0 }),
      expect.objectContaining({ forEachID: "each", itemIndex: 1 }),
    ]);
    expect(events.filter((event) => event.type === "forEach.completed")).toEqual([
      expect.objectContaining({ forEachID: "each", items: 2, failed: 0 }),
    ]);
  });

  it("runs items concurrently with divided budgets and input-order results", async () => {
    let active = 0;
    let maxActive = 0;
    const budgets: Array<RunInput["budget"]> = [];
    const sleep = (milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    const { foundry, prompts } = fakeFoundry({
      seed: () => completed(JSON.stringify([1, 2, 3])),
      worker: async (input) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        budgets.push(input.budget);
        await sleep(input.prompt === "1" ? 30 : 5);
        active -= 1;
        return completed(input.prompt, usage(1));
      },
    });
    const workflow = workflowForBody(
      [
        {
          id: "work",
          agent: "worker",
          produces: { name: "out" },
          prompt: (ctx: { item: number }) => String(ctx.item),
        },
      ],
      "results",
      z.array(z.unknown()),
      2,
    );

    const result = await runWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 100 },
    });

    expect(maxActive).toBe(2);
    expect(prompts.worker?.length).toBe(3);
    expect(
      (result.artifacts.results as Array<{ item: number }>).map((entry) => entry.item),
    ).toEqual([1, 2, 3]);
    expect(budgets).toHaveLength(3);
    expect(budgets.every((budget) => budget?.maxTokens === 50)).toBe(true);
  });

  it("applies a per-item budget cap and divides it when concurrent", async () => {
    const budgets: Array<RunInput["budget"]> = [];
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([1, 2])),
      worker: (input) => {
        budgets.push(input.budget);
        return completed(input.prompt, usage(1));
      },
    });

    const sequential = workflowForBody(
      [
        {
          id: "work",
          agent: "worker",
          produces: { name: "out" },
          prompt: (ctx: { item: number }) => String(ctx.item),
        },
      ],
      "results",
      z.array(z.unknown()),
      undefined,
      { maxTokens: 100 },
    );
    await runWorkflow(foundry, sequential, {
      prompt: "go",
      budget: { maxTokens: 100 },
    });
    expect(budgets).toEqual([{ maxTokens: 100 }, { maxTokens: 99 }]);

    budgets.length = 0;
    const concurrent = workflowForBody(
      [
        {
          id: "work",
          agent: "worker",
          produces: { name: "out" },
          prompt: (ctx: { item: number }) => String(ctx.item),
        },
      ],
      "results",
      z.array(z.unknown()),
      2,
      { maxTokens: 7 },
    );
    await runWorkflow(foundry, concurrent, {
      prompt: "go",
      budget: { maxTokens: 100 },
    });
    expect(budgets).toEqual([{ maxTokens: 7 }, { maxTokens: 7 }]);
  });

  it("rejects an invalid per-item budget", () => {
    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "seed",
            agent: "seed",
            produces: { name: "items" },
            prompt: () => "seed",
          },
          {
            id: "each",
            type: "forEach",
            items: "items",
            produces: { name: "results" },
            budget: { maxTokens: 0 },
            steps: [{ id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" }],
          },
        ],
      }),
    ).toThrow(/budget/);
  });

  it("stops scheduling new items after a failure", async () => {
    const { foundry, prompts } = fakeFoundry({
      seed: () => completed(JSON.stringify([1, 2, 3, 4])),
      worker: async (input) =>
        input.prompt === "1"
          ? [
              {
                type: "run.failed",
                error: new FoundryError({
                  code: "RUN_FAILED",
                  message: "boom",
                  kind: "environment",
                  retryable: false,
                }),
              },
            ]
          : completed(input.prompt),
    });
    const workflow = workflowForBody(
      [
        {
          id: "work",
          agent: "worker",
          produces: { name: "out" },
          prompt: (ctx: { item: number }) => String(ctx.item),
        },
      ],
      "results",
      z.array(z.unknown()),
      2,
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(prompts.worker).not.toContain("3");
    expect(prompts.worker).not.toContain("4");
    expect(events.some((event) => event.type === "forEach.item.failed")).toBe(true);
    expect(events.some((event) => event.type === "forEach.failed")).toBe(true);
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("supports a resolver for items and an empty list", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed("[]"),
      worker: (input) => completed(input.prompt),
    });
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "seed",
          agent: "seed",
          produces: { name: "items", schema: z.array(z.unknown()) },
          prompt: () => "seed",
        },
        {
          id: "each",
          type: "forEach",
          items: (ctx) => ctx.artifacts.items,
          produces: { name: "results" },
          steps: [
            {
              id: "work",
              agent: "worker",
              produces: { name: "out" },
              prompt: () => "x",
            },
          ],
        },
      ],
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.artifacts.results).toEqual([]);
  });

  it("fails the workflow when items are not an array", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed("42"),
    });
    const workflow = workflowForBody(
      [
        {
          id: "work",
          agent: "worker",
          produces: { name: "out" },
          prompt: () => "x",
        },
      ],
      "results",
      z.unknown(),
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "forEach.failed")).toBe(true);
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("workflow.failed");
    expect(terminal?.type === "workflow.failed" && terminal.error.code).toBe(
      "ARTIFACT_VALIDATION_FAILED",
    );
  });

  it("stops on a body failure without returning a partial result", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([1, 2])),
      worker: (input) =>
        input.prompt === "1"
          ? completed("ok")
          : [
              {
                type: "run.failed",
                error: new FoundryError({
                  code: "RUN_FAILED",
                  message: "boom",
                  kind: "environment",
                  retryable: false,
                }),
              },
            ],
    });
    const workflow = workflowForBody([
      {
        id: "work",
        agent: "worker",
        produces: { name: "out" },
        prompt: (ctx: { item: number }) => String(ctx.item),
      },
    ]);

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "forEach.item.failed")).toBe(true);
    expect(events.some((event) => event.type === "forEach.failed")).toBe(true);
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("runs a loop inside the body with item context and records a scoped loop key", async () => {
    const { foundry, prompts } = fakeFoundry({
      seed: () => completed(JSON.stringify([{ id: "a" }, { id: "b" }])),
      worker: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "review",
        type: "loop",
        maxIterations: 2,
        until: (ctx: { artifacts: { done?: string } }) => ctx.artifacts.done !== undefined,
        steps: [
          {
            id: "work",
            agent: "worker",
            produces: { name: "done" },
            prompt: (ctx: { item: { id: string }; index: number }) =>
              `${ctx.item.id}:${ctx.index}`,
          },
        ],
      },
    ]);

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.artifacts.results).toEqual([
      { index: 0, item: { id: "a" }, artifacts: { done: "a:0" } },
      { index: 1, item: { id: "b" }, artifacts: { done: "b:1" } },
    ]);
    expect(result.loops).toEqual({
      "each:0:review": { iterations: 1, converged: true },
      "each:1:review": { iterations: 1, converged: true },
    });
    expect(prompts.worker).toEqual(["a:0", "b:1"]);
  });

  it("aggregates body usage once", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([1, 2]), usage(1)),
      worker: (input) => completed(input.prompt, usage(1)),
    });
    const workflow = workflowForBody([
      {
        id: "work",
        agent: "worker",
        produces: { name: "out" },
        prompt: (ctx: { item: number }) => String(ctx.item),
      },
    ]);

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.usage?.totalTokens).toBe(3);
    expect(result.usage?.turns).toBe(3);
  });

  it("lets a nested loop re-produce an artifact produced earlier in the item", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([1])),
      worker: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "draft",
        agent: "worker",
        produces: { name: "code" },
        prompt: () => "draft",
      },
      {
        id: "fix",
        type: "loop",
        maxIterations: 1,
        until: () => true,
        steps: [
          {
            id: "repair",
            agent: "worker",
            produces: { name: "code" },
            prompt: () => "fix",
          },
        ],
      },
    ]);

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.artifacts.results).toEqual([
      { index: 0, item: 1, artifacts: { code: "fix" } },
    ]);
  });

  it("passes item context to verify prompts inside the body", async () => {
    const { foundry, prompts } = fakeFoundry({
      seed: () => completed(JSON.stringify([{ id: "a" }])),
      reviewer: () => completed(JSON.stringify(["finding"])),
      verifier: () => completed(JSON.stringify({ verdict: "refuted", reason: "no" })),
    });
    const workflow = workflowForBody([
      {
        id: "review",
        agent: "reviewer",
        produces: { name: "review", schema: z.array(z.string()) },
        prompt: () => "review",
      },
      {
        id: "verify",
        type: "verify",
        agent: "verifier",
        findings: "review",
        produces: { name: "verification" },
        prompt: (ctx: {
          item: { id: string };
          itemIndex: number;
          total: number;
        }) => JSON.stringify({ item: ctx.item, itemIndex: ctx.itemIndex, total: ctx.total }),
      },
    ]);

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(prompts.verifier?.[0]).toContain(
      '{"item":{"id":"a"},"itemIndex":0,"total":1}',
    );
    expect(result.artifacts.results).toEqual([
      expect.objectContaining({
        artifacts: expect.objectContaining({
          verification: expect.objectContaining({ refuted: ["finding"] }),
        }),
      }),
    ]);
  });

  it("returns an aborted result when the run is aborted before the first item", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([1])),
      worker: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "work",
        agent: "worker",
        produces: { name: "out" },
        prompt: () => "x",
      },
    ]);
    const controller = new AbortController();
    controller.abort();

    const result = await runWorkflow(foundry, workflow, {
      prompt: "go",
      signal: controller.signal,
    });

    expect(result.status).toBe("aborted");
  });

  it("validates the node and body shape", () => {
    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "seed",
            agent: "seed",
            produces: { name: "items" },
            prompt: () => "seed",
          },
          {
            id: "each",
            type: "forEach",
            items: "missing",
            produces: { name: "results" },
            steps: [{ id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" }],
          },
        ],
      }),
    ).toThrow(/not available/);

    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "seed",
            agent: "seed",
            produces: { name: "items" },
            prompt: () => "seed",
          },
          {
            id: "each",
            type: "forEach",
            items: "items",
            produces: { name: "results" },
            steps: [
              {
                id: "work",
                agent: "worker",
                produces: { name: "out" },
                capture: "all",
                prompt: () => "x",
              },
            ],
          },
        ],
      }),
    ).toThrow(/cannot capture repository state/);

    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "seed",
            agent: "seed",
            produces: { name: "items" },
            prompt: () => "seed",
          },
          {
            id: "each",
            type: "forEach",
            items: "items",
            produces: { name: "results" },
            steps: [
              {
                id: "work",
                agent: "worker",
                produces: { name: "items" },
                prompt: () => "x",
              },
            ],
          },
        ],
      }),
    ).toThrow(/shadows an outer artifact/);

    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "seed",
            agent: "seed",
            produces: { name: "items" },
            prompt: () => "seed",
          },
          {
            id: "each",
            type: "forEach",
            items: "items",
            produces: { name: "results" },
            concurrency: 2,
            steps: [
              { id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" },
            ],
          },
        ],
      }),
    ).not.toThrow();

    for (const concurrency of [0, 17, 1.5]) {
      expect(() =>
        defineWorkflow({
          id: "w",
          steps: [
            {
              id: "seed",
              agent: "seed",
              produces: { name: "items" },
              prompt: () => "seed",
            },
            {
              id: "each",
              type: "forEach",
              items: "items",
              produces: { name: "results" },
              concurrency,
              steps: [
                { id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" },
              ],
            },
          ],
        }),
      ).toThrow(/concurrency/);
    }

    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "seed",
            agent: "seed",
            produces: { name: "items" },
            prompt: () => "seed",
          },
          {
            id: "each",
            type: "forEach",
            items: "items",
            produces: { name: "results" },
            steps: [
              {
                id: "nested",
                type: "parallel",
                steps: [
                  { id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" },
                ],
              } as never,
            ],
          },
        ],
      }),
    ).not.toThrow();

    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "seed",
            agent: "seed",
            produces: { name: "items" },
            prompt: () => "seed",
          },
          {
            id: "each",
            type: "forEach",
            items: "items",
            produces: { name: "results" },
            steps: [
              {
                id: "nested",
                type: "forEach",
                items: "items",
                produces: { name: "inner" },
                steps: [
                  { id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" },
                ],
              } as never,
            ],
          },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects command nodes inside forEach in client mode", async () => {
    const { foundry } = fakeFoundry({}, "client");
    const workflow = workflowForBody([
      {
        id: "run",
        type: "command",
        command: "echo",
        produces: { name: "out" },
      },
    ]);

    await expect(
      streamWorkflow(foundry, workflow, { prompt: "go" })[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
  });
});

describe("nested control flow", () => {
  it("runs a parallel group inside a forEach item and tags its events", async () => {
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([{ id: "a" }, { id: "b" }])),
      alpha: (input) => completed(`alpha:${input.prompt}`),
      beta: (input) => completed(`beta:${input.prompt}`),
      join: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "panel",
        type: "parallel",
        steps: [
          {
            id: "alpha",
            agent: "alpha",
            produces: { name: "left" },
            prompt: (ctx: { item: { id: string } }) => ctx.item.id,
          },
          {
            id: "beta",
            agent: "beta",
            produces: { name: "right" },
            prompt: (ctx: { item: { id: string } }) => ctx.item.id,
          },
        ],
      },
      {
        id: "join",
        agent: "join",
        consumes: ["left", "right"],
        produces: { name: "out" },
        prompt: (ctx: {
          item: { id: string };
          artifacts: { left: string; right: string };
        }) => `${ctx.item.id}:${ctx.artifacts.left}/${ctx.artifacts.right}`,
      },
    ]);

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(result?.artifacts.results).toEqual([
      {
        index: 0,
        item: { id: "a" },
        artifacts: { left: "alpha:a", right: "beta:a", out: "a:alpha:a/beta:a" },
      },
      {
        index: 1,
        item: { id: "b" },
        artifacts: { left: "alpha:b", right: "beta:b", out: "b:alpha:b/beta:b" },
      },
    ]);
    expect(
      events.filter((event) => event.type === "parallel.started"),
    ).toEqual([
      expect.objectContaining({ parallelID: "panel", path: ["each[0]", "panel"] }),
      expect.objectContaining({ parallelID: "panel", path: ["each[1]", "panel"] }),
    ]);
    expect(
      events.filter(
        (event) => event.type === "step.started" && event.stepID === "alpha",
      ),
    ).toEqual([
      expect.objectContaining({
        parallelID: "panel",
        forEachID: "each",
        itemIndex: 0,
        path: ["each[0]", "panel"],
      }),
      expect.objectContaining({
        parallelID: "panel",
        forEachID: "each",
        itemIndex: 1,
        path: ["each[1]", "panel"],
      }),
    ]);
  });

  it("runs a nested forEach per item and collects nested results", async () => {
    const { foundry } = fakeFoundry({
      seed: () =>
        completed(
          JSON.stringify([
            { id: "a", parts: [1, 2] },
            { id: "b", parts: [3] },
          ]),
        ),
      worker: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "inner",
        type: "forEach",
        items: (ctx: { item: { parts: number[] } }) => ctx.item.parts,
        produces: { name: "checks" },
        steps: [
          {
            id: "run",
            agent: "worker",
            produces: { name: "done" },
            prompt: (ctx: { item: number; index: number }) => `part:${ctx.item}:${ctx.index}`,
          },
        ],
      },
      {
        id: "count",
        agent: "worker",
        consumes: ["checks"],
        produces: { name: "out" },
        prompt: (ctx: { artifacts: { checks: unknown[] } }) =>
          `checks:${ctx.artifacts.checks.length}`,
      },
    ]);

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.artifacts.results).toEqual([
      {
        index: 0,
        item: { id: "a", parts: [1, 2] },
        artifacts: {
          checks: [
            { index: 0, item: 1, artifacts: { done: "part:1:0" } },
            { index: 1, item: 2, artifacts: { done: "part:2:1" } },
          ],
          out: "checks:2",
        },
      },
      {
        index: 1,
        item: { id: "b", parts: [3] },
        artifacts: {
          checks: [{ index: 0, item: 3, artifacts: { done: "part:3:0" } }],
          out: "checks:1",
        },
      },
    ]);
  });

  it("keys loops inside nested forEach items uniquely", async () => {
    const { foundry } = fakeFoundry({
      seed: () =>
        completed(
          JSON.stringify([
            { id: "a", parts: [1] },
            { id: "b", parts: [1] },
          ]),
        ),
      worker: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "inner",
        type: "forEach",
        items: (ctx: { item: { parts: number[] } }) => ctx.item.parts,
        produces: { name: "checks" },
        steps: [
          {
            id: "review",
            type: "loop",
            until: () => true,
            maxIterations: 1,
            steps: [
              { id: "work", agent: "worker", produces: { name: "done" }, prompt: () => "x" },
            ],
          },
        ],
      },
    ]);

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(Object.keys(result?.loops ?? {}).sort()).toEqual([
      "each[0]:inner:0:review",
      "each[1]:inner:0:review",
    ]);
    expect(
      events.filter((event) => event.type === "loop.started"),
    ).toEqual([
      expect.objectContaining({
        loopID: "review",
        forEachID: "inner",
        itemIndex: 0,
        path: ["each[0]", "inner[0]", "review"],
      }),
      expect.objectContaining({
        loopID: "review",
        forEachID: "inner",
        itemIndex: 0,
        path: ["each[1]", "inner[0]", "review"],
      }),
    ]);
    expect(
      events.filter((event) => event.type === "forEach.started"),
    ).toEqual([
      expect.objectContaining({ forEachID: "each", path: ["each"] }),
      expect.objectContaining({ forEachID: "inner", path: ["each[0]", "inner"] }),
      expect.objectContaining({ forEachID: "inner", path: ["each[1]", "inner"] }),
    ]);
  });

  it("fails the nested group when the item budget is exhausted", async () => {
    const { foundry, prompts } = fakeFoundry({
      seed: () => completed(JSON.stringify([{ id: "a" }]), usage(1)),
      worker: (input) => completed(input.prompt),
      reviewer: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "panel",
        type: "parallel",
        steps: [
          {
            id: "work",
            agent: "worker",
            produces: { name: "out" },
            prompt: () => "x",
          },
          {
            id: "review",
            agent: "reviewer",
            produces: { name: "review" },
            prompt: () => "y",
          },
        ],
      },
    ]);

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 1 },
    })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "workflow.failed");
    if (failure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(failure.error.code).toBe("BUDGET_EXCEEDED");
    expect(prompts.worker ?? []).toEqual([]);
  });

  it("aborts a nested group and completes the workflow as aborted", async () => {
    const controller = new AbortController();
    const { foundry } = fakeFoundry({
      seed: () => completed(JSON.stringify([{ id: "a" }])),
      stopper: () => {
        controller.abort();
        return completed("stopped");
      },
      worker: (input) => completed(input.prompt),
    });
    const workflow = workflowForBody([
      {
        id: "panel",
        type: "parallel",
        steps: [
          {
            id: "stop",
            agent: "stopper",
            produces: { name: "stopped" },
            prompt: () => "x",
          },
          {
            id: "work",
            agent: "worker",
            produces: { name: "out" },
            prompt: () => "y",
          },
        ],
      },
    ]);

    const result = await runWorkflow(foundry, workflow, {
      prompt: "go",
      signal: controller.signal,
    });

    expect(result.status).toBe("aborted");
  });

  it("rejects nesting past the depth and concurrency bounds", () => {
    const seed = {
      id: "seed",
      agent: "seed",
      produces: { name: "items" },
      prompt: () => "seed",
    };
    const nested = (depth: number, concurrency?: number): Record<string, unknown> =>
      depth === 0
        ? { id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" }
        : {
            id: `each${depth}`,
            type: "forEach",
            items: "items",
            produces: { name: `level${depth}` },
            steps: [nested(depth - 1)],
            ...(concurrency === undefined ? {} : { concurrency }),
          };

    expectInvalidWorkflow(() =>
      defineWorkflow({ id: "w", steps: [seed, nested(5)] } as never),
    );

    const doubleNested = {
      id: "outer",
      type: "forEach",
      items: "items",
      produces: { name: "outerResults" },
      concurrency: 16,
      steps: [
        {
          id: "inner",
          type: "forEach",
          items: "items",
          produces: { name: "innerResults" },
          concurrency: 16,
          steps: [{ id: "work", agent: "worker", produces: { name: "out" }, prompt: () => "x" }],
        },
      ],
    };
    expectInvalidWorkflow(() =>
      defineWorkflow({ id: "w", steps: [seed, doubleNested] } as never),
    );
  });
});

function expectInvalidWorkflow(fn: () => unknown): void {
  expect(fn).toThrow(FoundryError);
  try {
    fn();
  } catch (error) {
    expect((error as FoundryError).code).toBe("INVALID_DESCRIPTOR");
  }
}

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { streamWorkflow, runWorkflow } from "../../src/orchestration/run";
import { defineWorkflow, type VerifyDescriptor } from "../../src/orchestration/workflow";
import type { VerifyResult } from "../../src/orchestration/verify";
import { defineAgent } from "../../src/descriptors/agent";
import { FoundryError } from "../../src/runtime/errors";
import type { Foundry } from "../../src/runtime/foundry";
import { createSinkDispatcher } from "../../src/plugins/dispatcher";
import type { SinkEvent } from "../../src/plugins/contract";
import {
  BROKERED_TOOL_LOOKUP,
  BROKERED_TOOL_NAMES,
  SINK_DISPATCH,
  readSinkContext,
} from "../../src/plugins/sinkContext";
import type { BrokeredTool } from "../../src/plugins/contract";
import type { FoundryEvent, RunInput, RunResult, RunUsage } from "../../src/runtime/events";
import type { CapabilitySet } from "../../src/runtime/capabilities";
import type { RepoState } from "../../src/runtime/repoState";
import { commandResultToJson, type CommandInput, type CommandResult } from "../../src/runtime/command";
import { usageToJson } from "../../src/runtime/usage";
import type { Json } from "../../src/types";
import type { WorkflowEvent } from "../../src/orchestration/events";

function completed(output: string): FoundryEvent[] {
  return [
    { type: "text.delta", text: output },
    { type: "run.completed", result: { runID: "r", sessionID: "ses", output, status: "completed" } },
  ];
}

function completedWithUsage(output: string, usage: RunUsage): FoundryEvent[] {
  return [
    { type: "text.delta", text: output },
    {
      type: "run.completed",
      result: { runID: "r", sessionID: "ses", output, status: "completed", usage },
    },
  ];
}

function abortedWithUsage(usage: RunUsage): FoundryEvent[] {
  return [
    {
      type: "text.delta",
      text: "partial",
    },
    {
      type: "run.completed",
      result: { runID: "r", sessionID: "ses", output: "partial", status: "aborted", usage },
    },
  ];
}

function failedWithUsage(usage: RunUsage, message = "boom", details?: Json): FoundryEvent[] {
  return [
    {
      type: "run.failed",
      error: new FoundryError({
        code: "RUN_FAILED",
        message,
        ...(details !== undefined ? { details } : {}),
      }),
      usage,
    },
  ];
}

function usageWith(
  inputTokens: number,
  outputTokens: number,
  extra: Partial<RunUsage> = {},
): RunUsage {
  const reasoningTokens = extra.reasoningTokens ?? 0;
  const cacheReadTokens = extra.cacheReadTokens ?? 0;
  const cacheWriteTokens = extra.cacheWriteTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens:
      inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens,
    cost: 0,
    turns: 1,
    reported: true,
    ...extra,
  };
}

function verifyNode(
  id: string,
  findings: VerifyDescriptor["findings"],
  produces: string,
  extra: Partial<Omit<VerifyDescriptor, "type" | "id" | "findings" | "produces">> = {},
): VerifyDescriptor {
  return {
    type: "verify",
    id,
    agent: "verifier",
    findings,
    produces: { name: produces },
    ...extra,
  };
}

function verdictEvent(
  verdict: "confirmed" | "refuted",
  reason: string,
  usage?: RunUsage,
): FoundryEvent {
  return {
    type: "run.completed",
    result: {
      runID: "r",
      sessionID: "ses",
      output: JSON.stringify({ verdict, reason }),
      status: "completed",
      ...(usage !== undefined ? { usage } : {}),
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((inner) => {
    resolve = inner;
  });
  return { promise, resolve };
}

type FakeStreamHandler = (
  agent: string,
  input: RunInput,
  call: number,
) => FoundryEvent[] | AsyncIterable<FoundryEvent>;

interface FakeFoundryOptions {
  mode?: Foundry["mode"];
  commands?: Record<
    string,
    | CommandResult
    | Error
    | ((input: CommandInput, call: number) => CommandResult | Promise<CommandResult>)
  >;
  agents?: string[];
  stream?: FakeStreamHandler | Record<string, FakeStreamHandler>;
  run?: (agent: string, input: RunInput, call: number) => Promise<RunResult>;
  sink?: (event: SinkEvent) => void;
  brokeredToolNames?: readonly string[];
  brokeredTools?: readonly BrokeredTool[];
}

function fakeFoundry(
  scripts: Record<string, FoundryEvent[] | ((call: number) => FoundryEvent[])>,
  options: FakeFoundryOptions = {},
) {
  const prompts: Record<string, string> = {};
  const capabilities: Record<string, CapabilitySet | undefined> = {};
  const captures: Record<string, Array<RunInput["capture"]>> = {};
  const budgets: Record<string, Array<RunInput["budget"]>> = {};
  const counts: Record<string, number> = {};
  const calls: Array<{ agent: string; input: RunInput }> = [];
  const runs: Array<{ agent: string; input: RunInput }> = [];
  const commandCalls: CommandInput[] = [];
  const commandCounts: Record<string, number> = {};
  const streamScripts =
    options.stream !== undefined && typeof options.stream !== "function"
      ? options.stream
      : undefined;
  const agentIDs = new Set([
    ...Object.keys(scripts),
    ...Object.keys(streamScripts ?? {}),
    ...(options.agents ?? []),
  ]);
  const agents = new Map(
    [...agentIDs].map((id) => [id, defineAgent({ id, description: "d", system: "s" })]),
  );
  const foundry: Foundry = {
    mode: options.mode ?? "embedded",
    instanceID: undefined,
    agents,
    run: async (agent, input) => {
      runs.push({ agent: String(agent), input });
      if (options.run === undefined) throw new Error("not used");
      return options.run(String(agent), input, runs.length);
    },
    runCommand: async (input) => {
      commandCalls.push(input);
      commandCounts[input.command] = (commandCounts[input.command] ?? 0) + 1;
      const script = options.commands?.[input.command];
      if (script === undefined) throw new Error(`unexpected command: ${input.command}`);
      if (script instanceof Error) throw script;
      if (typeof script === "function") return script(input, commandCounts[input.command]!);
      return script;
    },
    subscribeExecutor: () => () => {},
    stream: (agent, input) => {
      const id = String(agent);
      counts[id] = (counts[id] ?? 0) + 1;
      calls.push({ agent: id, input });
      prompts[id] = input.prompt;
      capabilities[id] = input.capabilities;
      (captures[id] ??= []).push(input.capture);
      (budgets[id] ??= []).push(input.budget);
      const handler =
        typeof options.stream === "function" ? options.stream : streamScripts?.[id];
      return (async function* () {
        if (handler !== undefined) {
          const scripted = handler(id, input, counts[id]!);
          if (Symbol.asyncIterator in scripted) {
            yield* scripted as AsyncIterable<FoundryEvent>;
          } else {
            for (const event of scripted) yield event;
          }
          return;
        }
        const script = scripts[id];
        const events = typeof script === "function" ? script(counts[id]!) : (script ?? []);
        for (const event of events) yield event;
      })();
    },
    close: async () => {},
  };
  if (options.sink !== undefined) {
    (foundry as Foundry & { [SINK_DISPATCH]?: (event: SinkEvent) => void })[SINK_DISPATCH] =
      options.sink;
  }
  if (options.brokeredToolNames !== undefined) {
    (
      foundry as Foundry & { [BROKERED_TOOL_NAMES]?: readonly string[] }
    )[BROKERED_TOOL_NAMES] = options.brokeredToolNames;
  }
  if (options.brokeredTools !== undefined) {
    (
      foundry as Foundry & {
        [BROKERED_TOOL_LOOKUP]?: (name: string) => BrokeredTool | undefined;
      }
    )[BROKERED_TOOL_LOOKUP] = (name) =>
      options.brokeredTools!.find((tool) => tool.name === name);
  }
  return { foundry, prompts, capabilities, captures, budgets, calls, runs, commandCalls, commandCounts };
}

function commandResult(overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    command: "check",
    args: [],
    cwd: ".",
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: { stdout: false, stderr: false },
    durationMs: 5,
    ...overrides,
  };
}

function brokeredTool(overrides: Partial<BrokeredTool> = {}): BrokeredTool {
  return {
    name: "lookup",
    description: "Look something up.",
    input: { type: "object" },
    execute: async () => ({ content: "ok" }),
    ...overrides,
  };
}

describe("streamWorkflow", () => {
  it("runs steps in order and produces artifacts", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "do a" },
        { id: "b", agent: "agent-b", consumes: ["one"], produces: { name: "two" }, prompt: () => "do b" },
      ],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A"), "agent-b": completed("B") });

    const types: string[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      types.push(event.type);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(types).toEqual([
      "workflow.started",
      "step.started",
      "step.event",
      "step.event",
      "step.completed",
      "step.started",
      "step.event",
      "step.event",
      "step.completed",
      "workflow.completed",
    ]);
    expect(result?.status).toBe("completed");
    expect(result?.artifacts).toEqual({ one: "A", two: "B" });
    expect(result?.output).toBe("B");
  });

  it("seeds declared workflow inputs and exposes them to steps and the result", async () => {
    const workflow = defineWorkflow({
      id: "inputs",
      inputs: ["pr"],
      steps: [
        {
          id: "a",
          agent: "agent-a",
          consumes: ["pr"],
          produces: { name: "out" },
          prompt: (ctx) => `review ${String(ctx.artifacts.pr)}`,
        },
      ],
    });
    const { foundry, prompts } = fakeFoundry({ "agent-a": completed("A") });

    const result = await runWorkflow(foundry, workflow, {
      prompt: "go",
      artifacts: { pr: "hello" },
    });

    expect(prompts["agent-a"]).toBe("review hello");
    expect(result.artifacts).toEqual({ pr: "hello", out: "A" });
    expect(result.output).toBe("A");
  });

  it("rejects missing, extra or undeclared workflow inputs before starting", async () => {
    const workflow = defineWorkflow({
      id: "inputs",
      inputs: ["pr"],
      steps: [{ id: "a", agent: "agent-a", produces: { name: "out" }, prompt: () => "x" }],
    });
    const { foundry, calls } = fakeFoundry({ "agent-a": completed("A") });

    for (const artifacts of [undefined, {}, { pr: "x", extra: "y" }]) {
      await expect(
        runWorkflow(foundry, workflow, {
          prompt: "go",
          ...(artifacts === undefined ? {} : { artifacts }),
        }),
      ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
    }
    expect(calls).toHaveLength(0);
  });

  it("passes a step model tier or set to the run", async () => {
    const workflow = defineWorkflow({
      id: "step-model",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "out" },
          prompt: () => "x",
          model: { set: "find" },
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({ "agent-a": completed("A") });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.output).toBe("A");
    expect(calls[0]?.input.model).toEqual({ set: "find" });
  });

  it("passes artifact schema repair to runs and uses the validated value", async () => {
    const schema = z.object({ answer: z.string() });
    const workflow = defineWorkflow({
      id: "structured-step",
      steps: [
        {
          id: "structured",
          agent: "agent-a",
          produces: { name: "structured", schema, repair: 2 },
          prompt: () => "answer",
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({
      "agent-a": [
        {
          type: "run.completed",
          result: {
            runID: "r",
            sessionID: "ses",
            output: '{"answer":"ok"}',
            value: { answer: "ok" },
            status: "completed",
          },
        },
      ],
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(calls[0]?.input.output).toMatchObject({ schema, repair: 2 });
    expect(result.artifacts.structured).toEqual({ answer: "ok" });
  });

  it("rejects artifact repair without a schema", () => {
    expect(() =>
      defineWorkflow({
        id: "bad-repair",
        steps: [
          {
            id: "bad",
            agent: "agent-a",
            produces: { name: "one", repair: 1 },
            prompt: () => "do",
          },
        ],
      }),
    ).toThrow(/repair requires/);
  });

  it("passes constant and contextual step system instructions to runs", async () => {
    const workflow = defineWorkflow({
      id: "system",
      steps: [
        {
          id: "constant",
          agent: "agent-a",
          produces: { name: "one" },
          prompt: () => "do a",
          system: { append: "Constant stage." },
        },
        {
          id: "contextual",
          agent: "agent-a",
          consumes: ["one"],
          produces: { name: "two" },
          prompt: () => "do b",
          system: (ctx) => ({ append: `After ${String(ctx.artifacts.one)}.` }),
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({ "agent-a": completed("A") });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.status).toBe("completed");
    expect(calls[0]?.input.system).toEqual({ append: "Constant stage." });
    expect(calls[1]?.input.system).toEqual({ append: "After A." });
  });

  it("rejects an invalid constant step system instruction", () => {
    expect(() =>
      defineWorkflow({
        id: "bad-system",
        steps: [
          {
            id: "bad",
            agent: "agent-a",
            produces: { name: "one" },
            prompt: () => "do",
            system: { append: "" },
          },
        ],
      }),
    ).toThrow(/system instruction/);
  });

  it("passes consumed artifacts into the next step's prompt", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "do a" },
        {
          id: "b",
          agent: "agent-b",
          consumes: ["one"],
          produces: { name: "two" },
          prompt: ({ artifacts }) => `got:${String(artifacts.one)}`,
        },
      ],
    });
    const { foundry, prompts } = fakeFoundry({ "agent-a": completed("A"), "agent-b": completed("B") });

    await runWorkflow(foundry, workflow, { prompt: "go" });
    expect(prompts["agent-b"]).toBe("got:A");
  });

  it("resolves a declared output name and an array of names", async () => {
    const steps = [
      { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" },
      { id: "b", agent: "agent-b", produces: { name: "two" }, prompt: () => "b" },
    ];
    const { foundry } = fakeFoundry({ "agent-a": completed("A"), "agent-b": completed("B") });

    const named = await runWorkflow(foundry, defineWorkflow({ id: "w", steps, output: "one" }), { prompt: "go" });
    expect(named.output).toBe("A");

    const multi = await runWorkflow(foundry, defineWorkflow({ id: "w", steps, output: ["one", "two"] }), { prompt: "go" });
    expect(multi.output).toEqual({ one: "A", two: "B" });
  });

  it("skips a step whose when predicate is false", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a", when: () => false },
      ],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A") });

    const types: string[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) types.push(event.type);

    expect(types).toEqual(["workflow.started", "step.skipped", "workflow.completed"]);
  });

  it("runs a step whose when predicate is true", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a", when: () => true },
      ],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A") });
    const result = await runWorkflow(foundry, workflow, { prompt: "go" });
    expect(result.artifacts.one).toBe("A");
  });

  it("fails when a step's stream ends without a terminal result", async () => {
    const { foundry } = fakeFoundry({ "agent-a": [{ type: "text.delta", text: "partial" }] });
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" }],
    });
    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      code: "RUN_FAILED",
    });
  });

  it("continues past a skipped step to run later steps", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" },
        { id: "b", agent: "agent-b", produces: { name: "two" }, prompt: () => "b", when: () => false },
        { id: "c", agent: "agent-c", produces: { name: "three" }, prompt: () => "c" },
      ],
    });
    const { foundry } = fakeFoundry({
      "agent-a": completed("A"),
      "agent-b": completed("B"),
      "agent-c": completed("C"),
    });

    const types: string[] = [];
    const result = await (async () => {
      let last;
      for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
        types.push(event.type);
        last = event;
      }
      return last?.type === "workflow.completed" ? last.result : undefined;
    })();

    expect(types).toContain("step.skipped");
    expect(result?.artifacts).toEqual({ one: "A", three: "C" });
    expect(types.filter((t) => t === "step.started")).toHaveLength(2);
  });

  it("passes the artifacts produced so far to the when predicate", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" },
        {
          id: "b",
          agent: "agent-b",
          produces: { name: "two" },
          prompt: () => "b",
          when: ({ artifacts }) => artifacts.one === "A",
        },
      ],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A"), "agent-b": completed("B") });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });
    expect(result.artifacts).toEqual({ one: "A", two: "B" });
  });
});

describe("streamWorkflow failures and abort", () => {
  it("fails fast with UNKNOWN_AGENT when a step references a missing agent", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "missing", produces: { name: "one" }, prompt: () => "a" }],
    });
    const { foundry } = fakeFoundry({});
    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({ code: "UNKNOWN_AGENT" });
  });

  it("propagates an agent run failure as a WorkflowError with the step id", async () => {
    const failure = {
      type: "run.failed",
      error: new FoundryError({ code: "RUN_FAILED", message: "agent blew up" }),
    } as const;
    const { foundry } = fakeFoundry({ "agent-a": [failure as never] });
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" }],
    });

    const events = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) events.push(event);

    const failed = events.find((e) => e.type === "step.failed");
    expect(failed?.type === "step.failed" && failed.error.code).toBe("RUN_FAILED");
    expect(failed?.type === "step.failed" && failed.error.stepID).toBe("a");
    expect(failed?.type === "step.failed" && failed.error.message).toBe("agent blew up");
  });

  it("propagates the failure kind and retryable flag to the WorkflowError", async () => {
    const failure = {
      type: "run.failed",
      error: new FoundryError({ code: "RUN_FAILED", message: "transient", kind: "retryable" }),
    } as const;
    const { foundry } = fakeFoundry({ "agent-a": [failure as never] });
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" }],
    });

    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      kind: "retryable",
      retryable: true,
    });
  });

  it("propagates the failure code, kind and retryable flag from a failed terminal result", async () => {
    const error = new FoundryError({
      code: "MODEL_UNAVAILABLE",
      message: "no model",
      kind: "model_unavailable",
      retryable: false,
      details: { providerID: "openai" },
    });
    const { foundry } = fakeFoundry(
      {},
      {
        stream: {
          "agent-a": () => [
            {
              type: "run.completed",
              result: {
                runID: "r",
                sessionID: "ses",
                output: "",
                status: "failed",
                error,
              },
            },
          ],
        },
      },
    );
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" }],
    });

    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      code: "MODEL_UNAVAILABLE",
      message: "no model",
      details: expect.objectContaining({ providerID: "openai" }),
      kind: "model_unavailable",
      retryable: false,
      cause: error,
    });
  });

  it("fails with ARTIFACT_VALIDATION_FAILED when structured output is invalid", async () => {
    const { foundry } = fakeFoundry({ "agent-a": completed("not json") });
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "plan", schema: z.object({ title: z.string() }) }, prompt: () => "a" },
      ],
    });
    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      code: "ARTIFACT_VALIDATION_FAILED",
    });
  });

  it("reports aborted status when the run is aborted", async () => {
    const aborted = [
      { type: "text.delta", text: "partial" },
      { type: "run.completed", result: { runID: "r", sessionID: "ses", output: "partial", status: "aborted" } },
    ] as never;
    const { foundry } = fakeFoundry({ "agent-a": aborted });
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" }],
    });
    const result = await runWorkflow(foundry, workflow, { prompt: "go" });
    expect(result.status).toBe("aborted");
  });
});

function scriptedFoundry(outputs: Record<string, (call: number) => string>): Foundry {
  const calls: Record<string, number> = {};
  return {
    mode: "embedded",
    instanceID: undefined,
    agents: new Map(Object.keys(outputs).map((id) => [id, defineAgent({ id, description: "d", system: "s" })])),
    run: async () => {
      throw new Error("unused");
    },
    runCommand: async () => {
      throw new Error("unused");
    },
    subscribeExecutor: () => () => {},
    stream: (agent) => {
      const id = String(agent);
      calls[id] = (calls[id] ?? 0) + 1;
      const output = outputs[id](calls[id]);
      return (async function* () {
        yield {
          type: "run.completed",
          result: { runID: "r", sessionID: "s", output, status: "completed" },
        } as FoundryEvent;
      })();
    },
    close: async () => {},
  };
}

describe("streamWorkflow loops", () => {
  it("runs the body until the predicate is true", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 5,
          until: ({ artifacts }) => artifacts.count === "3",
          steps: [
            { id: "inc", agent: "counter", produces: { name: "count" }, prompt: () => "x" },
          ],
        },
      ],
    });
    const foundry = scriptedFoundry({ counter: (call) => String(call) });

    const types: string[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      types.push(event.type);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(types).toContain("loop.started");
    expect(types.filter((t) => t === "loop.iteration")).toHaveLength(3);
    expect(result?.loops?.loop).toEqual({ iterations: 3, converged: true });
  });

  it("stops at maxIterations and continues with converged false", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 2,
          until: () => false,
          steps: [
            { id: "inc", agent: "counter", produces: { name: "count" }, prompt: () => "x" },
          ],
        },
      ],
    });
    const foundry = scriptedFoundry({ counter: (call) => String(call) });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });
    expect(result.status).toBe("completed");
    expect(result.loops?.loop).toEqual({ iterations: 2, converged: false });
    expect(result.artifacts.count).toBe("2");
  });

  it("skips a conditional step inside a loop when its predicate is false", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: ({ artifacts }) => artifacts.review === "clean",
          steps: [
            { id: "review", agent: "reviewer", produces: { name: "review" }, prompt: () => "r" },
            {
              id: "fix",
              agent: "engineer",
              when: ({ artifacts }) => artifacts.review !== "clean",
              consumes: ["review"],
              produces: { name: "fixed" },
              prompt: () => "f",
            },
          ],
        },
      ],
    });
    const foundry = scriptedFoundry({ reviewer: () => "clean", engineer: () => "fixed" });

    const types: string[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) types.push(event.type);

    expect(types).toContain("step.skipped");
    expect(types.filter((t) => t === "loop.iteration")).toHaveLength(1);
  });

  it("fails the workflow when a step inside a loop fails", async () => {
    const failure = {
      type: "run.failed",
      error: new FoundryError({ code: "RUN_FAILED", message: "boom" }),
    } as const;
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: () => true,
          steps: [{ id: "s", agent: "agent-a", produces: { name: "one" }, prompt: () => "x" }],
        },
      ],
    });
    const { foundry } = fakeFoundry({ "agent-a": [failure as never] });

    const types: string[] = [];
    let last;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      types.push(event.type);
      last = event;
    }

    expect(types).toContain("step.failed");
    expect(last?.type).toBe("workflow.failed");
  });

  it("aborts the workflow when a step inside a loop is aborted", async () => {
    const aborted = [
      { type: "run.completed", result: { runID: "r", sessionID: "s", output: "", status: "aborted" } },
    ] as never;
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: () => true,
          steps: [{ id: "s", agent: "agent-a", produces: { name: "one" }, prompt: () => "x" }],
        },
      ],
    });
    const { foundry } = fakeFoundry({ "agent-a": aborted });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });
    expect(result.status).toBe("aborted");
  });
});

describe("streamWorkflow parallel", () => {
  it("runs branches concurrently and merges artifacts", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "seed", agent: "seeder", produces: { name: "code" }, prompt: () => "s" },
        { id: "panel", type: "parallel", steps: [
          { id: "a", agent: "ra", consumes: ["code"], produces: { name: "fa" }, prompt: () => "a" },
          { id: "b", agent: "rb", consumes: ["code"], produces: { name: "fb" }, prompt: () => "b" },
        ] },
      ],
    });
    const { foundry } = fakeFoundry({ seeder: completed("CODE"), ra: completed("A"), rb: completed("B") });

    const events: string[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event.type);
      if (event.type === "workflow.completed") result = event.result;
    }
    expect(result?.artifacts).toEqual({ code: "CODE", fa: "A", fb: "B" });
    expect(events).toContain("parallel.started");
    expect(events).toContain("parallel.completed");
  });

  it("tags branch step events with the parallelID", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "panel", type: "parallel", steps: [
          { id: "a", agent: "ra", produces: { name: "fa" }, prompt: () => "a" },
        ] },
      ],
    });
    const { foundry } = fakeFoundry({ ra: completed("A") });
    const started: unknown[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      if (event.type === "step.started") started.push(event.parallelID);
    }
    expect(started).toEqual(["panel"]);
  });

  it("runs a verify branch alongside a step branch", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          id: "panel",
          type: "parallel",
          steps: [
            { id: "other", agent: "worker", produces: { name: "other" }, prompt: () => "work" },
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: "review",
              produces: { name: "verified" },
              prompt: (ctx) => ctx.finding,
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      { reviewer: completed('["real","noise"]'), worker: completed("OTHER") },
      {
        stream: {
          verifier: (_agent, input) => [
            verdictEvent(
              input.prompt.startsWith("real") ? "confirmed" : "refuted",
              "reason",
              usageWith(10, 5),
            ),
          ],
        },
      },
    );

    const types: string[] = [];
    const verifyTags: unknown[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      types.push(event.type);
      if (event.type === "verify.started" || event.type === "verify.completed") {
        verifyTags.push(event.parallelID);
      }
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(result?.status).toBe("completed");
    expect(result?.artifacts.other).toBe("OTHER");
    expect(result?.artifacts.verified).toMatchObject({
      confirmed: ["real"],
      refuted: ["noise"],
    });
    expect(verifyTags).toEqual(["panel", "panel"]);
    expect(types).toContain("parallel.completed");
    expect(result?.usage).toMatchObject({ totalTokens: 30, turns: 2, reported: true });
  });

  it("fails the workflow when a parallel verify branch fails", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          id: "panel",
          type: "parallel",
          steps: [
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: "review",
              produces: { name: "verified" },
              prompt: (ctx) => ctx.finding,
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {},
      {
        stream: {
          reviewer: () => completed('["a"]'),
          verifier: () => completedWithUsage("not a verdict", usageWith(2, 3)),
        },
      },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.parallelID).toBe("panel");
    expect(failure.error.code).toBe("VERIFY_FAILED");
    expect(failure.error.details).toMatchObject({
      usage: expect.objectContaining({ totalTokens: 5, reported: true }),
    });
    const workflowFailure = events.at(-1);
    if (workflowFailure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(workflowFailure.error.details).toMatchObject({
      usage: expect.objectContaining({ totalTokens: 5, reported: true }),
    });
  });

  it("divides the group budget across step and verify branches", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "seed", agent: "seeder", produces: { name: "code" }, prompt: () => "seed" },
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          id: "panel",
          type: "parallel",
          steps: [
            { id: "worker", agent: "worker", produces: { name: "work" }, prompt: () => "work" },
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: "review",
              produces: { name: "verified" },
              prompt: (ctx) => ctx.finding,
            },
          ],
        },
      ],
    });
    const { foundry, budgets } = fakeFoundry(
      {
        seeder: completedWithUsage("CODE", usageWith(100, 0)),
        reviewer: completed('["a"]'),
      },
      {
        stream: {
          worker: () => completed("WORK"),
          verifier: () => [verdictEvent("confirmed", "real")],
        },
      },
    );

    await runWorkflow(foundry, workflow, { prompt: "go", budget: { maxTokens: 200 } });

    expect(budgets["worker"]).toEqual([{ maxTokens: 50 }]);
    expect(budgets["verifier"]).toEqual([{ maxTokens: 50 }]);
  });

  it("waits for sibling branches after a parallel verify failure", async () => {
    const gate = deferred();
    let siblingFinished = false;
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          id: "panel",
          type: "parallel",
          steps: [
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: "review",
              produces: { name: "verified" },
              prompt: (ctx) => ctx.finding,
            },
            { id: "slow", agent: "slow", produces: { name: "slow" }, prompt: () => "slow" },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      { reviewer: [], verifier: [], slow: [] },
      {
        stream: (agent) => {
          if (agent === "reviewer") return completed('["a"]');
          if (agent === "verifier") return completed("not a verdict");
          return (async function* () {
            await gate.promise;
            siblingFinished = true;
            for (const event of completed("SLOW")) yield event;
          })();
        },
      },
    );

    const events: WorkflowEvent[] = [];
    let released = false;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "verify.failed" && !released) {
        released = true;
        gate.resolve();
      }
    }

    expect(siblingFinished).toBe(true);
    expect(events.some((event) => event.type === "step.completed" && event.stepID === "slow")).toBe(
      true,
    );
    const completedEvent = events.find((event) => event.type === "parallel.completed");
    if (completedEvent?.type !== "parallel.completed") {
      throw new Error("expected parallel.completed");
    }
    expect(completedEvent.failed).toBe(1);
  });

  it("skips a conditional verify branch without producing an artifact", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          id: "panel",
          type: "parallel",
          steps: [
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: "review",
              produces: { name: "verified" },
              prompt: (ctx) => ctx.finding,
              when: () => false,
            },
            { id: "other", agent: "worker", produces: { name: "other" }, prompt: () => "work" },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry({ reviewer: completed('["a"]'), worker: completed("OTHER") });

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const skipped = events.find((event) => event.type === "verify.skipped");
    if (skipped?.type !== "verify.skipped") throw new Error("expected verify.skipped");
    expect(skipped.parallelID).toBe("panel");
    expect(result?.artifacts.other).toBe("OTHER");
    expect(result?.artifacts.verified).toBeUndefined();
  });

  it("emits verify.failed when a parallel verify branch throws", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          id: "panel",
          type: "parallel",
          steps: [
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: "review",
              produces: { name: "verified" },
              when: () => {
                throw new Error("bad when");
              },
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry({ reviewer: completed('["a"]') });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.parallelID).toBe("panel");
    expect(failure.error.code).toBe("RUN_FAILED");
    expect(failure.error.stepID).toBe("check");
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("does not expose a sibling branch artifact to a findings resolver", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "panel",
          type: "parallel",
          steps: [
            { id: "sibling", agent: "worker", produces: { name: "sibling" }, prompt: () => "work" },
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: ({ artifacts }) =>
                artifacts.sibling === undefined
                  ? []
                  : ["sibling artifact was visible"],
              produces: { name: "verified" },
            },
          ],
        },
      ],
    });
    const { foundry, calls } = fakeFoundry(
      { worker: completed("SIBLING") },
      { stream: { verifier: () => [verdictEvent("confirmed", "leak")] } },
    );

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.artifacts.sibling).toBe("SIBLING");
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
    expect(result.artifacts.verified).toMatchObject({ confirmed: [], refuted: [] });
  });

  it("completes aborted when a caller aborts a parallel verify branch", async () => {
    const controller = new AbortController();
    const verifierStarted = deferred();
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          id: "panel",
          type: "parallel",
          steps: [
            {
              id: "check",
              type: "verify",
              agent: "verifier",
              findings: "review",
              produces: { name: "verified" },
              prompt: (ctx) => ctx.finding,
            },
            { id: "other", agent: "worker", produces: { name: "other" }, prompt: () => "work" },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      { reviewer: [], verifier: [], worker: [] },
      {
        stream: (agent, input) => {
          if (agent === "reviewer") return completed('["a"]');
          if (agent === "worker") return completed("OTHER");
          return (async function* () {
            verifierStarted.resolve();
            await new Promise<void>((resolve) => {
              if (input.signal?.aborted) return resolve();
              input.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            yield {
              type: "run.completed",
              result: {
                runID: "r",
                sessionID: "ses",
                output: "",
                status: "aborted",
                usage: usageWith(4, 0),
              },
            } as FoundryEvent;
          })();
        },
      },
    );

    const events: WorkflowEvent[] = [];
    const consuming = (async () => {
      for await (const event of streamWorkflow(foundry, workflow, {
        prompt: "go",
        signal: controller.signal,
      })) {
        events.push(event);
      }
    })();
    await verifierStarted.promise;
    controller.abort();
    await consuming;

    const terminal = events.at(-1);
    if (terminal?.type !== "workflow.completed") throw new Error("expected workflow.completed");
    expect(terminal.result.status).toBe("aborted");
    expect(terminal.result.usage).toMatchObject({ totalTokens: 4, reported: true });
    expect(events.some((event) => event.type === "verify.failed")).toBe(false);
  });

  it("runs every branch (wait-all) and fails the workflow if any fails", async () => {
    const failure = { type: "run.failed", error: new FoundryError({ code: "RUN_FAILED", message: "boom" }) } as const;
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "panel", type: "parallel", steps: [
          { id: "a", agent: "ra", produces: { name: "fa" }, prompt: () => "a" },
          { id: "b", agent: "rb", produces: { name: "fb" }, prompt: () => "b" },
        ] },
      ],
    });
    const { foundry } = fakeFoundry({ ra: completed("A"), rb: [failure as never] });

    const stepIDs: string[] = [];
    const types: string[] = [];
    let last;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      types.push(event.type);
      if (event.type === "step.completed") stepIDs.push(event.stepID);
      last = event;
    }
    expect(stepIDs).toContain("a");
    expect(types).toContain("step.failed");
    expect(types).toContain("parallel.completed");
    expect(last?.type).toBe("workflow.failed");
  });

  it("skips a conditional branch without producing an artifact", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "panel", type: "parallel", steps: [
          { id: "a", agent: "ra", produces: { name: "fa" }, prompt: () => "a" },
          { id: "b", agent: "rb", produces: { name: "fb" }, prompt: () => "b", when: () => false },
        ] },
      ],
    });
    const { foundry } = fakeFoundry({ ra: completed("A"), rb: completed("B") });
    const types: string[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      types.push(event.type);
      if (event.type === "workflow.completed") result = event.result;
    }
    expect(types).toContain("step.skipped");
    expect(result?.artifacts).toEqual({ fa: "A" });
  });

  it("starts all branches before any completes (concurrency)", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "panel", type: "parallel", steps: [
          { id: "a", agent: "ra", produces: { name: "fa" }, prompt: () => "a" },
          { id: "b", agent: "rb", produces: { name: "fb" }, prompt: () => "b" },
        ] },
      ],
    });
    const { foundry } = fakeFoundry({ ra: completed("A"), rb: completed("B") });

    const order: string[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      if (event.type === "step.started") order.push(`start:${event.stepID}`);
      if (event.type === "step.completed") order.push(`done:${event.stepID}`);
    }
    const lastStart = Math.max(order.indexOf("start:a"), order.indexOf("start:b"));
    const firstDone = Math.min(order.indexOf("done:a"), order.indexOf("done:b"));
    expect(lastStart).toBeGreaterThanOrEqual(0);
    expect(firstDone).toBeGreaterThan(lastStart);
  });

  it("aborts the workflow when a branch is aborted", async () => {
    const aborted = [
      { type: "run.completed", result: { runID: "r", sessionID: "s", output: "", status: "aborted" } },
    ] as never;
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "panel", type: "parallel", steps: [
          { id: "a", agent: "ra", produces: { name: "fa" }, prompt: () => "a" },
        ] },
      ],
    });
    const { foundry } = fakeFoundry({ ra: aborted });
    const result = await runWorkflow(foundry, workflow, { prompt: "go" });
    expect(result.status).toBe("aborted");
  });
});

describe("streamWorkflow capabilities", () => {
  it("passes run capabilities to every step", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" },
        { id: "b", agent: "agent-b", produces: { name: "two" }, prompt: () => "b" },
      ],
    });
    const { foundry, capabilities } = fakeFoundry({
      "agent-a": completed("A"),
      "agent-b": completed("B"),
    });
    const caps: CapabilitySet = { tools: ["read"], allowShell: false };

    await runWorkflow(foundry, workflow, { prompt: "go", capabilities: caps });

    expect(capabilities["agent-a"]).toEqual(caps);
    expect(capabilities["agent-b"]).toEqual(caps);
  });

  it("intersects workflow capabilities with a static step capability", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "one" },
          prompt: () => "a",
          capabilities: {
            tools: ["read", "write"],
            paths: ["/workspace/project/src"],
            allowShell: false,
          },
        },
      ],
    });
    const { foundry, capabilities } = fakeFoundry({ "agent-a": completed("A") });

    await runWorkflow(foundry, workflow, {
      prompt: "go",
      capabilities: {
        tools: ["read", "write", "shell"],
        paths: ["/workspace/project"],
        allowShell: true,
      },
    });

    expect(capabilities["agent-a"]).toEqual({
      tools: ["read", "write"],
      paths: ["/workspace/project/src"],
      allowShell: false,
    });
  });

  it("resolves a function capability from the workflow context", async () => {
    let observed: { prompt: string; artifact: unknown } | undefined;
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "seed", agent: "seeder", produces: { name: "code" }, prompt: () => "s" },
        {
          id: "review",
          agent: "reviewer",
          consumes: ["code"],
          produces: { name: "feedback" },
          prompt: () => "r",
          capabilities: (ctx) => {
            observed = { prompt: ctx.input.prompt, artifact: ctx.artifacts.code };
            return { tools: ["read"] };
          },
        },
      ],
    });
    const { foundry, capabilities } = fakeFoundry({
      seeder: completed("CODE"),
      reviewer: completed("FEEDBACK"),
    });

    await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(observed).toEqual({ prompt: "go", artifact: "CODE" });
    expect(capabilities["reviewer"]).toEqual({ tools: ["read"] });
  });

  it("resolves step capabilities after when and skips the resolver for skipped steps", async () => {
    let resolved = 0;
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "one" },
          prompt: () => "a",
          when: () => false,
          capabilities: () => {
            resolved += 1;
            return { tools: ["read"] };
          },
        },
      ],
    });
    const { foundry, capabilities } = fakeFoundry({ "agent-a": completed("A") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "step.skipped",
      "workflow.completed",
    ]);
    expect(resolved).toBe(0);
    expect(capabilities["agent-a"]).toBeUndefined();
  });

  it("fails a sequential step with INVALID_DESCRIPTOR when the resolver throws", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "one" },
          prompt: () => "a",
          capabilities: () => {
            throw new Error("no caps today");
          },
        },
      ],
    });
    const { foundry, capabilities } = fakeFoundry({ "agent-a": completed("A") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "step.failed",
      "workflow.failed",
    ]);
    const failed = events.find((event) => event.type === "step.failed");
    expect(failed?.type === "step.failed" && failed.error.code).toBe("INVALID_DESCRIPTOR");
    expect(failed?.type === "step.failed" && failed.error.stepID).toBe("a");
    expect(failed?.type === "step.failed" && failed.error.message).toMatch(/no caps today/);
    expect(capabilities["agent-a"]).toBeUndefined();
  });

  it("fails a sequential step with INVALID_DESCRIPTOR when the resolver returns invalid capabilities", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "one" },
          prompt: () => "a",
          capabilities: () => ({ tools: ["nope"] }) as never,
        },
      ],
    });
    const { foundry, capabilities } = fakeFoundry({ "agent-a": completed("A") });

    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      code: "INVALID_DESCRIPTOR",
      stepID: "a",
    });
    expect(capabilities["agent-a"]).toBeUndefined();
  });

  it("preserves capability validation issue details on the step failure", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "one" },
          prompt: () => "a",
          capabilities: () => ({ tools: ["nope"] }) as never,
        },
      ],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "step.failed");
    if (failure?.type !== "step.failed") throw new Error("expected step.failed");
    expect(failure.error.details).toMatchObject({
      issues: [expect.objectContaining({ path: ["tools", "0"] })],
    });
  });

  it("fails a sequential step with INVALID_DESCRIPTOR for invalid workflow capabilities", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" }],
    });
    const { foundry, capabilities } = fakeFoundry({ "agent-a": completed("A") });

    await expect(
      runWorkflow(foundry, workflow, {
        prompt: "go",
        capabilities: { tools: ["read"], extra: true } as never,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR", stepID: "a" });
    expect(capabilities["agent-a"]).toBeUndefined();
  });

  it("fails a parallel branch with INVALID_DESCRIPTOR instead of RUN_FAILED", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "panel",
          type: "parallel",
          steps: [
            {
              id: "bad",
              agent: "ra",
              produces: { name: "fa" },
              prompt: () => "a",
              capabilities: () => ({ tools: ["unknown"] }) as never,
            },
            { id: "good", agent: "rb", produces: { name: "fb" }, prompt: () => "b" },
          ],
        },
      ],
    });
    const { foundry, prompts, capabilities } = fakeFoundry({
      ra: completed("A"),
      rb: completed("B"),
    });

    const events: WorkflowEvent[] = [];
    let last;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      last = event;
    }

    const failure = events.find(
      (event) => event.type === "step.failed" && event.stepID === "bad",
    );
    expect(failure?.type === "step.failed" && failure.error.code).toBe("INVALID_DESCRIPTOR");
    expect(last?.type).toBe("workflow.failed");
    expect(last?.type === "workflow.failed" && last.error.code).toBe("INVALID_DESCRIPTOR");
    expect(prompts["ra"]).toBeUndefined();
    expect(prompts["rb"]).toBe("b");
    expect(capabilities["ra"]).toBeUndefined();
  });

  it("fails a parallel branch with INVALID_DESCRIPTOR when the resolver throws", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "panel",
          type: "parallel",
          steps: [
            {
              id: "bad",
              agent: "ra",
              produces: { name: "fa" },
              prompt: () => "a",
              capabilities: () => {
                throw new Error("boom");
              },
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry({ ra: completed("A") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "step.failed");
    expect(failure?.type === "step.failed" && failure.error.code).toBe("INVALID_DESCRIPTOR");
    expect(failure?.type === "step.failed" && failure.error.message).toMatch(/boom/);
  });
});

function repoState(tag: string): RepoState {
  return {
    head: `head-${tag}`,
    tree: `tree-${tag}`,
    dirty: true,
    status: ` M ${tag}.txt`,
    changedFiles: [`${tag}.txt`],
    diff: `diff-${tag}`,
  };
}

function completedWithRepo(output: string, repo: RepoState): FoundryEvent[] {
  return [
    { type: "text.delta", text: output },
    {
      type: "run.completed",
      result: { runID: "r", sessionID: "ses", output, status: "completed", repo },
    },
  ];
}

describe("streamWorkflow repo capture", () => {
  it("stores the repository artifact, exposes it downstream and emits artifact.captured", async () => {
    const repo = repoState("a");
    const workflow = defineWorkflow({
      id: "w",
      output: "a.repo",
      steps: [
        { id: "a", agent: "agent-a", capture: "all", produces: { name: "one" }, prompt: () => "a" },
        {
          id: "b",
          agent: "agent-b",
          consumes: ["a.repo"],
          produces: { name: "two" },
          prompt: ({ artifacts }) => `repo:${(artifacts["a.repo"] as RepoState).head}`,
        },
      ],
    });
    const { foundry, prompts, captures } = fakeFoundry(
      { "agent-a": completedWithRepo("A", repo), "agent-b": completed("B") },
      { mode: "isolated" },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(captures["agent-a"]).toEqual(["all"]);
    expect(captures["agent-b"]).toEqual([undefined]);
    expect(result?.artifacts.one).toBe("A");
    expect(result?.artifacts["a.repo"]).toEqual(repo);
    expect(result?.output).toEqual(repo);
    expect(prompts["agent-b"]).toBe("repo:head-a");

    const captured = events.find((event) => event.type === "artifact.captured");
    const capturedIndex = events.findIndex((event) => event.type === "artifact.captured");
    const completedIndex = events.findIndex(
      (event) => event.type === "step.completed" && event.stepID === "a",
    );
    expect(captured?.type === "artifact.captured" && captured.artifact).toEqual({
      name: "a.repo",
      value: repo,
    });
    expect(capturedIndex).toBeGreaterThan(-1);
    expect(capturedIndex).toBeLessThan(completedIndex);
  });

  it("passes a non-all capture selection to the stream unchanged", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          capture: ["head", "diff"],
          produces: { name: "one" },
          prompt: () => "a",
        },
      ],
    });
    const { foundry, captures } = fakeFoundry(
      { "agent-a": completedWithRepo("A", repoState("a")) },
      { mode: "isolated" },
    );

    await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(captures["agent-a"]).toEqual([["head", "diff"]]);
  });

  it("does not capture or pass capture when a step does not opt in", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" }],
    });
    const { foundry, captures } = fakeFoundry(
      { "agent-a": completedWithRepo("A", repoState("a")) },
      { mode: "isolated" },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(captures["agent-a"]).toEqual([undefined]);
    expect(events.some((event) => event.type === "artifact.captured")).toBe(false);
    expect(result?.artifacts).toEqual({ one: "A" });
  });

  it("stores the repository artifact without changing the step's own artifact or output", async () => {
    const repo = repoState("a");
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", capture: "all", produces: { name: "one" }, prompt: () => "a" }],
    });
    const { foundry } = fakeFoundry(
      { "agent-a": completedWithRepo("A", repo) },
      { mode: "isolated" },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const completed = events.find((event) => event.type === "step.completed");
    expect(completed?.type === "step.completed" && completed.artifact).toEqual({
      name: "one",
      value: "A",
    });
    expect(result?.artifacts).toEqual({ "a.repo": repo, one: "A" });
    expect(result?.output).toBe("A");
  });

  for (const mode of ["embedded", "client"] as const) {
    it(`captures in ${mode} mode through the host sandbox`, async () => {
      const repo = repoState(mode);
      const workflow = defineWorkflow({
        id: "w",
        steps: [{ id: "a", agent: "agent-a", capture: "all", produces: { name: "one" }, prompt: () => "a" }],
      });
      const { foundry, prompts } = fakeFoundry(
        { "agent-a": completedWithRepo("A", repo) },
        { mode },
      );

      const events: WorkflowEvent[] = [];
      let result;
      for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
        events.push(event);
        if (event.type === "workflow.completed") result = event.result;
      }

      expect(prompts["agent-a"]).toBe("a");
      expect(result?.artifacts).toEqual({ "a.repo": repo, one: "A" });
      expect(events.filter((event) => event.type === "artifact.captured")).toEqual([
        expect.objectContaining({ workflowID: "w", stepID: "a", artifact: { name: "a.repo", value: repo } }),
      ]);
    });
  }

  it("skips a capturing step in embedded mode without capturing", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          capture: "all",
          when: () => false,
          produces: { name: "one" },
          prompt: () => "a",
        },
      ],
    });
    const { foundry, prompts } = fakeFoundry({ "agent-a": completed("A") }, { mode: "embedded" });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "step.skipped",
      "workflow.completed",
    ]);
    expect(prompts["agent-a"]).toBeUndefined();
  });

  it("maps a REPO_STATE_FAILED run failure to step.failed and workflow.failed without an artifact", async () => {
    const failure = {
      type: "run.failed",
      error: new FoundryError({ code: "REPO_STATE_FAILED", message: "capture failed" }),
    } as const;
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", capture: "all", produces: { name: "one" }, prompt: () => "a" }],
    });
    const { foundry } = fakeFoundry({ "agent-a": [failure as never] }, { mode: "isolated" });

    const events: WorkflowEvent[] = [];
    let last;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      last = event;
    }

    const failed = events.find((event) => event.type === "step.failed");
    expect(failed?.type === "step.failed" && failed.error.code).toBe("REPO_STATE_FAILED");
    expect(last?.type).toBe("workflow.failed");
    expect(last?.type === "workflow.failed" && last.error.code).toBe("REPO_STATE_FAILED");
    expect(events.some((event) => event.type === "artifact.captured")).toBe(false);
  });

  it("fails defensively with REPO_STATE_FAILED when a capture result has no repository state", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ id: "a", agent: "agent-a", capture: "all", produces: { name: "one" }, prompt: () => "a" }],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A") }, { mode: "isolated" });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failed = events.find((event) => event.type === "step.failed");
    expect(failed?.type === "step.failed" && failed.error.code).toBe("REPO_STATE_FAILED");
    expect(events.some((event) => event.type === "artifact.captured")).toBe(false);
  });

  it("tags loop captures with the loop position and keeps the last executed capture", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: ({ artifacts }) =>
            (artifacts["s.repo"] as RepoState | undefined)?.head === "head-3",
          steps: [
            {
              id: "s",
              agent: "agent-a",
              capture: "all",
              produces: { name: "one" },
              prompt: () => "s",
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {
        "agent-a": (call) => completedWithRepo(`out-${call}`, repoState(String(call))),
      },
      { mode: "isolated" },
    );

    const captured: Array<{ loopID?: string; iteration?: number; value: RepoState }> = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      if (event.type === "artifact.captured") {
        captured.push({
          loopID: event.loopID,
          iteration: event.iteration,
          value: event.artifact.value as RepoState,
        });
      }
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(captured.map((entry) => [entry.loopID, entry.iteration])).toEqual([
      ["loop", 0],
      ["loop", 1],
      ["loop", 2],
    ]);
    expect(captured.map((entry) => entry.value.head)).toEqual(["head-1", "head-2", "head-3"]);
    expect(result?.artifacts["s.repo"]).toEqual(repoState("3"));
    expect(result?.artifacts.one).toBe("out-3");
  });

  it("leaves the previous repository artifact when a later iteration is skipped", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 2,
          until: () => false,
          steps: [
            {
              id: "s",
              agent: "agent-a",
              capture: "all",
              when: ({ artifacts }) => artifacts["s.repo"] === undefined,
              produces: { name: "one" },
              prompt: () => "s",
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {
        "agent-a": (call) => completedWithRepo(`out-${call}`, repoState(`call-${call}`)),
      },
      { mode: "isolated" },
    );

    const captured: RepoState[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      if (event.type === "artifact.captured") captured.push(event.artifact.value as RepoState);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(captured).toHaveLength(1);
    expect(result?.loops?.loop).toEqual({ iterations: 2, converged: false });
    expect(result?.artifacts["s.repo"]).toEqual(repoState("call-1"));
    expect(result?.artifacts.one).toBe("out-1");
  });

  it("re-validates a raw descriptor before streaming", async () => {
    const raw = {
      id: "w",
      steps: [
        {
          id: "panel",
          type: "parallel",
          steps: [
            { id: "a", agent: "agent-a", capture: "all", produces: { name: "fa" }, prompt: () => "a" },
          ],
        },
      ],
    } as never;
    const { foundry } = fakeFoundry({ "agent-a": completed("A") });

    await expect(
      (async () => {
        for await (const _event of streamWorkflow(foundry, raw, { prompt: "go" })) {
        }
      })(),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
  });
});

describe("streamWorkflow budgets and usage", () => {
  function step(id: string, agent: string, produces: string, budget?: RunInput["budget"]) {
    return { id, agent, produces: { name: produces }, prompt: () => id, ...(budget ? { budget } : {}) };
  }

  it("composes the step budget with the remaining workflow budget", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        step("a", "agent-a", "one", { maxTokens: 200 }),
        step("b", "agent-b", "two", { maxTokens: 40 }),
        step("c", "agent-c", "three"),
      ],
    });
    const { foundry, budgets } = fakeFoundry({
      "agent-a": completedWithUsage("A", usageWith(10, 0)),
      "agent-b": completedWithUsage("B", usageWith(10, 0)),
      "agent-c": completedWithUsage("C", usageWith(10, 0)),
    });

    await runWorkflow(foundry, workflow, { prompt: "go", budget: { maxTokens: 100 } });

    expect(budgets["agent-a"]).toEqual([{ maxTokens: 100 }]);
    expect(budgets["agent-b"]).toEqual([{ maxTokens: 40 }]);
    expect(budgets["agent-c"]).toEqual([{ maxTokens: 80 }]);
  });

  it("fails before step.started when the workflow budget is exhausted", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
    });
    const { foundry, prompts } = fakeFoundry({
      "agent-a": completedWithUsage(
        "A",
        usageWith(10, 0, { model: { providerID: "p", modelID: "m" } }),
      ),
      "agent-b": completedWithUsage("B", usageWith(10, 0)),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 10 },
    })) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "step.started",
      "step.event",
      "step.event",
      "step.completed",
      "step.failed",
      "workflow.failed",
    ]);
    expect(events.some((event) => event.type === "step.started" && event.stepID === "b")).toBe(false);
    expect(prompts["agent-b"]).toBeUndefined();

    const stepFailure = events.find((event) => event.type === "step.failed");
    if (stepFailure?.type !== "step.failed") throw new Error("expected step.failed");
    expect(stepFailure.error.code).toBe("BUDGET_EXCEEDED");
    expect(stepFailure.error.kind).toBe("environment");
    expect(stepFailure.error.retryable).toBe(false);
    expect(stepFailure.error.stepID).toBe("b");
    expect(stepFailure.error.details).toMatchObject({ dimension: "maxTokens", limit: 10 });
    const stepDetails = stepFailure.error.details as { usage: { model?: unknown } };
    expect(stepDetails.usage.model).toBeUndefined();

    const workflowFailure = events.at(-1);
    if (workflowFailure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(workflowFailure.error.code).toBe("BUDGET_EXCEEDED");
    expect(workflowFailure.error.details).toMatchObject({
      usage: expect.objectContaining({ totalTokens: 10, reported: true }),
    });
    const workflowDetails = workflowFailure.error.details as { usage: { model?: unknown } };
    expect(workflowDetails.usage.model).toBeUndefined();
  });

  it("keeps capability INVALID_DESCRIPTOR precedence over the budget preflight", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        step("a", "agent-a", "one"),
        {
          ...step("b", "agent-b", "two"),
          capabilities: () => ({ tools: ["nope"] }) as never,
        },
      ],
    });
    const { foundry, prompts } = fakeFoundry({
      "agent-a": completedWithUsage("A", usageWith(10, 0)),
      "agent-b": completedWithUsage("B", usageWith(10, 0)),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 10 },
    })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "step.failed");
    expect(failure?.type === "step.failed" && failure.error.code).toBe("INVALID_DESCRIPTOR");
    expect(failure?.type === "step.failed" && failure.error.stepID).toBe("b");
    expect(prompts["agent-b"]).toBeUndefined();
  });

  it("keeps UNKNOWN_AGENT precedence over the budget preflight", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "missing", "two")],
    });
    const { foundry, prompts } = fakeFoundry({
      "agent-a": completedWithUsage("A", usageWith(10, 0)),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 10 },
    })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "step.started" && event.stepID === "b")).toBe(false);
    const failure = events.find((event) => event.type === "step.failed");
    expect(failure?.type === "step.failed" && failure.error.code).toBe("UNKNOWN_AGENT");
    expect(failure?.type === "step.failed" && failure.error.stepID).toBe("b");
    expect(prompts["missing"]).toBeUndefined();
  });

  it("rejects an invalid workflow budget before workflow.started", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one")],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A") });

    const events: WorkflowEvent[] = [];
    await expect(
      (async () => {
        for await (const event of streamWorkflow(foundry, workflow, {
          prompt: "go",
          budget: { maxTokens: 0 },
        })) {
          events.push(event);
        }
      })(),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
    expect(events).toEqual([]);
  });

  it("skips a when:false step despite an exhausted budget", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        step("a", "agent-a", "one"),
        { ...step("b", "agent-b", "two"), when: () => false },
      ],
    });
    const { foundry } = fakeFoundry({
      "agent-a": completedWithUsage("A", usageWith(10, 0)),
      "agent-b": completedWithUsage("B", usageWith(10, 0)),
    });

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 10 },
    })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(events.some((event) => event.type === "step.skipped")).toBe(true);
    expect(events.some((event) => event.type === "step.failed")).toBe(false);
    expect(result?.status).toBe("completed");
    expect(result?.usage).toMatchObject({ totalTokens: 10, reported: true });
  });

  it("aggregates usage across completed steps without double counting", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
    });
    const first = usageWith(2, 3, {
      reasoningTokens: 1,
      cacheReadTokens: 1,
      cacheWriteTokens: 1,
      cost: 0.1,
      turns: 2,
      attempts: 1,
      model: { providerID: "p", modelID: "m1" },
      tools: { read: { started: 1, completed: 1, failed: 0 } },
    });
    const second = usageWith(4, 5, {
      cost: 0.2,
      turns: 1,
      attempts: 2,
      model: { providerID: "p", modelID: "m2" },
      tools: {
        read: { started: 1, completed: 0, failed: 1 },
        write: { started: 2, completed: 1, failed: 0 },
      },
    });
    const { foundry } = fakeFoundry({
      "agent-a": completedWithUsage("A", first),
      "agent-b": completedWithUsage("B", second),
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.usage).toMatchObject({
      inputTokens: 6,
      outputTokens: 8,
      reasoningTokens: 1,
      cacheReadTokens: 1,
      cacheWriteTokens: 1,
      totalTokens: 17,
      cost: expect.closeTo(0.3, 10),
      turns: 3,
      attempts: 3,
      reported: true,
      tools: {
        read: { started: 2, completed: 1, failed: 1 },
        write: { started: 2, completed: 1, failed: 0 },
      },
    });
    expect(result.usage?.durationMs).toEqual(expect.any(Number));
    expect(result.usage?.model).toBeUndefined();
  });

  it("forwards run.usage.unpriced through step.event", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one")],
    });
    const { foundry } = fakeFoundry({
      "agent-a": [
        {
          type: "run.usage.unpriced",
          runID: "r",
          models: [{ providerID: "vertex", modelID: "claude-sonnet-5-5" }],
        },
        ...completedWithUsage(
          "A",
          usageWith(100, 0, { cost: 0, costSource: "unreported" }),
        ),
      ],
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const forwarded = events.find(
      (event) => event.type === "step.event" && event.event.type === "run.usage.unpriced",
    );
    expect(forwarded).toMatchObject({
      type: "step.event",
      workflowID: "w",
      stepID: "a",
      event: {
        type: "run.usage.unpriced",
        runID: "r",
        models: [{ providerID: "vertex", modelID: "claude-sonnet-5-5" }],
      },
    });
  });

  it("carries costSource into workflow usage", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one")],
    });
    const { foundry } = fakeFoundry({
      "agent-a": completedWithUsage(
        "A",
        usageWith(100, 0, { cost: 0, costSource: "unreported" }),
      ),
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.usage?.costSource).toBe("unreported");
  });

  it("treats an unreported step cost as inert for maxCost", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
    });
    const { foundry } = fakeFoundry({
      "agent-a": completedWithUsage(
        "A",
        usageWith(100, 0, { cost: 0, costSource: "unreported" }),
      ),
      "agent-b": completedWithUsage(
        "B",
        usageWith(100, 0, { cost: 0, costSource: "unreported" }),
      ),
    });

    const result = await runWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxCost: 0.01 },
    });

    expect(result.status).toBe("completed");
    expect(result.artifacts).toEqual({ one: "A", two: "B" });
    expect(result.usage).toMatchObject({
      cost: 0,
      costSource: "unreported",
      totalTokens: 200,
    });
  });

  it("fails maxCost when a step reports a cost above the limit", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
    });
    const { foundry, prompts } = fakeFoundry({
      "agent-a": completedWithUsage(
        "A",
        usageWith(100, 0, { cost: 0.02, costSource: "estimated" }),
      ),
      "agent-b": completedWithUsage("B", usageWith(100, 0)),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxCost: 0.01 },
    })) {
      events.push(event);
    }

    const stepFailure = events.find((event) => event.type === "step.failed");
    if (stepFailure?.type !== "step.failed") throw new Error("expected step.failed");
    expect(stepFailure.error.code).toBe("BUDGET_EXCEEDED");
    expect(stepFailure.error.details).toMatchObject({ dimension: "maxCost" });
    expect(prompts["agent-b"]).toBeUndefined();
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("omits costSource from workflow usage when no step reports one", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one")],
    });
    const { foundry } = fakeFoundry({
      "agent-a": completedWithUsage("A", usageWith(100, 0)),
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.usage).toBeDefined();
    expect(Object.hasOwn(result.usage as RunUsage, "costSource")).toBe(false);
  });

  it("ORs reported across mixed true and false steps", async () => {
    for (const reports of [[true, false], [false, true]] as const) {
      const workflow = defineWorkflow({
        id: "w",
        steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
      });
      const { foundry } = fakeFoundry({
        "agent-a": completedWithUsage("A", usageWith(1, 0, { reported: reports[0] })),
        "agent-b": completedWithUsage("B", usageWith(1, 0, { reported: reports[1] })),
      });

      const result = await runWorkflow(foundry, workflow, { prompt: "go" });

      expect(result.usage?.reported).toBe(true);
    }
  });

  it("records all-skipped workflows as zero unreported usage", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ ...step("a", "agent-a", "one"), when: () => false }],
    });
    const { foundry } = fakeFoundry({ "agent-a": completed("A") });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cost: 0,
      turns: 0,
      reported: false,
    });
    expect(result.usage?.durationMs).toEqual(expect.any(Number));
    expect(result.usage?.model).toBeUndefined();
  });

  it("carries the aborted aggregate including the aborting step", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
    });
    const { foundry } = fakeFoundry({
      "agent-a": completedWithUsage("A", usageWith(2, 1)),
      "agent-b": abortedWithUsage(usageWith(3, 2)),
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.status).toBe("aborted");
    expect(result.usage).toMatchObject({ totalTokens: 8, reported: true });
    expect(result.usage?.durationMs).toEqual(expect.any(Number));
  });

  it("includes a reported parallel branch in the abort aggregate", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "panel",
          type: "parallel",
          steps: [step("a", "ra", "fa"), step("b", "rb", "fb")],
        },
      ],
    });
    const aborted = [
      { type: "run.completed", result: { runID: "r", sessionID: "s", output: "", status: "aborted" } },
    ] as never;
    const { foundry } = fakeFoundry({
      ra: completedWithUsage("A", usageWith(5, 0)),
      rb: aborted,
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.status).toBe("aborted");
    expect(result.usage).toMatchObject({ totalTokens: 5, turns: 1, reported: true });
  });

  it("includes every step usage in the failed workflow error details", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
    });
    const failure = usageWith(4, 1, { turns: 2 });
    const { foundry } = fakeFoundry({
      "agent-a": completedWithUsage("A", usageWith(2, 1)),
      "agent-b": failedWithUsage(failure),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const stepFailure = events.find((event) => event.type === "step.failed");
    if (stepFailure?.type !== "step.failed") throw new Error("expected step.failed");
    expect(stepFailure.error.details).toMatchObject({ usage: usageToJson(failure) });

    const workflowFailure = events.at(-1);
    if (workflowFailure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(workflowFailure.error.code).toBe("RUN_FAILED");
    expect(workflowFailure.error.details).toMatchObject({
      usage: expect.objectContaining({ totalTokens: 8, turns: 3, reported: true }),
    });
  });

  it("preserves pre-existing run.failed details alongside usage", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one")],
    });
    const failureUsage = usageWith(3, 2);
    const existing = { reason: "provider_error", attempts: 2 };
    const { foundry } = fakeFoundry({
      "agent-a": failedWithUsage(failureUsage, "boom", existing),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const stepFailure = events.find((event) => event.type === "step.failed");
    if (stepFailure?.type !== "step.failed") throw new Error("expected step.failed");
    expect(stepFailure.error.details).toMatchObject({
      ...existing,
      usage: usageToJson(failureUsage),
    });

    const workflowFailure = events.at(-1);
    if (workflowFailure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(workflowFailure.error.details).toMatchObject({
      ...existing,
      usage: expect.objectContaining({ totalTokens: 5, reported: true }),
    });
  });

  it("applies a step budget per loop invocation", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: () => false,
          steps: [step("s", "agent-a", "one", { maxTokens: 5 })],
        },
      ],
    });
    const { foundry, budgets } = fakeFoundry({
      "agent-a": completedWithUsage("x", usageWith(1, 0)),
    });

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(budgets["agent-a"]).toEqual([
      { maxTokens: 5 },
      { maxTokens: 5 },
      { maxTokens: 5 },
    ]);
    expect(result.usage).toMatchObject({ totalTokens: 3, turns: 3, reported: true });
  });

  it("recomputes the remaining workflow budget each loop iteration", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: () => false,
          steps: [step("s", "agent-a", "one")],
        },
      ],
    });
    const { foundry, budgets } = fakeFoundry({
      "agent-a": completedWithUsage("x", usageWith(1, 0)),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 2 },
    })) {
      events.push(event);
    }

    expect(budgets["agent-a"]).toEqual([{ maxTokens: 2 }, { maxTokens: 1 }]);
    expect(events.filter((event) => event.type === "step.started")).toHaveLength(2);
    const failure = events.find((event) => event.type === "step.failed");
    expect(failure?.type === "step.failed" && failure.error.code).toBe("BUDGET_EXCEEDED");
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("passes the group-start remainder to every parallel branch and sums the results", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        step("seed", "seeder", "code"),
        {
          id: "panel",
          type: "parallel",
          steps: [step("a", "ra", "fa"), step("b", "rb", "fb")],
        },
      ],
    });
    const { foundry, budgets } = fakeFoundry({
      seeder: completedWithUsage("CODE", usageWith(10, 0)),
      ra: completedWithUsage("A", usageWith(5, 0)),
      rb: completedWithUsage("B", usageWith(5, 0)),
    });

    const result = await runWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 100 },
    });

    expect(budgets["ra"]).toEqual([{ maxTokens: 45 }]);
    expect(budgets["rb"]).toEqual([{ maxTokens: 45 }]);
    expect(result.usage).toMatchObject({ totalTokens: 20, turns: 3, reported: true });
  });

  it("sums both parallel branch usages into a failed workflow error", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "panel",
          type: "parallel",
          steps: [step("a", "ra", "fa"), step("b", "rb", "fb")],
        },
      ],
    });
    const { foundry } = fakeFoundry({
      ra: completedWithUsage("A", usageWith(5, 0)),
      rb: failedWithUsage(usageWith(4, 0)),
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failure = events.at(-1);
    if (failure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(failure.error.details).toMatchObject({
      usage: expect.objectContaining({ totalTokens: 9, reported: true }),
    });
  });

  it("uses workflow wall-clock for duration and the remaining duration budget", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [step("a", "agent-a", "one"), step("b", "agent-b", "two")],
    });
    const { foundry, budgets } = fakeFoundry({
      "agent-a": completed("A"),
      "agent-b": completed("B"),
    });
    let now = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const originalStream = foundry.stream;
    foundry.stream = (agent, input) => {
      if (String(agent) === "agent-a") now = 2500;
      if (String(agent) === "agent-b") now = 3000;
      return originalStream(agent, input);
    };

    try {
      const result = await runWorkflow(foundry, workflow, {
        prompt: "go",
        budget: { maxDurationMs: 10000 },
      });

      expect(budgets["agent-a"]).toEqual([{ maxDurationMs: 10000 }]);
      expect(budgets["agent-b"]).toEqual([{ maxDurationMs: 7500 }]);
      expect(result.usage?.durationMs).toBe(3000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("streamWorkflow commands", () => {
  it("runs a command, stores the full result and emits command events", async () => {
    const result = commandResult({ stdout: "ok\n" });
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          type: "command",
          id: "check",
          command: "check",
          args: ["--fast"],
          cwd: "packages/app",
          timeoutMs: 1000,
          produces: { name: "checkResult" },
        },
      ],
    });
    const { foundry, commandCalls } = fakeFoundry({}, { commands: { check: result } });

    const events: WorkflowEvent[] = [];
    let workflowResult;
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      directory: "/repo",
    })) {
      events.push(event);
      if (event.type === "workflow.completed") workflowResult = event.result;
    }

    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "command.started",
      "command.completed",
      "workflow.completed",
    ]);
    const completed = events.find((event) => event.type === "command.completed");
    if (completed?.type !== "command.completed") throw new Error("expected command.completed");
    expect(completed.commandID).toBe("check");
    expect(completed.failed).toBe(false);
    expect(completed.artifact).toEqual({ name: "checkResult", value: result });
    expect(workflowResult?.artifacts.checkResult).toEqual(result);
    expect(workflowResult?.output).toEqual(result);
    expect(commandCalls[0]).toMatchObject({
      command: "check",
      args: ["--fast"],
      directory: "/repo",
      cwd: "packages/app",
      timeoutMs: 1000,
    });
  });

  it("passes the workflow signal to runCommand", async () => {
    const controller = new AbortController();
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ type: "command", id: "check", command: "check", produces: { name: "check" } }],
    });
    const { foundry, commandCalls } = fakeFoundry(
      {},
      { commands: { check: commandResult() } },
    );

    await runWorkflow(foundry, workflow, { prompt: "go", signal: controller.signal });

    expect(commandCalls[0]?.signal).toBe(controller.signal);
  });

  it("skips a command when its predicate is false without running it", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "seed", agent: "agent-a", produces: { name: "flag" }, prompt: () => "seed" },
        {
          type: "command",
          id: "check",
          command: "check",
          produces: { name: "check" },
          when: ({ artifacts }) => artifacts.flag !== "skip",
        },
      ],
    });
    const { foundry, commandCalls } = fakeFoundry({ "agent-a": completed("skip") });

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "step.started",
      "step.event",
      "step.event",
      "step.completed",
      "command.skipped",
      "workflow.completed",
    ]);
    expect(commandCalls).toHaveLength(0);
    expect(result?.artifacts.check).toBeUndefined();
  });

  it("fails the workflow on a non-zero exit by default", async () => {
    const result = commandResult({ exitCode: 3, stderr: "bad" });
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ type: "command", id: "check", command: "check", produces: { name: "check" } }],
    });
    const { foundry } = fakeFoundry({}, { commands: { check: result } });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "command.started",
      "command.failed",
      "workflow.failed",
    ]);
    const failed = events.find((event) => event.type === "command.failed");
    if (failed?.type !== "command.failed") throw new Error("expected command.failed");
    expect(failed.error.code).toBe("COMMAND_FAILED");
    expect(failed.error.stepID).toBe("check");
    expect(failed.error.details).toEqual(commandResultToJson(result));
    const last = events.at(-1);
    if (last?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(last.error.code).toBe("COMMAND_FAILED");
    expect(last.error.stepID).toBe("check");
  });

  it("stores a non-zero result and continues when failOnError is false", async () => {
    const failure = commandResult({ exitCode: 3, stderr: "bad" });
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          type: "command",
          id: "check",
          command: "check",
          produces: { name: "check" },
          failOnError: false,
        },
        {
          id: "after",
          agent: "agent-a",
          consumes: ["check"],
          produces: { name: "out" },
          prompt: ({ artifacts }) => `exit:${(artifacts.check as CommandResult).exitCode}`,
        },
      ],
    });
    const { foundry, prompts } = fakeFoundry(
      { "agent-a": completed("A") },
      { commands: { check: failure } },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const completedEvent = events.find((event) => event.type === "command.completed");
    if (completedEvent?.type !== "command.completed") throw new Error("expected command.completed");
    expect(completedEvent.failed).toBe(true);
    expect(completedEvent.artifact).toEqual({ name: "check", value: failure });
    expect(result?.artifacts.check).toEqual(failure);
    expect(prompts["agent-a"]).toBe("exit:3");
  });

  it("fails on a timeout even when failOnError is false", async () => {
    const result = commandResult({ exitCode: null, signal: null, timedOut: true });
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          type: "command",
          id: "check",
          command: "check",
          produces: { name: "check" },
          failOnError: false,
        },
      ],
    });
    const { foundry } = fakeFoundry({}, { commands: { check: result } });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "command.completed")).toBe(false);
    const failed = events.find((event) => event.type === "command.failed");
    if (failed?.type !== "command.failed") throw new Error("expected command.failed");
    expect(failed.error.code).toBe("COMMAND_FAILED");
    expect(failed.error.stepID).toBe("check");
    expect(failed.error.details).toEqual(commandResultToJson(result));
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("fails a launch error even when failOnError is false", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          type: "command",
          id: "check",
          command: "check",
          produces: { name: "check" },
          failOnError: false,
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {},
      {
        commands: {
          check: new FoundryError({ code: "COMMAND_FAILED", message: "spawn failed" }),
        },
      },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failed = events.find((event) => event.type === "command.failed");
    if (failed?.type !== "command.failed") throw new Error("expected command.failed");
    expect(failed.error.code).toBe("COMMAND_FAILED");
    expect(failed.error.message).toBe("spawn failed");
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("treats a signal-killed result according to failOnError", async () => {
    const result = commandResult({ exitCode: null, signal: "SIGSEGV" });
    for (const failOnError of [true, false]) {
      const workflow = defineWorkflow({
        id: "w",
        steps: [
          {
            type: "command",
            id: "check",
            command: "check",
            produces: { name: "check" },
            failOnError,
          },
        ],
      });
      const { foundry } = fakeFoundry({}, { commands: { check: result } });

      const events: WorkflowEvent[] = [];
      for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
        events.push(event);
      }

      if (failOnError) {
        expect(events.some((event) => event.type === "command.completed")).toBe(false);
        expect(events.some((event) => event.type === "command.failed")).toBe(true);
        expect(events.at(-1)?.type).toBe("workflow.failed");
        continue;
      }

      const completed = events.find((event) => event.type === "command.completed");
      if (completed?.type !== "command.completed") throw new Error("expected command.completed");
      expect(completed.failed).toBe(true);
      expect(completed.artifact.value).toEqual(result);
      expect(events.at(-1)?.type).toBe("workflow.completed");
    }
  });

  it("validates a subset schema but stores the full result", async () => {
    const result = commandResult({ stdout: "hello", exitCode: 0 });
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          type: "command",
          id: "check",
          command: "check",
          produces: { name: "check", schema: z.object({ stdout: z.string() }) },
        },
      ],
    });
    const { foundry } = fakeFoundry({}, { commands: { check: result } });

    const events: WorkflowEvent[] = [];
    let workflowResult;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") workflowResult = event.result;
    }

    const completed = events.find((event) => event.type === "command.completed");
    if (completed?.type !== "command.completed") throw new Error("expected command.completed");
    expect(completed.artifact.value).toEqual(result);
    expect(workflowResult?.artifacts.check).toEqual(result);
  });

  it("fails a schema mismatch even when failOnError is false", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          type: "command",
          id: "check",
          command: "check",
          produces: { name: "check", schema: z.object({ stdout: z.number() }) },
          failOnError: false,
        },
      ],
    });
    const { foundry } = fakeFoundry({}, { commands: { check: commandResult() } });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failed = events.find((event) => event.type === "command.failed");
    if (failed?.type !== "command.failed") throw new Error("expected command.failed");
    expect(failed.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(failed.error.stepID).toBe("check");
    expect(events.at(-1)?.type).toBe("workflow.failed");
    expect(events.some((event) => event.type === "command.completed")).toBe(false);
  });

  it("aborts the workflow without a command failure event", async () => {
    const controller = new AbortController();
    const workflow = defineWorkflow({
      id: "w",
      steps: [{ type: "command", id: "check", command: "check", produces: { name: "check" } }],
    });
    const { foundry, commandCalls } = fakeFoundry(
      {},
      {
        commands: {
          check: () => {
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          },
        },
      },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      signal: controller.signal,
    })) {
      events.push(event);
    }

    expect(commandCalls).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual([
      "workflow.started",
      "command.started",
      "workflow.completed",
    ]);
    const last = events.at(-1);
    if (last?.type !== "workflow.completed") throw new Error("expected workflow.completed");
    expect(last.result.status).toBe("aborted");
    expect(events.some((event) => event.type === "command.failed")).toBe(false);
  });

  it("tags command events with the loop position", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: ({ artifacts }) =>
            (artifacts.check as CommandResult | undefined)?.exitCode === 0,
          steps: [
            {
              type: "command",
              id: "check",
              command: "check",
              produces: { name: "check" },
              failOnError: false,
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {},
      {
        commands: {
          check: (_input, call) => commandResult({ exitCode: call === 1 ? 1 : 0 }),
        },
      },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const tags = events
      .filter((event) => event.type === "command.started")
      .map((event) => [event.loopID, event.iteration]);
    expect(tags).toEqual([
      ["loop", 0],
      ["loop", 1],
    ]);
    expect(events.filter((event) => event.type === "command.completed")).toHaveLength(2);
    const completedIndex = events.findIndex((event) => event.type === "command.completed");
    const loopCompletedIndex = events.findIndex((event) => event.type === "loop.completed");
    expect(completedIndex).toBeGreaterThan(-1);
    expect(completedIndex).toBeLessThan(loopCompletedIndex);
    expect(result?.loops?.loop).toEqual({ iterations: 2, converged: true });
    expect((result?.artifacts.check as CommandResult).exitCode).toBe(0);
  });

  it("recomputes a command's when each loop iteration", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 2,
          until: () => false,
          steps: [
            {
              type: "command",
              id: "check",
              command: "check",
              produces: { name: "check" },
              when: ({ artifacts }) => artifacts.check === undefined,
            },
          ],
        },
      ],
    });
    const { foundry, commandCalls } = fakeFoundry(
      {},
      { commands: { check: commandResult() } },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const started = events
      .filter((event) => event.type === "command.started")
      .map((event) => [event.loopID, event.iteration]);
    expect(started).toEqual([["loop", 0]]);
    const skipped = events
      .filter((event) => event.type === "command.skipped")
      .map((event) => [event.loopID, event.iteration]);
    expect(skipped).toEqual([["loop", 1]]);
    expect(commandCalls).toHaveLength(1);
  });

  it("tags command.failed and command.skipped with the loop position", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 2,
          until: () => false,
          steps: [
            {
              type: "command",
              id: "skipMe",
              command: "skipMe",
              produces: { name: "skipped" },
              when: () => false,
            },
            {
              type: "command",
              id: "failMe",
              command: "failMe",
              produces: { name: "failed" },
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {},
      { commands: { failMe: commandResult({ exitCode: 1 }) } },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const skipped = events.find((event) => event.type === "command.skipped");
    if (skipped?.type !== "command.skipped") throw new Error("expected command.skipped");
    expect(skipped.commandID).toBe("skipMe");
    expect(skipped.loopID).toBe("loop");
    expect(skipped.iteration).toBe(0);

    const failed = events.find((event) => event.type === "command.failed");
    if (failed?.type !== "command.failed") throw new Error("expected command.failed");
    expect(failed.commandID).toBe("failMe");
    expect(failed.loopID).toBe("loop");
    expect(failed.iteration).toBe(0);
    expect(failed.error.code).toBe("COMMAND_FAILED");
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("repairs with an agent when a tolerated command fails", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 3,
          until: ({ artifacts }) =>
            (artifacts.check as CommandResult | undefined)?.exitCode === 0,
          steps: [
            {
              type: "command",
              id: "check",
              command: "check",
              produces: { name: "check" },
              failOnError: false,
            },
            {
              id: "repair",
              agent: "repairer",
              consumes: ["check"],
              produces: { name: "repair" },
              prompt: () => "fix",
              when: ({ artifacts }) => (artifacts.check as CommandResult).exitCode !== 0,
            },
          ],
        },
      ],
    });
    const { foundry, commandCalls } = fakeFoundry(
      { repairer: (call) => completed(`fixed-${call}`) },
      {
        commands: {
          check: (_input, call) => commandResult({ exitCode: call === 1 ? 1 : 0 }),
        },
      },
    );

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(commandCalls).toHaveLength(2);
    expect(result.loops?.loop).toEqual({ iterations: 2, converged: true });
    expect(result.artifacts.repair).toBe("fixed-1");
    expect((result.artifacts.check as CommandResult).exitCode).toBe(0);
  });

  it("counts command wall-clock toward the next agent preflight and the workflow duration", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { type: "command", id: "check", command: "check", produces: { name: "check" } },
        { id: "after", agent: "agent-a", produces: { name: "out" }, prompt: () => "go" },
      ],
    });
    let now = 0;
    const { foundry, budgets } = fakeFoundry(
      { "agent-a": completedWithUsage("A", usageWith(1, 0)) },
      {
        commands: {
          check: () => {
            now = 2500;
            return commandResult({ durationMs: 2500 });
          },
        },
      },
    );
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const originalStream = foundry.stream;
    foundry.stream = (agent, input) => {
      now = 3000;
      return originalStream(agent, input);
    };

    try {
      const result = await runWorkflow(foundry, workflow, {
        prompt: "go",
        budget: { maxDurationMs: 10000 },
      });

      expect(budgets["agent-a"]).toEqual([{ maxDurationMs: 7500 }]);
      expect(result.usage?.durationMs).toBe(3000);
      expect(result.usage).toMatchObject({ inputTokens: 1, totalTokens: 1, reported: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("does not budget-preflight a command node", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" },
        { type: "command", id: "check", command: "check", produces: { name: "check" } },
        { id: "b", agent: "agent-b", produces: { name: "two" }, prompt: () => "b" },
      ],
    });
    const { foundry, commandCalls } = fakeFoundry(
      {
        "agent-a": completedWithUsage("A", usageWith(10, 0)),
        "agent-b": completedWithUsage("B", usageWith(1, 0)),
      },
      { commands: { check: commandResult() } },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 10 },
    })) {
      events.push(event);
    }

    expect(commandCalls).toHaveLength(1);
    expect(events.some((event) => event.type === "command.completed")).toBe(true);
    const failed = events.find((event) => event.type === "step.failed");
    expect(failed?.type === "step.failed" && failed.error.code).toBe("BUDGET_EXCEEDED");
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("resolves workflow.output from a command artifact including a trailing default", async () => {
    const result = commandResult({ stdout: "done" });
    const explicit = defineWorkflow({
      id: "w",
      output: "check",
      steps: [{ type: "command", id: "check", command: "check", produces: { name: "check" } }],
    });
    const implicit = defineWorkflow({
      id: "w",
      steps: [{ type: "command", id: "check", command: "check", produces: { name: "check" } }],
    });

    const first = await runWorkflow(
      fakeFoundry({}, { commands: { check: result } }).foundry,
      explicit,
      { prompt: "go" },
    );
    expect(first.output).toEqual(result);

    const second = await runWorkflow(
      fakeFoundry({}, { commands: { check: result } }).foundry,
      implicit,
      { prompt: "go" },
    );
    expect(second.output).toEqual(result);
  });

  it("uses a loop's trailing command artifact as the default output", async () => {
    const result = commandResult({ stdout: "loop-done", exitCode: 1 });
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 2,
          until: ({ artifacts }) =>
            (artifacts.check as CommandResult | undefined)?.exitCode === 0,
          steps: [
            {
              type: "command",
              id: "check",
              command: "check",
              produces: { name: "check" },
              failOnError: false,
            },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry({}, { commands: { check: result } });

    const workflowResult = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(workflowResult.loops?.loop).toEqual({ iterations: 2, converged: false });
    expect(workflowResult.output).toEqual(result);
  });

  it("rejects a command workflow in client mode before workflow.started even when skipped", async () => {
    const workflows = [
      defineWorkflow({
        id: "w",
        steps: [
          {
            type: "command",
            id: "check",
            command: "check",
            when: () => false,
            produces: { name: "check" },
          },
        ],
      }),
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "loop",
            type: "loop",
            maxIterations: 1,
            until: () => true,
            steps: [
              {
                type: "command",
                id: "check",
                command: "check",
                when: () => false,
                produces: { name: "check" },
              },
            ],
          },
        ],
      }),
    ];

    for (const workflow of workflows) {
      const { foundry, commandCalls } = fakeFoundry(
        {},
        { mode: "client", commands: { check: commandResult() } },
      );
      const events: WorkflowEvent[] = [];
      await expect(
        (async () => {
          for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
            events.push(event);
          }
        })(),
      ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
      expect(events).toEqual([]);
      expect(commandCalls).toHaveLength(0);
    }
  });
});

describe("streamWorkflow verify", () => {
  it("runs one verifier per finding, stores the aggregate and sums usage", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", {
          prompt: (ctx) =>
            `${ctx.index}:${ctx.finding}:${ctx.mode}:${(ctx.artifacts.review as string[]).join(",")}`,
        }),
      ],
    });
    const { foundry, calls, runs } = fakeFoundry(
      { reviewer: [], verifier: [] },
      {
        stream: (agent, input) => {
          if (agent === "reviewer") return completed('["alpha","beta"]');
          const [, finding] = input.prompt.split(":");
          return [
            verdictEvent(
              finding === "alpha" ? "confirmed" : "refuted",
              `reason-${finding}`,
              usageWith(10, 5, { model: { providerID: "p", modelID: "m" } }),
            ),
          ];
        },
      },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const verifierCalls = calls.filter((call) => call.agent === "verifier");
    expect(verifierCalls).toHaveLength(2);
    expect(verifierCalls.map((call) => call.input.prompt.split("\n")[0])).toEqual([
      "0:alpha:verify:alpha,beta",
      "1:beta:verify:alpha,beta",
    ]);
    expect(runs).toHaveLength(0);

    const started = events.find((event) => event.type === "verify.started");
    if (started?.type !== "verify.started") throw new Error("expected verify.started");
    expect(started).toMatchObject({ verifyID: "check", findings: 2, mode: "verify" });

    const findings = events.filter((event) => event.type === "verify.finding.completed");
    expect(findings).toEqual([
      expect.objectContaining({
        verifyID: "check",
        index: 0,
        verdict: "confirmed",
        model: { providerID: "p", modelID: "m" },
        usage: expect.objectContaining({ totalTokens: 15 }),
      }),
      expect.objectContaining({
        verifyID: "check",
        index: 1,
        verdict: "refuted",
        model: { providerID: "p", modelID: "m" },
        usage: expect.objectContaining({ totalTokens: 15 }),
      }),
    ]);

    const completedEvent = events.find((event) => event.type === "verify.completed");
    if (completedEvent?.type !== "verify.completed") throw new Error("expected verify.completed");
    expect(completedEvent).not.toHaveProperty("usage");

    const startedIndex = events.findIndex((event) => event.type === "verify.started");
    const findingIndices = events
      .map((event, index) => (event.type === "verify.finding.completed" ? index : -1))
      .filter((index) => index >= 0);
    const completedIndex = events.findIndex((event) => event.type === "verify.completed");
    expect(startedIndex).toBeGreaterThan(-1);
    expect(findingIndices[0]).toBeGreaterThan(startedIndex);
    expect(completedIndex).toBeGreaterThan(findingIndices.at(-1)!);

    const aggregate: VerifyResult = {
      mode: "verify",
      results: [
        { finding: "alpha", verdict: "confirmed", reason: "reason-alpha" },
        { finding: "beta", verdict: "refuted", reason: "reason-beta" },
      ],
      confirmed: ["alpha"],
      refuted: ["beta"],
    };
    expect(completedEvent.artifact).toEqual({ name: "verified", value: aggregate });
    expect(result?.artifacts.verified).toEqual(aggregate);
    expect(result?.output).toEqual(aggregate);
    expect(result?.usage).toMatchObject({ totalTokens: 30, turns: 2, reported: true });
  });

  it("computes findings with a resolver", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.object({ issues: z.array(z.string()) }) },
          prompt: () => "review",
        },
        verifyNode(
          "check",
          ({ artifacts }) => ({ findings: (artifacts.review as { issues: string[] }).issues }),
          "verified",
          { prompt: (ctx) => ctx.finding },
        ),
      ],
    });
    const { foundry, calls } = fakeFoundry(
      {},
      {
        stream: {
          reviewer: () => completed('{"issues":["alpha","beta"]}'),
          verifier: (_agent, input) => [
            verdictEvent(input.prompt.startsWith("alpha") ? "confirmed" : "refuted", "reason"),
          ],
        },
      },
    );

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(2);
    expect(result.artifacts.verified).toMatchObject({
      confirmed: ["alpha"],
      refuted: ["beta"],
    });
  });

  it("fails ARTIFACT_VALIDATION_FAILED when a findings resolver throws", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "review", agent: "reviewer", produces: { name: "review" }, prompt: () => "review" },
        verifyNode(
          "check",
          () => {
            throw new Error("bad resolver");
          },
          "verified",
        ),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed("anything") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(failure.error.message).toContain("bad resolver");
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
  });

  it("fails ARTIFACT_VALIDATION_FAILED when a resolver returns malformed findings", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "review", agent: "reviewer", produces: { name: "review" }, prompt: () => "review" },
        verifyNode("check", () => ({ findings: [1] as never }), "verified"),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed("anything") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(failure.error.message).toContain("entry 0");
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
  });

  it("passes a verifier model override to every run", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", {
          model: { providerID: "openai", modelID: "gpt-5" },
          prompt: (ctx) => ctx.finding,
        }),
      ],
    });
    const { foundry, calls } = fakeFoundry(
      {},
      {
        stream: {
          reviewer: () => completed('["a","b"]'),
          verifier: (_agent, input) => [verdictEvent("confirmed", input.prompt)],
        },
      },
    );

    await runWorkflow(foundry, workflow, { prompt: "go" });

    const verifierCalls = calls.filter((call) => call.agent === "verifier");
    expect(verifierCalls).toHaveLength(2);
    expect(verifierCalls.map((call) => call.input.model)).toEqual([
      { providerID: "openai", modelID: "gpt-5" },
      { providerID: "openai", modelID: "gpt-5" },
    ]);
  });

  it("stores the full aggregate even when produces.schema is a subset", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          type: "verify",
          id: "check",
          agent: "verifier",
          findings: "review",
          produces: {
            name: "verified",
            schema: z.object({ confirmed: z.array(z.string()) }),
          },
          prompt: (ctx) => ctx.finding,
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {},
      {
        stream: {
          reviewer: () => completed('["a","b"]'),
          verifier: (_agent, input) => [
            verdictEvent(
              input.prompt.startsWith("a") ? "confirmed" : "refuted",
              "reason",
              usageWith(1, 0),
            ),
          ],
        },
      },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const full: VerifyResult = {
      mode: "verify",
      results: [
        { finding: "a", verdict: "confirmed", reason: "reason" },
        { finding: "b", verdict: "refuted", reason: "reason" },
      ],
      confirmed: ["a"],
      refuted: ["b"],
    };
    const completedEvent = events.find((event) => event.type === "verify.completed");
    if (completedEvent?.type !== "verify.completed") throw new Error("expected verify.completed");
    expect(completedEvent.artifact).toEqual({ name: "verified", value: full });
    expect(result?.artifacts.verified).toEqual(full);
    expect(result?.output).toEqual(full);
  });

  it("emits finding events in completion order while preserving input order", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", {
          prompt: (ctx) => ctx.finding,
          concurrency: 2,
        }),
      ],
    });
    const findings = ["a", "b", "c"];
    const started = [deferred(), deferred(), deferred()];
    const gates = [deferred(), deferred(), deferred()];
    const { foundry } = fakeFoundry(
      { reviewer: [], verifier: [] },
      {
        stream: (agent, input) => {
          if (agent === "reviewer") return completed('["a","b","c"]');
          const index = findings.indexOf(input.prompt.split("\n")[0]!);
          return (async function* () {
            started[index]!.resolve();
            await gates[index]!.promise;
            yield verdictEvent(index === 1 ? "refuted" : "confirmed", `reason-${index}`, usageWith(1, 0));
          })();
        },
      },
    );

    const events: WorkflowEvent[] = [];
    const consuming = (async () => {
      for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
        events.push(event);
      }
    })();

    await started[0]!.promise;
    await started[1]!.promise;
    expect(events.some((event) => event.type === "verify.started")).toBe(true);

    gates[1]!.resolve();
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === "verify.finding.completed")).toHaveLength(1),
    );
    await started[2]!.promise;
    gates[0]!.resolve();
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === "verify.finding.completed")).toHaveLength(2),
    );
    gates[2]!.resolve();
    await consuming;

    const completedOrder = events
      .filter((event) => event.type === "verify.finding.completed")
      .map((event) => event.index);
    expect(completedOrder).toEqual([1, 0, 2]);

    const result = events.at(-1);
    if (result?.type !== "workflow.completed") throw new Error("expected workflow.completed");
    const aggregate = result.result.artifacts.verified as VerifyResult;
    expect(aggregate.results.map((entry) => entry.finding)).toEqual(findings);
  });

  it("skips a verify node whose when predicate is false", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", { when: () => false }),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed('["a"]') });

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(events.map((event) => event.type)).toContain("verify.skipped");
    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
    expect(result?.artifacts.verified).toBeUndefined();
  });

  it("aborts before verify.started when the signal is already aborted, even with empty findings", async () => {
    const controller = new AbortController();
    controller.abort();
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified"),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed("[]") });

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    expect(events.some((event) => event.type === "verify.failed")).toBe(false);
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
    expect(result?.status).toBe("aborted");
  });

  it("fails ARTIFACT_VALIDATION_FAILED for malformed findings before starting", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "review", agent: "reviewer", produces: { name: "review" }, prompt: () => "review" },
        verifyNode("check", "review", "verified"),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed("not a findings list") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(failure.error.stepID).toBe("check");
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("keeps the pre-abort check ahead of malformed findings", async () => {
    const controller = new AbortController();
    controller.abort();
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        { id: "review", agent: "reviewer", produces: { name: "review" }, prompt: () => "review" },
        verifyNode("check", "review", "verified"),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed("not a findings list") });

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    expect(events.some((event) => event.type === "verify.failed")).toBe(false);
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
    expect(result?.status).toBe("aborted");
  });

  it("keeps findings parsing ahead of capabilities, unknown agent and budget", async () => {
    const cases: Array<{
      extra: Partial<Omit<VerifyDescriptor, "type" | "id" | "findings" | "produces">>;
      budget?: { maxTokens: number };
    }> = [
      { extra: { capabilities: { tools: ["nope"] } } },
      { extra: { agent: "missing" } },
      { extra: {}, budget: { maxTokens: 1 } },
    ];

    for (const testCase of cases) {
      const workflow = defineWorkflow({
        id: "w",
        steps: [
          { id: "review", agent: "reviewer", produces: { name: "review" }, prompt: () => "review" },
          verifyNode("check", "review", "verified", testCase.extra),
        ],
      });
      const { foundry, calls } = fakeFoundry({
        reviewer: completedWithUsage("not a findings list", usageWith(1, 0)),
        verifier: [],
      });

      const events: WorkflowEvent[] = [];
      for await (const event of streamWorkflow(foundry, workflow, {
        prompt: "go",
        ...(testCase.budget !== undefined ? { budget: testCase.budget } : {}),
      })) {
        events.push(event);
      }

      expect(events.some((event) => event.type === "verify.started")).toBe(false);
      const failure = events.find((event) => event.type === "verify.failed");
      if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
      expect(failure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
      expect(failure.error.stepID).toBe("check");
      expect(
        calls.filter((call) => call.agent === "verifier" || call.agent === "missing"),
      ).toHaveLength(0);
      expect(events.at(-1)?.type).toBe("workflow.failed");
    }
  });

  it("fails ARTIFACT_VALIDATION_FAILED when a producer was skipped and the findings artifact is missing", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          when: () => false,
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified"),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed('["a"]') });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
  });

  it("completes empty findings with an empty aggregate without agent, capability or budget checks", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          type: "verify",
          id: "check",
          agent: "missing-verifier",
          findings: "review",
          mode: "refute",
          capabilities: { tools: ["nope"] },
          produces: {
            name: "verified",
            schema: z.object({
              mode: z.literal("refute"),
              results: z.array(z.unknown()).length(0),
              confirmed: z.array(z.string()).length(0),
              refuted: z.array(z.string()).length(0),
            }),
          },
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({
      reviewer: completedWithUsage("[]", usageWith(1, 0)),
    });

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 1 },
    })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const started = events.find((event) => event.type === "verify.started");
    if (started?.type !== "verify.started") throw new Error("expected verify.started");
    expect(started).toMatchObject({ findings: 0, mode: "refute" });
    const completed = events.find((event) => event.type === "verify.completed");
    if (completed?.type !== "verify.completed") throw new Error("expected verify.completed");
    expect(completed.artifact.value).toEqual({
      mode: "refute",
      results: [],
      confirmed: [],
      refuted: [],
    });
    expect(calls.filter((call) => call.agent === "missing-verifier")).toHaveLength(0);
    expect(result?.status).toBe("completed");
  });

  it("validates an empty aggregate against produces.schema", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          type: "verify",
          id: "check",
          agent: "verifier",
          findings: "review",
          produces: {
            name: "verified",
            schema: z.object({ results: z.array(z.unknown()).min(1) }),
          },
        },
      ],
    });
    const { foundry } = fakeFoundry({ reviewer: completed("[]") });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(true);
    expect(events.some((event) => event.type === "verify.completed")).toBe(false);
    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(failure.error.stepID).toBe("check");
    expect(events.at(-1)?.type).toBe("workflow.failed");
  });

  it("fails INVALID_DESCRIPTOR for invalid capabilities before starting", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", {
          capabilities: { tools: ["nope"] },
        }),
      ],
    });
    const { foundry, calls } = fakeFoundry({
      reviewer: completed('["a"]'),
      verifier: [],
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("INVALID_DESCRIPTOR");
    expect(failure.error.stepID).toBe("check");
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
  });

  it("fails UNKNOWN_AGENT before starting", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", { agent: "missing" }),
      ],
    });
    const { foundry, calls } = fakeFoundry({ reviewer: completed('["a"]') });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("UNKNOWN_AGENT");
    expect(failure.error.stepID).toBe("check");
    expect(calls.filter((call) => call.agent === "missing")).toHaveLength(0);
  });

  it("fails BUDGET_EXCEEDED before starting when the workflow remainder is exhausted", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified"),
      ],
    });
    const { foundry, calls } = fakeFoundry({
      reviewer: completedWithUsage('["a"]', usageWith(1, 0)),
      verifier: [],
    });

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, {
      prompt: "go",
      budget: { maxTokens: 1 },
    })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "verify.started")).toBe(false);
    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("BUDGET_EXCEEDED");
    expect(failure.error.stepID).toBe("check");
    expect(calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
  });

  it("keeps capability and unknown-agent precedence over the budget preflight", async () => {
    const base = {
      id: "review" as const,
      agent: "reviewer",
      produces: { name: "review", schema: z.array(z.string()) },
      prompt: () => "review",
    };
    const cases: Array<[VerifyDescriptor, string]> = [
      [
        verifyNode("check", "review", "verified", {
          agent: "missing",
          capabilities: { tools: ["nope"] },
        }),
        "INVALID_DESCRIPTOR",
      ],
      [verifyNode("check", "review", "verified", { agent: "missing" }), "UNKNOWN_AGENT"],
    ];

    for (const [node, code] of cases) {
      const workflow = defineWorkflow({ id: "w", steps: [base, node] });
      const { foundry, calls } = fakeFoundry({
        reviewer: completedWithUsage('["a"]', usageWith(1, 0)),
      });

      const events: WorkflowEvent[] = [];
      for await (const event of streamWorkflow(foundry, workflow, {
        prompt: "go",
        budget: { maxTokens: 1 },
      })) {
        events.push(event);
      }

      const failure = events.find((event) => event.type === "verify.failed");
      if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
      expect(failure.error.code).toBe(code);
      expect(calls.filter((call) => call.agent === "missing")).toHaveLength(0);
    }
  });

  it("validates the aggregate schema after a successful pool and adds its usage to the failure", async () => {
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        {
          type: "verify",
          id: "check",
          agent: "verifier",
          findings: "review",
          produces: {
            name: "verified",
            schema: z.object({ confirmed: z.array(z.string()).min(1) }),
          },
        },
      ],
    });
    const { foundry } = fakeFoundry(
      { reviewer: [], verifier: [] },
      {
        stream: (agent) => {
          if (agent === "reviewer") return completed('["a"]');
          return [verdictEvent("refuted", "not real", usageWith(5, 0))];
        },
      },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "verify.completed")).toBe(false);
    expect(events.some((event) => event.type === "verify.finding.completed")).toBe(true);
    const failure = events.find((event) => event.type === "verify.failed");
    if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
    expect(failure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(failure.error.stepID).toBe("check");
    expect(failure.error.details).toMatchObject({
      usage: expect.objectContaining({ totalTokens: 5, reported: true }),
    });
    const workflowFailure = events.at(-1);
    if (workflowFailure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
    expect(workflowFailure.error.code).toBe("ARTIFACT_VALIDATION_FAILED");
    expect(workflowFailure.error.details).toMatchObject({
      usage: expect.objectContaining({ totalTokens: 5, reported: true }),
    });
  });

  it("completes aborted and keeps in-flight usage on a caller abort without verify.failed", async () => {
    const controller = new AbortController();
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", {
          prompt: (ctx) => ctx.finding,
          concurrency: 1,
        }),
      ],
    });
    const verifierStarted = deferred();
    const { foundry } = fakeFoundry(
      { reviewer: [], verifier: [] },
      {
        stream: (agent, input) => {
          if (agent === "reviewer") return completed('["a","b"]');
          return (async function* () {
            verifierStarted.resolve();
            await new Promise<void>((resolve) => {
              if (input.signal?.aborted) return resolve();
              input.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            yield {
              type: "run.completed",
              result: {
                runID: "r",
                sessionID: "ses",
                output: "",
                status: "aborted",
                usage: usageWith(4, 0),
              },
            } as FoundryEvent;
          })();
        },
      },
    );

    const events: WorkflowEvent[] = [];
    const consuming = (async () => {
      for await (const event of streamWorkflow(foundry, workflow, {
        prompt: "go",
        signal: controller.signal,
      })) {
        events.push(event);
      }
    })();

    await verifierStarted.promise;
    controller.abort();
    await consuming;

    expect(events.some((event) => event.type === "verify.failed")).toBe(false);
    expect(events.some((event) => event.type === "verify.completed")).toBe(false);
    const last = events.at(-1);
    if (last?.type !== "workflow.completed") throw new Error("expected workflow.completed");
    expect(last.result.status).toBe("aborted");
    expect(last.result.usage).toMatchObject({ totalTokens: 4, turns: 1, reported: true });
    expect(last.result.artifacts.verified).toBeUndefined();
  });

  it("emits a finding completed as the caller aborts and keeps its usage", async () => {
    const controller = new AbortController();
    const workflow = defineWorkflow({
      id: "w",
      steps: [
        {
          id: "review",
          agent: "reviewer",
          produces: { name: "review", schema: z.array(z.string()) },
          prompt: () => "review",
        },
        verifyNode("check", "review", "verified", {
          prompt: (ctx) => ctx.finding,
          concurrency: 1,
        }),
      ],
    });
    const verifierStarted = deferred();
    const release = deferred();
    const { foundry } = fakeFoundry(
      { reviewer: [], verifier: [] },
      {
        stream: (agent) => {
          if (agent === "reviewer") return completed('["a"]');
          return (async function* () {
            verifierStarted.resolve();
            await release.promise;
            controller.abort();
            yield verdictEvent("confirmed", "real", usageWith(4, 0));
          })();
        },
      },
    );

    const events: WorkflowEvent[] = [];
    const consuming = (async () => {
      for await (const event of streamWorkflow(foundry, workflow, {
        prompt: "go",
        signal: controller.signal,
      })) {
        events.push(event);
      }
    })();

    await verifierStarted.promise;
    release.resolve();
    await consuming;

    const finding = events.find((event) => event.type === "verify.finding.completed");
    if (finding?.type !== "verify.finding.completed") {
      throw new Error("expected verify.finding.completed");
    }
    expect(finding).toMatchObject({
      index: 0,
      verdict: "confirmed",
      usage: expect.objectContaining({ totalTokens: 4 }),
    });
    expect(events.some((event) => event.type === "verify.failed")).toBe(false);
    expect(events.some((event) => event.type === "verify.completed")).toBe(false);
    const last = events.at(-1);
    if (last?.type !== "workflow.completed") throw new Error("expected workflow.completed");
    expect(last.result.status).toBe("aborted");
    expect(last.result.usage).toMatchObject({ totalTokens: 4, turns: 1, reported: true });
    expect(last.result.artifacts.verified).toBeUndefined();
  });

  it("preserves verifier run failure codes, details and usage", async () => {
    for (const code of ["BUDGET_EXCEEDED", "MODEL_UNAVAILABLE", "RUNTIME_BOOT_FAILED"] as const) {
      const workflow = defineWorkflow({
        id: "w",
        steps: [
          {
            id: "review",
            agent: "reviewer",
            produces: { name: "review", schema: z.array(z.string()) },
            prompt: () => "review",
          },
          verifyNode("check", "review", "verified"),
        ],
      });
      const { foundry } = fakeFoundry(
        { reviewer: [], verifier: [] },
        {
          stream: (agent) => {
            if (agent === "reviewer") return completed('["a"]');
            return [
              {
                type: "run.failed",
                error: new FoundryError({
                  code,
                  message: `failed with ${code}`,
                  kind: "environment",
                  retryable: false,
                  details: { reason: "provider" },
                }),
                usage: usageWith(3, 2),
              },
            ];
          },
        },
      );

      const events: WorkflowEvent[] = [];
      for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
        events.push(event);
      }

      const failure = events.find((event) => event.type === "verify.failed");
      if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
      expect(failure.error.code).toBe(code);
      expect(failure.error.kind).toBe("environment");
      expect(failure.error.retryable).toBe(false);
      expect(failure.error.stepID).toBe("check");
      expect(failure.error.details).toMatchObject({
        reason: "provider",
        index: 0,
        usage: expect.objectContaining({ totalTokens: 5, reported: true }),
      });
      const workflowFailure = events.at(-1);
      if (workflowFailure?.type !== "workflow.failed") throw new Error("expected workflow.failed");
      expect(workflowFailure.error.code).toBe(code);
      expect(workflowFailure.error.stepID).toBe("check");
      expect(workflowFailure.error.details).toMatchObject({
        reason: "provider",
        index: 0,
        usage: expect.objectContaining({ totalTokens: 5, reported: true }),
      });
      expect(events.some((event) => event.type === "verify.completed")).toBe(false);
    }
  });

  it("fails VERIFY_FAILED for an invalid verdict and an unexpected abort", async () => {
    const cases: Array<() => FoundryEvent[]> = [
      () => [
        {
          type: "run.completed",
          result: {
            runID: "r",
            sessionID: "ses",
            output: JSON.stringify({ verdict: "maybe", reason: "x" }),
            status: "completed",
            usage: usageWith(1, 0),
          },
        },
      ],
      () => [
        {
          type: "run.completed",
          result: {
            runID: "r",
            sessionID: "ses",
            output: "",
            status: "aborted",
            usage: usageWith(1, 0),
          },
        },
      ],
    ];

    for (const script of cases) {
      const workflow = defineWorkflow({
        id: "w",
        steps: [
          {
            id: "review",
            agent: "reviewer",
            produces: { name: "review", schema: z.array(z.string()) },
            prompt: () => "review",
          },
          verifyNode("check", "review", "verified"),
        ],
      });
      const { foundry } = fakeFoundry(
        { reviewer: [], verifier: [] },
        {
          stream: (agent) => (agent === "reviewer" ? completed('["a"]') : script()),
        },
      );

      const events: WorkflowEvent[] = [];
      for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
        events.push(event);
      }

      const failure = events.find((event) => event.type === "verify.failed");
      if (failure?.type !== "verify.failed") throw new Error("expected verify.failed");
      expect(failure.error.code).toBe("VERIFY_FAILED");
      expect(failure.error.kind).toBe("environment");
      expect(failure.error.retryable).toBe(false);
      expect(failure.error.stepID).toBe("check");
      expect(failure.error.details).toMatchObject({ index: 0 });
      expect(events.at(-1)?.type).toBe("workflow.failed");
    }
  });

  it("tags verify events with the loop position and resolves an explicit output", async () => {
    const workflow = defineWorkflow({
      id: "w",
      output: "verified",
      steps: [
        {
          id: "loop",
          type: "loop",
          maxIterations: 2,
          until: () => false,
          steps: [
            {
              id: "review",
              agent: "reviewer",
              produces: { name: "review", schema: z.array(z.string()) },
              prompt: () => "review",
            },
            verifyNode("check", "review", "verified"),
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry(
      { reviewer: [], verifier: [] },
      {
        stream: (agent) =>
          agent === "reviewer"
            ? completed('["a"]')
            : [verdictEvent("confirmed", "real", usageWith(1, 0))],
      },
    );

    const events: WorkflowEvent[] = [];
    let result;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    const startedTags = events
      .filter((event) => event.type === "verify.started")
      .map((event) => [event.loopID, event.iteration]);
    const findingTags = events
      .filter((event) => event.type === "verify.finding.completed")
      .map((event) => [event.loopID, event.iteration]);
    const completedTags = events
      .filter((event) => event.type === "verify.completed")
      .map((event) => [event.loopID, event.iteration]);

    expect(startedTags).toEqual([
      ["loop", 0],
      ["loop", 1],
    ]);
    expect(findingTags).toEqual([
      ["loop", 0],
      ["loop", 1],
    ]);
    expect(completedTags).toEqual([
      ["loop", 0],
      ["loop", 1],
    ]);
    expect(result?.loops?.loop).toEqual({ iterations: 2, converged: false });
    const aggregate: VerifyResult = {
      mode: "verify",
      results: [{ finding: "a", verdict: "confirmed", reason: "real" }],
      confirmed: ["a"],
      refuted: [],
    };
    expect(result?.output).toEqual(aggregate);
    expect(result?.artifacts.verified).toEqual(aggregate);
    expect(result?.usage).toMatchObject({ totalTokens: 2, turns: 2, reported: true });
  });
});

describe("workflow tool steps", () => {
  it("calls a configured brokered tool and stores its content", async () => {
    const seen: unknown[] = [];
    const tool = brokeredTool({
      execute: async (input) => {
        seen.push(input);
        return { content: "found it" };
      },
    });
    const workflow = defineWorkflow({
      id: "tool",
      steps: [
        {
          type: "tool",
          id: "lookup",
          tool: "lookup",
          input: { query: "x" },
          produces: { name: "found" },
        },
      ],
    });
    const { foundry } = fakeFoundry({}, { brokeredTools: [tool] });
    const events: WorkflowEvent[] = [];
    let result: Extract<WorkflowEvent, { type: "workflow.completed" }>["result"] | undefined;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(seen).toEqual([{ query: "x" }]);
    expect(result?.artifacts.found).toBe("found it");
    expect(events.map((event) => event.type)).toContain("tool.started");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool.completed",
        toolID: "lookup",
        artifact: { name: "found", value: "found it" },
        failed: false,
      }),
    );
  });

  it("validates the tool result against produces.schema", async () => {
    const workflow = defineWorkflow({
      id: "tool-schema",
      steps: [
        {
          type: "tool",
          id: "lookup",
          tool: "lookup",
          produces: { name: "found", schema: z.object({ answer: z.number() }) },
        },
      ],
    });
    const { foundry } = fakeFoundry(
      {},
      {
        brokeredTools: [
          brokeredTool({ execute: async () => ({ content: '{"answer":42}' }) }),
        ],
      },
    );

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.artifacts.found).toEqual({ answer: 42 });
  });

  it("fails on a tool error result unless failOnError is false", async () => {
    const workflow = defineWorkflow({
      id: "tool-error",
      steps: [
        {
          type: "tool",
          id: "lookup",
          tool: "lookup",
          produces: { name: "found" },
        },
      ],
    });
    const failing = brokeredTool({
      execute: async () => ({ content: "nope", isError: true }),
    });
    const { foundry } = fakeFoundry({}, { brokeredTools: [failing] });

    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      code: "RUN_FAILED",
    });

    const tolerated = defineWorkflow({
      id: "tool-tolerated",
      steps: [
        {
          type: "tool",
          id: "lookup",
          tool: "lookup",
          produces: { name: "found" },
          failOnError: false,
        },
      ],
    });
    const res = await runWorkflow(fakeFoundry({}, { brokeredTools: [failing] }).foundry, tolerated, {
      prompt: "go",
    });
    expect(res.artifacts.found).toBe("nope");
  });

  it("rejects an unconfigured or non-workflow tool before starting", async () => {
    const unconfigured = defineWorkflow({
      id: "tool-missing",
      steps: [
        { type: "tool", id: "lookup", tool: "missing", produces: { name: "found" } },
      ],
    });
    await expect(
      runWorkflow(fakeFoundry({}).foundry, unconfigured, { prompt: "go" }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR", message: /unconfigured tool/ });

    const forbidden = defineWorkflow({
      id: "tool-forbidden",
      steps: [
        { type: "tool", id: "lookup", tool: "lookup", produces: { name: "found" } },
      ],
    });
    await expect(
      runWorkflow(
        fakeFoundry(
          {},
          { brokeredTools: [brokeredTool({ workflow: false })] },
        ).foundry,
        forbidden,
        { prompt: "go" },
      ),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR", message: /workflow step/ });
  });

  it("enforces tool input and output bounds", async () => {
    const inputWorkflow = defineWorkflow({
      id: "tool-input-bound",
      steps: [
        {
          type: "tool",
          id: "lookup",
          tool: "lookup",
          input: { query: "x".repeat(100) },
          produces: { name: "found" },
        },
      ],
    });
    await expect(
      runWorkflow(
        fakeFoundry({}, { brokeredTools: [brokeredTool({ maxInputBytes: 8 })] }).foundry,
        inputWorkflow,
        { prompt: "go" },
      ),
    ).rejects.toMatchObject({ code: "RUN_FAILED", message: /input exceeds/ });

    const outputWorkflow = defineWorkflow({
      id: "tool-output-bound",
      steps: [
        { type: "tool", id: "lookup", tool: "lookup", produces: { name: "found" } },
      ],
    });
    await expect(
      runWorkflow(
        fakeFoundry(
          {},
          {
            brokeredTools: [
              brokeredTool({
                maxOutputBytes: 4,
                execute: async () => ({ content: "too long" }),
              }),
            ],
          },
        ).foundry,
        outputWorkflow,
        { prompt: "go" },
      ),
    ).rejects.toMatchObject({ code: "RUN_FAILED", message: /output exceeds/ });
  });

  it("retries a failed tool step", async () => {
    let calls = 0;
    const workflow = defineWorkflow({
      id: "tool-retry",
      steps: [
        {
          type: "tool",
          id: "lookup",
          tool: "lookup",
          produces: { name: "found" },
          retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
        },
      ],
    });
    const tool = brokeredTool({
      execute: async () => {
        calls += 1;
        return calls === 1
          ? { content: "no", isError: true }
          : { content: "yes" };
      },
    });

    const result = await runWorkflow(
      fakeFoundry({}, { brokeredTools: [tool] }).foundry,
      workflow,
      { prompt: "go" },
    );

    expect(calls).toBe(2);
    expect(result.artifacts.found).toBe("yes");
  });
});

describe("plugin workflow sinks", () => {
  function workflowWithStep(capabilities?: CapabilitySet) {
    return defineWorkflow({
      id: "wf",
      steps: [
        {
          id: "step",
          agent: "agent-a",
          produces: { name: "out" },
          prompt: () => "x",
          ...(capabilities !== undefined ? { capabilities } : {}),
        },
      ],
    });
  }

  it("dispatches workflow events in order", async () => {
    const seen: SinkEvent[] = [];
    const workflow = workflowWithStep();
    const { foundry } = fakeFoundry(
      { "agent-a": completed("A") },
      { sink: (event) => seen.push(event) },
    );

    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(seen.map((entry) => entry.scope)).toEqual(events.map(() => "workflow"));
    expect(seen.map((entry) => entry.event)).toEqual(events);
  });

  it("attaches workflow and step context to a step run", async () => {
    const workflow = workflowWithStep();
    const { foundry, calls } = fakeFoundry({ "agent-a": completed("A") });

    await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(readSinkContext(calls[0]!.input)).toEqual({
      workflowID: "wf",
      stepID: "step",
    });
  });

  it("attaches the parallel branch id to a branch run", async () => {
    const workflow = defineWorkflow({
      id: "wf",
      steps: [
        {
          type: "parallel",
          id: "group",
          steps: [
            { id: "a", agent: "agent-a", produces: { name: "one" }, prompt: () => "a" },
            { id: "b", agent: "agent-b", produces: { name: "two" }, prompt: () => "b" },
          ],
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({
      "agent-a": completed("A"),
      "agent-b": completed("B"),
    });

    await runWorkflow(foundry, workflow, { prompt: "go" });

    const contexts = calls.map((call) => readSinkContext(call.input));
    expect(contexts).toContainEqual({ workflowID: "wf", stepID: "a", parallelID: "group" });
    expect(contexts).toContainEqual({ workflowID: "wf", stepID: "b", parallelID: "group" });
  });

  it("attaches the verify id to a verifier run", async () => {
    const workflow = defineWorkflow({
      id: "wf",
      steps: [
        {
          type: "verify",
          id: "check",
          agent: "verifier",
          findings: () => ["a finding"],
          produces: { name: "verified" },
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({
      verifier: [verdictEvent("confirmed", "real")],
    });

    await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(readSinkContext(calls[0]!.input)).toEqual({
      workflowID: "wf",
      stepID: "check",
    });
  });

  it("validates step capabilities against configured brokered tools", async () => {
    const workflow = workflowWithStep({ tools: ["lookup"] });
    const configured = fakeFoundry(
      { "agent-a": completed("A") },
      { brokeredToolNames: ["lookup"] },
    );

    const result = await runWorkflow(configured.foundry, workflow, { prompt: "go" });
    expect(result.output).toBe("A");

    const unconfigured = fakeFoundry({ "agent-a": completed("A") });
    await expect(
      runWorkflow(unconfigured.foundry, workflow, { prompt: "go" }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
  });

  it("keeps the workflow alive when a sink throws", async () => {
    const dispatcher = createSinkDispatcher([
      {
        pluginID: "atypica.test",
        sink: {
          id: "thrower",
          onEvent: () => {
            throw new Error("boom");
          },
          onError: () => {},
        },
      },
    ]);
    const workflow = workflowWithStep();
    const { foundry } = fakeFoundry(
      { "agent-a": completed("A") },
      { sink: dispatcher.emit },
    );

    const result = await runWorkflow(foundry, workflow, { prompt: "go" });

    expect(result.output).toBe("A");
  });
});

describe("streamWorkflow node policies", () => {
  function retryStep(retry: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number }) {
    return defineWorkflow({
      id: "retry",
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "out" },
          prompt: () => "x",
          retry,
        },
      ],
    });
  }

  it("retries a failed step and accumulates usage across attempts", async () => {
    const workflow = retryStep({ attempts: 3, baseDelayMs: 1, maxDelayMs: 1 });
    const { foundry, calls } = fakeFoundry({
      "agent-a": (call) =>
        call === 1
          ? failedWithUsage(usageWith(10, 5))
          : completedWithUsage("A", usageWith(20, 5)),
    });
    const events: WorkflowEvent[] = [];
    let result: Extract<WorkflowEvent, { type: "workflow.completed" }>["result"] | undefined;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(calls).toHaveLength(2);
    expect(result?.artifacts.out).toBe("A");
    expect(result?.usage).toMatchObject({ inputTokens: 30, outputTokens: 10 });
    expect(events.filter((event) => event.type === "node.retrying")).toEqual([
      expect.objectContaining({
        nodeID: "a",
        nodeType: "step",
        attempt: 2,
        delayMs: 1,
      }),
    ]);
  });

  it("fails the workflow after the retry budget is exhausted", async () => {
    const workflow = retryStep({ attempts: 2, baseDelayMs: 1, maxDelayMs: 1 });
    const { foundry, calls } = fakeFoundry({
      "agent-a": () => failedWithUsage(usageWith(5, 5)),
    });

    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      code: "RUN_FAILED",
    });
    expect(calls).toHaveLength(2);
  });

  it("treats attempts: 1 as no retry", async () => {
    const workflow = retryStep({ attempts: 1, baseDelayMs: 1, maxDelayMs: 1 });
    const { foundry, calls } = fakeFoundry({
      "agent-a": () => failedWithUsage(usageWith(5, 5)),
    });
    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(calls).toHaveLength(1);
    expect(events.some((event) => event.type === "node.retrying")).toBe(false);
  });

  it("continues after a tolerated step failure and records it", async () => {
    const workflow = defineWorkflow({
      id: "tolerate",
      steps: [
        {
          id: "optional",
          agent: "agent-a",
          produces: { name: "optional-out" },
          prompt: () => "x",
          continueOnError: true,
        },
        { id: "required", agent: "agent-b", produces: { name: "out" }, prompt: () => "y" },
      ],
    });
    const { foundry } = fakeFoundry({
      "agent-a": failedWithUsage(usageWith(5, 5)),
      "agent-b": completed("B"),
    });
    const events: WorkflowEvent[] = [];
    let result: Extract<WorkflowEvent, { type: "workflow.completed" }>["result"] | undefined;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(result?.status).toBe("completed");
    expect(result?.artifacts).toEqual({ out: "B" });
    expect(result?.failures).toEqual([
      { id: "optional", type: "step", error: expect.objectContaining({ code: "RUN_FAILED" }) },
    ]);
    expect(events.some((event) => event.type === "node.tolerated")).toBe(true);
  });

  it("applies workflow defaults and lets a node disable continueOnError", async () => {
    const workflow = defineWorkflow({
      id: "policy",
      policy: { retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 1 }, continueOnError: true },
      steps: [
        {
          id: "a",
          agent: "agent-a",
          produces: { name: "out" },
          prompt: () => "x",
          continueOnError: false,
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({
      "agent-a": () => failedWithUsage(usageWith(5, 5)),
    });

    await expect(runWorkflow(foundry, workflow, { prompt: "go" })).rejects.toMatchObject({
      code: "RUN_FAILED",
    });
    expect(calls).toHaveLength(2);
  });

  it("does not retry a structural failure", async () => {
    const workflow = defineWorkflow({
      id: "unknown",
      steps: [
        {
          id: "a",
          agent: "missing",
          produces: { name: "out" },
          prompt: () => "x",
          retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
        },
      ],
    });
    const { foundry, calls } = fakeFoundry({});
    const events: WorkflowEvent[] = [];
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
    }

    expect(calls).toHaveLength(0);
    expect(events.some((event) => event.type === "node.retrying")).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "workflow.failed", error: expect.objectContaining({ code: "UNKNOWN_AGENT" }) }),
    );
  });

  it("retries a failed command", async () => {
    const workflow = defineWorkflow({
      id: "command-retry",
      steps: [
        {
          type: "command",
          id: "check",
          command: "check",
          produces: { name: "out" },
          retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
        },
      ],
    });
    const { foundry, commandCalls } = fakeFoundry(
      {},
      {
        commands: {
          check: (_input, call) =>
            call === 1 ? commandResult({ exitCode: 1 }) : commandResult({ stdout: "ok" }),
        },
      },
    );
    const events: WorkflowEvent[] = [];
    let result: Extract<WorkflowEvent, { type: "workflow.completed" }>["result"] | undefined;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(commandCalls).toHaveLength(2);
    expect(result?.status).toBe("completed");
    expect(result?.artifacts.out).toMatchObject({ exitCode: 0, stdout: "ok" });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "node.retrying", nodeType: "command", nodeID: "check" }),
    );
  });

  it("tolerates a failed parallel branch without failing the group", async () => {
    const workflow = defineWorkflow({
      id: "parallel-tolerate",
      steps: [
        {
          type: "parallel",
          id: "group",
          steps: [
            {
              id: "a",
              agent: "agent-a",
              produces: { name: "a-out" },
              prompt: () => "x",
              continueOnError: true,
            },
            { id: "b", agent: "agent-b", produces: { name: "b-out" }, prompt: () => "y" },
          ],
        },
      ],
    });
    const { foundry } = fakeFoundry({
      "agent-a": failedWithUsage(usageWith(5, 5)),
      "agent-b": completed("B"),
    });
    const events: WorkflowEvent[] = [];
    let result: Extract<WorkflowEvent, { type: "workflow.completed" }>["result"] | undefined;
    for await (const event of streamWorkflow(foundry, workflow, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }

    expect(result?.status).toBe("completed");
    expect(result?.failures).toEqual([
      { id: "a", type: "step", error: expect.objectContaining({ code: "RUN_FAILED" }) },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "parallel.completed", failed: 0 }),
    );
  });

  it("accounts for failed attempts when checking the retry budget", async () => {
    const workflow = retryStep({ attempts: 3, baseDelayMs: 1, maxDelayMs: 1 });
    const { foundry, calls } = fakeFoundry({
      "agent-a": () => failedWithUsage(usageWith(10, 10)),
    });

    await expect(
      runWorkflow(foundry, workflow, { prompt: "go", budget: { maxTokens: 20 } }),
    ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(calls).toHaveLength(1);
  });
});

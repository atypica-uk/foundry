import { describe, expect, it } from "vitest";
import { defineWorkflow, type VerifyDescriptor } from "../../src/orchestration/workflow";
import { FoundryError } from "../../src/runtime/errors";
import { MAX_GATE_TIMEOUT_MS } from "../../src/runtime/command";
import type { RepoCapture } from "../../src/runtime/repoState";

const step = (id: string, agent: string, produces: string, consumes?: string[]) => ({
  id,
  agent,
  consumes,
  produces: { name: produces },
  prompt: () => "do the thing",
});

const repoStep = (
  id: string,
  agent: string,
  produces: string,
  capture: RepoCapture[] | "all",
  consumes?: string[],
) => ({ ...step(id, agent, produces, consumes), capture });

const command = (id: string, produces: string, extra: Record<string, unknown> = {}) => ({
  type: "command" as const,
  id,
  command: "check",
  produces: { name: produces },
  ...extra,
});

const toolNode = (
  id: string,
  tool: string,
  produces: string,
  extra: Record<string, unknown> = {},
) => ({
  type: "tool" as const,
  id,
  tool,
  produces: { name: produces },
  ...extra,
});

const verify = (
  id: string,
  findings: VerifyDescriptor["findings"],
  produces: string,
  extra: Partial<Omit<VerifyDescriptor, "type" | "id" | "findings" | "produces">> = {},
) => ({
  type: "verify" as const,
  id,
  agent: "verifier",
  findings,
  produces: { name: produces },
  ...extra,
});

function expectInvalid(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(FoundryError);
    expect((error as FoundryError).code).toBe("INVALID_DESCRIPTOR");
    return;
  }
  throw new Error("expected defineWorkflow to throw");
}

describe("defineWorkflow", () => {
  it("returns the descriptor unchanged for a valid workflow", () => {
    const wf = { id: "w", steps: [step("a", "agent-a", "art-a"), step("b", "agent-b", "art-b", ["art-a"])] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("throws INVALID_DESCRIPTOR for duplicate step ids", () => {
    const wf = { id: "w", steps: [step("a", "x", "one"), step("a", "y", "two")] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("throws INVALID_DESCRIPTOR for duplicate artifact names", () => {
    const wf = { id: "w", steps: [step("a", "x", "dup"), step("b", "y", "dup")] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("throws INVALID_DESCRIPTOR when a step consumes an artifact not produced earlier", () => {
    const wf = { id: "w", steps: [step("a", "x", "one", ["missing"]), step("b", "y", "two")] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("throws INVALID_DESCRIPTOR when a step entry is not an object", () => {
    const wf = { id: "w", steps: [null as never] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("throws INVALID_DESCRIPTOR when output references an unknown artifact", () => {
    const wf = { id: "w", steps: [step("a", "x", "one")], output: "nope" };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("throws INVALID_DESCRIPTOR when there are no steps", () => {
    expectInvalid(() => defineWorkflow({ id: "w", steps: [] }));
  });

  it("rejects a non-function when", () => {
    const wf = { id: "w", steps: [{ ...step("a", "x", "one"), when: 123 as never }] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("accepts a function when", () => {
    const wf = { id: "w", steps: [{ ...step("a", "x", "one"), when: () => true }] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("accepts a valid static step budget", () => {
    const wf = {
      id: "w",
      steps: [{ ...step("a", "x", "one"), budget: { maxTokens: 100, maxCost: 0 } }],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects an invalid step budget", () => {
    expectInvalid(() =>
      defineWorkflow({ id: "w", steps: [{ ...step("a", "x", "one"), budget: { maxTokens: 0 } }] }),
    );
    expectInvalid(() =>
      defineWorkflow({ id: "w", steps: [{ ...step("a", "x", "one"), budget: {} }] }),
    );
    expectInvalid(() =>
      defineWorkflow({ id: "w", steps: [{ ...step("a", "x", "one"), budget: { maxCost: -1 } }] }),
    );
  });

  it("rejects an invalid step budget inside a loop or parallel group", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "loop",
            type: "loop" as const,
            until: () => true,
            maxIterations: 1,
            steps: [{ ...step("body", "x", "one"), budget: { maxDurationMs: 0 } }],
          },
        ],
      }),
    );
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "panel",
            type: "parallel" as const,
            steps: [{ ...step("branch", "x", "one"), budget: { maxTurns: 1.5 } }],
          },
        ],
      }),
    );
  });

  it("accepts a static or function step capability", () => {
    const staticCaps = { ...step("a", "x", "one"), capabilities: { tools: ["read"], allowShell: false } };
    const functionCaps = { ...step("b", "y", "two"), capabilities: () => ({ paths: ["/workspace"] }) };
    expect(defineWorkflow({ id: "w", steps: [staticCaps, functionCaps] })).toEqual({
      id: "w",
      steps: [staticCaps, functionCaps],
    });
  });

  it("rejects a step capability that is neither an object nor a function", () => {
    const wf = { id: "w", steps: [{ ...step("a", "x", "one"), capabilities: "read" as never }] };
    expectInvalid(() => defineWorkflow(wf));
    const arrayCaps = { id: "w", steps: [{ ...step("a", "x", "one"), capabilities: [] as never }] };
    expectInvalid(() => defineWorkflow(arrayCaps));
  });

  it("accepts a valid loop", () => {
    const wf = {
      id: "w",
      steps: [
        { id: "a", agent: "x", produces: { name: "one" }, prompt: () => "a" },
        { id: "loop", type: "loop" as const, until: () => true, maxIterations: 2, steps: [
          { id: "b", agent: "y", consumes: ["one"], produces: { name: "two" }, prompt: () => "b" },
        ] },
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects a loop with non-positive maxIterations", () => {
    const wf = { id: "w", steps: [{ id: "loop", type: "loop" as const, until: () => true, maxIterations: 0, steps: [{ id: "b", agent: "y", produces: { name: "two" }, prompt: () => "b" }] }] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a loop with an empty body", () => {
    const wf = { id: "w", steps: [{ id: "loop", type: "loop" as const, until: () => true, maxIterations: 1, steps: [] }] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a loop without until", () => {
    const wf = { id: "w", steps: [{ id: "loop", type: "loop" as const, maxIterations: 1, steps: [{ id: "b", agent: "y", produces: { name: "two" }, prompt: () => "b" }] } as never] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("accepts nested loops within the depth bound", () => {
    const wf = { id: "w", steps: [{ id: "loop", type: "loop" as const, until: () => true, maxIterations: 1, steps: [{ id: "loop2", type: "loop" as const, until: () => true, maxIterations: 1, steps: [{ id: "b", agent: "y", produces: { name: "two" }, prompt: () => "b" }] }] } as never] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects nesting beyond the depth bound", () => {
    const inner = (depth: number): unknown =>
      depth === 0
        ? { id: "b", agent: "y", produces: { name: "two" }, prompt: () => "b" }
        : {
            id: `loop${depth}`,
            type: "loop" as const,
            until: () => true,
            maxIterations: 1,
            steps: [inner(depth - 1)],
          };
    expectInvalid(() => defineWorkflow({ id: "w", steps: [inner(5) as never] }));
  });

  it("rejects duplicate ids across a loop and its body", () => {
    const wf = { id: "w", steps: [
      { id: "dup", agent: "x", produces: { name: "one" }, prompt: () => "a" },
      { id: "loop", type: "loop" as const, until: () => true, maxIterations: 1, steps: [{ id: "dup", agent: "y", produces: { name: "two" }, prompt: () => "b" }] },
    ] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("allows a loop body to shadow an outer artifact", () => {
    const wf = { id: "w", steps: [
      { id: "a", agent: "x", produces: { name: "code" }, prompt: () => "a" },
      { id: "loop", type: "loop" as const, until: () => true, maxIterations: 1, steps: [
        { id: "review", agent: "r", consumes: ["code"], produces: { name: "review" }, prompt: () => "r" },
        { id: "fix", agent: "e", consumes: ["code", "review"], produces: { name: "code" }, prompt: () => "f" },
      ] },
    ] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("accepts a valid parallel group", () => {
    const wf = {
      id: "w",
      steps: [
        { id: "seed", agent: "x", produces: { name: "code" }, prompt: () => "s" },
        { id: "panel", type: "parallel" as const, steps: [
          { id: "a", agent: "ra", consumes: ["code"], produces: { name: "fa" }, prompt: () => "a" },
          { id: "b", agent: "rb", consumes: ["code"], produces: { name: "fb" }, prompt: () => "b" },
        ] },
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects a parallel group with an empty body", () => {
    expectInvalid(() => defineWorkflow({ id: "w", steps: [{ id: "panel", type: "parallel" as const, steps: [] }] }));
  });

  it("rejects nested nodes inside a parallel group", () => {
    const wf = { id: "w", steps: [{ id: "panel", type: "parallel" as const, steps: [
      { id: "l", type: "loop" as const, until: () => true, maxIterations: 1, steps: [{ id: "x", agent: "a", produces: { name: "n" }, prompt: () => "x" }] },
    ] }] };
    expectInvalid(() => defineWorkflow(wf as never));
  });

  it("accepts a parallel group nested inside a loop", () => {
    const wf = { id: "w", steps: [
      { id: "l", type: "loop" as const, until: () => true, maxIterations: 1, steps: [
        { id: "p", type: "parallel" as const, steps: [
          { id: "a", agent: "x", produces: { name: "fa" }, prompt: () => "a" },
        ] },
      ] },
    ] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects parallel nested inside a parallel group", () => {
    const wf = { id: "w", steps: [
      { id: "p", type: "parallel" as const, steps: [
        { id: "q", type: "parallel" as const, steps: [
          { id: "a", agent: "x", produces: { name: "fa" }, prompt: () => "a" },
        ] },
      ] },
    ] };
    expectInvalid(() => defineWorkflow(wf as never));
  });

  it("rejects duplicate branch artifacts in a parallel group", () => {
    const wf = { id: "w", steps: [{ id: "panel", type: "parallel" as const, steps: [
      { id: "a", agent: "ra", produces: { name: "dup" }, prompt: () => "a" },
      { id: "b", agent: "rb", produces: { name: "dup" }, prompt: () => "b" },
    ] }] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a parallel branch that shadows a prior artifact", () => {
    const wf = { id: "w", steps: [
      { id: "seed", agent: "x", produces: { name: "code" }, prompt: () => "s" },
      { id: "panel", type: "parallel" as const, steps: [
        { id: "a", agent: "ra", produces: { name: "code" }, prompt: () => "a" },
      ] },
    ] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a parallel branch consuming a sibling branch output", () => {
    const wf = { id: "w", steps: [{ id: "panel", type: "parallel" as const, steps: [
      { id: "a", agent: "ra", produces: { name: "fa" }, prompt: () => "a" },
      { id: "b", agent: "rb", consumes: ["fa"], produces: { name: "fb" }, prompt: () => "b" },
    ] }] };
    expectInvalid(() => defineWorkflow(wf));
  });
});

describe("defineWorkflow repo capture", () => {
  it("accepts capture all and non-empty capture arrays", () => {
    const wf = {
      id: "w",
      steps: [
        repoStep("a", "x", "one", "all"),
        repoStep("b", "y", "two", ["head", "diff"]),
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects an unknown, empty or duplicate capture selection", () => {
    const unknown = { id: "w", steps: [repoStep("a", "x", "one", ["nope"] as never)] };
    expectInvalid(() => defineWorkflow(unknown));

    const empty = { id: "w", steps: [repoStep("a", "x", "one", [])] };
    expectInvalid(() => defineWorkflow(empty));

    const duplicate = { id: "w", steps: [repoStep("a", "x", "one", ["head", "head"])] };
    expectInvalid(() => defineWorkflow(duplicate));

    const notCapture = { id: "w", steps: [{ ...step("a", "x", "one"), capture: "nope" as never }] };
    expectInvalid(() => defineWorkflow(notCapture));
  });

  it("rejects capture on a step inside a parallel node", () => {
    const wf = { id: "w", steps: [{ id: "panel", type: "parallel" as const, steps: [
      repoStep("a", "ra", "fa", "all"),
    ] }] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects capture on a loop node", () => {
    const wf = {
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop" as const,
          capture: "all",
          until: () => true,
          maxIterations: 1,
          steps: [step("body", "x", "one")],
        },
      ],
    };
    expectInvalid(() => defineWorkflow(wf as never));
  });

  it("rejects capture on a parallel node", () => {
    const wf = {
      id: "w",
      steps: [
        {
          id: "panel",
          type: "parallel" as const,
          capture: "all",
          steps: [step("a", "ra", "fa")],
        },
      ],
    };
    expectInvalid(() => defineWorkflow(wf as never));
  });

  it("does not reserve a loop or parallel node id as a repository artifact", () => {
    const wf = {
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop" as const,
          until: () => true,
          maxIterations: 1,
          steps: [step("body", "x", "one")],
        },
        {
          id: "panel",
          type: "parallel" as const,
          steps: [step("pa", "ra", "fa"), step("pb", "rb", "fb")],
        },
        step("loop-producer", "y", "loop.repo"),
        step("panel-producer", "z", "panel.repo"),
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects a step before a loop producing a loop body's reserved repository artifact", () => {
    const wf = {
      id: "w",
      steps: [
        step("before", "y", "s.repo"),
        {
          id: "loop",
          type: "loop" as const,
          until: () => true,
          maxIterations: 1,
          steps: [repoStep("s", "x", "one", "all")],
        },
      ],
    };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a step after a loop producing a loop body's reserved repository artifact", () => {
    const wf = {
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop" as const,
          until: () => true,
          maxIterations: 1,
          steps: [repoStep("s", "x", "one", "all")],
        },
        step("after", "y", "s.repo"),
      ],
    };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a step producing its own reserved repository artifact", () => {
    const wf = { id: "w", steps: [repoStep("a", "x", "a.repo", "all")] };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a produces.name equal to a later capturing step's reserved name", () => {
    const wf = {
      id: "w",
      steps: [step("a", "x", "b.repo"), repoStep("b", "y", "two", "all")],
    };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("rejects a later produces.name equal to an earlier capturing step's reserved name", () => {
    const wf = {
      id: "w",
      steps: [repoStep("a", "x", "one", "all"), step("b", "y", "a.repo")],
    };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("allows a reserved repository artifact in workflow.output", () => {
    const wf = { id: "w", steps: [repoStep("a", "x", "one", "all")], output: "a.repo" };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects consuming a repository artifact before its producing step", () => {
    const wf = {
      id: "w",
      steps: [step("a", "x", "one", ["b.repo"]), repoStep("b", "y", "two", "all")],
    };
    expectInvalid(() => defineWorkflow(wf));
  });

  it("allows consuming a repository artifact after its producing step", () => {
    const wf = {
      id: "w",
      steps: [repoStep("a", "x", "one", "all"), step("b", "y", "two", ["a.repo"])],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("makes a loop body's repository artifact available to later body steps", () => {
    const wf = {
      id: "w",
      steps: [{ id: "loop", type: "loop" as const, until: () => true, maxIterations: 1, steps: [
        repoStep("s", "x", "one", "all"),
        step("t", "y", "two", ["s.repo"]),
      ] }],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });
});

describe("defineWorkflow commands", () => {
  it("accepts a command node at the top level and inside a loop", () => {
    const top = { id: "w", steps: [command("check", "result")] };
    expect(defineWorkflow(top)).toBe(top);

    const loop = {
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop" as const,
          until: () => true,
          maxIterations: 1,
          steps: [command("check", "result")],
        },
      ],
    };
    expect(defineWorkflow(loop)).toBe(loop);
  });

  it("accepts command args, cwd, timeout, failOnError and when", () => {
    const node = command("check", "result", {
      args: ["--check"],
      cwd: "packages/app",
      timeoutMs: 1000,
      failOnError: false,
      when: () => true,
    });
    const wf = { id: "w", steps: [node] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("accepts an empty cwd as the default", () => {
    const wf = { id: "w", steps: [command("check", "result", { cwd: "" })] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects an empty command, non-string args and non-string arg entries", () => {
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { command: "" })] }));
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { command: 1 })] }));
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { args: "x" })] }));
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { args: [1] })] }));
  });

  it("rejects an absolute or parent-traversing cwd", () => {
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { cwd: "/tmp" })] }));
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { cwd: "C:\\tmp" })] }));
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { cwd: "../x" })] }));
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { cwd: "a/../b" })] }));
    expectInvalid(() => defineWorkflow({ id: "w", steps: [command("check", "r", { cwd: 1 })] }));
  });

  it("rejects an out-of-bounds or non-integer timeout", () => {
    for (const timeoutMs of [0, -1, 1.5, MAX_GATE_TIMEOUT_MS + 1]) {
      expectInvalid(() =>
        defineWorkflow({ id: "w", steps: [command("check", "r", { timeoutMs })] }),
      );
    }
  });

  it("rejects a missing artifact name, non-boolean failOnError and non-function when", () => {
    expectInvalid(() =>
      defineWorkflow({ id: "w", steps: [command("check", "", { produces: {} })] }),
    );
    expectInvalid(() =>
      defineWorkflow({ id: "w", steps: [command("check", "r", { failOnError: "no" })] }),
    );
    expectInvalid(() =>
      defineWorkflow({ id: "w", steps: [command("check", "r", { when: true })] }),
    );
  });

  it("rejects agent, prompt, capabilities, budget and capture fields", () => {
    for (const extra of [
      { agent: "agent-a" },
      { prompt: () => "x" },
      { capabilities: { tools: ["read"] } },
      { budget: { maxTokens: 1 } },
      { capture: "all" },
    ]) {
      expectInvalid(() =>
        defineWorkflow({ id: "w", steps: [command("check", "r", extra)] }),
      );
    }
  });

  it("rejects duplicate command ids and artifact collisions", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [command("dup", "one"), command("dup", "two")],
      }),
    );
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [step("a", "x", "dup"), command("check", "dup")],
      }),
    );
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [command("check", "dup"), step("a", "x", "dup")],
      }),
    );
  });

  it("rejects a command inside a parallel group", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "panel",
            type: "parallel" as const,
            steps: [command("check", "result") as never],
          },
        ],
      } as never),
    );
  });

  it("makes a command artifact available to later steps and workflow.output", () => {
    const wf = {
      id: "w",
      output: "check",
      steps: [
        command("check", "check"),
        step("after", "x", "out", ["check"]),
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects a command producing a reserved repository artifact", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [command("check", "s.repo"), repoStep("s", "x", "one", "all")],
      }),
    );
  });

  it("rejects duplicate artifacts between a loop command and a loop step", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "loop",
            type: "loop" as const,
            until: () => true,
            maxIterations: 1,
            steps: [command("check", "dup"), step("s", "x", "dup")],
          },
        ],
      }),
    );
  });

  it("accepts nested loops in command workflows", () => {
    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "loop",
            type: "loop" as const,
            until: () => true,
            maxIterations: 1,
            steps: [
              {
                id: "inner",
                type: "loop" as const,
                until: () => true,
                maxIterations: 1,
                steps: [step("s", "x", "one")],
              },
            ] as never,
          },
        ],
      } as never),
    ).not.toThrow();
  });
});

describe("defineWorkflow tool nodes", () => {
  it("accepts a tool node at the top level, in a loop and in a forEach", () => {
    expect(() =>
      defineWorkflow({
        id: "tools",
        steps: [
          step("list-step", "agent-a", "list"),
          toolNode("top", "lookup", "one"),
          {
            type: "loop",
            id: "loop",
            until: () => true,
            maxIterations: 1,
            steps: [toolNode("in-loop", "lookup", "two")],
          },
          {
            type: "forEach",
            id: "items",
            items: "list",
            produces: { name: "all" },
            steps: [toolNode("in-item", "lookup", "three")],
          },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects a tool node in a parallel group", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "parallel-tool",
        steps: [
          {
            type: "parallel",
            id: "group",
            steps: [toolNode("a", "lookup", "one") as never],
          },
        ],
      }),
    );
  });

  it("rejects missing fields, repair, unknown keys and reserved artifacts", () => {
    for (const node of [
      toolNode("a", "", "one"),
      toolNode("a", "lookup", ""),
      toolNode("a", "lookup", "one", { produces: { name: "one", repair: 1 } }),
      toolNode("a", "lookup", "one", { unknown: true }),
      toolNode("a", "lookup", "one", { failOnError: "yes" }),
      toolNode("a", "lookup", "one", { when: "yes" }),
      toolNode("a", "lookup", "one", { retry: { attempts: 0 } }),
    ]) {
      expectInvalid(() => defineWorkflow({ id: "bad-tool", steps: [node as never] }));
    }

    expectInvalid(() =>
      defineWorkflow({
        id: "reserved-tool",
        steps: [
          repoStep("capture", "agent-a", "out", "all"),
          toolNode("a", "lookup", "capture.repo"),
        ],
      }),
    );
  });
});

describe("defineWorkflow verify nodes", () => {
  it("accepts a verify node at the top level and inside a loop", () => {
    const top = { id: "w", steps: [step("review", "r", "review"), verify("check", "review", "verified")] };
    expect(defineWorkflow(top)).toBe(top);

    const loop = {
      id: "w",
      steps: [
        {
          id: "loop",
          type: "loop" as const,
          until: () => true,
          maxIterations: 1,
          steps: [step("review", "r", "review"), verify("check", "review", "verified")],
        },
      ],
    };
    expect(defineWorkflow(loop)).toBe(loop);
  });

  it("accepts prompt, mode, concurrency, capabilities, budget, model and when", () => {
    const node = verify("check", "review", "verified", {
      prompt: ({ finding }) => finding,
      mode: "refute",
      concurrency: 16,
      capabilities: { tools: ["read"], allowShell: false },
      budget: { maxTokens: 20 },
      model: { tier: "powerful" },
      when: () => true,
    });
    const wf = { id: "w", steps: [step("review", "r", "review"), node] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("accepts a findings resolver without a static artifact name", () => {
    const node = verify(
      "check",
      ({ artifacts }) => ({ findings: artifacts.review as string[] }),
      "verified",
      { model: { providerID: "openai", modelID: "gpt-5" } },
    );
    const wf = { id: "w", steps: [step("review", "r", "review"), node] };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects missing or invalid fields", () => {
    for (const extra of [
      { id: "" },
      { agent: "" },
      { findings: "" },
      { findings: 42 },
      { prompt: "nope" },
      { mode: "guess" },
      { concurrency: 0 },
      { concurrency: 17 },
      { concurrency: 1.5 },
      { capabilities: () => ({ tools: ["read"] }) },
      { capabilities: "read" },
      { budget: {} },
      { budget: { maxTokens: 0 } },
      { model: { tier: "guess" } },
      { model: { providerID: "", modelID: "m" } },
      { when: true },
    ]) {
      expectInvalid(() =>
        defineWorkflow({
          id: "w",
          steps: [step("review", "r", "review"), { ...verify("check", "review", "verified"), ...extra } as never],
        }),
      );
    }
  });

  it("rejects duplicate ids", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [step("review", "r", "review"), verify("dup", "review", "one"), verify("dup", "review", "two")],
      }),
    );
  });

  it("rejects an unavailable findings artifact, including a later producer", () => {
    expectInvalid(() =>
      defineWorkflow({ id: "w", steps: [verify("check", "review", "verified")] }),
    );
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [verify("check", "review", "verified"), step("review", "r", "review")],
      }),
    );
  });

  it("rejects a produces.name equal to the findings name", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [step("review", "r", "review"), verify("check", "review", "review")],
      }),
    );
  });

  it("rejects capture, consumes and other unknown keys", () => {
    for (const extra of [
      { capture: "all" },
      { consumes: ["review"] },
      { output: "x" },
      { type: "verify-other" },
    ]) {
      expectInvalid(() =>
        defineWorkflow({
          id: "w",
          steps: [step("review", "r", "review"), { ...verify("check", "review", "verified"), ...extra } as never],
        }),
      );
    }
  });

  it("accepts a verify node inside a parallel group", () => {
    const wf = {
      id: "w",
      steps: [
        step("review", "r", "review"),
        {
          id: "panel",
          type: "parallel" as const,
          steps: [
            verify("check", "review", "verified"),
            step("other", "x", "other", ["review"]),
          ],
        },
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("rejects a parallel verify branch that reads a sibling branch artifact", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          step("review", "r", "review"),
          {
            id: "panel",
            type: "parallel" as const,
            steps: [
              step("a", "x", "one", ["review"]),
              verify("check", "one", "verified"),
            ],
          },
        ],
      }),
    );
  });

  it("rejects a parallel step branch that consumes a verify sibling artifact", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          step("review", "r", "review"),
          {
            id: "panel",
            type: "parallel" as const,
            steps: [
              verify("check", "review", "verified"),
              step("after", "x", "out", ["verified"]),
            ],
          },
        ],
      }),
    );
  });

  it("rejects artifact collisions involving a parallel verify branch", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          step("review", "r", "review"),
          {
            id: "panel",
            type: "parallel" as const,
            steps: [
              verify("check", "review", "dup"),
              step("a", "x", "dup", ["review"]),
            ],
          },
        ],
      }),
    );
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          step("review", "r", "review"),
          step("seed", "x", "seed"),
          {
            id: "panel",
            type: "parallel" as const,
            steps: [verify("check", "review", "seed")],
          },
        ],
      }),
    );
  });

  it("accepts nested loops around a verify node", () => {
    expect(() =>
      defineWorkflow({
        id: "w",
        steps: [
          step("review", "r", "review"),
          {
            id: "loop",
            type: "loop" as const,
            until: () => true,
            maxIterations: 1,
            steps: [
              {
                id: "inner",
                type: "loop" as const,
                until: () => true,
                maxIterations: 1,
                steps: [verify("check", "review", "verified")],
              },
            ] as never,
          },
        ],
      } as never),
    ).not.toThrow();
  });

  it("rejects artifact collisions with earlier steps and within a loop", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [step("review", "r", "review"), step("a", "x", "dup"), verify("check", "review", "dup")],
      }),
    );
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [
          {
            id: "loop",
            type: "loop" as const,
            until: () => true,
            maxIterations: 1,
            steps: [
              step("review", "r", "review"),
              step("a", "x", "dup"),
              verify("check", "review", "dup"),
            ],
          },
        ],
      }),
    );
  });

  it("makes the aggregate available to later steps and workflow.output", () => {
    const wf = {
      id: "w",
      output: "verified",
      steps: [
        step("review", "r", "review"),
        verify("check", "review", "verified"),
        step("after", "x", "out", ["verified"]),
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("allows a loop body to shadow an outer findings artifact and verify it", () => {
    const wf = {
      id: "w",
      steps: [
        step("outer-review", "r", "review"),
        {
          id: "loop",
          type: "loop" as const,
          until: () => true,
          maxIterations: 1,
          steps: [
            step("review", "r", "review"),
            verify("check", "review", "verified"),
          ],
        },
      ],
    };
    expect(defineWorkflow(wf)).toBe(wf);
  });

  it("accepts retry and continueOnError on atomic nodes and workflow defaults", () => {
    const wf = {
      id: "policy",
      policy: {
        retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 5 },
        continueOnError: true,
      },
      steps: [
        {
          ...step("a", "agent-a", "one"),
          retry: { attempts: 3 },
          continueOnError: false,
        },
        command("c", "two", { retry: { attempts: 1 } }),
        verify("v", "one", "three", { retry: { baseDelayMs: 0 } }),
      ],
    };
    expect(() => defineWorkflow(wf)).not.toThrow();
  });

  it("rejects invalid workflow policies and retry values", () => {
    for (const policy of [
      "nope",
      [],
      { unknown: true },
      { retry: "nope" },
      { retry: { attempts: 0 } },
      { retry: { baseDelayMs: -1 } },
      { retry: { maxDelayMs: Number.POSITIVE_INFINITY } },
      { retry: { unknown: 1 } },
      { continueOnError: "yes" },
    ]) {
      expectInvalid(() =>
        defineWorkflow({
          id: "bad-policy",
          policy: policy as never,
          steps: [step("a", "agent-a", "one")],
        }),
      );
    }
  });

  it("rejects invalid retry and continueOnError values on each atomic node", () => {
    const nodes: unknown[] = [
      { ...step("a", "agent-a", "one"), retry: { attempts: 0 } },
      { ...step("a", "agent-a", "one"), retry: { unknown: 1 } },
      { ...step("a", "agent-a", "one"), continueOnError: "yes" },
      command("c", "two", { retry: { attempts: 0 } }),
      command("c", "two", { continueOnError: 1 }),
      verify("v", "one", "three", { retry: { attempts: 0 } }),
      verify("v", "one", "three", {
        continueOnError: "yes" as unknown as boolean,
      }),
    ];
    for (const node of nodes) {
      expectInvalid(() =>
        defineWorkflow({ id: "bad-node-policy", steps: [node as never] }),
      );
    }
  });

  it("accepts declared workflow inputs and rejects duplicate or produced collisions", () => {
    expect(() =>
      defineWorkflow({
        id: "inputs",
        inputs: ["pr", "policy"],
        steps: [{ ...step("a", "agent-a", "out", ["pr", "policy"]) }],
        output: "out",
      }),
    ).not.toThrow();

    for (const inputs of [
      ["pr", "pr"],
      [""],
      ["out"],
      [1],
      "pr",
    ]) {
      expectInvalid(() =>
        defineWorkflow({
          id: "bad-inputs",
          inputs: inputs as never,
          steps: [step("a", "agent-a", "out", ["pr"])],
        }),
      );
    }

    expectInvalid(() =>
      defineWorkflow({
        id: "reserved-input",
        inputs: ["a.repo"],
        steps: [repoStep("a", "agent-a", "out", "all")],
      }),
    );
  });

  it("accepts a step model tier or named set and rejects an explicit model", () => {
    expect(() =>
      defineWorkflow({
        id: "step-model",
        steps: [
          { ...step("tier", "agent-a", "one"), model: { tier: "powerful" } },
          { ...step("set", "agent-a", "two"), model: { set: "find" } },
        ],
      }),
    ).not.toThrow();

    for (const model of [
      { providerID: "anthropic", modelID: "claude-sonnet-4" },
      { providerID: "anthropic", modelID: "claude-sonnet-4", variant: "default" },
      { set: "Bad Name" },
      { unknown: true },
    ]) {
      expectInvalid(() =>
        defineWorkflow({
          id: "bad-step-model",
          steps: [{ ...step("a", "agent-a", "one"), model: model as never }],
        }),
      );
    }
  });

  it("rejects policies on loop, parallel and forEach containers", () => {
    for (const node of [
      {
        type: "loop" as const,
        id: "l",
        until: () => true,
        maxIterations: 1,
        steps: [step("a", "agent-a", "one")],
        retry: { attempts: 2 },
      },
      {
        type: "parallel" as const,
        id: "p",
        steps: [step("a", "agent-a", "one")],
        continueOnError: true,
      },
      {
        type: "forEach" as const,
        id: "f",
        items: "list",
        produces: { name: "all" },
        steps: [step("a", "agent-a", "one")],
        retry: { attempts: 2 },
      },
    ]) {
      expectInvalid(() =>
        defineWorkflow({
          id: "container-policy",
          steps: [
            step("list-step", "agent-a", "list"),
            node,
          ],
        }),
      );
    }
  });

  it("rejects a verify node producing a reserved repository artifact", () => {
    expectInvalid(() =>
      defineWorkflow({
        id: "w",
        steps: [repoStep("s", "x", "one", "all"), step("review", "r", "review"), verify("check", "review", "s.repo")],
      }),
    );
  });
});

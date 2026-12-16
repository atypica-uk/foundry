import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFoundry } from "../../../src/runtime/foundry";
import { createBrokerRuntime, type BrokerRuntimeOptions } from "../../../src/runtime/isolated/brokerRuntime";
import type { ContainerRunner, ContainerRunResult } from "../../../src/runtime/isolated/containerRunner";
import { defineWorkflow } from "../../../src/orchestration/workflow";
import { streamWorkflow } from "../../../src/orchestration/run";
import type { FoundryPlugin } from "../../../src/plugins/contract";
import type { WorkflowEvent } from "../../../src/orchestration/events";
import { runBrokerSidecar } from "../../../isolated/src/broker/sidecar";
import { usageToJson } from "../../../src/runtime/usage";

const SHORT_TMP = realpathSync("/tmp");
const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const servers: HttpServer[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function ok(overrides: Partial<ContainerRunResult> = {}): ContainerRunResult {
  return { stdout: "", stderr: "", code: 0, ...overrides };
}

async function listen(server: HttpServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return address.port;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === flag) values.push(args[index + 1]!);
  }
  return values;
}

function mountMap(args: readonly string[]): Record<string, string> {
  const mounts: Record<string, string> = {};
  for (const value of valuesAfter(args, "--mount")) {
    const parts = value.split(",");
    const source = parts.find((part) => part.startsWith("source="))?.slice("source=".length);
    const destination = parts
      .find((part) => part.startsWith("destination="))
      ?.slice("destination=".length);
    if (source !== undefined && destination !== undefined) mounts[destination] = source;
  }
  return mounts;
}

function setupPlugin(modulePath: string, port: number): FoundryPlugin {
  return {
    id: "atypica.workflow-sidecar",
    apiVersion: 1,
    brokeredTools: [
      {
        name: "lookup",
        description: "Look up documentation.",
        input: { type: "object" },
        sidecar: {
          module: modulePath,
          export: "run",
          options: { source: "docs" },
          credentials: { API_KEY: "credential-secret" },
        },
        egress: { hosts: [`http://127.0.0.1:${port}`], methods: ["GET"] },
      },
    ],
  };
}

function workflow() {
  return defineWorkflow({
    id: "tool-workflow",
    steps: [
      {
        type: "tool",
        id: "lookup",
        tool: "lookup",
        input: { url: "" },
        produces: { name: "found" },
      },
    ],
  });
}

describe("workflow sidecar tool steps", () => {
  it("starts the sidecar lazily for tool-only workflows without an executor and accounts egress bytes", async () => {
    const root = mkdtempSync(path.join(SHORT_TMP, "foundry-wf-br-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const ipcRoot = path.join(root, "ipc");
    mkdirSync(workspace);
    mkdirSync(ipcRoot);
    const server = createHttpServer((_request, response) => response.end("workflow-body"));
    const port = await listen(server);
    const modulePath = path.join(root, "handler.mjs");
    writeFileSync(
      modulePath,
      `export async function run(input, context) {
        const response = await context.fetch(input.url);
        return {
          content: JSON.stringify({
            body: await response.text(),
            options: context.options,
            token: context.credentials.API_KEY,
            runID: context.runID,
            sessionID: context.sessionID,
            agentID: context.agentID,
            callID: context.callID,
          }),
        };
      }\n`,
    );
    const calls: string[][] = [];
    const sidecarTasks: Promise<void>[] = [];
    let executorStarts = 0;
    let reapCalls = 0;
    const foundry = await createFoundry(
      {
        modelPolicy: {
          tiers: {
            fast: { providerID: "openai", modelID: "gpt-4o-mini" },
            balanced: { providerID: "openai", modelID: "gpt-4o-mini" },
            powerful: { providerID: "openai", modelID: "gpt-4o" },
          },
          defaultTier: "balanced",
        },
        runtime: {
          mode: "isolated",
          workspace,
          ipcRoot,
          proxy: { credentials: { openai: "sk-test" } },
          broker: { mode: "sidecar" },
        },
        validateModels: false,
        plugins: [setupPlugin(modulePath, port)],
      } as never,
      {
        __createBrokerRuntime: (options: BrokerRuntimeOptions) => {
          const runner: ContainerRunner = async (args) => {
            calls.push([...args]);
            if (args[0] === "image" && args[1] === "inspect") return ok();
            if (args[0] === "run" && args.includes("--name")) {
              const mounts = mountMap(args);
              const task = runBrokerSidecar({
                socketDir: mounts["/run/foundry-broker"]!,
                modulesDir: mounts["/opt/foundry/broker/modules"]!,
                manifestPath: mounts["/opt/foundry/broker/manifest.json"]!,
                tokenFile: mounts["/opt/foundry/broker-sidecar-token"]!,
                connectIntervalMs: 4,
                cancelGraceMs: 60,
                validationTimeoutMs: 1_000,
              }).catch(() => undefined);
              sidecarTasks.push(task);
              return ok({ stdout: "container-id\n" });
            }
            return ok();
          };
          return createBrokerRuntime({
            ...options,
            runner,
            ownerPID: 4242,
            uid: 1000,
            gid: 1000,
          });
        },
        __createExecutor: () => {
          executorStarts += 1;
          throw new Error("executor must not start for workflow-only tool steps");
        },
        __reapOrphans: async () => {
          reapCalls += 1;
        },
      },
    );
    cleanups.push(async () => {
      await foundry.close().catch(() => undefined);
      for (const task of sidecarTasks) {
        await Promise.race([
          task,
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      }
    });

    const wf = defineWorkflow({
      id: "tool-workflow",
      steps: [
        {
          type: "tool",
          id: "lookup",
          tool: "lookup",
          input: { url: `http://127.0.0.1:${port}/workflow` },
          produces: { name: "found" },
        },
      ],
    });
    const events: WorkflowEvent[] = [];
    let result: Extract<WorkflowEvent, { type: "workflow.completed" }>["result"] | undefined;
    for await (const event of streamWorkflow(foundry, wf, { prompt: "go" })) {
      events.push(event);
      if (event.type === "workflow.completed") result = event.result;
    }
    expect(executorStarts).toBe(0);
    expect(reapCalls).toBe(1);
    const forwarded = JSON.parse(String(result?.artifacts.found)) as Record<string, unknown>;
    expect(forwarded).toMatchObject({
      body: "workflow-body",
      options: { source: "docs" },
      token: "credential-secret",
      agentID: "workflow",
    });
    expect(String(forwarded.runID)).toMatch(/^wf_/);
    expect(forwarded.sessionID).toBe(forwarded.runID);
    expect(String(forwarded.callID)).toMatch(/^tool_/);
    expect(result?.usage?.brokerEgressBytes).toBe(Buffer.byteLength("workflow-body"));
    expect(usageToJson(result!.usage!)).toMatchObject({
      brokerEgressBytes: Buffer.byteLength("workflow-body"),
    });
    expect(events.some((event) => event.type === "tool.failed")).toBe(false);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);

    const instanceID = foundry.instanceID!;
    expect(instanceID).toBeDefined();
    const brokerName = `foundry-${instanceID}-broker`;
    expect(
      readdirSync(ipcRoot).some((name) => name.startsWith(`foundry-broker-${instanceID}-`)),
    ).toBe(true);
    await foundry.close();
    expect(
      calls.some(
        (args) => args[0] === "rm" && args.includes("-f") && args.includes(brokerName),
      ),
    ).toBe(true);
    expect(readdirSync(ipcRoot)).toEqual([]);
  });

  it("caches a lazy sidecar startup failure and never starts the executor", async () => {
    const root = mkdtempSync(path.join(SHORT_TMP, "foundry-wf-fail-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    const ipcRoot = path.join(root, "ipc");
    mkdirSync(workspace);
    mkdirSync(ipcRoot);
    const modulePath = path.join(root, "handler.mjs");
    writeFileSync(modulePath, `export async function run() { return { content: "ok" }; }\n`);
    const calls: string[][] = [];
    let executorStarts = 0;
    const foundry = await createFoundry(
      {
        modelPolicy: {
          tiers: {
            fast: { providerID: "openai", modelID: "gpt-4o-mini" },
            balanced: { providerID: "openai", modelID: "gpt-4o-mini" },
            powerful: { providerID: "openai", modelID: "gpt-4o" },
          },
          defaultTier: "balanced",
        },
        runtime: {
          mode: "isolated",
          workspace,
          ipcRoot,
          proxy: { credentials: { openai: "sk-test" } },
          broker: { mode: "sidecar" },
        },
        validateModels: false,
        plugins: [setupPlugin(modulePath, 12345)],
      } as never,
      {
        __createBrokerRuntime: (options: BrokerRuntimeOptions) =>
          createBrokerRuntime({
            ...options,
            runner: async (args) => {
              calls.push([...args]);
              if (args[0] === "image" && args[1] === "inspect") return ok();
              if (args[0] === "run" && args.includes("--name")) {
                return ok({ code: 1, stderr: "sidecar boom" });
              }
              return ok();
            },
            ownerPID: 4242,
            uid: 1000,
            gid: 1000,
          }),
        __createExecutor: () => {
          executorStarts += 1;
          throw new Error("executor must not start");
        },
        __reapOrphans: async () => {},
      },
    );
    cleanups.push(async () => foundry.close().catch(() => undefined));

    for (const expected of ["failed once", "failed twice"]) {
      const events: WorkflowEvent[] = [];
      for await (const event of streamWorkflow(foundry, workflow(), { prompt: "go" })) {
        events.push(event);
      }
      const failed = events.find((event) => event.type === "tool.failed");
      expect(failed, expected).toBeDefined();
      if (failed?.type === "tool.failed") {
        expect(failed.error.code).toBe("RUN_FAILED");
        expect(failed.error.message).toContain("sidecar boom");
      }
    }
    expect(executorStarts).toBe(0);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);
    await foundry.close();
  });
});

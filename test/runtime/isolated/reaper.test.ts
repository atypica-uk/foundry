import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  reapOrphans,
  type ReaperOptions,
} from "../../../src/runtime/isolated/reaper";
import type {
  ContainerRunOptions,
  ContainerRunResult,
  ContainerRunner,
} from "../../../src/runtime/isolated/container";

const OWNER_PID = 4242;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-01T12:00:00Z");

function ok(overrides: Partial<ContainerRunResult> = {}): ContainerRunResult {
  return { stdout: "", stderr: "", code: 0, ...overrides };
}

type Responder = (
  args: readonly string[],
) => ContainerRunResult | undefined | Promise<ContainerRunResult | undefined>;

class RecordingRunner {
  readonly calls: string[][] = [];

  constructor(private readonly respond: Responder = () => undefined) {}

  readonly run: ContainerRunner = async (args, _options?: ContainerRunOptions) => {
    this.calls.push([...args]);
    return (await this.respond(args)) ?? ok();
  };

  count(predicate: (args: readonly string[]) => boolean): number {
    return this.calls.filter((args) => predicate(args)).length;
  }

  has(args: readonly string[]): boolean {
    return this.calls.some((call) => call.length === args.length && call.every((v, i) => v === args[i]));
  }
}

function containerLine(name: string, instance: string, owner: string, createdAt: string): string {
  return `${name}\t${instance}\t${owner}\t${createdAt}`;
}

function networkLine(id: string, name: string, instance: string, owner: string): string {
  return `${id}\t${name}\t${instance}\t${owner}`;
}

function reaperOptions(
  alive: readonly number[] = [12345],
  overrides: Partial<ReaperOptions> = {},
): ReaperOptions {
  return {
    now: () => NOW,
    isProcessAlive: (pid) => alive.includes(pid),
    ipcRoots: [],
    ...overrides,
  };
}

describe("reapOrphans", () => {
  it("reaps IPC directories by dead owner or age, never the current, live or workspace owner", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "foundry-reaper-"));
    const makeIpcDir = (name: string, owner?: number): string => {
      const directory = path.join(root, name);
      mkdirSync(directory, { mode: 0o700 });
      mkdirSync(path.join(directory, "sockets"), { mode: 0o700 });
      writeFileSync(path.join(directory, "proxy.env"), "", { mode: 0o600 });
      if (owner !== undefined) {
        writeFileSync(path.join(directory, "owner"), `${owner}\n`, { mode: 0o600 });
      }
      return directory;
    };

    try {
      const dead = makeIpcDir("foundry-ipc-dead", 999999);
      const brokerDead = path.join(root, "foundry-broker-dead");
      mkdirSync(path.join(brokerDead, "sockets"), { recursive: true });
      writeFileSync(path.join(brokerDead, "broker-sidecar-token"), "token\n", { mode: 0o600 });
      writeFileSync(path.join(brokerDead, "owner"), "999999\n", { mode: 0o600 });
      const live = makeIpcDir("foundry-ipc-live", 12345);
      const self = makeIpcDir("foundry-ipc-self", OWNER_PID);
      const old = makeIpcDir("foundry-ipc-old");
      const malformed = makeIpcDir("foundry-ipc-malformed");
      writeFileSync(path.join(malformed, "owner"), "not-a-pid\n", { mode: 0o600 });
      const oversized = makeIpcDir("foundry-ipc-oversized");
      writeFileSync(path.join(oversized, "owner"), "1".repeat(65), { mode: 0o600 });
      const recent = makeIpcDir("foundry-ipc-recent");
      const workspace = makeIpcDir("foundry-ipc-workspace");

      const unrelated = path.join(root, "foundry-ipc-unrelated");
      mkdirSync(unrelated);
      const unrelatedNonPrefix = path.join(root, "other-dir");
      mkdirSync(unrelatedNonPrefix);

      const link = path.join(root, "foundry-ipc-link");
      symlinkSync(live, link);

      const oldTime = new Date(NOW - DAY_MS * 2);
      for (const directory of [
        live,
        self,
        old,
        malformed,
        oversized,
        workspace,
        unrelated,
        unrelatedNonPrefix,
      ]) {
        utimesSync(directory, oldTime, oldTime);
      }
      const recentTime = new Date(NOW - 1000);
      utimesSync(recent, recentTime, recentTime);
      const oldReal = realpathSync(old);
      const malformedReal = realpathSync(malformed);
      const oversizedReal = realpathSync(oversized);
      const deadReal = realpathSync(dead);
      const brokerDeadReal = realpathSync(brokerDead);

      const result = await reapOrphans(
        new RecordingRunner().run,
        OWNER_PID,
        DAY_MS,
        reaperOptions([12345], { ipcRoots: [root], workspace }),
      );

      expect(result.ipcDirs.sort()).toEqual(
        [deadReal, brokerDeadReal, oldReal, malformedReal, oversizedReal].sort(),
      );
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(brokerDead)).toBe(false);
      expect(existsSync(old)).toBe(false);
      expect(existsSync(malformed)).toBe(false);
      expect(existsSync(oversized)).toBe(false);
      expect(existsSync(live)).toBe(true);
      expect(existsSync(self)).toBe(true);
      expect(existsSync(recent)).toBe(true);
      expect(existsSync(workspace)).toBe(true);
      expect(existsSync(unrelated)).toBe(true);
      expect(existsSync(unrelatedNonPrefix)).toBe(true);
      expect(existsSync(link)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes only dead-owner containers and networks, never live or current owners", async () => {
    const createdAt = "2026-12-01 11:00:00 +0000 UTC";
    const runner = new RecordingRunner((args) => {
      if (args[0] === "ps") {
        return ok({
          stdout:
            [
              containerLine("foundry-dead-agent", "dead", "999999", createdAt),
              containerLine("foundry-live-agent", "live", "12345", createdAt),
              containerLine("foundry-self-agent", "self", String(OWNER_PID), createdAt),
              containerLine("foundry-unknown-old-agent", "unknown", "", "2026-11-01 11:00:00 +0000 UTC"),
              containerLine("foundry-unknown-new-agent", "unknown", "", createdAt),
            ].join("\n") + "\n",
        });
      }
      if (args[0] === "network" && args[1] === "ls") {
        return ok({
          stdout:
            [
              networkLine("net-dead-id", "foundry-dead", "dead", "999999"),
              networkLine("net-live-id", "foundry-live", "live", "12345"),
              networkLine("net-self-id", "foundry-self", "self", String(OWNER_PID)),
              networkLine("net-unknown-id", "foundry-unknown", "unknown", ""),
            ].join("\n") + "\n",
        });
      }
      return undefined;
    });

    const result = await reapOrphans(
      runner.run,
      OWNER_PID,
      DAY_MS,
      reaperOptions([12345], { isProcessAlive: (pid) => pid === 12345 }),
    );

    expect(result).toEqual({
      containers: ["foundry-dead-agent", "foundry-unknown-old-agent"],
      networks: ["foundry-dead"],
      ipcDirs: [],
    });

    expect(runner.has(["rm", "-f", "foundry-dead-agent"])).toBe(true);
    expect(runner.has(["rm", "-f", "foundry-unknown-old-agent"])).toBe(true);
    expect(runner.has(["rm", "-f", "foundry-live-agent"])).toBe(false);
    expect(runner.has(["rm", "-f", "foundry-self-agent"])).toBe(false);
    expect(runner.has(["rm", "-f", "foundry-unknown-new-agent"])).toBe(false);

    expect(runner.has(["network", "rm", "foundry-dead"])).toBe(true);
    expect(runner.has(["network", "rm", "foundry-live"])).toBe(false);
    expect(runner.has(["network", "rm", "foundry-self"])).toBe(false);
    expect(runner.has(["network", "rm", "foundry-unknown"])).toBe(false);
  });

  it("uses the 24 hour fallback only when ownership is unknown", async () => {
    const runner = new RecordingRunner((args) => {
      if (args[0] === "ps") {
        return ok({
          stdout: [
            containerLine("foundry-old-agent", "old", "", "2026-11-29 12:00:00 +0000 UTC"),
            containerLine("foundry-recent-agent", "recent", "", "2026-11-30 12:00:01 +0000 UTC"),
            containerLine("foundry-broken-agent", "broken", "<no value>", "not-a-date"),
          ].join("\n"),
        });
      }
      if (args[0] === "network" && args[1] === "ls") {
        return ok({
          stdout: [
            networkLine("net-old-id", "foundry-net-old", "old", ""),
            networkLine("net-recent-id", "foundry-net-recent", "recent", ""),
          ].join("\n"),
        });
      }
      if (args[0] === "network" && args[1] === "inspect") {
        return ok({
          stdout:
            args.includes("foundry-net-old")
              ? "2026-11-29T12:00:00.123456789Z\n"
              : "2026-11-30T12:00:01Z\n",
        });
      }
      return undefined;
    });

    const result = await reapOrphans(runner.run, OWNER_PID, DAY_MS, reaperOptions());

    expect(result.containers).toEqual(["foundry-old-agent"]);
    expect(result.networks).toEqual(["foundry-net-old"]);
    expect(runner.has(["rm", "-f", "foundry-recent-agent"])).toBe(false);
    expect(runner.has(["rm", "-f", "foundry-broken-agent"])).toBe(false);
    expect(runner.has(["network", "rm", "foundry-net-recent"])).toBe(false);
    expect(runner.has(["network", "inspect", "--format", "{{.Created}}", "foundry-net-old"])).toBe(
      true,
    );
  });

  it("never removes a resource labelled with the current owner even if liveness says dead", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "ps"
        ? ok({
            stdout: containerLine(
              "foundry-self-agent",
              "self",
              String(OWNER_PID),
              "2026-11-01 11:00:00 +0000 UTC",
            ),
          })
        : undefined,
    );

    const result = await reapOrphans(
      runner.run,
      OWNER_PID,
      DAY_MS,
      reaperOptions([], { isProcessAlive: () => false }),
    );

    expect(result.containers).toEqual([]);
    expect(runner.count((args) => args[0] === "rm")).toBe(0);
  });

  it("lists labelled resources with the documented filters and formats", async () => {
    const runner = new RecordingRunner();
    await reapOrphans(runner.run, OWNER_PID, DAY_MS, reaperOptions());

    expect(runner.calls[0]).toEqual([
      "ps",
      "-a",
      "--filter",
      "label=foundry.instance",
      "--format",
      '{{.Names}}\t{{.Label "foundry.instance"}}\t{{.Label "foundry.owner"}}\t{{.CreatedAt}}',
    ]);
    expect(runner.calls[1]).toEqual([
      "network",
      "ls",
      "--filter",
      "label=foundry.instance",
      "--format",
      '{{.ID}}\t{{.Name}}\t{{.Label "foundry.instance"}}\t{{.Label "foundry.owner"}}',
    ]);
  });

  it("does nothing when no labelled resources exist", async () => {
    const runner = new RecordingRunner();
    const result = await reapOrphans(runner.run, OWNER_PID, DAY_MS, reaperOptions());
    expect(result).toEqual({ containers: [], networks: [], ipcDirs: [] });
    expect(runner.count((args) => args[0] === "rm" || args[1] === "rm")).toBe(0);
  });

  it("tolerates list failures and continues", async () => {
    const runner = new RecordingRunner((args) =>
      args[0] === "ps" ? ok({ code: 1, stderr: "daemon down" }) : undefined,
    );
    await expect(reapOrphans(runner.run, OWNER_PID, DAY_MS, reaperOptions())).resolves.toEqual({
      containers: [],
      networks: [],
      ipcDirs: [],
    });
  });

  it("does not claim resources whose removal fails", async () => {
    const runner = new RecordingRunner((args) => {
      if (args[0] === "ps") {
        return ok({
          stdout: containerLine("foundry-dead-agent", "dead", "999999", "2026-12-01 11:00:00 +0000 UTC"),
        });
      }
      if (args[0] === "rm") return ok({ code: 1, stderr: "in use" });
      return undefined;
    });

    const result = await reapOrphans(runner.run, OWNER_PID, DAY_MS, reaperOptions());
    expect(result.containers).toEqual([]);
  });

  it("does not claim networks whose removal fails", async () => {
    const runner = new RecordingRunner((args) => {
      if (args[0] === "network" && args[1] === "ls") {
        return ok({
          stdout: networkLine("net-dead-id", "foundry-dead", "dead", "999999"),
        });
      }
      if (args[0] === "network" && args[1] === "rm") {
        return ok({ code: 1, stderr: "in use" });
      }
      return undefined;
    });

    const result = await reapOrphans(runner.run, OWNER_PID, DAY_MS, reaperOptions());
    expect(result.networks).toEqual([]);
    expect(runner.has(["network", "rm", "foundry-dead"])).toBe(true);
  });
});

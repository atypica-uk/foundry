import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeIsolatedResources } from "../../../src/runtime/isolated/cleanup";

const SHORT_TMP = realpathSync("/tmp");
const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(path.join(SHORT_TMP, "foundry-cleanup-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeDocker(root: string): { command: string; log: string } {
  const command = path.join(root, "docker");
  const log = path.join(root, "calls.log");
  writeFileSync(
    command,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`,
    { mode: 0o755 },
  );
  chmodSync(command, 0o755);
  return { command, log };
}

describe("removeIsolatedResources", () => {
  it("removes the instance containers, network and matching IPC directories", async () => {
    const root = makeRoot();
    const { command, log } = fakeDocker(root);
    const matching = path.join(root, "foundry-ipc-abc123-one");
    const matchingBroker = path.join(root, "foundry-broker-abc123-one");
    const other = path.join(root, "foundry-ipc-def456-one");
    const outside = path.join(root, "outside");
    mkdirSync(matching);
    mkdirSync(matchingBroker);
    mkdirSync(other);
    mkdirSync(outside);
    symlinkSync(outside, path.join(root, "foundry-ipc-abc123-link"));

    const removed = await removeIsolatedResources({
      instanceID: "abc123",
      containerCommand: command,
      ipcRoots: [root],
    });

    expect(removed.containers).toEqual([
      "foundry-abc123-agent",
      "foundry-abc123-proxy",
      "foundry-abc123-broker",
    ]);
    expect(removed.networks).toEqual(["foundry-abc123"]);
    expect(removed.ipcDirs.sort()).toEqual([matching, matchingBroker].sort());
    expect(existsSync(matching)).toBe(false);
    expect(existsSync(matchingBroker)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(outside)).toBe(true);

    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toEqual([
      "rm -f foundry-abc123-agent",
      "rm -f foundry-abc123-proxy",
      "rm -f foundry-abc123-broker",
      "network rm foundry-abc123",
    ]);

    const again = await removeIsolatedResources({
      instanceID: "abc123",
      containerCommand: command,
      ipcRoots: [root],
    });
    expect(again.ipcDirs).toEqual([]);
  });

  it("rejects unsafe instance ids and empty commands", async () => {
    await expect(
      removeIsolatedResources({ instanceID: "../escape" }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
    await expect(
      removeIsolatedResources({ instanceID: "abc123", containerCommand: " " }),
    ).rejects.toMatchObject({ code: "INVALID_DESCRIPTOR" });
  });
});

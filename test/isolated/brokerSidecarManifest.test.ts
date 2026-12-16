import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBrokerSidecar } from "../../isolated/src/broker/sidecar";

const SHORT_TMP = realpathSync("/tmp");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(manifest: unknown, options: { rawManifest?: string; token?: string } = {}) {
  const root = mkdtempSync(path.join(SHORT_TMP, "foundry-sidecar-manifest-"));
  roots.push(root);
  const tokenFile = path.join(root, "token");
  const manifestPath = path.join(root, "manifest.json");
  writeFileSync(tokenFile, options.token ?? "sidecar-token\n", { mode: 0o600 });
  writeFileSync(
    manifestPath,
    options.rawManifest ??
      JSON.stringify({
        version: 1,
        workerHeapMb: 48,
        tools: {
          lookup: { module: "lookup.mjs", export: "run", maxOutputBytes: 4096 },
        },
        ...(manifest as Record<string, unknown> | undefined),
      }),
  );
  return { root, tokenFile, manifestPath };
}

describe("broker sidecar manifest validation", () => {
  it("rejects empty tokens and malformed manifests before connecting", async () => {
    const emptyToken = setup(undefined, { token: "  \n" });
    await expect(
      runBrokerSidecar({
        socketDir: emptyToken.root,
        modulesDir: emptyToken.root,
        manifestPath: emptyToken.manifestPath,
        tokenFile: emptyToken.tokenFile,
        connectAttempts: 1,
        connectIntervalMs: 1,
      }),
    ).rejects.toThrow(/token file is empty/i);

    const invalidJson = setup(undefined, { rawManifest: "{not json" });
    await expect(
      runBrokerSidecar({
        socketDir: invalidJson.root,
        modulesDir: invalidJson.root,
        manifestPath: invalidJson.manifestPath,
        tokenFile: invalidJson.tokenFile,
        connectAttempts: 1,
        connectIntervalMs: 1,
      }),
    ).rejects.toThrow();

    const wrongVersion = setup({ version: 2 });
    await expect(
      runBrokerSidecar({
        socketDir: wrongVersion.root,
        modulesDir: wrongVersion.root,
        manifestPath: wrongVersion.manifestPath,
        tokenFile: wrongVersion.tokenFile,
        connectAttempts: 1,
        connectIntervalMs: 1,
      }),
    ).rejects.toThrow(/malformed/i);
  });

  it("rejects invalid tools, module paths, missing modules and worker heap bounds", async () => {
    for (const [tools, pattern] of [
      [{ "bad name": { module: "lookup.mjs", export: "run", maxOutputBytes: 4096 } }, /invalid tool entry/i],
      [{ lookup: { module: "../lookup.mjs", export: "run", maxOutputBytes: 4096 } }, /invalid tool entry/i],
      [{ lookup: { module: "lookup.mjs", export: "bad export", maxOutputBytes: 4096 } }, /invalid tool entry/i],
      [{ lookup: { module: "missing.mjs", export: "run", maxOutputBytes: 4096 } }, /module is missing/i],
      [{ lookup: { module: "lookup.mjs", export: "run", maxOutputBytes: 0 } }, /invalid tool entry/i],
    ] as const) {
      const fixture = setup({ tools });
      await expect(
        runBrokerSidecar({
          socketDir: fixture.root,
          modulesDir: fixture.root,
          manifestPath: fixture.manifestPath,
          tokenFile: fixture.tokenFile,
          connectAttempts: 1,
          connectIntervalMs: 1,
        }),
        JSON.stringify(tools),
      ).rejects.toThrow(pattern);
    }

    const fixture = setup({ workerHeapMb: 8 });
    writeFileSync(path.join(fixture.root, "lookup.mjs"), "export async function run() {}\n");
    await expect(
      runBrokerSidecar({
        socketDir: fixture.root,
        modulesDir: fixture.root,
        manifestPath: fixture.manifestPath,
        tokenFile: fixture.tokenFile,
        connectAttempts: 1,
        connectIntervalMs: 1,
      }),
    ).rejects.toThrow(/workerHeapMb/i);
  });
});

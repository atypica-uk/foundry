import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFoundry } from "../../src/runtime/foundry";
import { resolveBrokerRuntimeOptions } from "../../src/config/broker";
import { loadFoundryConfig } from "../../src/loader/loadConfig";
import { FoundryError } from "../../src/runtime/errors";

const policy = `{
  tiers: {
    fast: { providerID: "ollama", modelID: "llama3.2" },
    balanced: { providerID: "ollama", modelID: "llama3.2" },
    powerful: { providerID: "ollama", modelID: "llama3.2" },
  },
  defaultTier: "balanced",
}`;

const directories: string[] = [];

function tempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "foundry-broker-config-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("broker runtime options", () => {
  it("resolves defaults and valid limits", () => {
    expect(resolveBrokerRuntimeOptions(undefined)).toEqual({
      mode: "sidecar",
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 256,
    });
    expect(
      resolveBrokerRuntimeOptions({
        mode: "host",
        memoryMb: 128,
        cpus: 0.25,
        pidsLimit: 96,
      }),
    ).toEqual({ mode: "host", memoryMb: 128, cpus: 0.25, pidsLimit: 96 });
    expect(
      resolveBrokerRuntimeOptions({ memoryMb: 4096, cpus: 4, pidsLimit: 1024 }),
    ).toEqual({ mode: "sidecar", memoryMb: 4096, cpus: 4, pidsLimit: 1024 });
  });

  it("rejects malformed objects, unknown keys and out-of-range limits", () => {
    for (const value of [
      null,
      [],
      "sidecar",
      { extra: true },
      { mode: "container" },
      { memoryMb: 127 },
      { memoryMb: 4097 },
      { memoryMb: 256.5 },
      { cpus: 0.24 },
      { cpus: 4.01 },
      { cpus: Number.NaN },
      { pidsLimit: 95 },
      { pidsLimit: 1025 },
      { pidsLimit: 256.5 },
    ]) {
      expect(() => resolveBrokerRuntimeOptions(value)).toThrow(FoundryError);
    }
  });

  it("accepts broker options in isolated loader config and rejects invalid values", async () => {
    const directory = tempDir();
    const workspace = path.join(directory, "workspace");
    mkdirSync(workspace);
    writeFileSync(
      path.join(directory, "foundry.config.mjs"),
      `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    workspace: ${JSON.stringify(workspace)},
    broker: { mode: "host", memoryMb: 256, cpus: 0.5, pidsLimit: 128 },
  },
};
`,
    );
    const config = await loadFoundryConfig({ cwd: directory });
    expect(config.runtime).toMatchObject({
      broker: { mode: "host", memoryMb: 256, cpus: 0.5, pidsLimit: 128 },
    });

    for (const broker of [
      `{ mode: "other" }`,
      `{ memoryMb: 64 }`,
      `{ extra: true }`,
      `"host"`,
    ]) {
      const caseDirectory = tempDir();
      writeFileSync(
        path.join(caseDirectory, "foundry.config.mjs"),
        `export default {
  modelPolicy: ${policy},
  runtime: {
    mode: "isolated",
    workspace: ${JSON.stringify(workspace)},
    broker: ${broker},
  },
};
`,
      );
      await expect(loadFoundryConfig({ cwd: caseDirectory })).rejects.toMatchObject({
        code: "INVALID_DESCRIPTOR",
        message: expect.stringContaining("broker"),
      });
    }
  });

  it("rejects runtime.broker in embedded and client modes", async () => {
    for (const runtime of [
      `{ mode: "embedded", broker: { mode: "host" } }`,
      `{ mode: "client", baseURL: "http://127.0.0.1:1", broker: { mode: "host" } }`,
    ]) {
      const directory = tempDir();
      writeFileSync(
        path.join(directory, "foundry.config.mjs"),
        `export default { modelPolicy: ${policy}, runtime: ${runtime} };\n`,
      );
      await expect(loadFoundryConfig({ cwd: directory })).rejects.toMatchObject({
        code: "INVALID_DESCRIPTOR",
        message: expect.stringContaining("unknown key \"broker\""),
      });
    }

    for (const runtime of [
      { mode: "embedded" as const, broker: { mode: "host" as const } },
      {
        mode: "client" as const,
        baseURL: "http://127.0.0.1:1",
        broker: { mode: "host" as const },
      },
    ]) {
      await expect(
        createFoundry({ modelPolicy: { tiers: {}, defaultTier: "x" } as never, runtime: runtime as never }),
      ).rejects.toMatchObject({
        code: "INVALID_DESCRIPTOR",
        message: expect.stringContaining("runtime.broker"),
      });
    }
  });
});

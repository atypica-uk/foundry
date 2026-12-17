import { describe, expect, it } from "vitest";
import { selectPackResult } from "../../scripts/pack-smoke-result.mjs";

const RESULT = {
  filename: "atypica-foundry-0.2.17.tgz",
  files: [{ path: "package.json" }, { path: "dist/index.js" }],
};

describe("pack-smoke npm pack result normalization", () => {
  it("selects the first valid record from npm 11 arrays", () => {
    const second = { filename: "other.tgz", files: [] };
    expect(selectPackResult([RESULT, second])).toBe(RESULT);
    expect(selectPackResult([{ files: [] }, RESULT, second])).toBe(RESULT);
  });

  it("selects the first valid record from npm 12 package-keyed objects", () => {
    const first = { filename: "bad.tgz", files: "not-an-array" };
    const keyed = {
      "@atypica/foundry": RESULT,
      other: { filename: "other.tgz", files: [] },
    };
    expect(selectPackResult(keyed)).toBe(RESULT);
    expect(selectPackResult({ first, target: RESULT })).toBe(RESULT);
  });

  it("returns undefined for null, primitive, empty and malformed input", () => {
    for (const value of [
      undefined,
      null,
      "",
      "tarball",
      42,
      true,
      [],
      {},
      { pkg: null },
      { pkg: "string" },
      { pkg: { filename: 7, files: [] } },
      { pkg: { filename: "missing-files.tgz", files: null } },
      { pkg: { filename: "null-file.tgz", files: [null] } },
      { pkg: { filename: "bad-file.tgz", files: [{}] } },
      { pkg: { filename: "bad-path.tgz", files: [{ path: 7 }] } },
      [{ filename: "", files: [] }],
    ]) {
      expect(selectPackResult(value), JSON.stringify(value)).toBeUndefined();
    }
  });
});

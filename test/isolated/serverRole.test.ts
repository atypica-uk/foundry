import { describe, expect, it } from "vitest";
import { main } from "../../isolated/src/server";

describe("container role dispatch", () => {
  it("rejects unknown roles and dispatches broker role to the sidecar runner", async () => {
    await expect(main({ FOUNDRY_ROLE: "unknown" })).rejects.toThrow(/Unknown FOUNDRY_ROLE/);
    await expect(
      main({
        FOUNDRY_ROLE: "broker",
        FOUNDRY_BROKER_TOKEN_FILE: "/nonexistent/foundry-broker-token",
      }),
    ).rejects.toThrow(/ENOENT|no such file/i);
  });
});

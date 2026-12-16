import { describe, expect, it } from "vitest";
import {
  PLUGIN_API_VERSION,
  type BrokeredTool,
  type CredentialSource,
  type EventSink,
  type FoundryPlugin,
  type ProviderAuth,
  type ProviderRoute,
} from "../../src/plugins/contract";
import { definePlugin } from "../../src/plugins/definePlugin";
import { FoundryError } from "../../src/runtime/errors";

function sink(overrides: Partial<EventSink> = {}): EventSink {
  return { id: "s", onEvent() {}, ...overrides };
}

function plugin(overrides: Partial<FoundryPlugin> = {}): FoundryPlugin {
  return { id: "atypica.test", apiVersion: 1, sinks: [sink()], ...overrides };
}

function expectInvalid(fn: () => unknown, pattern?: RegExp): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(FoundryError);
    expect((error as FoundryError).code).toBe("INVALID_DESCRIPTOR");
    if (pattern) expect((error as Error).message).toMatch(pattern);
    return;
  }
  throw new Error("expected definePlugin to throw");
}

describe("plugin contract", () => {
  it("exposes contract version 1", () => {
    expect(PLUGIN_API_VERSION).toBe(1);
  });

  it("returns the same plugin object", () => {
    const input = plugin();
    expect(definePlugin(input)).toBe(input);
  });

  it("accepts a minimal sinks-only plugin", () => {
    expect(() => definePlugin(plugin())).not.toThrow();
  });

  it("rejects a missing or empty id", () => {
    expectInvalid(() => definePlugin(plugin({ id: "" })), /id/);
    expectInvalid(() => definePlugin(plugin({ id: "Bad ID" })), /id/);
  });

  it("rejects an unknown apiVersion", () => {
    expectInvalid(
      () => definePlugin({ ...plugin(), apiVersion: 2 } as unknown as FoundryPlugin),
      /apiVersion/,
    );
  });

  it("names the plugin and supported version for an unknown apiVersion", () => {
    try {
      definePlugin({ ...plugin(), apiVersion: 2 } as unknown as FoundryPlugin);
    } catch (error) {
      expect((error as Error).message).toContain("atypica.test");
      expect((error as Error).message).toContain("supported versions: 1");
      return;
    }
    throw new Error("expected definePlugin to throw");
  });

  it("rejects a plugin with no declared section", () => {
    expectInvalid(() => definePlugin({ id: "atypica.test", apiVersion: 1 }), /section/);
  });

  it("rejects an empty section", () => {
    expectInvalid(() => definePlugin(plugin({ sinks: [] })), /sink/);
  });

  it("rejects duplicate sink ids within a plugin", () => {
    expectInvalid(
      () => definePlugin(plugin({ sinks: [sink({ id: "dup" }), sink({ id: "dup" })] })),
      /duplicate|dup/i,
    );
  });

  it("rejects duplicate provider route ids within a plugin", () => {
    const route: ProviderRoute = {
      providerID: "acme",
      baseURL: "https://acme.test/v1",
      modelPaths: ["*"],
      auth: { type: "none" },
    };
    expectInvalid(
      () => definePlugin(plugin({ sinks: undefined, providerRoutes: [route, route] })),
      /duplicate provider route/i,
    );
  });

  it("rejects duplicate brokered tool names within a plugin", () => {
    const tool: BrokeredTool = {
      name: "lookup",
      description: "d",
      input: {},
      execute: async () => ({ content: "ok" }),
    };
    expectInvalid(
      () => definePlugin(plugin({ sinks: undefined, brokeredTools: [tool, tool] })),
      /duplicate brokered tool/i,
    );
  });

  it("rejects a brokered tool that shadows a built-in", () => {
    const tool: BrokeredTool = {
      name: "webfetch",
      description: "d",
      input: {},
      execute: async () => ({ content: "ok" }),
    };
    expectInvalid(
      () => definePlugin(plugin({ sinks: undefined, brokeredTools: [tool] })),
      /shadow|built-in/i,
    );
  });

  it("rejects a sink without onEvent", () => {
    expectInvalid(
      () =>
        definePlugin(
          plugin({ sinks: [{ id: "s" } as unknown as EventSink] }),
        ),
      /onEvent/,
    );
  });

  it("rejects an unknown sink scope", () => {
    expectInvalid(
      () =>
        definePlugin(
          plugin({ sinks: [sink({ scopes: ["nope"] as unknown as EventSink["scopes"] })] }),
        ),
      /scope/,
    );
  });

  it("rejects a non-string sink type filter", () => {
    expectInvalid(
      () =>
        definePlugin(
          plugin({ sinks: [sink({ types: [1 as unknown as string] })] }),
        ),
      /type/,
    );
  });

  it("rejects unknown plugin keys", () => {
    expectInvalid(
      () => definePlugin({ ...plugin(), extra: true } as unknown as FoundryPlugin),
      /unknown|extra/i,
    );
  });

  it("rejects unknown sink keys", () => {
    expectInvalid(
      () =>
        definePlugin(
          plugin({ sinks: [{ ...sink(), extra: true } as unknown as EventSink] }),
        ),
      /unknown|extra/i,
    );
  });
});

function route(overrides: Partial<ProviderRoute> = {}): ProviderRoute {
  return {
    providerID: "custom",
    baseURL: "https://api.example.com/v1",
    modelPaths: ["/chat/completions"],
    auth: { type: "bearer" },
    credential: "key",
    ...overrides,
  };
}

function tool(overrides: Partial<BrokeredTool> = {}): BrokeredTool {
  return {
    name: "lookup",
    description: "Look something up.",
    input: { type: "object" },
    execute: async () => ({ content: "ok" }),
    ...overrides,
  };
}

function pluginWithRoutes(routes: ProviderRoute[]): FoundryPlugin {
  return { id: "atypica.route", apiVersion: 1, providerRoutes: routes };
}

function pluginWithTools(tools: BrokeredTool[]): FoundryPlugin {
  return { id: "atypica.tool", apiVersion: 1, brokeredTools: tools };
}

describe("provider route validation", () => {
  it("accepts bearer, header, query, none and token-source routes", () => {
    const routes: ProviderRoute[] = [
      route(),
      route({
        providerID: "header",
        auth: {
          type: "header",
          header: "x-api-key",
          headers: { "anthropic-version": "2023-06-01" },
        },
      }),
      route({ providerID: "query", auth: { type: "query", parameter: "key" } }),
      route({ providerID: "none", auth: { type: "none" }, credential: undefined }),
      route({
        providerID: "refresh",
        credential: { getToken: async () => ({ token: "t" }) },
      }),
    ];
    expect(() => definePlugin(pluginWithRoutes(routes))).not.toThrow();
  });

  it("accepts an adapter package and bounded provider settings", () => {
    expect(() =>
      definePlugin(
        pluginWithRoutes([
          route({
            package: "@ai-sdk/openai-compatible",
            settings: {
              litellmProxy: true,
              includeUsage: true,
              extra: { nested: [1, "two", null] },
            },
          }),
        ]),
      ),
    ).not.toThrow();
  });

  it("rejects a malformed package or reserved/oversized settings", () => {
    for (const overrides of [
      { package: "@scope/" },
      { package: "not a package" },
      { settings: { baseURL: "https://evil.test" } },
      { settings: { apiKey: "nope" } },
      { settings: { BASEURL: "https://evil.test" } },
      {
        settings: Object.fromEntries(
          Array.from({ length: 33 }, (_, index) => [`key${index}`, true]),
        ),
      },
      { settings: { big: "x".repeat(16 * 1024 + 1) } },
    ] as Partial<ProviderRoute>[]) {
      expectInvalid(
        () => definePlugin(pluginWithRoutes([route(overrides)])),
        /package|settings|baseURL|apiKey/i,
      );
    }
  });

  it("rejects an invalid provider id", () => {
    expectInvalid(() => definePlugin(pluginWithRoutes([route({ providerID: "bad id" })])), /providerID/);
  });

  it("rejects unix sockets and non-http base URLs", () => {
    expectInvalid(
      () => definePlugin(pluginWithRoutes([route({ baseURL: "unix:/tmp/x" })])),
      /baseURL|http/,
    );
  });

  it("rejects base URLs with a query, fragment or embedded credentials", () => {
    for (const baseURL of [
      "https://api.example.com/v1?q=1",
      "https://api.example.com/v1#frag",
      "https://user:pass@api.example.com/v1",
    ]) {
      expectInvalid(() => definePlugin(pluginWithRoutes([route({ baseURL })])), /baseURL/);
    }
  });

  it("rejects empty model paths", () => {
    expectInvalid(
      () => definePlugin(pluginWithRoutes([route({ modelPaths: [] })])),
      /modelPaths/,
    );
  });

  it("requires a credential for non-none auth", () => {
    expectInvalid(
      () =>
        definePlugin(
          pluginWithRoutes([route({ auth: { type: "bearer" }, credential: undefined })]),
        ),
      /credential/,
    );
  });

  it("rejects a credential with none auth", () => {
    expectInvalid(
      () =>
        definePlugin(
          pluginWithRoutes([
            route({ auth: { type: "none" } as ProviderAuth, credential: "key" }),
          ]),
        ),
      /credential/,
    );
  });

  it("requires header and query auth fields", () => {
    expectInvalid(
      () =>
        definePlugin(
          pluginWithRoutes([
            route({ auth: { type: "header" } as unknown as ProviderAuth }),
          ]),
        ),
      /header/,
    );
    expectInvalid(
      () =>
        definePlugin(
          pluginWithRoutes([
            route({ auth: { type: "query" } as unknown as ProviderAuth }),
          ]),
        ),
      /parameter/,
    );
  });

  it("rejects empty static credentials and non-function token sources", () => {
    expectInvalid(
      () => definePlugin(pluginWithRoutes([route({ credential: "" })])),
      /credential/,
    );
    expectInvalid(
      () =>
        definePlugin(
          pluginWithRoutes([
            route({
              credential: { getToken: "nope" } as unknown as CredentialSource,
            }),
          ]),
        ),
      /getToken/,
    );
  });

  it("rejects OAuth-shaped static credentials", () => {
    for (const credential of [
      "oauth:token",
      "oauth2:token",
      JSON.stringify({ access_token: "token" }),
      JSON.stringify({ refresh_token: "token", client_id: "id" }),
    ]) {
      expectInvalid(
        () => definePlugin(pluginWithRoutes([route({ credential })])),
        /oauth/i,
      );
    }
  });
});

describe("brokered tool validation", () => {
  it("accepts minimal, namespaced, egress and bounded tools", () => {
    const tools: BrokeredTool[] = [
      tool(),
      tool({ name: "namespaced", namespace: "docs" }),
      tool({
        name: "egress",
        egress: { hosts: ["docs.example.com"], methods: ["GET"] },
      }),
      tool({
        name: "bounded",
        timeoutMs: 300_000,
        maxInputBytes: 1_048_576,
        maxOutputBytes: 4_194_304,
      }),
      tool({ name: "agent-only", workflow: false }),
    ];
    expect(() => definePlugin(pluginWithTools(tools))).not.toThrow();
  });

  it("rejects an invalid tool name", () => {
    expectInvalid(() => definePlugin(pluginWithTools([tool({ name: "bad name" })])), /name/);
  });

  it("rejects an empty description", () => {
    expectInvalid(
      () => definePlugin(pluginWithTools([tool({ description: "" })])),
      /description/,
    );
  });

  it("rejects a non-object input schema", () => {
    expectInvalid(
      () =>
        definePlugin(
          pluginWithTools([tool({ input: [] as unknown as BrokeredTool["input"] })]),
        ),
      /input/,
    );
  });

  it("rejects a non-function execute", () => {
    expectInvalid(
      () =>
        definePlugin(
          pluginWithTools([
            tool({ execute: "nope" as unknown as BrokeredTool["execute"] }),
          ]),
        ),
      /execute/,
    );
  });

  it("rejects a non-boolean workflow flag", () => {
    expectInvalid(
      () =>
        definePlugin(
          pluginWithTools([tool({ workflow: "yes" as unknown as boolean })]),
        ),
      /workflow/,
    );
  });

  it("rejects an invalid namespace", () => {
    expectInvalid(
      () => definePlugin(pluginWithTools([tool({ namespace: "bad namespace" })])),
      /namespace/,
    );
  });

  it("rejects invalid egress hosts", () => {
    expectInvalid(
      () =>
        definePlugin(
          pluginWithTools([tool({ egress: { hosts: [] } })]),
        ),
      /hosts/,
    );
    expectInvalid(
      () =>
        definePlugin(
          pluginWithTools([
            tool({ egress: { hosts: [1 as unknown as string] } }),
          ]),
        ),
      /hosts/,
    );
  });

  it("rejects out-of-range bounds", () => {
    for (const timeoutMs of [0, 300_001, 1.5]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ timeoutMs })])),
        /timeoutMs/,
      );
    }
    for (const maxInputBytes of [0, 1_048_577]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ maxInputBytes })])),
        /maxInputBytes/,
      );
    }
    for (const maxOutputBytes of [0, 4_194_305]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ maxOutputBytes })])),
        /maxOutputBytes/,
      );
    }
  });
});

describe("sidecar brokered tool validation", () => {
  function sidecar(overrides: Record<string, unknown> = {}) {
    return {
      module: "/opt/plugins/http-get/bundle.mjs",
      export: "run",
      ...overrides,
    };
  }

  it("accepts sidecar-only, dual and bounded egress descriptors", () => {
    expect(() =>
      definePlugin(
        pluginWithTools([
          tool({ execute: undefined, sidecar: sidecar() }),
          tool({ name: "dual", sidecar: sidecar() }),
          tool({
            name: "full",
            execute: undefined,
            sidecar: sidecar({
              export: "default",
              options: { endpoint: "https://docs.example.com", retries: 2, flags: [true, null] },
              credentials: {
                API_KEY: "secret",
                REFRESHING: { getToken: async () => ({ token: "t" }) },
              },
            }),
            egress: { hosts: ["docs.example.com", "http://[::1]:8080"], methods: ["GET", "POST"] },
            maxEgressBytes: 16_777_216,
          }),
        ]),
      ),
    ).not.toThrow();
  });

  it("requires execute or sidecar and validates sidecar fields", () => {
    expectInvalid(() => definePlugin(pluginWithTools([tool({ execute: undefined })])), /execute|sidecar/);
    for (const module of ["", "relative/bundle.mjs", "/tmp/\u0000bad"]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ execute: undefined, sidecar: sidecar({ module }) })])),
        /module/,
      );
    }
    for (const value of ["", "bad export", "1name", "a.b"]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ execute: undefined, sidecar: sidecar({ export: value }) })])),
        /export/,
      );
    }
  });

  it("bounds sidecar JSON options by size, depth and JSON safety", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const options of [
      "x".repeat(64 * 1024 + 1),
      { fn: () => undefined },
      { missing: undefined },
      { bad: Number.POSITIVE_INFINITY },
      { date: new Date() },
      cyclic,
      Array.from({ length: 33 }).reduce<Record<string, unknown>>((nested) => ({ nested }), {}),
    ]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ execute: undefined, sidecar: sidecar({ options }) })])),
        /options/,
      );
    }
  });

  it("rejects malformed sidecar egress origins and methods at descriptor validation", () => {
    for (const egress of [
      { hosts: ["*"] },
      { hosts: ["https://docs.example.com/path"] },
      { hosts: ["docs.example.com"], methods: ["get"] },
      { hosts: ["docs.example.com"], methods: ["TRACE"] },
      { hosts: ["docs.example.com"], methods: ["CONNECT"] },
      { hosts: ["docs.example.com"], methods: ["GET", "GET"] },
      { hosts: ["docs.example.com"], methods: [] },
    ]) {
      expectInvalid(
        () =>
          definePlugin(
            pluginWithTools([
              tool({ execute: undefined, sidecar: sidecar(), egress: egress as never }),
            ]),
          ),
        /egress|host|method|wildcard|uppercase|not allowed|duplicated|non-empty/i,
      );
    }
  });

  it("bounds sidecar credentials by key, value, total and source shape", () => {
    for (const credentials of [
      { bad: "value" },
      { API_KEY: "" },
      { API_KEY: "   " },
      { API_KEY: "x".repeat(4097) },
      { API_KEY: { getToken: "nope" } },
      { API_KEY: { getToken: async () => ({ token: "t" }), extra: true } },
      Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`KEY_${index}`, "v"])),
    ]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ execute: undefined, sidecar: sidecar({ credentials }) })])),
        /credential/,
      );
    }
  });

  it("preserves legacy host-mode egress shape validation", () => {
    expect(() =>
      definePlugin(
        pluginWithTools([
          tool({ egress: { hosts: ["docs.example.com", "*"], methods: ["GET", "POST"] } }),
        ]),
      ),
    ).not.toThrow();
    for (const egress of [
      { hosts: [] },
      { hosts: [1] },
      { hosts: ["docs.example.com"], methods: [1] },
    ]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ egress: egress as never })])),
        /hosts|methods/,
      );
    }
  });

  it("rejects out-of-range maxEgressBytes", () => {
    for (const maxEgressBytes of [0, 1_048_575, 16_777_217, 1.5]) {
      expectInvalid(
        () => definePlugin(pluginWithTools([tool({ maxEgressBytes })])),
        /maxEgressBytes/,
      );
    }
    expect(() =>
      definePlugin(pluginWithTools([tool({ maxEgressBytes: 1_048_576 })])),
    ).not.toThrow();
  });
});

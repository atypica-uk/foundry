import { describe, expect, it, vi } from "vitest";
import {
  adaptClientToHost,
  adaptEmbeddedToHost,
  createHost,
  type EmbeddedLike,
} from "../../src/runtime/runtime";

const openCodeCreate = vi.hoisted(() => vi.fn());

vi.mock("@opencode/sdk", () => ({ OpenCode: { create: openCodeCreate } }));

function fakeClient() {
  const seen: Array<{ method: string; input: unknown }> = [];
  const modelCalls: Array<{ input: unknown; requestOptions: unknown }> = [];
  const modelArgCounts: number[] = [];
  const removeCalls: Array<{ input: unknown; requestOptions: unknown }> = [];
  const client = {
    session: {
      create: async (input: unknown) => {
        seen.push({ method: "create", input });
        return { id: "ses_x" };
      },
      prompt: async (input: unknown) => {
        seen.push({ method: "prompt", input });
      },
      switchAgent: async (input: unknown) => {
        seen.push({ method: "switchAgent", input });
      },
      switchModel: async (input: unknown) => {
        seen.push({ method: "switchModel", input });
      },
      wait: async (input: unknown) => {
        seen.push({ method: "wait", input });
      },
      remove: async (input: unknown, requestOptions?: unknown) => {
        removeCalls.push({ input, requestOptions });
      },
      get: async (input: unknown) => {
        seen.push({ method: "get", input });
        return {
          cost: 1.5,
          tokens: { input: 10, output: 20, reasoning: 1, cache: { read: 2, write: 3 } },
        };
      },
      list: async (input: { cursor?: string; parentID?: string }) => {
        seen.push({ method: "list", input });
        return input.cursor === undefined
          ? {
              data: [
                {
                  id: "ses_child",
                  parentID: "ses_x",
                  cost: 1,
                  tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
                },
              ],
              cursor: { next: "page-2" },
            }
          : { data: [], cursor: {} };
      },
      interrupt: async (input: unknown) => {
        seen.push({ method: "interrupt", input });
        return { ok: true };
      },
    },
    model: {
      list: async (...args: unknown[]) => {
        const [input, requestOptions] = args;
        modelCalls.push({ input, requestOptions });
        modelArgCounts.push(args.length);
        return { data: [{ id: "mdl_x", name: "Model X", providerID: "p", modelID: "m" }] };
      },
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "session.text.delta", data: { sessionID: "ses_x", delta: "hi" } };
        },
      }),
    },
  };
  return { client, seen, modelCalls, modelArgCounts, removeCalls };
}

function fakeEmbedded() {
  const seen: Array<{ method: string; input?: unknown }> = [];
  const modelCalls: Array<{ input: unknown; requestOptions: unknown }> = [];
  const embedded: EmbeddedLike = {
    sessions: {
      create: async (input) => {
        seen.push({ method: "create", input });
        return { id: "ses_x" };
      },
      prompt: async (input) => {
        seen.push({ method: "prompt", input });
      },
      switchAgent: async (input) => {
        seen.push({ method: "switchAgent", input });
      },
      switchModel: async (input) => {
        seen.push({ method: "switchModel", input });
      },
      wait: async (input) => {
        seen.push({ method: "wait", input });
      },
      remove: async (input) => {
        seen.push({ method: "remove", input });
      },
      get: async (input) => {
        seen.push({ method: "get", input });
        return {
          cost: 1.5,
          tokens: { input: 10, output: 20, reasoning: 1, cache: { read: 2, write: 3 } },
        };
      },
      interrupt: async (input) => {
        seen.push({ method: "interrupt", input });
        return { ok: true };
      },
    },
    events: {
      subscribe: (input) => {
        seen.push({ method: "subscribe", input });
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "session.text.delta", data: { sessionID: "ses_x", delta: "hi" } };
          },
        };
      },
    },
    model: {
      list: async (input, requestOptions) => {
        modelCalls.push({ input, requestOptions });
        return { data: [{ id: "mdl_x", name: "Model X", providerID: "p", modelID: "m" }] };
      },
    },
    close: async () => {
      seen.push({ method: "close" });
    },
  };
  return { embedded, seen, modelCalls };
}

describe("adaptClientToHost", () => {
  it("forwards each session call and its input to the client", async () => {
    const { client, seen } = fakeClient();
    const host = adaptClientToHost(client as never);

    const session = await host.sessions.create({ location: { directory: "/tmp" } });
    expect(session.id).toBe("ses_x");
    await host.sessions.prompt({ sessionID: session.id, text: "hi" });
    await host.sessions.switchAgent({ sessionID: session.id, agent: "a" });
    await host.sessions.switchModel({ sessionID: session.id, model: { providerID: "p", id: "m" } });
    await host.sessions.wait({ sessionID: session.id });

    expect(seen).toEqual([
      { method: "create", input: { location: { directory: "/tmp" } } },
      { method: "prompt", input: { sessionID: "ses_x", text: "hi" } },
      { method: "switchAgent", input: { sessionID: "ses_x", agent: "a" } },
      { method: "switchModel", input: { sessionID: "ses_x", model: { providerID: "p", id: "m" } } },
      { method: "wait", input: { sessionID: "ses_x" } },
    ]);
  });

  it("maps model listing and session removal", async () => {
    const { client, modelCalls, removeCalls } = fakeClient();
    const host = adaptClientToHost(client as never);
    const controller = new AbortController();

    await host.sessions.remove?.({ sessionID: "ses_x" });
    const models = await host.models?.list({
      location: { directory: "/tmp" },
      signal: controller.signal,
    });

    expect(models).toEqual([{ providerID: "p", modelID: "m" }]);
    expect(removeCalls).toEqual([{ input: { sessionID: "ses_x" }, requestOptions: undefined }]);
    expect(modelCalls).toEqual([
      {
        input: { location: { directory: "/tmp" } },
        requestOptions: { signal: controller.signal },
      },
    ]);
  });

  it("maps session usage and interrupt", async () => {
    const { client, seen } = fakeClient();
    const host = adaptClientToHost(client as never);

    const usage = await host.sessions.get?.({ sessionID: "ses_x" });
    await expect(host.sessions.interrupt?.({ sessionID: "ses_x" })).resolves.toBeUndefined();

    expect(usage).toEqual({
      cost: 1.5,
      tokens: { input: 10, output: 20, reasoning: 1, cache: { read: 2, write: 3 } },
    });
    expect(seen).toEqual([
      { method: "get", input: { sessionID: "ses_x" } },
      { method: "interrupt", input: { sessionID: "ses_x" } },
    ]);
  });

  it("lists child sessions across pages", async () => {
    const { client, seen } = fakeClient();
    const host = adaptClientToHost(client as never);

    expect(await host.sessions.list?.({ parentID: "ses_x" })).toEqual([
      {
        id: "ses_child",
        parentID: "ses_x",
        usage: {
          cost: 1,
          tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    ]);
    expect(seen.filter((entry) => entry.method === "list")).toEqual([
      { method: "list", input: { parentID: "ses_x", limit: 100 } },
      { method: "list", input: { parentID: "ses_x", limit: 100, cursor: "page-2" } },
    ]);
  });

  it("passes no request options to model listing without a signal", async () => {
    const { client, modelCalls, modelArgCounts } = fakeClient();
    const host = adaptClientToHost(client as never);

    await host.models?.list({ location: { directory: "/tmp" } });

    expect(modelCalls).toEqual([
      { input: { location: { directory: "/tmp" } }, requestOptions: undefined },
    ]);
    expect(modelArgCounts).toEqual([1]);
  });

  it("maps client.event.subscribe onto Host.events.subscribe", async () => {
    const { client } = fakeClient();
    const host = adaptClientToHost(client as never);
    const seen: string[] = [];
    for await (const event of host.events.subscribe()) {
      seen.push(event.type);
    }
    expect(seen).toEqual(["session.text.delta"]);
  });

  it("returns a host whose close resolves", async () => {
    const { client } = fakeClient();
    const host = adaptClientToHost(client as never);
    await expect(host.close()).resolves.toBeUndefined();
  });
});

describe("adaptEmbeddedToHost", () => {
  it("forwards each session call, events, and close to the embedded host", async () => {
    const { embedded, seen } = fakeEmbedded();
    const host = adaptEmbeddedToHost(embedded);

    const session = await host.sessions.create({ location: { directory: "/tmp" } });
    expect(session.id).toBe("ses_x");
    await host.sessions.prompt({ sessionID: session.id, text: "hi" });
    await host.sessions.switchAgent({ sessionID: session.id, agent: "a" });
    await host.sessions.switchModel({ sessionID: session.id, model: { providerID: "p", id: "m" } });
    await host.sessions.wait({ sessionID: session.id });
    await host.sessions.remove?.({ sessionID: session.id });
    const controller = new AbortController();
    for await (const event of host.events.subscribe({ signal: controller.signal })) {
      expect(event.type).toBe("session.text.delta");
    }
    await host.close();

    expect(seen).toEqual([
      { method: "create", input: { location: { directory: "/tmp" } } },
      { method: "prompt", input: { sessionID: "ses_x", text: "hi" } },
      { method: "switchAgent", input: { sessionID: "ses_x", agent: "a" } },
      { method: "switchModel", input: { sessionID: "ses_x", model: { providerID: "p", id: "m" } } },
      { method: "wait", input: { sessionID: "ses_x" } },
      { method: "remove", input: { sessionID: "ses_x" } },
      { method: "subscribe", input: { signal: controller.signal } },
      { method: "close" },
    ]);
  });

  it("maps model listing and passes session removal through", async () => {
    const { embedded, modelCalls, seen } = fakeEmbedded();
    const host = adaptEmbeddedToHost(embedded);
    const controller = new AbortController();

    const models = await host.models?.list({
      location: { directory: "/tmp" },
      signal: controller.signal,
    });
    await host.sessions.remove?.({ sessionID: "ses_x" });

    expect(models).toEqual([{ providerID: "p", modelID: "m" }]);
    expect(modelCalls).toEqual([
      {
        input: { location: { directory: "/tmp" } },
        requestOptions: { signal: controller.signal },
      },
    ]);
    expect(seen).toEqual([{ method: "remove", input: { sessionID: "ses_x" } }]);
  });

  it("maps session usage and interrupt", async () => {
    const { embedded, seen } = fakeEmbedded();
    const host = adaptEmbeddedToHost(embedded);

    const usage = await host.sessions.get?.({ sessionID: "ses_x" });
    await expect(host.sessions.interrupt?.({ sessionID: "ses_x" })).resolves.toBeUndefined();

    expect(usage).toEqual({
      cost: 1.5,
      tokens: { input: 10, output: 20, reasoning: 1, cache: { read: 2, write: 3 } },
    });
    expect(seen).toEqual([
      { method: "get", input: { sessionID: "ses_x" } },
      { method: "interrupt", input: { sessionID: "ses_x" } },
    ]);
  });

  it("passes no request options to model listing without a signal", async () => {
    const { embedded, modelCalls } = fakeEmbedded();
    const host = adaptEmbeddedToHost(embedded);

    await host.models?.list({ location: { directory: "/tmp" } });

    expect(modelCalls).toEqual([
      { input: { location: { directory: "/tmp" } }, requestOptions: undefined },
    ]);
  });

  it("omits optional session methods when the embedded host has none", () => {
    const { embedded } = fakeEmbedded();
    delete embedded.sessions.remove;
    delete embedded.sessions.get;
    delete embedded.sessions.interrupt;
    const host = adaptEmbeddedToHost(embedded);

    expect(host.sessions.remove).toBeUndefined();
    expect(host.sessions.get).toBeUndefined();
    expect(host.sessions.interrupt).toBeUndefined();
  });
});

describe("createHost", () => {
  it("disables OpenCode file watchers for the embedded host", async () => {
    const { embedded, seen } = fakeEmbedded();
    openCodeCreate.mockReset();
    openCodeCreate.mockResolvedValue(embedded);
    const plugin = { id: "foundry.bridge", async setup() {} };

    const host = await createHost(undefined, plugin);
    await host.close();

    expect(openCodeCreate).toHaveBeenCalledTimes(1);
    expect(openCodeCreate).toHaveBeenCalledWith({
      plugins: [plugin],
      fs: { filewatcher: false },
    });
    expect(seen).toEqual([{ method: "close" }]);
  });
});

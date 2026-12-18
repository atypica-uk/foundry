import { normalizeError } from "./errors";
import type { Attachment, RawEvent } from "./events";
import { sessionUsageFromInfo, type SessionUsage, type SessionUsageEntry } from "./usage";
import type { BridgePlugin } from "../bridge/plugin";
import type { RuntimeOptions } from "../config/config";
import type { OpenCodeClient, SessionInfo } from "@opencode/client";
import type { OpenCode } from "@opencode/sdk";

export interface HostSession {
  id: string;
}

export interface Host {
  sessions: {
    create(input: { location: { directory: string } }): Promise<HostSession>;
    prompt(input: { sessionID: string; text: string; files?: Attachment[] }): Promise<unknown>;
    switchAgent(input: { sessionID: string; agent: string }): Promise<unknown>;
    switchModel(input: {
      sessionID: string;
      model: { providerID: string; id: string; variant?: string };
    }): Promise<unknown>;
    wait(input: { sessionID: string }): Promise<unknown>;
    remove?(input: { sessionID: string }): Promise<unknown>;
    /** Reads a session's cumulative usage for budget baselines and reconciliation. */
    get?(input: { sessionID: string }): Promise<SessionUsage | undefined>;
    /** Lists direct child sessions and their cumulative usage for descendant accounting. */
    list?(input: { parentID: string }): Promise<SessionUsageEntry[]>;
    /** Interrupts a session when a run budget is exhausted. */
    interrupt?(input: { sessionID: string }): Promise<void>;
    /** API-managed per-session instruction entries, when the host supports them. */
    instructions?: {
      put(input: { sessionID: string; key: string; value: string }): Promise<void>;
      remove(input: { sessionID: string; key: string }): Promise<void>;
    };
  };
  models?: {
    list(input: {
      location: { directory: string };
      signal?: AbortSignal;
    }): Promise<Array<{ providerID: string; modelID: string }>>;
  };
  events: {
    subscribe(input?: { signal?: AbortSignal }): AsyncIterable<RawEvent>;
  };
  close(): Promise<void>;
}

interface InstructionsEntryLike {
  put(input: { sessionID: string; key: string; value: unknown }): Promise<unknown>;
  remove(input: { sessionID: string; key: string }): Promise<unknown>;
}

interface ExperimentalLike {
  session?: {
    instructions?: {
      entry?: InstructionsEntryLike;
    };
  };
}

interface ClientLike {
  experimental?: ExperimentalLike;
  session: {
    create(input: { location: { directory: string } }): Promise<HostSession>;
    prompt(input: { sessionID: string; text: string; files?: Attachment[] }): Promise<unknown>;
    switchAgent(input: { sessionID: string; agent: string }): Promise<unknown>;
    switchModel(input: {
      sessionID: string;
      model: { providerID: string; id: string; variant?: string };
    }): Promise<unknown>;
    wait(input: { sessionID: string }): Promise<unknown>;
    remove(input: { sessionID: string }): Promise<unknown>;
    get(input: { sessionID: string }): Promise<SessionInfo>;
    list?(input: { parentID?: string; limit?: number; cursor?: string }): Promise<unknown>;
    interrupt(input: { sessionID: string }): Promise<unknown>;
  };
  agent: {
    list(input: { location: { directory: string } }): Promise<{ data: Array<{ id: string }> }>;
  };
  plugin: {
    list(input: { location: { directory: string } }): Promise<{
      data: Array<{ id?: string; state: { status: "active" | "failed" } }>;
    }>;
  };
  model: {
    list(
      input: { location: { directory: string } },
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{ data: Array<{ providerID: string; modelID: string }> }>;
  };
  event: {
    subscribe(input?: { signal?: AbortSignal }): AsyncIterable<RawEvent>;
  };
}

/** The embedded OpenCode surface consumed by `adaptEmbeddedToHost`. */
export interface EmbeddedLike {
  experimental?: ExperimentalLike;
  sessions: {
    create(input: { location: { directory: string } }): Promise<HostSession>;
    prompt(input: { sessionID: string; text: string; files?: Attachment[] }): Promise<unknown>;
    switchAgent(input: { sessionID: string; agent: string }): Promise<unknown>;
    switchModel(input: {
      sessionID: string;
      model: { providerID: string; id: string; variant?: string };
    }): Promise<unknown>;
    wait(input: { sessionID: string }): Promise<unknown>;
    remove?(input: { sessionID: string }): Promise<unknown>;
    get?(input: { sessionID: string }): Promise<unknown>;
    list?(input: { parentID?: string; limit?: number; cursor?: string }): Promise<unknown>;
    interrupt?(input: { sessionID: string }): Promise<unknown>;
  };
  events: {
    subscribe(input?: { signal?: AbortSignal }): AsyncIterable<RawEvent>;
  };
  model: {
    list(
      input: { location: { directory: string } },
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{ data: Array<{ providerID: string; modelID: string }> }>;
  };
  close(): Promise<void>;
}

const _clientLikeCompatibility: OpenCodeClient extends ClientLike ? true : never = true;
void _clientLikeCompatibility;

const _embeddedLikeCompatibility: OpenCode.Interface extends EmbeddedLike ? true : never = true;
void _embeddedLikeCompatibility;

function sessionEntries(value: unknown): SessionUsageEntry[] {
  if (typeof value !== "object" || value === null) return [];
  const data = (value as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const entries: SessionUsageEntry[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id === "") continue;
    const usage = sessionUsageFromInfo(item);
    const parentID = typeof record.parentID === "string" ? record.parentID : undefined;
    entries.push({
      id: record.id,
      ...(parentID !== undefined ? { parentID } : {}),
      ...(usage !== undefined ? { usage } : {}),
    });
  }
  return entries;
}

async function listChildren(
  list: (input: { parentID?: string; limit?: number; cursor?: string }) => Promise<unknown>,
  parentID: string,
): Promise<SessionUsageEntry[]> {
  const entries: SessionUsageEntry[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await list({
      parentID,
      limit: 100,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    entries.push(...sessionEntries(page));
    const next = (page as { cursor?: { next?: unknown } } | undefined)?.cursor?.next;
    if (typeof next !== "string" || next === "") break;
    cursor = next;
  }
  return entries;
}

function instructionsFrom(
  source: { experimental?: ExperimentalLike },
): NonNullable<Host["sessions"]["instructions"]> | undefined {
  const entry = source.experimental?.session?.instructions?.entry;
  if (entry === undefined) return undefined;
  return {
    put: async (input) => {
      await entry.put({
        sessionID: input.sessionID,
        key: input.key,
        value: input.value,
      } as never);
    },
    remove: async (input) => {
      await entry.remove({
        sessionID: input.sessionID,
        key: input.key,
      } as never);
    },
  };
}

export function adaptClientToHost(client: ClientLike): Host {
  const instructions = instructionsFrom(client);
  return {
    sessions: {
      create: (input) => client.session.create(input),
      prompt: (input) => client.session.prompt(input),
      switchAgent: (input) => client.session.switchAgent(input),
      switchModel: (input) => client.session.switchModel(input),
      wait: (input) => client.session.wait(input),
      remove: (input) => client.session.remove(input),
      get: async (input) => sessionUsageFromInfo(await client.session.get(input)),
      ...(client.session.list !== undefined
        ? {
            list: (input: { parentID: string }) =>
              listChildren((options) => client.session.list!(options), input.parentID),
          }
        : {}),
      interrupt: async (input) => {
        await client.session.interrupt(input);
      },
      ...(instructions === undefined ? {} : { instructions }),
    },
    models: {
      list: async (input) => {
        const result = input.signal
          ? await client.model.list({ location: input.location }, { signal: input.signal })
          : await client.model.list({ location: input.location });
        return result.data.map((model) => ({
          providerID: model.providerID,
          modelID: model.modelID,
        }));
      },
    },
    events: {
      subscribe: (input) => client.event.subscribe(input),
    },
    close: async () => {},
  };
}

/** Adapts the embedded OpenCode interface to the internal `Host`. */
export function adaptEmbeddedToHost(embedded: EmbeddedLike): Host {
  const instructions = instructionsFrom(embedded);
  return {
    sessions: {
      create: (input) => embedded.sessions.create(input),
      prompt: (input) => embedded.sessions.prompt(input),
      switchAgent: (input) => embedded.sessions.switchAgent(input),
      switchModel: (input) => embedded.sessions.switchModel(input),
      wait: (input) => embedded.sessions.wait(input),
      ...(embedded.sessions.remove
        ? { remove: (input: { sessionID: string }) => embedded.sessions.remove!(input) }
        : {}),
      ...(embedded.sessions.get
        ? {
            get: async (input: { sessionID: string }) =>
              sessionUsageFromInfo(await embedded.sessions.get!(input)),
          }
        : {}),
      ...(embedded.sessions.list !== undefined
        ? {
            list: (input: { parentID: string }) =>
              listChildren((options) => embedded.sessions.list!(options), input.parentID),
          }
        : {}),
      ...(embedded.sessions.interrupt
        ? {
            interrupt: async (input: { sessionID: string }) => {
              await embedded.sessions.interrupt!(input);
            },
          }
        : {}),
      ...(instructions === undefined ? {} : { instructions }),
    },
    models: {
      list: async (input) => {
        const result = await embedded.model.list(
          { location: input.location },
          input.signal ? { signal: input.signal } : undefined,
        );
        return result.data.map((model) => ({
          providerID: model.providerID,
          modelID: model.modelID,
        }));
      },
    },
    events: {
      subscribe: (input) => embedded.events.subscribe(input),
    },
    close: () => embedded.close(),
  };
}

/** Creates an OpenCode client for an external or isolated server. */
export async function createClient(input: {
  baseURL: string;
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
}): Promise<ClientLike> {
  const { OpenCode } = await import("@opencode/client");
  return OpenCode.make({
    baseUrl: input.baseURL,
    headers: input.headers,
    fetch: input.fetch,
  });
}

export async function createHost(
  options: RuntimeOptions | undefined,
  plugin: BridgePlugin,
): Promise<Host> {
  const mode = options?.mode ?? "embedded";
  try {
    if (mode === "embedded") {
      const { OpenCode } = await import("@opencode/sdk");
      const host = await OpenCode.create({
        plugins: [plugin as never],
        fs: { filewatcher: false },
      });
      return adaptEmbeddedToHost(host);
    }
    const clientOptions = options && options.mode === "client" ? options : undefined;
    const client = await createClient({
      baseURL: clientOptions?.baseURL ?? "",
      headers: clientOptions?.headers,
    });
    return adaptClientToHost(client);
  } catch (error) {
    throw normalizeError(error, "RUNTIME_BOOT_FAILED", "Failed to start OpenCode runtime");
  }
}

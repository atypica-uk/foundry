import { z } from "zod";
import { FoundryError, fromZodError } from "../runtime/errors";
import { BUILTIN_TOOL_NAMES } from "./builtins";
import {
  MAX_BROKER_INPUT_BYTES,
  MAX_BROKER_OUTPUT_BYTES,
  MAX_BROKER_TIMEOUT_MS,
} from "./limits";
import { modelMetadataListSchema } from "./modelMetadata";
import {
  PLUGIN_API_VERSION,
  type CredentialSource,
  type EventSink,
  type FoundryPlugin,
} from "./contract";

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const ID_MESSAGE = "must match ^[a-z0-9][a-z0-9._-]*$";
const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const PACKAGE_PATTERN = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_PROVIDER_SETTINGS_KEYS = 32;
const MAX_PROVIDER_SETTINGS_BYTES = 16 * 1024;
const SCOPES = ["run", "workflow", "executor"] as const;

function isOAuthShaped(value: string): boolean {
  const trimmed = value.trim();
  if (/^oauth2?:/i.test(trimmed)) return true;
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    return ["access_token", "refresh_token", "token_type", "client_id", "oauth"].some(
      (key) => key in record,
    );
  } catch {
    return false;
  }
}

const providerAuthSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bearer") }),
  z.strictObject({
    type: z.literal("header"),
    header: z.string().min(1, "header is required"),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  z.strictObject({
    type: z.literal("query"),
    parameter: z.string().min(1, "parameter is required"),
  }),
  z.strictObject({ type: z.literal("none") }),
]);

const credentialSourceSchema = z
  .custom<CredentialSource>(
    (value) =>
      typeof value === "string" ||
      (typeof value === "object" && value !== null && !Array.isArray(value)),
    { message: "credential must be a string or a getToken source" },
  )
  .superRefine((value, ctx) => {
    if (typeof value === "string") {
      if (value.trim() === "") {
        ctx.addIssue({
          code: "custom",
          message: "credential must be a non-empty API key",
        });
      } else if (isOAuthShaped(value)) {
        ctx.addIssue({
          code: "custom",
          message:
            "credential must be an API key, not an OAuth or external credential source; use a getToken source",
        });
      }
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "getToken") {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `unknown credential key "${key}"`,
        });
      }
    }
    if (typeof record.getToken !== "function") {
      ctx.addIssue({
        code: "custom",
        path: ["getToken"],
        message: "getToken must be a function",
      });
    }
  });

const providerRouteSchema = z
  .strictObject({
    providerID: z.string().regex(PROVIDER_ID_PATTERN, "providerID must match ^[a-zA-Z0-9._-]+$"),
    baseURL: z.string().min(1, "baseURL is required"),
    modelPaths: z
      .array(z.string().min(1, "modelPaths entries must be non-empty"))
      .min(1, "modelPaths must be non-empty"),
    auth: providerAuthSchema,
    credential: credentialSourceSchema.optional(),
    canonical: z
      .string()
      .regex(PROVIDER_ID_PATTERN, "canonical must match ^[a-zA-Z0-9._-]+$")
      .optional(),
    package: z
      .string()
      .regex(PACKAGE_PATTERN, "package must be an npm package name")
      .optional(),
    settings: z.record(z.string().min(1), z.json()).optional(),
    models: modelMetadataListSchema.optional(),
  })
  .superRefine((route, ctx) => {
    let url: URL | undefined;
    try {
      url = new URL(route.baseURL);
    } catch {}
    if (url === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["baseURL"],
        message: "baseURL must be a valid URL",
      });
    } else {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        ctx.addIssue({
          code: "custom",
          path: ["baseURL"],
          message: "baseURL must use http or https",
        });
      }
      if (url.username !== "" || url.password !== "") {
        ctx.addIssue({
          code: "custom",
          path: ["baseURL"],
          message: "baseURL must not contain embedded credentials",
        });
      }
      if (url.search !== "" || url.hash !== "") {
        ctx.addIssue({
          code: "custom",
          path: ["baseURL"],
          message: "baseURL must not contain a query or fragment",
        });
      }
    }
    if (route.auth.type === "none") {
      if (route.credential !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["credential"],
          message: 'credential must be omitted when auth is "none"',
        });
      }
    } else if (route.credential === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["credential"],
        message: 'credential is required when auth is not "none"',
      });
    }

    if (route.settings !== undefined) {
      const entries = Object.entries(route.settings);
      if (entries.length > MAX_PROVIDER_SETTINGS_KEYS) {
        ctx.addIssue({
          code: "custom",
          path: ["settings"],
          message: `settings must have at most ${MAX_PROVIDER_SETTINGS_KEYS} keys`,
        });
      }
      for (const [key] of entries) {
        if (key.toLowerCase() === "baseurl" || key.toLowerCase() === "apikey") {
          ctx.addIssue({
            code: "custom",
            path: ["settings", key],
            message: `settings cannot override reserved key "${key}"`,
          });
        }
      }
      if (Buffer.byteLength(JSON.stringify(route.settings), "utf8") > MAX_PROVIDER_SETTINGS_BYTES) {
        ctx.addIssue({
          code: "custom",
          path: ["settings"],
          message: `settings must be at most ${MAX_PROVIDER_SETTINGS_BYTES} bytes`,
        });
      }
    }
  });

const brokeredToolSchema = z.strictObject({
  name: z.string().regex(TOOL_NAME_PATTERN, "name must match ^[a-zA-Z0-9_-]+$"),
  description: z.string().min(1, "description is required"),
  input: z.record(z.string(), z.unknown()),
  execute: z.custom<(...args: never[]) => unknown>(
    (value) => typeof value === "function",
    { message: "execute must be a function" },
  ),
  namespace: z
    .string()
    .regex(TOOL_NAME_PATTERN, "namespace must match ^[a-zA-Z0-9_-]+$")
    .optional(),
  workflow: z.boolean().optional(),
  egress: z
    .strictObject({
      hosts: z
        .array(z.string().min(1, "hosts entries must be non-empty"))
        .min(1, "hosts must be non-empty"),
      methods: z.array(z.string().min(1, "methods entries must be non-empty")).optional(),
    })
    .optional(),
  timeoutMs: z.number().int().min(1).max(MAX_BROKER_TIMEOUT_MS).optional(),
  maxInputBytes: z.number().int().min(1).max(MAX_BROKER_INPUT_BYTES).optional(),
  maxOutputBytes: z.number().int().min(1).max(MAX_BROKER_OUTPUT_BYTES).optional(),
});

const eventSinkSchema = z.strictObject({
  id: z.string().regex(ID_PATTERN, ID_MESSAGE),
  scopes: z.array(z.enum(SCOPES)).optional(),
  types: z.array(z.string().min(1, "types entries must be non-empty strings")).optional(),
  onEvent: z.custom<EventSink["onEvent"]>((value) => typeof value === "function", {
    message: "onEvent must be a function",
  }),
  onError: z
    .custom<NonNullable<EventSink["onError"]>>((value) => typeof value === "function", {
      message: "onError must be a function",
    })
    .optional(),
  close: z
    .custom<NonNullable<EventSink["close"]>>((value) => typeof value === "function", {
      message: "close must be a function",
    })
    .optional(),
});

const pluginSchema = z.strictObject({
  id: z.string().regex(ID_PATTERN, ID_MESSAGE),
  apiVersion: z.literal(PLUGIN_API_VERSION),
  providerRoutes: z.array(providerRouteSchema).optional(),
  brokeredTools: z.array(brokeredToolSchema).optional(),
  sinks: z.array(eventSinkSchema).optional(),
});

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function zodFailure(error: z.ZodError): never {
  const first = error.issues[0];
  const path = first?.path.join(".") ?? "";
  const message =
    path === ""
      ? `Invalid plugin: ${first?.message ?? "invalid plugin"}`
      : `Invalid plugin field "${path}": ${first?.message ?? "invalid value"}`;
  throw fromZodError(error, "INVALID_DESCRIPTOR", message);
}

/**
 * Validates and returns a plugin unchanged.
 *
 * Throws `FoundryError("INVALID_DESCRIPTOR")` for an unsupported `apiVersion`,
 * a malformed id, unknown keys, a plugin with no section, an empty section,
 * duplicate sink/provider-route/brokered-tool ids, a brokered name that shadows
 * a built-in, a malformed sink, an OAuth-shaped static credential, or a
 * malformed provider-route, model-metadata or brokered-tool entry.
 * Cross-plugin duplicates, custom-tool shadowing and runtime mode support are
 * resolved by `resolvePlugins`.
 */
export function definePlugin(plugin: FoundryPlugin): FoundryPlugin {
  const result = pluginSchema.safeParse(plugin);
  if (!result.success) {
    const versionIssue = result.error.issues.find((issue) => issue.path[0] === "apiVersion");
    if (versionIssue !== undefined) {
      const record = plugin as unknown as Record<string, unknown> | null;
      const id =
        record !== null && typeof record.id === "string" && record.id !== ""
          ? record.id
          : "unknown";
      invalid(
        `Plugin "${id}" has unsupported apiVersion; supported versions: ${PLUGIN_API_VERSION}`,
      );
    }
    zodFailure(result.error);
  }

  const sections = [
    ["providerRoutes", plugin.providerRoutes],
    ["brokeredTools", plugin.brokeredTools],
    ["sinks", plugin.sinks],
  ] as const;
  if (sections.every(([, section]) => section === undefined)) {
    invalid(
      'Plugin must declare at least one section ("providerRoutes", "brokeredTools" or "sinks")',
    );
  }
  for (const [name, section] of sections) {
    if (section !== undefined && section.length === 0) {
      invalid(`Plugin "${plugin.id}" declares an empty "${name}" section`);
    }
  }

  const sinkIDs = new Set<string>();
  for (const sink of plugin.sinks ?? []) {
    if (sinkIDs.has(sink.id)) {
      invalid(`Plugin "${plugin.id}" has duplicate sink id "${sink.id}"`);
    }
    sinkIDs.add(sink.id);
  }

  const routeIDs = new Set<string>();
  for (const route of plugin.providerRoutes ?? []) {
    if (routeIDs.has(route.providerID)) {
      invalid(`Plugin "${plugin.id}" has duplicate provider route id "${route.providerID}"`);
    }
    routeIDs.add(route.providerID);
  }

  const toolNames = new Set<string>();
  for (const tool of plugin.brokeredTools ?? []) {
    if (toolNames.has(tool.name)) {
      invalid(`Plugin "${plugin.id}" has duplicate brokered tool name "${tool.name}"`);
    }
    if (BUILTIN_TOOL_NAMES.has(tool.name)) {
      invalid(`Brokered tool "${tool.name}" shadows a built-in tool`);
    }
    toolNames.add(tool.name);
  }

  return plugin;
}

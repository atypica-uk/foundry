import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

const EGRESS_TOKEN_HEADER = "x-foundry-egress-token";
const MAX_PROGRESS_BYTES = 64 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;

interface InvokeMessage {
  type: "invoke";
  modulePath: string;
  exportName: string;
  options: unknown;
  input: unknown;
  credentials: Record<string, string>;
  egressToken: string;
  socketPath: string;
  maxOutputBytes: number;
  runID: string;
  sessionID: string;
  agentID: string;
  callID: string;
}

interface ValidateMessage {
  type: "validate";
  modulePath: string;
  exportName: string;
}

type WorkerMessage = InvokeMessage | ValidateMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  return value.slice(0, end);
}

let activeAbort: AbortController | undefined;

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

function sendFinal(message: unknown): void {
  if (typeof process.send === "function") {
    try {
      process.send(message, () => process.exit(0));
      return;
    } catch {
      process.exit(0);
      return;
    }
  }
  process.exit(0);
}

async function bodyToBuffer(body: RequestInit["body"]): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  throw new TypeError("Unsupported request body");
}

interface PreparedBody {
  buffer?: Buffer;
  stream?: Readable;
}

async function prepareBody(
  init: RequestInit | undefined,
  request: Request | undefined,
  method: string,
): Promise<PreparedBody> {
  if (init?.body !== undefined && init.body !== null) {
    if (init.body instanceof ReadableStream) {
      return { stream: Readable.fromWeb(init.body as never) };
    }
    return { buffer: await bodyToBuffer(init.body) };
  }
  if (
    request !== undefined &&
    method !== "GET" &&
    method !== "HEAD" &&
    request.body !== null
  ) {
    return { stream: Readable.fromWeb(request.body as never) };
  }
  return {};
}

function rawResponseHeaders(rawHeaders: string[]): Headers {
  const headers = new Headers();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    headers.append(rawHeaders[index]!, rawHeaders[index + 1]!);
  }
  return headers;
}

/**
 * Creates the sidecar worker fetch that sends HTTP/1.1 absolute-form requests
 * over the read-only-mounted host egress relay socket.
 */
export function createWorkerFetch(socketPath: string, egressToken: string): typeof fetch {
  return async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : String(input));
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const signal = init?.signal ?? request?.signal ?? undefined;
    if (signal?.aborted) throw abortError();

    const headers = new Headers(init?.headers ?? request?.headers);
    const prepared = await prepareBody(init, request, method);
    if (signal?.aborted) throw abortError();
    if (prepared.buffer !== undefined) {
      headers.set("content-length", String(prepared.buffer.length));
    } else {
      headers.delete("content-length");
    }
    const headerEntries: Array<[string, string]> = [[EGRESS_TOKEN_HEADER, egressToken]];
    for (const [name, value] of headers.entries()) {
      if (name.toLowerCase() === EGRESS_TOKEN_HEADER) continue;
      headerEntries.push([name, value]);
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const req = httpRequest(
        {
          socketPath,
          method,
          path: url.toString(),
          headers: Object.fromEntries(headerEntries),
          agent: false,
          ...(signal === undefined ? {} : { signal }),
        },
        (message) => {
          if (settled) {
            message.destroy();
            return;
          }
          settled = true;
          const status = message.statusCode ?? 500;
          const empty = method === "HEAD" || status === 204 || status === 205 || status === 304;
          const headers = rawResponseHeaders(message.rawHeaders);
          const stream = empty ? null : (Readable.toWeb(message) as ReadableStream<Uint8Array>);
          resolve(
            new Response(stream, {
              status,
              statusText: message.statusMessage,
              headers,
            }),
          );
        },
      );
      req.on("error", (error: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        if (signal?.aborted || error.code === "ABORT_ERR") {
          reject(abortError());
        } else {
          reject(error);
        }
      });
      if (prepared.stream !== undefined) {
        prepared.stream.on("error", (error) => req.destroy(error));
        prepared.stream.pipe(req);
      } else {
        req.end(prepared.buffer);
      }
    });
  };
}

async function loadHandler(
  modulePath: string,
  exportName: string,
): Promise<((input: unknown, context: unknown) => Promise<unknown>) | undefined> {
  const loaded = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
  const candidate = loaded[exportName];
  return typeof candidate === "function"
    ? (candidate as (input: unknown, context: unknown) => Promise<unknown>)
    : undefined;
}

async function handleValidate(message: ValidateMessage): Promise<void> {
  try {
    const handler = await loadHandler(message.modulePath, message.exportName);
    if (handler === undefined) {
      throw new Error(`Sidecar module does not export function "${message.exportName}"`);
    }
    sendFinal({ type: "validated", ok: true });
  } catch (error) {
    sendFinal({
      type: "validated",
      ok: false,
      message: clipUtf8(
        error instanceof Error ? error.message : String(error),
        MAX_ERROR_BYTES,
      ),
    });
  }
}

async function handleInvoke(message: InvokeMessage): Promise<void> {
  const controller = new AbortController();
  activeAbort = controller;
  let finalMessage: unknown;
  try {
    const handler = await loadHandler(message.modulePath, message.exportName);
    if (handler === undefined) {
      throw new Error(`Sidecar module does not export function "${message.exportName}"`);
    }
    if (controller.signal.aborted) throw abortError();
    const credentials: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [key, value] of Object.entries(message.credentials ?? {})) {
      if (typeof value === "string") credentials[key] = value;
    }
    Object.freeze(credentials);
    const context = {
      signal: controller.signal,
      runID: message.runID,
      sessionID: message.sessionID,
      agentID: message.agentID,
      callID: message.callID,
      options: message.options,
      credentials,
      fetch: createWorkerFetch(message.socketPath, message.egressToken),
      progress(status: string): void {
        if (typeof status !== "string") return;
        process.send?.({ type: "progress", status: clipUtf8(status, MAX_PROGRESS_BYTES) });
      },
    };
    const result = await handler(message.input, context);
    if (!isRecord(result) || typeof result.content !== "string") {
      finalMessage = { type: "error", message: "Brokered tool returned an invalid result" };
    } else if (Buffer.byteLength(result.content, "utf8") > message.maxOutputBytes) {
      finalMessage = {
        type: "error",
        message: `Brokered tool output exceeds ${message.maxOutputBytes} bytes`,
      };
    } else {
      finalMessage = {
        type: "result",
        result: {
          content: result.content,
          ...(result.isError === true ? { isError: true } : {}),
        },
      };
    }
  } catch (error) {
    finalMessage = {
      type: "error",
      message: clipUtf8(
        error instanceof Error ? error.message : String(error),
        MAX_ERROR_BYTES,
      ),
    };
  } finally {
    if (activeAbort === controller) activeAbort = undefined;
  }
  sendFinal(finalMessage);
}

async function main(): Promise<void> {
  process.on("disconnect", () => {
    activeAbort?.abort();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    if (activeAbort !== undefined) activeAbort.abort();
    else process.exit(143);
  });
  process.on("message", (raw: unknown) => {
    void (async () => {
      if (!isRecord(raw)) return;
      if (raw.type === "abort") {
        activeAbort?.abort();
        return;
      }
      if (raw.type === "validate") {
        await handleValidate(raw as unknown as ValidateMessage);
        return;
      }
      if (raw.type === "invoke") {
        await handleInvoke(raw as unknown as InvokeMessage);
        return;
      }
    })();
  });
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main();
}

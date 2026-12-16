import type { CredentialSource } from "../../plugins/contract";
import { FoundryError } from "../errors";

/** The maximum UTF-8 bytes allowed for one resolved credential value. */
export const MAX_SIDECAR_CREDENTIAL_BYTES = 4 * 1024;

/** The maximum total UTF-8 bytes allowed for one tool's credentials. */
export const MAX_SIDECAR_CREDENTIAL_TOTAL_BYTES = 64 * 1024;

/** The floor for a refresh timer, so an already-expired token is retried soon. */
export const MIN_SIDECAR_CREDENTIAL_REFRESH_DELAY_MS = 1_000;

/** The default deadline for one credential source call. */
export const DEFAULT_SIDECAR_CREDENTIAL_TIMEOUT_MS = 30_000;

type TokenSource = Extract<CredentialSource, object>;

interface CredentialEntry {
  toolName: string;
  key: string;
  staticValue?: string;
  source?: TokenSource;
  value?: string;
  expiresAt?: Date;
}

/** Timing seams for sidecar credential resolution and refresh. */
export interface SidecarCredentialStoreOptions {
  now?: () => number;
  setTimer?: (callback: () => void, milliseconds: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  minDelayMs?: number;
  timeoutMs?: number;
}

function credentialBytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function unavailable(toolName: string, key: string): FoundryError {
  return new FoundryError({
    code: "RUN_FAILED",
    message: `Sidecar credential "${key}" for brokered tool "${toolName}" is unavailable`,
  });
}

function toolUnavailable(toolName: string): FoundryError {
  return new FoundryError({
    code: "RUN_FAILED",
    message: `Sidecar credentials for brokered tool "${toolName}" are unavailable`,
  });
}

function bootFailed(toolName: string, key: string): FoundryError {
  return new FoundryError({
    code: "RUNTIME_BOOT_FAILED",
    message: `Failed to resolve sidecar credential "${key}" for brokered tool "${toolName}"`,
  });
}

async function callToken(
  toolName: string,
  key: string,
  source: TokenSource,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ token: string; expiresAt?: Date }> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_SIDECAR_CREDENTIAL_TIMEOUT_MS;
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, options.signal]);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let onAbort: (() => void) | undefined;
  try {
    const credential = await Promise.race([
      source.getToken({ signal }),
      new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(new Error(`Sidecar credential source for "${key}" timed out`));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (typeof credential?.token !== "string" || credential.token.trim() === "") {
      throw new Error(`Sidecar credential source for "${key}" returned an empty token`);
    }
    let expiresAt: Date | undefined;
    if (credential.expiresAt !== undefined) {
      if (
        !(credential.expiresAt instanceof Date) ||
        Number.isNaN(credential.expiresAt.getTime())
      ) {
        throw new Error(`Sidecar credential source for "${key}" returned an invalid expiresAt`);
      }
      expiresAt = credential.expiresAt;
    }
    if (credentialBytes(credential.token) > MAX_SIDECAR_CREDENTIAL_BYTES) {
      throw new Error(
        `Sidecar credential "${key}" for brokered tool "${toolName}" exceeds ${MAX_SIDECAR_CREDENTIAL_BYTES} bytes`,
      );
    }
    return {
      token: credential.token,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Resolves and refreshes sidecar brokered-tool credentials in memory only.
 *
 * Values never touch disk or logs. Initial failures are `RUNTIME_BOOT_FAILED`;
 * a later refresh failure removes that credential so future calls fail
 * `RUN_FAILED` without restarting the sidecar.
 */
export class SidecarCredentialStore {
  private readonly entries = new Map<string, Map<string, CredentialEntry>>();
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, milliseconds: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly minDelay: number;
  private readonly timeoutMs?: number;
  private readonly timers = new Map<string, unknown>();
  private readonly controllers = new Map<string, AbortController>();
  private initialController: AbortController | undefined;
  private initialPromise: Promise<void> | undefined;
  private resolved = false;
  private closed = false;

  constructor(
    sources: Record<string, Record<string, string | CredentialSource>>,
    options: SidecarCredentialStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((callback, milliseconds) => setTimeout(callback, milliseconds));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.minDelay = options.minDelayMs ?? MIN_SIDECAR_CREDENTIAL_REFRESH_DELAY_MS;
    this.timeoutMs = options.timeoutMs;
    for (const [toolName, credentials] of Object.entries(sources)) {
      const toolEntries = new Map<string, CredentialEntry>();
      for (const [key, source] of Object.entries(credentials)) {
        toolEntries.set(key, {
          toolName,
          key,
          ...(typeof source === "string" ? { staticValue: source } : { source }),
        });
      }
      this.entries.set(toolName, toolEntries);
    }
  }

  /** Resolves every configured source once and starts half-life refreshes. */
  async resolveInitial(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    if (this.resolved) return;
    if (this.closed) throw bootFailed("broker", "credentials");
    if (this.initialPromise !== undefined) return this.initialPromise;
    const promise = this.resolveInitialRun(options);
    this.initialPromise = promise;
    try {
      await promise;
    } finally {
      if (this.initialPromise === promise) this.initialPromise = undefined;
    }
  }

  private async resolveInitialRun(options: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
    const controller = new AbortController();
    this.initialController = controller;
    const signal =
      options.signal === undefined
        ? controller.signal
        : AbortSignal.any([options.signal, controller.signal]);
    try {
      const pending: Array<{ entry: CredentialEntry; value: string; expiresAt?: Date }> = [];
      const timeoutMs = options.timeoutMs ?? this.timeoutMs;
      for (const [toolName, toolEntries] of this.entries) {
        for (const entry of toolEntries.values()) {
          if (entry.source === undefined) {
            const value = entry.staticValue ?? "";
            if (value.trim() === "") {
              throw bootFailed(toolName, entry.key);
            }
            if (credentialBytes(value) > MAX_SIDECAR_CREDENTIAL_BYTES) {
              throw bootFailed(toolName, entry.key);
            }
            pending.push({ entry, value });
            continue;
          }
          try {
            const resolved = await callToken(toolName, entry.key, entry.source, {
              signal,
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
            });
            if (this.closed) throw bootFailed(toolName, entry.key);
            pending.push({
              entry,
              value: resolved.token,
              ...(resolved.expiresAt === undefined ? {} : { expiresAt: resolved.expiresAt }),
            });
          } catch {
            throw bootFailed(toolName, entry.key);
          }
        }
        const total = pending
          .filter((item) => item.entry.toolName === toolName)
          .reduce((sum, item) => sum + credentialBytes(item.value), 0);
        if (total > MAX_SIDECAR_CREDENTIAL_TOTAL_BYTES) {
          throw bootFailed(toolName, "credentials");
        }
      }
      if (this.closed) throw bootFailed("broker", "credentials");
      for (const item of pending) {
        item.entry.value = item.value;
        delete item.entry.staticValue;
        if (item.expiresAt !== undefined) item.entry.expiresAt = item.expiresAt;
      }
      this.resolved = true;
      for (const toolEntries of this.entries.values()) {
        for (const entry of toolEntries.values()) {
          if (entry.source !== undefined && entry.expiresAt !== undefined) {
            this.schedule(entry);
          }
        }
      }
    } finally {
      if (this.initialController === controller) this.initialController = undefined;
    }
  }

  /** Returns a frozen credential map containing only this tool's values. */
  valuesForTool(toolName: string): Readonly<Record<string, string>> {
    if (!this.resolved || this.closed) throw toolUnavailable(toolName);
    const toolEntries = this.entries.get(toolName);
    if (toolEntries === undefined) return Object.freeze({});
    const values: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const entry of toolEntries.values()) {
      if (entry.value === undefined || entry.value.trim() === "") {
        throw unavailable(entry.toolName, entry.key);
      }
      values[entry.key] = entry.value;
    }
    return Object.freeze(values);
  }

  /** Stops refresh timers and aborts in-flight resolutions and refreshes. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const handle of this.timers.values()) this.clearTimer(handle);
    this.timers.clear();
    this.initialController?.abort();
    this.initialController = undefined;
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    for (const toolEntries of this.entries.values()) {
      for (const entry of toolEntries.values()) {
        entry.value = undefined;
        entry.expiresAt = undefined;
        entry.staticValue = undefined;
        entry.source = undefined;
      }
    }
  }

  private timerKey(entry: CredentialEntry): string {
    return `${entry.toolName}\u0000${entry.key}`;
  }

  private schedule(entry: CredentialEntry): void {
    if (this.closed || entry.source === undefined || entry.expiresAt === undefined) return;
    const key = this.timerKey(entry);
    const existing = this.timers.get(key);
    if (existing !== undefined) {
      this.clearTimer(existing);
      this.timers.delete(key);
    }
    const remaining = entry.expiresAt.getTime() - this.now();
    const delay = Math.max(this.minDelay, Math.floor(remaining / 2));
    this.timers.set(
      key,
      this.setTimer(() => {
        void this.refresh(entry);
      }, delay),
    );
  }

  private async refresh(entry: CredentialEntry): Promise<void> {
    if (this.closed || entry.source === undefined) return;
    this.timers.delete(this.timerKey(entry));
    const controller = new AbortController();
    this.controllers.set(this.timerKey(entry), controller);
    try {
      const resolved = await callToken(entry.toolName, entry.key, entry.source, {
        signal: controller.signal,
        ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
      });
      if (this.closed) return;
      const toolEntries = this.entries.get(entry.toolName);
      let total = 0;
      for (const current of toolEntries?.values() ?? []) {
        const value = current === entry ? resolved.token : current.value;
        if (value !== undefined) total += credentialBytes(value);
      }
      if (total > MAX_SIDECAR_CREDENTIAL_TOTAL_BYTES) {
        throw new Error("Sidecar credential total exceeds its bound");
      }
      entry.value = resolved.token;
      if (resolved.expiresAt === undefined) delete entry.expiresAt;
      else entry.expiresAt = resolved.expiresAt;
      if (entry.expiresAt !== undefined) this.schedule(entry);
    } catch {
      if (this.closed) return;
      delete entry.value;
      delete entry.expiresAt;
    } finally {
      this.controllers.delete(this.timerKey(entry));
    }
  }
}

import { FoundryError } from "../runtime/errors";

/** How isolated brokered tools execute their handlers. */
export type BrokerMode = "sidecar" | "host";

/** Resource and compatibility options for the isolated broker runtime. */
export interface BrokerRuntimeOptions {
  /**
   * `"sidecar"` runs declared sidecar handlers in a networkless broker
   * container. `"host"` is the explicit v1 compatibility mode that runs
   * `execute` handlers in the host process. Defaults to `"sidecar"`.
   */
  mode?: BrokerMode;
  /** Sidecar container memory in MiB; default 512, allowed 128..4096. */
  memoryMb?: number;
  /** Sidecar container CPU limit; default 1, allowed 0.25..4. */
  cpus?: number;
  /** Sidecar container PID limit; default 256, allowed 96..1024. */
  pidsLimit?: number;
}

/** The resolved isolated broker runtime options. */
export interface ResolvedBrokerRuntimeOptions {
  mode: BrokerMode;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
}

/** The default broker compatibility mode. */
export const DEFAULT_BROKER_MODE: BrokerMode = "sidecar";

/** The default sidecar memory limit in MiB. */
export const DEFAULT_BROKER_MEMORY_MB = 512;

/** The default sidecar CPU limit. */
export const DEFAULT_BROKER_CPUS = 1;

/** The default sidecar PID limit. */
export const DEFAULT_BROKER_PIDS_LIMIT = 256;

const BROKER_KEYS = new Set(["mode", "memoryMb", "cpus", "pidsLimit"]);

function invalidBroker(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

/** Validates and resolves `runtime.broker` options. */
export function resolveBrokerRuntimeOptions(
  value: unknown,
): ResolvedBrokerRuntimeOptions {
  if (value === undefined) {
    return {
      mode: DEFAULT_BROKER_MODE,
      memoryMb: DEFAULT_BROKER_MEMORY_MB,
      cpus: DEFAULT_BROKER_CPUS,
      pidsLimit: DEFAULT_BROKER_PIDS_LIMIT,
    };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalidBroker('"runtime.broker" must be an object');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!BROKER_KEYS.has(key)) {
      invalidBroker(`"runtime.broker" has unknown key "${key}"`);
    }
  }
  const mode = record.mode ?? DEFAULT_BROKER_MODE;
  if (mode !== "sidecar" && mode !== "host") {
    invalidBroker('"runtime.broker.mode" must be "sidecar" or "host"');
  }
  const memoryMb = record.memoryMb ?? DEFAULT_BROKER_MEMORY_MB;
  if (
    typeof memoryMb !== "number" ||
    !Number.isInteger(memoryMb) ||
    memoryMb < 128 ||
    memoryMb > 4096
  ) {
    invalidBroker('"runtime.broker.memoryMb" must be an integer between 128 and 4096');
  }
  const cpus = record.cpus ?? DEFAULT_BROKER_CPUS;
  if (
    typeof cpus !== "number" ||
    !Number.isFinite(cpus) ||
    cpus < 0.25 ||
    cpus > 4
  ) {
    invalidBroker('"runtime.broker.cpus" must be a number between 0.25 and 4');
  }
  const pidsLimit = record.pidsLimit ?? DEFAULT_BROKER_PIDS_LIMIT;
  if (
    typeof pidsLimit !== "number" ||
    !Number.isInteger(pidsLimit) ||
    pidsLimit < 96 ||
    pidsLimit > 1024
  ) {
    invalidBroker('"runtime.broker.pidsLimit" must be an integer between 96 and 1024');
  }
  return { mode, memoryMb, cpus, pidsLimit };
}

/** The default brokered-tool call deadline. */
export const BROKER_DEFAULT_TIMEOUT_MS = 30_000;

/** The hard brokered-tool call deadline. */
export const BROKER_MAX_TIMEOUT_MS = 300_000;

/** The default brokered-tool input bound. */
export const BROKER_DEFAULT_MAX_INPUT_BYTES = 64 * 1024;

/** The hard brokered-tool input bound. */
export const MAX_BROKER_INPUT_BYTES = 1_048_576;

/** The default brokered-tool output bound. */
export const BROKER_DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

/** The hard brokered-tool output bound. */
export const MAX_BROKER_OUTPUT_BYTES = 4_194_304;

/** Alias used by the plugin contract validator. */
export const MAX_BROKER_TIMEOUT_MS = BROKER_MAX_TIMEOUT_MS;

/** The default per-call sidecar egress byte bound. */
export const BROKER_DEFAULT_MAX_EGRESS_BYTES = 1_048_576;

/** The minimum allowed sidecar egress byte bound. */
export const BROKER_MIN_MAX_EGRESS_BYTES = 1_048_576;

/** The hard maximum sidecar egress byte bound. */
export const BROKER_MAX_MAX_EGRESS_BYTES = 16_777_216;

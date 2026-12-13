import type { Foundry } from "../runtime/foundry";
import type { RunInput } from "../runtime/events";
import type { BrokeredTool, SinkEvent } from "./contract";

/** The hidden runtime property that receives a workflow-scope event. */
export const SINK_DISPATCH = Symbol("foundry.sinkDispatch");

/** The hidden runtime property holding configured brokered tool names. */
export const BROKERED_TOOL_NAMES = Symbol("foundry.brokeredToolNames");

/** The hidden runtime property resolving a configured brokered tool by name. */
export const BROKERED_TOOL_LOOKUP = Symbol("foundry.brokeredToolLookup");

/** The hidden input property carrying workflow context for run-scope sinks. */
export const SINK_CONTEXT = Symbol("foundry.sinkContext");

/** Workflow context attached to a run-scope sink event. */
export interface SinkContext {
  workflowID?: string;
  stepID?: string;
  parallelID?: string;
}

interface SinkHost {
  [SINK_DISPATCH]?: (event: SinkEvent) => void;
  [BROKERED_TOOL_NAMES]?: readonly string[];
  [BROKERED_TOOL_LOOKUP]?: (name: string) => BrokeredTool | undefined;
}

/** Returns a copy of a run input carrying hidden workflow context. */
export function withSinkContext(input: RunInput, context: SinkContext): RunInput {
  return { ...input, [SINK_CONTEXT]: context } as unknown as RunInput;
}

/** Reads hidden workflow context from a run input. */
export function readSinkContext(input: RunInput): SinkContext | undefined {
  return (input as RunInput & { [SINK_CONTEXT]?: SinkContext })[SINK_CONTEXT];
}

/** Dispatches a workflow-scope event through the runtime's hidden dispatcher. */
export function dispatchSink(host: Foundry, event: SinkEvent): void {
  (host as Foundry & SinkHost)[SINK_DISPATCH]?.(event);
}

/** Reads the configured brokered tool names from the runtime. */
export function knownBrokeredTools(host: Foundry): readonly string[] {
  return (host as Foundry & SinkHost)[BROKERED_TOOL_NAMES] ?? [];
}

/** Resolves a configured brokered tool by name. */
export function brokeredTool(host: Foundry, name: string): BrokeredTool | undefined {
  return (host as Foundry & SinkHost)[BROKERED_TOOL_LOOKUP]?.(name);
}

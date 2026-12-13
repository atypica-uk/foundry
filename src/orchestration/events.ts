import type { FoundryEvent, RunUsage } from "../runtime/events";
import type { CommandResult } from "../runtime/command";
import type { VerifyResult } from "./verify";
import type { WorkflowError } from "./errors";

export type { WorkflowInput } from "./workflow";

/** The atomic node kinds that can carry a retry or continue-on-error policy. */
export type WorkflowNodeType = "step" | "command" | "tool" | "verify";

/** A node failure tolerated by `continueOnError`, preserved in the workflow result. */
export interface WorkflowNodeFailure {
  id: string;
  type: WorkflowNodeType;
  error: WorkflowError;
}

/** The result of a workflow run. */
export interface WorkflowResult {
  workflowID: string;
  status: "completed" | "aborted";
  artifacts: Record<string, unknown>;
  output: unknown;
  /**
   * Per-loop status; a loop inside `forEach` is keyed
   * `<forEachID>:<itemIndex>:<loopID>`, prefixed by outer item segments when
   * nested deeper (for example `tasks[1]:checks:0:review`).
   */
  loops?: Record<string, { iterations: number; converged: boolean }>;
  /** Failures tolerated by `continueOnError`, in execution order. */
  failures?: WorkflowNodeFailure[];
  /** Aggregate usage for the workflow; always populated, optional so existing literals keep compiling. */
  usage?: RunUsage;
}

/** The canonical stream of workflow events (steps, loops, parallel groups, terminal result). */
export type WorkflowEvent =
  | { type: "workflow.started"; workflowID: string; runID: string }
  | { type: "step.started"; workflowID: string; stepID: string; agentID: string; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "step.event"; workflowID: string; stepID: string; event: FoundryEvent; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "step.completed"; workflowID: string; stepID: string; artifact: { name: string; value: unknown }; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "artifact.captured"; workflowID: string; stepID: string; artifact: { name: string; value: unknown }; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "step.skipped"; workflowID: string; stepID: string; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "step.failed"; workflowID: string; stepID: string; error: WorkflowError; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "node.retrying"; workflowID: string; nodeID: string; nodeType: WorkflowNodeType; attempt: number; delayMs: number; error: WorkflowError; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "node.tolerated"; workflowID: string; nodeID: string; nodeType: WorkflowNodeType; error: WorkflowError; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "command.started"; workflowID: string; commandID: string; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "command.completed"; workflowID: string; commandID: string; artifact: { name: string; value: CommandResult }; failed: boolean; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "command.failed"; workflowID: string; commandID: string; error: WorkflowError; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "command.skipped"; workflowID: string; commandID: string; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "tool.started"; workflowID: string; toolID: string; tool: string; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "tool.completed"; workflowID: string; toolID: string; artifact: { name: string; value: unknown }; failed: boolean; durationMs: number; inputBytes: number; outputBytes: number; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "tool.failed"; workflowID: string; toolID: string; error: WorkflowError; durationMs?: number; inputBytes?: number; outputBytes?: number; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "tool.skipped"; workflowID: string; toolID: string; loopID?: string; iteration?: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "verify.started"; workflowID: string; verifyID: string; findings: number; mode: "verify" | "refute"; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "verify.finding.completed"; workflowID: string; verifyID: string; index: number; verdict: "confirmed" | "refuted"; model?: RunUsage["model"]; usage?: RunUsage; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "verify.completed"; workflowID: string; verifyID: string; artifact: { name: string; value: VerifyResult }; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "verify.failed"; workflowID: string; verifyID: string; error: WorkflowError; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "verify.skipped"; workflowID: string; verifyID: string; loopID?: string; iteration?: number; parallelID?: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "forEach.started"; workflowID: string; forEachID: string; items: number; path?: string[] }
  | { type: "forEach.item.started"; workflowID: string; forEachID: string; index: number; total: number; path?: string[] }
  | { type: "forEach.item.completed"; workflowID: string; forEachID: string; index: number; artifacts: number; path?: string[] }
  | { type: "forEach.item.failed"; workflowID: string; forEachID: string; index: number; error: WorkflowError; path?: string[] }
  | { type: "forEach.completed"; workflowID: string; forEachID: string; items: number; failed: number; path?: string[] }
  | { type: "forEach.failed"; workflowID: string; forEachID: string; index?: number; error: WorkflowError; path?: string[] }
  | { type: "loop.started"; workflowID: string; loopID: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "loop.iteration"; workflowID: string; loopID: string; iteration: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "loop.completed"; workflowID: string; loopID: string; iterations: number; converged: boolean; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "parallel.started"; workflowID: string; parallelID: string; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "parallel.completed"; workflowID: string; parallelID: string; branches: number; failed: number; forEachID?: string; itemIndex?: number; path?: string[] }
  | { type: "workflow.completed"; workflowID: string; result: WorkflowResult }
  | { type: "workflow.failed"; workflowID: string; error: WorkflowError };

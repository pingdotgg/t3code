// The MCP result of a failed tool call keeps the failure's message and drops its code. So the
// code travels beside the result: the handler leaves it in the call's cell for analytics, and the
// latest one per thread and tool stays in memory for a feedback report to name.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** One tool call's declared failure code, written by its handler. */
export interface ToolCallFailure {
  code?: string | undefined;
  linked?: boolean;
  stage?: OrchestrationStage;
  /** The tool's own handler ran, so its input was fine and it may have done something. */
  started?: boolean;
}
export const ToolCallFailure = Context.Reference<ToolCallFailure | undefined>(
  "t3/mcp/ToolCallFailure",
  { defaultValue: () => undefined },
);

const isOrchestratorFailure = Schema.is(OrchestratorMcpFailure);

const OrchestrationStage = Schema.Literals([
  "caller",
  "target",
  "timeline",
  "messages",
  "acknowledge",
  "dispatch",
  "post_dispatch",
  "discovery",
  "handshake",
  "gateway_before_send",
  "gateway_after_send",
  "reply_lost",
  "peer_refusal",
  "peer_response",
  "follow_up",
  "browser_install_pending",
  "browser_install_failed",
  "browser_unsupported",
  "browser_root",
  "browser_sandbox",
  "browser_libraries",
  "temp_directory",
  "proxy_start",
  "browser_spawn",
  "browser_disconnect",
  "cdp",
  "navigation",
  "screenshot",
  "timeout",
  "other",
]);
type OrchestrationStage = typeof OrchestrationStage.Type;
const isOrchestrationStage = Schema.is(OrchestrationStage);
const stageKey = Symbol("orchestrationFailureStage");

/** Only annotate the error that escapes. A retried or recovered failure must not taint the call. */
export function atStage<E extends OrchestratorMcpFailure>(error: E, stage: OrchestrationStage): E {
  if (error.code !== "orchestration_error" || stageKey in error) return error;
  return Object.defineProperty(error, stageKey, { value: stage });
}

export function orchestrationFailure(stage: OrchestrationStage, message: string) {
  return atStage(new OrchestratorMcpFailure({ code: "orchestration_error", message }), stage);
}

export function orchestrationStage(error: unknown): OrchestrationStage {
  return typeof error === "object" &&
    error !== null &&
    stageKey in error &&
    isOrchestrationStage(error[stageKey])
    ? error[stageKey]
    : "other";
}

/**
 * Where an error whose tag covers several causes declares a finer closed code. The getter must
 * pick from a fixed list in the source, never build the code from a value.
 */
export const FailureCode: unique symbol = Symbol.for("t3/mcp/FailureCode");

/**
 * A declared failure's closed code: the code the error declares under `FailureCode`, else the
 * orchestrator's `code`, else its tag. Any other field can hold a value, so none is read.
 */
export const declaredFailureCode = (error: unknown) => {
  if (typeof error === "object" && error !== null && FailureCode in error) {
    const code = error[FailureCode];
    if (typeof code === "string") return code;
  }
  if (isOrchestratorFailure(error)) return error.code;
  const tag = typeof error === "object" && error !== null && "_tag" in error ? error._tag : null;
  return typeof tag === "string" ? tag : undefined;
};

/** How long after a tool failed a feedback report about that tool is taken to mean that failure. */
export const TOOL_FAILURE_REPORT_WINDOW_MS = 10 * 60_000;
const MAX_THREADS = 256;

const makeToolFailures = () => {
  // Insertion order is recency, so the first key is the thread that failed longest ago.
  const byThread = new Map<ThreadId, Map<string, { readonly code: string; readonly at: number }>>();
  return {
    note: (threadId: ThreadId, tool: string, code: string, at: number) => {
      const tools = byThread.get(threadId) ?? new Map();
      byThread.delete(threadId);
      byThread.set(threadId, tools.set(tool, { code, at }));
      if (byThread.size > MAX_THREADS) byThread.delete(byThread.keys().next().value!);
    },
    latest: (threadId: ThreadId, tool: string, now: number) => {
      const failure = byThread.get(threadId)?.get(tool);
      return failure !== undefined && now - failure.at <= TOOL_FAILURE_REPORT_WINDOW_MS
        ? failure.code
        : undefined;
    },
  };
};

/** The latest failed call of each tool in each thread; remembers nothing without `layer`. */
export const ToolFailures = Context.Reference<ReturnType<typeof makeToolFailures>>(
  "t3/mcp/ToolFailures",
  { defaultValue: () => ({ note: () => {}, latest: () => undefined }) },
);

export const layer = Layer.sync(ToolFailures, makeToolFailures);

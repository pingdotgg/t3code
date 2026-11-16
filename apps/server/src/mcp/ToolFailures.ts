// The MCP result of a failed tool call keeps the failure's message and drops its code. So the
// code travels beside the result: the handler leaves it in the call's cell for analytics, and the
// latest one per thread and tool stays in memory for a feedback report to name.
import type { ThreadId } from "@t2code/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t2code/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** One tool call's declared failure code, written by its handler. */
export const ToolCallFailure = Context.Reference<{ code?: string } | undefined>(
  "@t2code/cli/mcp/ToolCallFailure",
  { defaultValue: () => undefined },
);

const isOrchestratorFailure = Schema.is(OrchestratorMcpFailure);

/**
 * Where an error whose tag covers several causes declares a finer closed code. The getter must
 * pick from a fixed list in the source, never build the code from a value.
 */
export const FailureCode: unique symbol = Symbol.for("@t2code/cli/mcp/FailureCode");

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
  "@t2code/cli/mcp/ToolFailures",
  { defaultValue: () => ({ note: () => {}, latest: () => undefined }) },
);

export const layer = Layer.sync(ToolFailures, makeToolFailures);

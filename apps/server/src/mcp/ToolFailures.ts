// The MCP result of a failed tool call keeps the failure's message and drops its code. So the
// code travels beside the result: the handler leaves it in the call's cell for the tool's span.
import { OrchestratorMcpFailure } from "@dume/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

/** One tool call's declared failure code, written by its handler. */
export interface ToolCallFailure {
  code?: string | undefined;
  stage?: OrchestrationStage;
}
export const ToolCallFailure = Context.Reference<ToolCallFailure | undefined>(
  "dume/mcp/ToolCallFailure",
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
export const FailureCode: unique symbol = Symbol.for("dume/mcp/FailureCode");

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

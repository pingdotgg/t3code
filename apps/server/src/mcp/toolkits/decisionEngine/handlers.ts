import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as DecisionEngine from "../../../bots/DecisionEngine.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DECISION_ENGINE_DECIDE_TOOL, DecisionEngineToolkit } from "./tools.ts";

const DENIED = new Set([
  "SIGNED_OUT",
  "NO_BINDING",
  "NO_TRUSPHERE",
  "KEV_DISABLED",
  "KEV_NOT_CONFIGURED",
]);
const INVALID = new Set(["KEV_INVALID_REQUEST", "KEV_BODY_TOO_LARGE"]);
const TIMED_OUT = new Set(["KEV_TIMEOUT", "TIMEOUT"]);

const toMcpFailure = (error: DecisionEngine.DecisionEngineError) =>
  new OrchestratorMcpFailure({
    code: DENIED.has(error.code)
      ? "capability_denied"
      : INVALID.has(error.code)
        ? "invalid_request"
        : TIMED_OUT.has(error.code)
          ? "timed_out"
          : error.code === "KEV_RATE_LIMITED"
            ? "rate_limited"
            : "orchestration_error",
    message: `${error.code}: ${error.message}${
      error.retryAfterSeconds === undefined
        ? ""
        : ` Retry after ${Math.ceil(error.retryAfterSeconds)}s.`
    }`,
  });

/**
 * The decision engine signs as this environment's person, so it is theirs alone: no bot thread
 * (its helpers included) asks under their name. Bots have the proactive gate for their own checks.
 */
const refuseBotThreads = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bot =
    scope.thread === undefined
      ? undefined
      : yield* (yield* BotThreads.BotThreads)
          .forThread(scope.thread.threadId)
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
  if (scope.capabilities.has("bot") || bot !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `${DECISION_ENGINE_DECIDE_TOOL} asks as the user, which bots cannot do.`,
    });
  }
});

export const layer = McpToolAccess.toLayer(DecisionEngineToolkit, {
  [DECISION_ENGINE_DECIDE_TOOL]: McpToolAccess.readsAsCaller((params) =>
    Effect.gen(function* () {
      yield* refuseBotThreads;
      const keys = params.questions.map((question) => question.key);
      if (new Set(keys).size !== keys.length) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Each question needs its own `key`.",
        });
      }
      const engine = yield* DecisionEngine.DecisionEngine;
      return yield* engine
        .decide({ state: params.state, questions: params.questions, label: "hub-agent" })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
});

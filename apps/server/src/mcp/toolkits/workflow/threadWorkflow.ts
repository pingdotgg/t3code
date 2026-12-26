import {
  NonNegativeInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ThreadWorkflowAcceptedPlanInput,
  ThreadWorkflowCheckInput,
  ThreadWorkflowEvidenceInput,
  ThreadWorkflowFindingInput,
  ThreadWorkflowState,
  ThreadWorkflowSummary,
  ThreadWorkflowWorkerInput,
  threadWorkflowSummary,
  type ThreadWorkflowActorRole,
} from "@t3tools/contracts/workflow";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId, readThread } from "../../threadAccess.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

const WorkflowPhaseTool = Tool.make("workflow_phase", {
  description:
    "Server-owned thread workflow (FRAME -> EXPLORE -> BUILD -> PROVE, BLOCKED, DONE). Omit `threadId` for this thread. `status` reads state; `frame`, `explore`, `build`, `prove`, `review`, `block`, `resume`, `complete`, `set_auto`, and `accept_plan` update it under current main-run authority.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "status",
      "frame",
      "explore",
      "build",
      "prove",
      "review",
      "block",
      "resume",
      "complete",
      "set_auto",
      "accept_plan",
    ]),
    threadId: Schema.optional(ThreadId),
    runId: Schema.optional(RunId),
    outcome: Schema.optional(TrimmedNonEmptyString),
    scope: Schema.optional(TrimmedNonEmptyString),
    acceptanceChecks: Schema.optional(Schema.Array(ThreadWorkflowCheckInput)),
    planOnly: Schema.optional(Schema.Boolean),
    auto: Schema.optional(Schema.Boolean),
    acceptedPlan: Schema.optional(ThreadWorkflowAcceptedPlanInput),
    designDecision: Schema.optional(TrimmedNonEmptyString),
    observations: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    deliverable: Schema.optional(TrimmedNonEmptyString),
    workers: Schema.optional(Schema.Array(ThreadWorkflowWorkerInput)),
    evidence: Schema.optional(Schema.Array(ThreadWorkflowEvidenceInput)),
    findings: Schema.optional(Schema.Array(ThreadWorkflowFindingInput)),
    reason: Schema.optional(TrimmedNonEmptyString),
    resumeCondition: Schema.optional(TrimmedNonEmptyString),
    resolution: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    sequence: Schema.optional(NonNegativeInt),
    workflowState: Schema.NullOr(ThreadWorkflowState),
    summary: Schema.NullOr(ThreadWorkflowSummary),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Thread workflow phase")
  .annotate(Tool.Destructive, false);

export const ThreadWorkflowToolkit = Toolkit.make(WorkflowPhaseTool);

const buildOperation = Effect.fn("ThreadWorkflowMcp.buildOperation")(function* (
  input: typeof WorkflowPhaseTool.parametersSchema.Type,
) {
  switch (input.action) {
    case "frame":
      return {
        action: "frame" as const,
        outcome: yield* required(input.outcome, "outcome"),
        scope: yield* required(input.scope, "scope"),
        acceptanceChecks: yield* required(input.acceptanceChecks, "acceptanceChecks"),
        ...(input.planOnly === undefined ? {} : { planOnly: input.planOnly }),
        ...(input.auto === undefined ? {} : { auto: input.auto }),
        ...(input.acceptedPlan === undefined ? {} : { acceptedPlan: input.acceptedPlan }),
      };
    case "explore":
      return {
        action: "explore" as const,
        designDecision: yield* required(input.designDecision, "designDecision"),
        observations: yield* required(input.observations, "observations"),
        ...(input.acceptedPlan === undefined ? {} : { acceptedPlan: input.acceptedPlan }),
      };
    case "build":
      return {
        action: "build" as const,
        deliverable: yield* required(input.deliverable, "deliverable"),
        ...(input.workers === undefined ? {} : { workers: input.workers }),
      };
    case "prove":
      return {
        action: "prove" as const,
        evidence: yield* required(input.evidence, "evidence"),
      };
    case "review":
      return {
        action: "review" as const,
        findings: yield* required(input.findings, "findings"),
      };
    case "block":
      return {
        action: "block" as const,
        reason: yield* required(input.reason, "reason"),
        resumeCondition: yield* required(input.resumeCondition, "resumeCondition"),
      };
    case "resume":
      return {
        action: "resume" as const,
        ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      };
    case "complete":
      return { action: "complete" as const };
    case "set_auto":
      return {
        action: "set_auto" as const,
        auto: yield* required(input.auto, "auto"),
      };
    case "accept_plan":
      return {
        action: "accept_plan" as const,
        plan: yield* required(input.acceptedPlan, "acceptedPlan"),
      };
    case "status":
      return yield* invalid("Status is read-only.");
  }
});

export const layer = McpToolAccess.toLayer(ThreadWorkflowToolkit, {
  workflow_phase: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, []);
        const workflowState = projection.thread.workflowState ?? null;
        return {
          threadId: projection.thread.id,
          workflowState,
          summary: threadWorkflowSummary(workflowState) ?? null,
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const actorRole: ThreadWorkflowActorRole =
            scope.thread?.subagent === true
              ? "child"
              : scope.thread !== undefined
                ? "main"
                : "user";
          const operation = yield* buildOperation(input);
          const { threads, projection } = yield* readThread(input.threadId, []);
          const result = yield* threads
            .dispatch({
              type: "thread.workflow-phase",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              actorRole,
              ...(input.runId === undefined ? {} : { actorRunId: input.runId }),
              operation,
            })
            .pipe(Effect.mapError(dispatchFailure));
          const updated = yield* readThread(projection.thread.id, []);
          const workflowState = updated.projection.thread.workflowState ?? null;
          return {
            threadId: projection.thread.id,
            sequence: result.sequence,
            workflowState,
            summary: threadWorkflowSummary(workflowState) ?? null,
          };
        }),
    ),
  ),
});

import { OrchestratorMcpFailure, type ProjectId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CouncilAskService from "../../../council/CouncilAskService.ts";
import * as CouncilBackforthService from "../../../council/CouncilBackforthService.ts";
import * as CouncilHandoffService from "../../../council/CouncilHandoffService.ts";
import * as CouncilLoopService from "../../../council/CouncilLoopService.ts";
import * as CouncilStore from "../../../council/CouncilStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertTargetWithinLimits, readCaller, unavailable } from "../../threadAccess.ts";
import { CouncilToolkit } from "./tools.ts";

const requireOrchestration = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential cannot use Council sessions.",
    });
  }
  return scope;
});

const mapCouncilError = (error: { readonly _tag: string; readonly message: string }) => {
  switch (error._tag) {
    case "CouncilSessionNotFoundError":
    case "CouncilParticipantNotFoundError":
    case "CouncilFindingNotFoundError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "CouncilInvalidTransitionError":
    case "CouncilConflictError":
    case "CouncilValidationError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    default:
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const resolveHostContext = Effect.fn("CouncilMcp.resolveHostContext")(function* (input: {
  readonly projectId?: ProjectId | undefined;
  readonly hostThreadId?: ThreadId | undefined;
}) {
  const caller = yield* readCaller();
  const hostThreadId = input.hostThreadId ?? caller.scope.thread?.threadId;
  if (hostThreadId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "target_required",
      message: "Pass `hostThreadId` when calling from outside a T3 thread.",
    });
  }
  const thread =
    caller.caller !== undefined && caller.caller.id === hostThreadId
      ? caller.caller
      : yield* caller.threads.getThreadShell(hostThreadId).pipe(Effect.mapError(unavailable));
  if (thread === null || thread.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `Thread '${hostThreadId}' was not found.`,
    });
  }
  if (thread.id !== caller.caller?.id) {
    yield* assertTargetWithinLimits(caller.limits, thread, caller.scope.client);
  }
  if (input.projectId !== undefined && input.projectId !== thread.projectId) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Thread '${hostThreadId}' belongs to project '${thread.projectId}', not '${input.projectId}'.`,
    });
  }
  return { projectId: thread.projectId, hostThreadId: thread.id };
});

const resolveProjectId = Effect.fn("CouncilMcp.resolveProjectId")(function* (
  requested: ProjectId | undefined,
) {
  const scope = yield* requireOrchestration;
  if (requested !== undefined) return requested;
  if (scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "target_required",
      message: "Pass `projectId` when calling from outside a T3 thread.",
    });
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const thread = yield* threads
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(unavailable));
  if (thread === null || thread.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return thread.projectId;
});

const handlers = {
  council_ask: McpToolAccess.startsThreads(
    (input) => ({
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode,
    }),
    (input, modes) =>
      Effect.gen(function* () {
        yield* requireOrchestration;
        const { projectId, hostThreadId } = yield* resolveHostContext(input);
        const askService = yield* CouncilAskService.CouncilAskService;
        const result = yield* askService
          .ask({
            projectId,
            hostThreadId,
            title: input.title,
            question: input.question,
            reviewerModelSelection: input.reviewerModel,
            ...(input.hostAnswer === undefined ? {} : { hostAnswer: input.hostAnswer }),
            runtimeMode: modes.runtimeMode,
            interactionMode: modes.interactionMode,
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          })
          .pipe(Effect.mapError(mapCouncilError));
        return {
          session: result.session,
          reviewer: result.reviewer,
          reply: result.reply,
        };
      }),
    { refused: "run Council sessions" },
  ),
  council_backforth: McpToolAccess.startsThreads(
    (input) => ({
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode,
    }),
    (input, modes) =>
      Effect.gen(function* () {
        yield* requireOrchestration;
        const { projectId, hostThreadId } = yield* resolveHostContext(input);
        const backforthService = yield* CouncilBackforthService.CouncilBackforthService;
        const result = yield* backforthService
          .run({
            projectId,
            hostThreadId,
            title: input.title,
            question: input.question,
            participants: input.participants.map((modelSelection) => ({ modelSelection })),
            ...(input.maxRounds === undefined ? {} : { maxRounds: input.maxRounds }),
            runtimeMode: modes.runtimeMode,
            interactionMode: modes.interactionMode,
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          })
          .pipe(Effect.mapError(mapCouncilError));
        return {
          session: result.session,
          participants: result.participants,
          roundsCompleted: result.roundsCompleted,
          messages: result.snapshot.messages,
        };
      }),
    { refused: "run Council sessions" },
  ),
  council_handoff: McpToolAccess.startsThreads(
    (input) => ({
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode,
    }),
    (input, modes) =>
      Effect.gen(function* () {
        yield* requireOrchestration;
        const { projectId, hostThreadId } = yield* resolveHostContext(input);
        const handoffService = yield* CouncilHandoffService.CouncilHandoffService;
        const result = yield* handoffService
          .run({
            projectId,
            hostThreadId,
            title: input.title,
            task: input.task,
            baseRef: input.baseRef,
            ...(input.branch === undefined ? {} : { branch: input.branch }),
            ...(input.startFromOrigin === undefined
              ? {}
              : { startFromOrigin: input.startFromOrigin }),
            builderModelSelection: input.builderModel,
            ...(input.hostModel === undefined ? {} : { hostModelSelection: input.hostModel }),
            runtimeMode: modes.runtimeMode,
            interactionMode: modes.interactionMode,
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          })
          .pipe(Effect.mapError(mapCouncilError));
        return {
          session: result.session,
          builder: result.builder,
          worktreePath: result.worktreePath,
          branch: result.branch,
          baseRef: result.baseRef,
          builderReply: result.builderReply,
          reviewSummary: result.reviewSummary,
          diffSummary: result.diffSummary,
        };
      }),
    { refused: "run Council sessions" },
  ),
  council_loop: McpToolAccess.startsThreads(
    (input) => ({
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode,
    }),
    (input, modes) =>
      Effect.gen(function* () {
        yield* requireOrchestration;
        const { projectId, hostThreadId } = yield* resolveHostContext(input);
        const loopService = yield* CouncilLoopService.CouncilLoopService;
        const result = yield* loopService
          .start({
            projectId,
            hostThreadId,
            title: input.title,
            task: input.task,
            plannerModelSelection: input.plannerModel,
            reviewerModelSelection: input.reviewerModel,
            runtimeMode: modes.runtimeMode,
            interactionMode: modes.interactionMode,
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          })
          .pipe(Effect.mapError(mapCouncilError));
        return {
          session: result.session,
          reviewer: result.reviewer,
          plan: result.plan,
          planSha256: result.planSha256,
          planReview: result.planReview,
        };
      }),
    { refused: "run Council sessions" },
  ),
  council_get_session: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireOrchestration;
      const store = yield* CouncilStore.CouncilStore;
      return yield* store
        .getSessionSnapshot(input.sessionId)
        .pipe(Effect.mapError(mapCouncilError));
    }),
  ),
  council_list_sessions: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireOrchestration;
      const projectId = yield* resolveProjectId(input.projectId);
      const store = yield* CouncilStore.CouncilStore;
      const sessions = yield* store
        .listSessions(projectId, {
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.mode === undefined && input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError(mapCouncilError));
      const filtered =
        input.mode === undefined
          ? sessions
          : sessions
              .filter((session) => session.mode === input.mode)
              .slice(0, input.limit ?? sessions.length);
      return { sessions: filtered };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof CouncilToolkit.tools>;

export const layer = McpToolAccess.toLayer(CouncilToolkit, handlers);

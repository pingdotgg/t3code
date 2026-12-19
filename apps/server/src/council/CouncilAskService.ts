import {
  CommandId,
  CouncilMessageId,
  CouncilParticipantId,
  CouncilSessionId,
  MessageId,
  ThreadId,
  type CouncilAskInput,
  type CouncilAskResult,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CouncilStore from "./CouncilStore.ts";

const DEFAULT_ASK_TIMEOUT_MS = 120_000;

export class CouncilAskError extends Schema.TaggedError<CouncilAskError>()("CouncilAskError", {
  sessionId: Schema.optional(Schema.String),
  reason: Schema.Literals([
    "session_terminal",
    "session_in_progress",
    "launch_failed",
    "missing_run",
    "wait_failed",
    "timed_out",
    "reviewer_failed",
    "reviewer_cancelled",
    "reply_read_failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.sessionId === undefined
      ? `Council ask failed (${this.reason}).`
      : `Council ask failed for session ${this.sessionId} (${this.reason}).`;
  }
}

export type CouncilServiceError = CouncilAskError | CouncilStore.CouncilStoreError;

export class CouncilAskService extends Context.Service<
  CouncilAskService,
  {
    readonly ask: (input: CouncilAskInput) => Effect.Effect<CouncilAskResult, CouncilServiceError>;
  }
>()("t3/council/CouncilAskService") {}

const make = Effect.gen(function* () {
  const store = yield* CouncilStore.CouncilStore;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  const markFailed = Effect.fnUntraced(function* (params: {
    readonly sessionId: CouncilSessionId;
    readonly reviewerParticipantId: CouncilParticipantId;
    readonly reviewerStatus: "failed" | "cancelled";
    readonly failureReason: string;
  }) {
    yield* store
      .updateParticipantStatus({
        participantId: params.reviewerParticipantId,
        sessionId: params.sessionId,
        status: params.reviewerStatus,
      })
      .pipe(Effect.ignore);
    yield* store
      .transitionSession({
        sessionId: params.sessionId,
        toStatus: "failed",
        failureReason: params.failureReason,
      })
      .pipe(Effect.ignore);
  });

  const ask = Effect.fn("CouncilAskService.ask")(function* (input: CouncilAskInput) {
    const generatedSessionId = yield* random.uuidV7();
    const sessionId = input.sessionId ?? CouncilSessionId.make(`csess-${generatedSessionId}`);
    const hostParticipantId =
      input.hostParticipantId ?? CouncilParticipantId.make(`${sessionId}:host`);

    const createdSession = yield* store.createSession({
      sessionId,
      projectId: input.projectId,
      hostThreadId: input.hostThreadId,
      mode: "ask",
      title: input.title,
      idempotencyKey: input.idempotencyKey ?? null,
      initialHost: {
        participantId: hostParticipantId,
        threadId: input.hostThreadId,
        status: "ready",
      },
    });
    const activeSessionId = createdSession.sessionId;

    if (createdSession.status === "completed") {
      const snapshot = yield* store.getSessionSnapshot(activeSessionId);
      const reviewer = snapshot.participants.find((participant) => participant.role === "reviewer");
      if (reviewer === undefined) {
        return yield* new CouncilAskError({
          sessionId: activeSessionId,
          reason: "reviewer_failed",
        });
      }
      const replyMessage = snapshot.messages.findLast(
        (message) => message.participantId === reviewer.participantId,
      );
      return {
        session: snapshot.session,
        reviewer,
        reply: replyMessage?.content ?? "",
        snapshot,
      };
    }
    if (createdSession.status === "failed" || createdSession.status === "cancelled") {
      return yield* new CouncilAskError({
        sessionId: activeSessionId,
        reason: "session_terminal",
      });
    }
    if (createdSession.status !== "created") {
      return yield* new CouncilAskError({
        sessionId: activeSessionId,
        reason: "session_in_progress",
      });
    }

    const reviewerParticipantId =
      input.reviewerParticipantId ?? CouncilParticipantId.make(`${activeSessionId}:reviewer`);
    const reviewerThreadId =
      input.reviewerThreadId ?? ThreadId.make(`council-ask-${yield* random.uuidV7()}`);
    const messageId = MessageId.make(`council-ask-msg-${activeSessionId}`);
    const commandId = input.commandId ?? CommandId.make(`council-ask:${activeSessionId}`);

    const participants = yield* store.listParticipants(activeSessionId);
    const hostParticipant = participants.find((participant) => participant.role === "host");
    const effectiveHostId = hostParticipant?.participantId ?? hostParticipantId;
    const existingReviewer = participants.find((participant) => participant.role === "reviewer");

    const reviewer =
      existingReviewer ??
      (yield* store.addParticipant({
        participantId: reviewerParticipantId,
        sessionId: activeSessionId,
        role: "reviewer",
        providerInstanceId: input.reviewerModelSelection.instanceId,
        modelId: input.reviewerModelSelection.model,
        threadId: reviewerThreadId,
        status: "ready",
      }));
    const activeReviewerThreadId = reviewer.threadId ?? reviewerThreadId;

    const runningSession = yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "running",
      expectedRevision: createdSession.revision,
    });
    yield* store.updateParticipantStatus({
      participantId: reviewer.participantId,
      sessionId: activeSessionId,
      status: "running",
    });

    const failSession = (
      reason: CouncilAskError["reason"],
      failureReason: string,
      reviewerStatus: "failed" | "cancelled" = "failed",
      cause?: unknown,
    ) =>
      markFailed({
        sessionId: activeSessionId,
        reviewerParticipantId: reviewer.participantId,
        reviewerStatus,
        failureReason,
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new CouncilAskError({
              sessionId: activeSessionId,
              reason,
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:ask:prompt`),
      sessionId: activeSessionId,
      participantId: effectiveHostId,
      round: 0,
      content: input.question,
    });
    if (input.hostAnswer !== undefined && input.hostAnswer !== null) {
      yield* store.appendMessage({
        messageId: CouncilMessageId.make(`${activeSessionId}:ask:host-answer`),
        sessionId: activeSessionId,
        participantId: effectiveHostId,
        round: 0,
        content: input.hostAnswer,
        metadata: { kind: "host_answer" },
      });
    }

    // Passing interactionMode does not enforce read-only access at the provider boundary yet.
    const launched = yield* threadLaunch
      .launch({
        commandId,
        threadId: activeReviewerThreadId,
        reuseExistingThread: true,
        projectId: input.projectId,
        title: input.title,
        titleRenamed: true,
        modelSelection: input.reviewerModelSelection,
        runtimeMode: input.runtimeMode ?? "approval-required",
        interactionMode: input.interactionMode ?? "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId, text: input.question, attachments: [] },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.catch((cause) =>
          failSession("launch_failed", "reviewer launch failed", "failed", cause),
        ),
      );

    const run = launched.projection.runs.find((candidate) => candidate.userMessageId === messageId);
    if (run === undefined) {
      return yield* failSession("missing_run", "reviewer thread started without a run");
    }

    const waited = yield* threads
      .waitForThread({
        projectId: input.projectId,
        threadId: launched.threadId,
        runId: run.id,
        timeoutMs: input.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS,
      })
      .pipe(
        Effect.catch((cause) =>
          failSession("wait_failed", "failed waiting for reviewer run", "failed", cause),
        ),
      );

    if (waited.timedOut || waited.run === null) {
      return yield* failSession("timed_out", "reviewer run timed out");
    }

    if (waited.run.status !== "completed") {
      const errorRecords = yield* threads
        .getThreadRecords(launched.threadId, ["turnItems"], {
          turnItemRunId: waited.run.id,
          turnItemTypes: ["error"],
        })
        .pipe(Effect.option);
      const errorMessage = Option.getOrUndefined(errorRecords)?.turnItems.findLast(
        (item) => item.type === "error",
      )?.failure.message;
      const cancelled = waited.run.status === "cancelled" || waited.run.status === "interrupted";
      return yield* failSession(
        cancelled ? "reviewer_cancelled" : "reviewer_failed",
        errorMessage
          ? `${waited.run.status}: ${errorMessage}`
          : `reviewer run ${waited.run.status}`,
        cancelled ? "cancelled" : "failed",
      );
    }

    const records = yield* threads
      .getThreadRecords(launched.threadId, ["messages", "turnItems", "providerTurns"], {
        messageRoles: ["assistant"],
        messageRunIds: [waited.run.id],
        turnItemRunId: waited.run.id,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        providerTurnAttemptIds:
          waited.run.activeAttemptId === null ? [] : [waited.run.activeAttemptId],
      })
      .pipe(
        Effect.catch((cause) =>
          failSession("reply_read_failed", "failed reading reviewer reply", "failed", cause),
        ),
      );
    const reply = subagentResultForRun(records, waited.run).text;

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:ask:reply`),
      sessionId: activeSessionId,
      participantId: reviewer.participantId,
      round: 1,
      content: reply,
      metadata: {
        threadId: launched.threadId,
        runId: waited.run.id,
      },
    });
    yield* store.updateParticipantStatus({
      participantId: reviewer.participantId,
      sessionId: activeSessionId,
      status: "completed",
    });
    yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "completed",
      expectedRevision: runningSession.revision,
    });

    const snapshot = yield* store.getSessionSnapshot(activeSessionId);
    const completedReviewer =
      snapshot.participants.find(
        (participant) => participant.participantId === reviewer.participantId,
      ) ?? reviewer;
    return {
      session: snapshot.session,
      reviewer: completedReviewer,
      reply,
      snapshot,
    };
  });

  return CouncilAskService.of({ ask });
});

export const layer = Layer.effect(CouncilAskService, make);

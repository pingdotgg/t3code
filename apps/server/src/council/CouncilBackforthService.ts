import {
  CommandId,
  CouncilMessageId,
  CouncilParticipantId,
  CouncilSessionId,
  MessageId,
  ThreadId,
  type CouncilBackforthInput,
  type CouncilBackforthResult,
  type CouncilParticipant,
  type ModelSelection,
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

const DEFAULT_MAX_ROUNDS = 2;
const DEFAULT_ROUND_TIMEOUT_MS = 120_000;

export class CouncilBackforthError extends Schema.TaggedError<CouncilBackforthError>()(
  "CouncilBackforthError",
  {
    sessionId: Schema.optional(Schema.String),
    round: Schema.optional(Schema.Number),
    reason: Schema.Literals([
      "too_few_participants",
      "invalid_max_rounds",
      "session_terminal",
      "session_in_progress",
      "launch_failed",
      "send_failed",
      "missing_run",
      "wait_failed",
      "timed_out",
      "participant_failed",
      "participant_cancelled",
      "reply_read_failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const scope =
      this.sessionId === undefined
        ? ""
        : this.round === undefined
          ? ` for session ${this.sessionId}`
          : ` for session ${this.sessionId} round ${this.round}`;
    return `Council back-and-forth failed${scope} (${this.reason}).`;
  }
}

export type CouncilBackforthServiceError = CouncilBackforthError | CouncilStore.CouncilStoreError;

export class CouncilBackforthService extends Context.Service<
  CouncilBackforthService,
  {
    readonly run: (
      input: CouncilBackforthInput,
    ) => Effect.Effect<CouncilBackforthResult, CouncilBackforthServiceError>;
  }
>()("t3/council/CouncilBackforthService") {}

interface ActiveParticipant {
  readonly index: number;
  readonly record: CouncilParticipant;
  readonly modelSelection: ModelSelection;
  readonly threadId: ThreadId;
}

function buildRoundPrompt(params: {
  readonly question: string;
  readonly round: number;
  readonly selfLabel: string;
  readonly peerReplies: ReadonlyArray<{ readonly label: string; readonly content: string }>;
}): string {
  if (params.peerReplies.length === 0) return params.question;
  const peers = params.peerReplies.map((peer) => `### ${peer.label}\n${peer.content}`).join("\n\n");
  return [
    `Original question:\n${params.question}`,
    `Round ${params.round}: you are ${params.selfLabel}. Review the latest responses from the other participants below, challenge disagreements or unsupported claims, and give your refined response.`,
    peers,
  ].join("\n\n");
}

const make = Effect.gen(function* () {
  const store = yield* CouncilStore.CouncilStore;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  const markSessionFailed = Effect.fnUntraced(function* (params: {
    readonly sessionId: CouncilSessionId;
    readonly participants: ReadonlyArray<ActiveParticipant>;
    readonly activeParticipantId: CouncilParticipantId;
    readonly activeStatus: "failed" | "cancelled";
    readonly failureReason: string;
  }) {
    for (const participant of params.participants) {
      const status =
        participant.record.participantId === params.activeParticipantId
          ? params.activeStatus
          : "cancelled";
      if (participant.record.participantId === params.activeParticipantId) {
        yield* store
          .updateParticipantStatus({
            participantId: participant.record.participantId,
            sessionId: params.sessionId,
            status,
          })
          .pipe(Effect.ignore);
      } else {
        const current = yield* store
          .getParticipant(participant.record.participantId)
          .pipe(Effect.option);
        if (
          Option.isSome(current) &&
          current.value.status !== "completed" &&
          current.value.status !== "failed" &&
          current.value.status !== "cancelled"
        ) {
          yield* store
            .updateParticipantStatus({
              participantId: participant.record.participantId,
              sessionId: params.sessionId,
              status: "cancelled",
            })
            .pipe(Effect.ignore);
        }
      }
    }
    yield* store
      .transitionSession({
        sessionId: params.sessionId,
        toStatus: "failed",
        failureReason: params.failureReason,
      })
      .pipe(Effect.ignore);
  });

  const run = Effect.fn("CouncilBackforthService.run")(function* (input: CouncilBackforthInput) {
    if (input.participants.length < 2) {
      return yield* new CouncilBackforthError({ reason: "too_few_participants" });
    }
    const maxRounds = input.maxRounds ?? DEFAULT_MAX_ROUNDS;
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10) {
      return yield* new CouncilBackforthError({ reason: "invalid_max_rounds" });
    }

    const generatedSessionId = yield* random.uuidV7();
    const sessionId = input.sessionId ?? CouncilSessionId.make(`csess-${generatedSessionId}`);
    const first = input.participants[0]!;
    const hostParticipantId =
      first.participantId ?? CouncilParticipantId.make(`${sessionId}:p0-host`);
    const hostThreadForParticipant = first.threadId ?? ThreadId.make(`council-bf-${sessionId}-p0`);

    const createdSession = yield* store.createSession({
      sessionId,
      projectId: input.projectId,
      hostThreadId: input.hostThreadId,
      mode: "backforth",
      title: input.title,
      idempotencyKey: input.idempotencyKey ?? null,
      initialHost: {
        participantId: hostParticipantId,
        providerInstanceId: first.modelSelection.instanceId,
        modelId: first.modelSelection.model,
        threadId: hostThreadForParticipant,
        status: "ready",
      },
    });
    const activeSessionId = createdSession.sessionId;

    if (createdSession.status === "completed") {
      const snapshot = yield* store.getSessionSnapshot(activeSessionId);
      const roundsCompleted = snapshot.messages.reduce(
        (max, message) => Math.max(max, message.round),
        0,
      );
      return {
        session: snapshot.session,
        participants: snapshot.participants,
        roundsCompleted,
        snapshot,
      };
    }
    if (createdSession.status === "failed" || createdSession.status === "cancelled") {
      return yield* new CouncilBackforthError({
        sessionId: activeSessionId,
        reason: "session_terminal",
      });
    }
    if (createdSession.status !== "created") {
      return yield* new CouncilBackforthError({
        sessionId: activeSessionId,
        reason: "session_in_progress",
      });
    }

    const existingParticipants = yield* store.listParticipants(activeSessionId);
    const activeParticipants: Array<ActiveParticipant> = [];
    for (const [index, spec] of input.participants.entries()) {
      const role = index === 0 ? "host" : "reviewer";
      const participantId =
        spec.participantId ?? CouncilParticipantId.make(`${activeSessionId}:p${index}-${role}`);
      const existing =
        index === 0
          ? existingParticipants.find((candidate) => candidate.role === "host")
          : existingParticipants.find((candidate) => candidate.participantId === participantId);
      const threadId =
        existing?.threadId ??
        spec.threadId ??
        ThreadId.make(`council-bf-${activeSessionId}-p${index}`);
      const record =
        existing ??
        (yield* store.addParticipant({
          participantId,
          sessionId: activeSessionId,
          role,
          providerInstanceId: spec.modelSelection.instanceId,
          modelId: spec.modelSelection.model,
          threadId,
          status: "ready",
        }));
      activeParticipants.push({
        index,
        record,
        modelSelection: spec.modelSelection,
        threadId: record.threadId ?? threadId,
      });
    }

    const runningSession = yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "running",
      expectedRevision: createdSession.revision,
    });

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:bf:prompt`),
      sessionId: activeSessionId,
      participantId: activeParticipants[0]!.record.participantId,
      round: 0,
      content: input.question,
    });

    const latestReply = new Map<string, string>();
    const launchedThreads = new Set<string>();
    const timeoutMs = input.timeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS;

    const failRound = (
      active: ActiveParticipant,
      round: number,
      reason: CouncilBackforthError["reason"],
      failureReason: string,
      activeStatus: "failed" | "cancelled" = "failed",
      cause?: unknown,
    ) =>
      markSessionFailed({
        sessionId: activeSessionId,
        participants: activeParticipants,
        activeParticipantId: active.record.participantId,
        activeStatus,
        failureReason,
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new CouncilBackforthError({
              sessionId: activeSessionId,
              round,
              reason,
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );

    for (let round = 1; round <= maxRounds; round += 1) {
      for (const participant of activeParticipants) {
        yield* store.updateParticipantStatus({
          participantId: participant.record.participantId,
          sessionId: activeSessionId,
          status: "running",
        });

        const peerReplies = activeParticipants
          .filter(
            (other) =>
              other.record.participantId !== participant.record.participantId &&
              latestReply.has(other.record.participantId),
          )
          .map((other) => ({
            label: `${other.record.role} #${other.index + 1} (${other.modelSelection.model})`,
            content: latestReply.get(other.record.participantId)!,
          }));
        const prompt = buildRoundPrompt({
          question: input.question,
          round,
          selfLabel: `${participant.record.role} #${participant.index + 1} (${participant.modelSelection.model})`,
          peerReplies,
        });
        const messageId = MessageId.make(
          `council-bf-msg-${activeSessionId}-r${round}-p${participant.index}`,
        );
        const commandId = CommandId.make(
          `council-bf:${activeSessionId}:r${round}:p${participant.index}`,
        );

        let targetThreadId = participant.threadId;
        let runId;

        // Passing interactionMode does not enforce read-only access at the provider boundary yet.
        if (!launchedThreads.has(participant.record.participantId)) {
          const launched = yield* threadLaunch
            .launch({
              commandId,
              threadId: participant.threadId,
              reuseExistingThread: true,
              projectId: input.projectId,
              title: `${input.title} (${participant.record.role} ${participant.index + 1})`,
              titleRenamed: true,
              modelSelection: participant.modelSelection,
              runtimeMode: input.runtimeMode ?? "approval-required",
              interactionMode: input.interactionMode ?? "default",
              workspaceStrategy: { type: "root" },
              initialMessage: { messageId, text: prompt, attachments: [] },
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(
              Effect.catch((cause) =>
                failRound(
                  participant,
                  round,
                  "launch_failed",
                  "participant launch failed",
                  "failed",
                  cause,
                ),
              ),
            );
          launchedThreads.add(participant.record.participantId);
          targetThreadId = launched.threadId;
          runId = launched.projection.runs.find(
            (candidate) => candidate.userMessageId === messageId,
          )?.id;
        } else {
          const sent = yield* threads
            .sendToThread({
              projectId: input.projectId,
              commandId,
              threadId: targetThreadId,
              messageId,
              text: prompt,
              attachments: [],
              modelSelection: participant.modelSelection,
              mode: "queue",
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(
              Effect.catch((cause) =>
                failRound(
                  participant,
                  round,
                  "send_failed",
                  "participant follow-up send failed",
                  "failed",
                  cause,
                ),
              ),
            );
          runId = sent.run.id;
        }

        if (runId === undefined) {
          return yield* failRound(
            participant,
            round,
            "missing_run",
            "participant turn started without a run",
          );
        }

        const waited = yield* threads
          .waitForThread({
            projectId: input.projectId,
            threadId: targetThreadId,
            runId,
            timeoutMs,
          })
          .pipe(
            Effect.catch((cause) =>
              failRound(
                participant,
                round,
                "wait_failed",
                "failed waiting for participant turn",
                "failed",
                cause,
              ),
            ),
          );

        if (waited.timedOut || waited.run === null) {
          return yield* failRound(
            participant,
            round,
            "timed_out",
            `participant timed out in round ${round}`,
          );
        }

        if (waited.run.status !== "completed") {
          const errorRecords = yield* threads
            .getThreadRecords(targetThreadId, ["turnItems"], {
              turnItemRunId: waited.run.id,
              turnItemTypes: ["error"],
            })
            .pipe(Effect.option);
          const errorMessage = Option.getOrUndefined(errorRecords)?.turnItems.findLast(
            (item) => item.type === "error",
          )?.failure.message;
          const cancelled =
            waited.run.status === "cancelled" || waited.run.status === "interrupted";
          return yield* failRound(
            participant,
            round,
            cancelled ? "participant_cancelled" : "participant_failed",
            errorMessage
              ? `${waited.run.status}: ${errorMessage}`
              : `participant run ${waited.run.status} in round ${round}`,
            cancelled ? "cancelled" : "failed",
          );
        }

        const records = yield* threads
          .getThreadRecords(targetThreadId, ["messages", "turnItems", "providerTurns"], {
            messageRoles: ["assistant"],
            messageRunIds: [waited.run.id],
            turnItemRunId: waited.run.id,
            turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            providerTurnAttemptIds:
              waited.run.activeAttemptId === null ? [] : [waited.run.activeAttemptId],
          })
          .pipe(
            Effect.catch((cause) =>
              failRound(
                participant,
                round,
                "reply_read_failed",
                "failed reading participant reply",
                "failed",
                cause,
              ),
            ),
          );
        const reply = subagentResultForRun(records, waited.run).text;
        latestReply.set(participant.record.participantId, reply);

        yield* store.appendMessage({
          messageId: CouncilMessageId.make(`${activeSessionId}:bf:r${round}:p${participant.index}`),
          sessionId: activeSessionId,
          participantId: participant.record.participantId,
          round,
          content: reply,
          metadata: {
            threadId: targetThreadId,
            runId: waited.run.id,
          },
        });
        yield* store.updateParticipantStatus({
          participantId: participant.record.participantId,
          sessionId: activeSessionId,
          status: round === maxRounds ? "completed" : "ready",
        });
      }
    }

    yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "completed",
      expectedRevision: runningSession.revision,
    });

    const snapshot = yield* store.getSessionSnapshot(activeSessionId);
    return {
      session: snapshot.session,
      participants: snapshot.participants,
      roundsCompleted: maxRounds,
      snapshot,
    };
  });

  return CouncilBackforthService.of({ run });
});

export const layer = Layer.effect(CouncilBackforthService, make);

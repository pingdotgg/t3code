import {
  CommandId,
  CouncilHandoffDiffSummary,
  CouncilMessageId,
  CouncilParticipantId,
  CouncilSessionId,
  MessageId,
  ThreadId,
  type CouncilLoopApprovePlanInput,
  type CouncilLoopApprovePlanResult,
  type CouncilLoopResolveInput,
  type CouncilLoopResolveResult,
  type CouncilLoopStartInput,
  type CouncilLoopStartResult,
  type CouncilMessageMetadata,
  type CouncilSessionSnapshot,
  type ModelSelection,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CouncilStore from "./CouncilStore.ts";
import { collectWorktreeDiffSummary } from "./worktreeDiff.ts";

const DEFAULT_TURN_TIMEOUT_MS = 120_000;
const DEFAULT_BUILD_TIMEOUT_MS = 300_000;

const decodeDiffSummary = Schema.decodeUnknownOption(CouncilHandoffDiffSummary);

export class CouncilLoopError extends Schema.TaggedError<CouncilLoopError>()("CouncilLoopError", {
  sessionId: Schema.optional(Schema.String),
  reason: Schema.Literals([
    "invalid_mode",
    "session_terminal",
    "session_in_progress",
    "not_waiting_approval",
    "wrong_approval_gate",
    "missing_plan",
    "missing_inspection",
    "plan_hash_mismatch",
    "inspection_hash_mismatch",
    "invalid_worktree_base",
    "launch_failed",
    "missing_run",
    "wait_failed",
    "timed_out",
    "turn_failed",
    "turn_cancelled",
    "reply_read_failed",
    "digest_failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.sessionId === undefined
      ? `Council loop failed (${this.reason}).`
      : `Council loop failed for session ${this.sessionId} (${this.reason}).`;
  }
}

export type CouncilLoopServiceError = CouncilLoopError | CouncilStore.CouncilStoreError;

export class CouncilLoopService extends Context.Service<
  CouncilLoopService,
  {
    readonly start: (
      input: CouncilLoopStartInput,
    ) => Effect.Effect<CouncilLoopStartResult, CouncilLoopServiceError>;
    readonly approvePlan: (
      input: CouncilLoopApprovePlanInput,
    ) => Effect.Effect<CouncilLoopApprovePlanResult, CouncilLoopServiceError>;
    readonly resolve: (
      input: CouncilLoopResolveInput,
    ) => Effect.Effect<CouncilLoopResolveResult, CouncilLoopServiceError>;
  }
>()("t3/council/CouncilLoopService") {}

function readStringMetadata(
  metadata: CouncilMessageMetadata | null | undefined,
  key: string,
): string | null | undefined {
  if (metadata === null || metadata === undefined || !Object.hasOwn(metadata, key)) {
    return undefined;
  }
  const value = metadata[key];
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function normalizeSha256(value: string): string {
  return value.trim().toLowerCase();
}

function serializeInspectionFingerprint(params: {
  readonly planSha256: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly baseRef: string;
  readonly diffSummary: CouncilHandoffDiffSummary | null;
  readonly builderReply: string;
  readonly inspectionReply: string;
}): string {
  const diff =
    params.diffSummary === null
      ? null
      : {
          baseRef: params.diffSummary.baseRef,
          changedFileCount: params.diffSummary.changedFileCount,
          diffPreview: params.diffSummary.diffPreview,
          diffStat: params.diffSummary.diffStat,
          statusShort: params.diffSummary.statusShort,
          truncated: params.diffSummary.truncated,
        };
  return JSON.stringify({
    baseRef: params.baseRef,
    branch: params.branch,
    builderReply: params.builderReply,
    diffSummary: diff,
    inspectionReply: params.inspectionReply,
    planSha256: params.planSha256,
    worktreePath: params.worktreePath,
  });
}

function buildPlanPrompt(task: string): string {
  return [
    "You are the Council loop planner. Draft a concrete, minimal implementation plan for the task below.",
    "Include target files, key invariants or edge cases, verification steps, and anything explicitly out of scope.",
    task,
  ].join("\n\n");
}

function buildPlanReviewPrompt(params: {
  readonly task: string;
  readonly plan: string;
  readonly planSha256: string;
}): string {
  return [
    `You are the independent Council plan reviewer. Review the plan below (SHA-256: ${params.planSha256}).`,
    "Identify concrete risks, missing edge cases, unstated assumptions, or verification gaps before human approval.",
    `Original task:\n${params.task}`,
    `Proposed plan:\n${params.plan}`,
  ].join("\n\n");
}

function buildLoopBuilderPrompt(params: {
  readonly task: string;
  readonly plan: string;
  readonly planSha256: string;
  readonly baseRef: string;
  readonly branch?: string | undefined;
}): string {
  const branchNote = params.branch === undefined ? "" : ` on branch "${params.branch}"`;
  return [
    `You are the Council loop builder working in an isolated worktree branched from "${params.baseRef}"${branchNote}.`,
    `Execute ONLY the approved plan below (SHA-256: ${params.planSha256}). Verify your changes and summarize what changed and what you verified.`,
    `Original task:\n${params.task}`,
    `Approved plan:\n${params.plan}`,
  ].join("\n\n");
}

function buildInspectionPrompt(params: {
  readonly task: string;
  readonly plan: string;
  readonly planSha256: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly baseRef: string;
  readonly diffSummary: CouncilHandoffDiffSummary | null;
  readonly builderReply: string;
}): string {
  const diffSection =
    params.diffSummary === null
      ? "Diff summary unavailable."
      : [
          `Diff base: ${params.diffSummary.baseRef}`,
          `Status:\n${params.diffSummary.statusShort || "(clean)"}`,
          `Diff stat:\n${params.diffSummary.diffStat || "(none)"}`,
          `Diff preview:\n${params.diffSummary.diffPreview || "(none)"}`,
        ].join("\n\n");
  return [
    `You are the independent Council inspector. Verify the builder's work against the approved plan (SHA-256: ${params.planSha256}).`,
    `Original task:\n${params.task}`,
    `Approved plan:\n${params.plan}`,
    `Worktree: ${params.worktreePath ?? "none reported"}\nBranch: ${params.branch ?? "unknown"}\nBase ref: ${params.baseRef}`,
    `Builder summary:\n${params.builderReply}`,
    diffSection,
    "Report any deviations from the approved plan, defects, missing checks, and your recommendation for final human approval.",
  ].join("\n\n");
}

function startResultFromSnapshot(
  snapshot: CouncilSessionSnapshot,
): Option.Option<CouncilLoopStartResult> {
  const reviewer = snapshot.participants.find((participant) => participant.role === "reviewer");
  const planMessage = snapshot.messages.findLast(
    (message) => message.metadata?.kind === "loop_plan",
  );
  const reviewMessage = snapshot.messages.findLast(
    (message) => message.metadata?.kind === "loop_plan_review",
  );
  const planSha256 = readStringMetadata(planMessage?.metadata, "planSha256");
  if (
    reviewer === undefined ||
    planMessage === undefined ||
    typeof planSha256 !== "string" ||
    planSha256.length === 0
  ) {
    return Option.none();
  }
  return Option.some({
    session: snapshot.session,
    reviewer,
    plan: planMessage.content,
    planSha256,
    planReview: reviewMessage?.content ?? "",
    snapshot,
  });
}

function approvePlanResultFromSnapshot(
  snapshot: CouncilSessionSnapshot,
): Option.Option<Extract<CouncilLoopApprovePlanResult, { readonly decision: "approve" }>> {
  const builder = snapshot.participants.find((participant) => participant.role === "builder");
  const inspector = snapshot.participants.find((participant) => participant.role === "inspector");
  const buildMessage = snapshot.messages.findLast(
    (message) => message.metadata?.kind === "loop_build_result",
  );
  const inspectionMessage = snapshot.messages.findLast(
    (message) => message.metadata?.kind === "loop_inspection",
  );
  const planSha256 = readStringMetadata(inspectionMessage?.metadata, "planSha256");
  const inspectionSha256 = readStringMetadata(inspectionMessage?.metadata, "inspectionSha256");
  const baseRef = readStringMetadata(inspectionMessage?.metadata, "baseRef");
  if (
    builder === undefined ||
    inspector === undefined ||
    buildMessage === undefined ||
    inspectionMessage === undefined ||
    typeof planSha256 !== "string" ||
    typeof inspectionSha256 !== "string" ||
    typeof baseRef !== "string"
  ) {
    return Option.none();
  }
  const rawDiff = inspectionMessage.metadata?.diffSummary;
  const diffSummary =
    rawDiff === null || rawDiff === undefined ? null : Option.getOrNull(decodeDiffSummary(rawDiff));
  return Option.some({
    session: snapshot.session,
    decision: "approve",
    planSha256,
    builder,
    inspector,
    worktreePath: readStringMetadata(inspectionMessage.metadata, "worktreePath") ?? null,
    branch: readStringMetadata(inspectionMessage.metadata, "branch") ?? null,
    baseRef,
    builderReply: buildMessage.content,
    inspectionReply: inspectionMessage.content,
    inspectionSha256,
    diffSummary,
    snapshot,
  });
}

const make = Effect.gen(function* () {
  const store = yield* CouncilStore.CouncilStore;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;

  const sha256Hex = Effect.fnUntraced(function* (sessionId: string, content: string) {
    const bytes = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(content))
      .pipe(
        Effect.mapError(
          (cause) => new CouncilLoopError({ sessionId, reason: "digest_failed", cause }),
        ),
      );
    return Hex.encode(bytes).toLowerCase();
  });

  const markFailed = Effect.fnUntraced(function* (params: {
    readonly sessionId: CouncilSessionId;
    readonly participantId?: CouncilParticipantId;
    readonly participantStatus?: "failed" | "cancelled";
    readonly failureReason: string;
  }) {
    if (params.participantId !== undefined && params.participantStatus !== undefined) {
      yield* store
        .updateParticipantStatus({
          participantId: params.participantId,
          sessionId: params.sessionId,
          status: params.participantStatus,
        })
        .pipe(Effect.ignore);
    }
    yield* store
      .transitionSession({
        sessionId: params.sessionId,
        toStatus: "failed",
        failureReason: params.failureReason,
      })
      .pipe(Effect.ignore);
  });

  const executeTurn = Effect.fnUntraced(function* (params: {
    readonly sessionId: CouncilSessionId;
    readonly projectId: ProjectId;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly title: string;
    readonly prompt: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
    readonly timeoutMs: number;
    readonly label: string;
    readonly participantId?: CouncilParticipantId;
  }) {
    const fail = (
      reason: CouncilLoopError["reason"],
      failureReason: string,
      participantStatus: "failed" | "cancelled" = "failed",
      cause?: unknown,
    ) =>
      markFailed({
        sessionId: params.sessionId,
        ...(params.participantId === undefined ? {} : { participantId: params.participantId }),
        ...(params.participantId === undefined ? {} : { participantStatus }),
        failureReason,
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new CouncilLoopError({
              sessionId: params.sessionId,
              reason,
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );

    // Passing interactionMode does not enforce read-only access at the provider boundary yet.
    const launched = yield* threadLaunch
      .launch({
        commandId: params.commandId,
        threadId: params.threadId,
        projectId: params.projectId,
        title: params.title,
        titleRenamed: true,
        modelSelection: params.modelSelection,
        runtimeMode: params.runtimeMode,
        interactionMode: params.interactionMode,
        workspaceStrategy: params.workspaceStrategy,
        initialMessage: { messageId: params.messageId, text: params.prompt, attachments: [] },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.catch((cause) =>
          fail("launch_failed", `${params.label} launch failed`, "failed", cause),
        ),
      );

    const run = launched.projection.runs.find(
      (candidate) => candidate.userMessageId === params.messageId,
    );
    if (run === undefined) {
      return yield* fail("missing_run", `${params.label} thread started without a run`);
    }

    const waited = yield* threads
      .waitForThread({
        projectId: params.projectId,
        threadId: launched.threadId,
        runId: run.id,
        timeoutMs: params.timeoutMs,
      })
      .pipe(
        Effect.catch((cause) =>
          fail("wait_failed", `failed waiting for ${params.label} run`, "failed", cause),
        ),
      );
    if (waited.timedOut || waited.run === null) {
      return yield* fail("timed_out", `${params.label} run timed out`);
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
      return yield* fail(
        cancelled ? "turn_cancelled" : "turn_failed",
        errorMessage
          ? `${params.label} ${waited.run.status}: ${errorMessage}`
          : `${params.label} run ${waited.run.status}`,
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
          fail("reply_read_failed", `failed reading ${params.label} reply`, "failed", cause),
        ),
      );

    return {
      threadId: launched.threadId,
      runId: waited.run.id,
      reply: subagentResultForRun(records, waited.run).text,
      worktreePath: records.thread.worktreePath ?? null,
      branch: records.thread.branch ?? null,
    };
  });

  const start = Effect.fn("CouncilLoopService.start")(function* (input: CouncilLoopStartInput) {
    const generatedSessionId = yield* random.uuidV7();
    const sessionId = input.sessionId ?? CouncilSessionId.make(`csess-${generatedSessionId}`);
    const hostParticipantId =
      input.hostParticipantId ?? CouncilParticipantId.make(`${sessionId}:host`);
    const initialPlannerThreadId =
      input.plannerThreadId ?? ThreadId.make(`council-loop-${sessionId}-planner`);

    const createdSession = yield* store.createSession({
      sessionId,
      projectId: input.projectId,
      hostThreadId: input.hostThreadId,
      mode: "loop",
      title: input.title,
      idempotencyKey: input.idempotencyKey ?? null,
      initialHost: {
        participantId: hostParticipantId,
        providerInstanceId: input.plannerModelSelection.instanceId,
        modelId: input.plannerModelSelection.model,
        threadId: initialPlannerThreadId,
        status: "ready",
      },
    });
    const activeSessionId = createdSession.sessionId;

    if (createdSession.status === "waiting_approval" || createdSession.status === "completed") {
      const snapshot = yield* store.getSessionSnapshot(activeSessionId);
      const replayed = startResultFromSnapshot(snapshot);
      if (Option.isNone(replayed)) {
        return yield* new CouncilLoopError({
          sessionId: activeSessionId,
          reason: "missing_plan",
        });
      }
      return replayed.value;
    }
    if (createdSession.status === "failed" || createdSession.status === "cancelled") {
      return yield* new CouncilLoopError({
        sessionId: activeSessionId,
        reason: "session_terminal",
      });
    }
    if (createdSession.status !== "created") {
      return yield* new CouncilLoopError({
        sessionId: activeSessionId,
        reason: "session_in_progress",
      });
    }

    const participants = yield* store.listParticipants(activeSessionId);
    const hostParticipant = participants.find((participant) => participant.role === "host");
    const effectiveHostId = hostParticipant?.participantId ?? hostParticipantId;
    const existingReviewer = participants.find((participant) => participant.role === "reviewer");
    const reviewerParticipantId =
      input.reviewerParticipantId ?? CouncilParticipantId.make(`${activeSessionId}:reviewer`);
    const reviewerThreadId =
      existingReviewer?.threadId ??
      input.reviewerThreadId ??
      ThreadId.make(`council-loop-${activeSessionId}-reviewer`);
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

    const runningSession = yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "running",
      expectedRevision: createdSession.revision,
    });
    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:loop:task`),
      sessionId: activeSessionId,
      participantId: effectiveHostId,
      round: 0,
      content: input.task,
      metadata: { kind: "loop_task" },
    });

    const plannerThreadId =
      hostParticipant?.threadId !== undefined &&
      hostParticipant.threadId !== null &&
      hostParticipant.threadId !== input.hostThreadId
        ? hostParticipant.threadId
        : (input.plannerThreadId ?? ThreadId.make(`council-loop-${activeSessionId}-planner`));
    const timeoutMs = input.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    yield* store.updateParticipantStatus({
      participantId: effectiveHostId,
      sessionId: activeSessionId,
      status: "running",
    });
    const plannerResult = yield* executeTurn({
      sessionId: activeSessionId,
      projectId: input.projectId,
      commandId: CommandId.make(`council-loop:${activeSessionId}:plan`),
      threadId: plannerThreadId,
      messageId: MessageId.make(`council-loop-msg-${activeSessionId}-plan`),
      title: `${input.title} (plan)`,
      prompt: buildPlanPrompt(input.task),
      modelSelection: input.plannerModelSelection,
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode ?? "default",
      workspaceStrategy: { type: "root" },
      timeoutMs,
      label: "planner",
      participantId: effectiveHostId,
    });

    const planSha256 = yield* sha256Hex(activeSessionId, plannerResult.reply);
    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:loop:plan`),
      sessionId: activeSessionId,
      participantId: effectiveHostId,
      round: 1,
      content: plannerResult.reply,
      metadata: {
        kind: "loop_plan",
        planSha256,
        threadId: plannerResult.threadId,
        runId: plannerResult.runId,
      },
    });
    yield* store.updateParticipantStatus({
      participantId: effectiveHostId,
      sessionId: activeSessionId,
      status: "completed",
    });

    yield* store.updateParticipantStatus({
      participantId: reviewer.participantId,
      sessionId: activeSessionId,
      status: "running",
    });
    const reviewResult = yield* executeTurn({
      sessionId: activeSessionId,
      projectId: input.projectId,
      commandId: CommandId.make(`council-loop:${activeSessionId}:plan-review`),
      threadId: reviewer.threadId ?? reviewerThreadId,
      messageId: MessageId.make(`council-loop-msg-${activeSessionId}-plan-review`),
      title: `${input.title} (plan review)`,
      prompt: buildPlanReviewPrompt({
        task: input.task,
        plan: plannerResult.reply,
        planSha256,
      }),
      modelSelection: input.reviewerModelSelection,
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode ?? "default",
      workspaceStrategy: { type: "root" },
      timeoutMs,
      label: "plan reviewer",
      participantId: reviewer.participantId,
    });

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:loop:plan-review`),
      sessionId: activeSessionId,
      participantId: reviewer.participantId,
      round: 2,
      content: reviewResult.reply,
      metadata: {
        kind: "loop_plan_review",
        planSha256,
        threadId: reviewResult.threadId,
        runId: reviewResult.runId,
      },
    });
    yield* store.updateParticipantStatus({
      participantId: reviewer.participantId,
      sessionId: activeSessionId,
      status: "completed",
    });
    yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "waiting_approval",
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
      plan: plannerResult.reply,
      planSha256,
      planReview: reviewResult.reply,
      snapshot,
    };
  });

  const approvePlan = Effect.fn("CouncilLoopService.approvePlan")(function* (
    input: CouncilLoopApprovePlanInput,
  ) {
    const snapshot = yield* store.getSessionSnapshot(input.sessionId);
    const { session } = snapshot;
    if (session.mode !== "loop") {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "invalid_mode",
      });
    }

    const planMessage = snapshot.messages.findLast(
      (message) => message.metadata?.kind === "loop_plan",
    );
    const inspectionMessage = snapshot.messages.findLast(
      (message) => message.metadata?.kind === "loop_inspection",
    );
    const hostParticipant = snapshot.participants.find(
      (participant) => participant.role === "host",
    );

    if (input.decision === "reject") {
      if (session.status === "cancelled") {
        const decision = snapshot.messages.findLast(
          (message) => message.metadata?.kind === "loop_plan_decision",
        )?.metadata?.decision;
        if (decision === "reject") {
          return {
            session,
            decision: "reject" as const,
            snapshot,
          };
        }
        return yield* new CouncilLoopError({
          sessionId: input.sessionId,
          reason: "not_waiting_approval",
        });
      }
      if (session.status !== "waiting_approval") {
        return yield* new CouncilLoopError({
          sessionId: input.sessionId,
          reason: "not_waiting_approval",
        });
      }
      if (inspectionMessage !== undefined) {
        return yield* new CouncilLoopError({
          sessionId: input.sessionId,
          reason: "wrong_approval_gate",
        });
      }
      yield* store.transitionSession({
        sessionId: input.sessionId,
        toStatus: "cancelled",
        expectedRevision: input.expectedRevision ?? session.revision,
        ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
      });
      if (hostParticipant !== undefined) {
        yield* store.appendMessage({
          messageId: CouncilMessageId.make(`${input.sessionId}:loop:plan-decision`),
          sessionId: input.sessionId,
          participantId: hostParticipant.participantId,
          round: 2,
          content: input.note ?? "Plan rejected.",
          metadata: {
            kind: "loop_plan_decision",
            decision: "reject",
            planSha256:
              input.planSha256 ?? readStringMetadata(planMessage?.metadata, "planSha256") ?? null,
            note: input.note ?? null,
          },
        });
      }
      const nextSnapshot = yield* store.getSessionSnapshot(input.sessionId);
      return {
        session: nextSnapshot.session,
        decision: "reject" as const,
        snapshot: nextSnapshot,
      };
    }

    if (planMessage === undefined) {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "missing_plan",
      });
    }
    const storedPlanSha256 = readStringMetadata(planMessage.metadata, "planSha256");
    const actualPlanSha256 = yield* sha256Hex(input.sessionId, planMessage.content);
    const requestedPlanSha256 = normalizeSha256(input.planSha256);
    if (
      typeof storedPlanSha256 !== "string" ||
      normalizeSha256(storedPlanSha256) !== actualPlanSha256 ||
      requestedPlanSha256 !== actualPlanSha256
    ) {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "plan_hash_mismatch",
      });
    }

    // Replaying an already-approved plan returns the completed build + inspection result.
    if (
      inspectionMessage !== undefined &&
      (session.status === "waiting_approval" || session.status === "completed")
    ) {
      const replayed = approvePlanResultFromSnapshot(snapshot);
      if (Option.isSome(replayed)) return replayed.value;
    }

    if (session.status !== "waiting_approval") {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason:
          session.status === "running"
            ? "session_in_progress"
            : session.status === "failed" || session.status === "cancelled"
              ? "session_terminal"
              : "not_waiting_approval",
      });
    }

    const runningSession = yield* store.transitionSession({
      sessionId: input.sessionId,
      toStatus: "running",
      expectedRevision: input.expectedRevision ?? session.revision,
      ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
    });
    if (hostParticipant !== undefined) {
      yield* store.appendMessage({
        messageId: CouncilMessageId.make(`${input.sessionId}:loop:plan-decision`),
        sessionId: input.sessionId,
        participantId: hostParticipant.participantId,
        round: 2,
        content: input.note ?? `Plan approved (SHA-256: ${actualPlanSha256}).`,
        metadata: {
          kind: "loop_plan_decision",
          decision: "approve",
          planSha256: actualPlanSha256,
          note: input.note ?? null,
        },
      });
    }

    const workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy = {
      type: "worktree",
      baseRef: input.baseRef,
      ...(input.branch === undefined ? {} : { branch: input.branch }),
      ...(input.startFromOrigin === undefined ? {} : { startFromOrigin: input.startFromOrigin }),
    };
    const buildCommandId = CommandId.make(`council-loop:${input.sessionId}:build`);
    yield* threadLaunch
      .checkWorktreeBase({
        projectId: session.projectId,
        workspaceStrategy,
        commandId: buildCommandId,
      })
      .pipe(
        Effect.catch((cause) =>
          markFailed({
            sessionId: input.sessionId,
            failureReason: cause.message,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new CouncilLoopError({
                  sessionId: input.sessionId,
                  reason: "invalid_worktree_base",
                  cause,
                }),
              ),
            ),
          ),
        ),
      );

    const builderParticipantId =
      input.builderParticipantId ?? CouncilParticipantId.make(`${input.sessionId}:builder`);
    const inspectorParticipantId =
      input.inspectorParticipantId ?? CouncilParticipantId.make(`${input.sessionId}:inspector`);
    const builderThreadId =
      input.builderThreadId ?? ThreadId.make(`council-loop-${input.sessionId}-builder`);
    const inspectorThreadId =
      input.inspectorThreadId ?? ThreadId.make(`council-loop-${input.sessionId}-inspector`);

    const builder = yield* store.addParticipant({
      participantId: builderParticipantId,
      sessionId: input.sessionId,
      role: "builder",
      providerInstanceId: input.builderModelSelection.instanceId,
      modelId: input.builderModelSelection.model,
      threadId: builderThreadId,
      status: "running",
    });
    const taskContent =
      snapshot.messages.findLast((message) => message.metadata?.kind === "loop_task")?.content ??
      session.title;

    const buildResult = yield* executeTurn({
      sessionId: input.sessionId,
      projectId: session.projectId,
      commandId: buildCommandId,
      threadId: builderThreadId,
      messageId: MessageId.make(`council-loop-msg-${input.sessionId}-build`),
      title: `${session.title} (build)`,
      prompt: buildLoopBuilderPrompt({
        task: taskContent,
        plan: planMessage.content,
        planSha256: actualPlanSha256,
        baseRef: input.baseRef,
        branch: input.branch,
      }),
      modelSelection: input.builderModelSelection,
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode ?? "default",
      workspaceStrategy,
      timeoutMs: input.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
      label: "builder",
      participantId: builder.participantId,
    });

    const branch = buildResult.branch ?? input.branch ?? null;
    const diffSummary = yield* collectWorktreeDiffSummary(
      git,
      "council.loop",
      buildResult.worktreePath,
      input.baseRef,
    );
    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${input.sessionId}:loop:build-result`),
      sessionId: input.sessionId,
      participantId: builder.participantId,
      round: 3,
      content: buildResult.reply,
      metadata: {
        kind: "loop_build_result",
        planSha256: actualPlanSha256,
        threadId: buildResult.threadId,
        runId: buildResult.runId,
        worktreePath: buildResult.worktreePath,
        branch,
        baseRef: input.baseRef,
      },
    });
    yield* store.updateParticipantStatus({
      participantId: builder.participantId,
      sessionId: input.sessionId,
      status: "completed",
    });

    const inspector = yield* store.addParticipant({
      participantId: inspectorParticipantId,
      sessionId: input.sessionId,
      role: "inspector",
      providerInstanceId: input.inspectorModelSelection.instanceId,
      modelId: input.inspectorModelSelection.model,
      threadId: inspectorThreadId,
      status: "running",
    });
    const inspectResult = yield* executeTurn({
      sessionId: input.sessionId,
      projectId: session.projectId,
      commandId: CommandId.make(`council-loop:${input.sessionId}:inspect`),
      threadId: inspectorThreadId,
      messageId: MessageId.make(`council-loop-msg-${input.sessionId}-inspect`),
      title: `${session.title} (inspect)`,
      prompt: buildInspectionPrompt({
        task: taskContent,
        plan: planMessage.content,
        planSha256: actualPlanSha256,
        worktreePath: buildResult.worktreePath,
        branch,
        baseRef: input.baseRef,
        diffSummary,
        builderReply: buildResult.reply,
      }),
      modelSelection: input.inspectorModelSelection,
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode ?? "default",
      workspaceStrategy: { type: "root" },
      timeoutMs: input.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      label: "inspector",
      participantId: inspector.participantId,
    });

    const inspectionSha256 = yield* sha256Hex(
      input.sessionId,
      serializeInspectionFingerprint({
        planSha256: actualPlanSha256,
        worktreePath: buildResult.worktreePath,
        branch,
        baseRef: input.baseRef,
        diffSummary,
        builderReply: buildResult.reply,
        inspectionReply: inspectResult.reply,
      }),
    );

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${input.sessionId}:loop:inspection`),
      sessionId: input.sessionId,
      participantId: inspector.participantId,
      round: 4,
      content: inspectResult.reply,
      metadata: {
        kind: "loop_inspection",
        planSha256: actualPlanSha256,
        inspectionSha256,
        threadId: inspectResult.threadId,
        runId: inspectResult.runId,
        worktreePath: buildResult.worktreePath,
        branch,
        baseRef: input.baseRef,
        diffSummary,
      },
    });
    yield* store.updateParticipantStatus({
      participantId: inspector.participantId,
      sessionId: input.sessionId,
      status: "completed",
    });
    yield* store.transitionSession({
      sessionId: input.sessionId,
      toStatus: "waiting_approval",
      expectedRevision: runningSession.revision,
    });

    const nextSnapshot = yield* store.getSessionSnapshot(input.sessionId);
    const completedBuilder =
      nextSnapshot.participants.find(
        (participant) => participant.participantId === builder.participantId,
      ) ?? builder;
    const completedInspector =
      nextSnapshot.participants.find(
        (participant) => participant.participantId === inspector.participantId,
      ) ?? inspector;
    return {
      session: nextSnapshot.session,
      decision: "approve" as const,
      planSha256: actualPlanSha256,
      builder: completedBuilder,
      inspector: completedInspector,
      worktreePath: buildResult.worktreePath,
      branch,
      baseRef: input.baseRef,
      builderReply: buildResult.reply,
      inspectionReply: inspectResult.reply,
      inspectionSha256,
      diffSummary,
      snapshot: nextSnapshot,
    };
  });

  const resolve = Effect.fn("CouncilLoopService.resolve")(function* (
    input: CouncilLoopResolveInput,
  ) {
    const snapshot = yield* store.getSessionSnapshot(input.sessionId);
    const { session } = snapshot;
    if (session.mode !== "loop") {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "invalid_mode",
      });
    }

    const inspectionMessage = snapshot.messages.findLast(
      (message) => message.metadata?.kind === "loop_inspection",
    );
    const buildMessage = snapshot.messages.findLast(
      (message) => message.metadata?.kind === "loop_build_result",
    );
    if (inspectionMessage === undefined || buildMessage === undefined) {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "wrong_approval_gate",
      });
    }

    const storedPlanSha256 = readStringMetadata(inspectionMessage.metadata, "planSha256");
    const storedInspectionSha256 = readStringMetadata(
      inspectionMessage.metadata,
      "inspectionSha256",
    );
    const baseRef = readStringMetadata(inspectionMessage.metadata, "baseRef");
    if (
      typeof storedPlanSha256 !== "string" ||
      typeof storedInspectionSha256 !== "string" ||
      typeof baseRef !== "string"
    ) {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "missing_inspection",
      });
    }

    const rawDiff = inspectionMessage.metadata?.diffSummary;
    const diffSummary =
      rawDiff === null || rawDiff === undefined
        ? null
        : Option.getOrNull(decodeDiffSummary(rawDiff));
    const actualInspectionSha256 = yield* sha256Hex(
      input.sessionId,
      serializeInspectionFingerprint({
        planSha256: storedPlanSha256,
        worktreePath: readStringMetadata(inspectionMessage.metadata, "worktreePath") ?? null,
        branch: readStringMetadata(inspectionMessage.metadata, "branch") ?? null,
        baseRef,
        diffSummary,
        builderReply: buildMessage.content,
        inspectionReply: inspectionMessage.content,
      }),
    );
    if (
      normalizeSha256(storedInspectionSha256) !== actualInspectionSha256 ||
      (input.inspectionSha256 !== undefined &&
        normalizeSha256(input.inspectionSha256) !== actualInspectionSha256)
    ) {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "inspection_hash_mismatch",
      });
    }

    const targetStatus = input.decision === "approve" ? "completed" : "cancelled";
    if (session.status === targetStatus) {
      const recordedDecision = snapshot.messages.findLast(
        (message) => message.metadata?.kind === "loop_final_decision",
      )?.metadata?.decision;
      if (recordedDecision === input.decision) {
        return {
          session,
          decision: input.decision,
          inspectionSha256: actualInspectionSha256,
          snapshot,
        };
      }
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "not_waiting_approval",
      });
    }
    if (session.status !== "waiting_approval") {
      return yield* new CouncilLoopError({
        sessionId: input.sessionId,
        reason: "not_waiting_approval",
      });
    }

    // Recording the final decision does not merge or remove the isolated worktree; VCS flows own that.
    yield* store.transitionSession({
      sessionId: input.sessionId,
      toStatus: targetStatus,
      expectedRevision: input.expectedRevision ?? session.revision,
      ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
    });

    const hostParticipant = snapshot.participants.find(
      (participant) => participant.role === "host",
    );
    if (hostParticipant !== undefined) {
      const defaultContent =
        input.decision === "approve"
          ? `Loop approved for integration (inspection SHA-256: ${actualInspectionSha256}).`
          : "Loop rejected at final inspection.";
      yield* store.appendMessage({
        messageId: CouncilMessageId.make(`${input.sessionId}:loop:final-decision`),
        sessionId: input.sessionId,
        participantId: hostParticipant.participantId,
        round: 5,
        content: input.note ?? defaultContent,
        metadata: {
          kind: "loop_final_decision",
          decision: input.decision,
          planSha256: storedPlanSha256,
          inspectionSha256: actualInspectionSha256,
          note: input.note ?? null,
        },
      });
    }

    const nextSnapshot = yield* store.getSessionSnapshot(input.sessionId);
    return {
      session: nextSnapshot.session,
      decision: input.decision,
      inspectionSha256: actualInspectionSha256,
      snapshot: nextSnapshot,
    };
  });

  return CouncilLoopService.of({ start, approvePlan, resolve });
});

export const layer = Layer.effect(CouncilLoopService, make);

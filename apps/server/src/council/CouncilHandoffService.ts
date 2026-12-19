import {
  CommandId,
  CouncilHandoffDiffSummary,
  CouncilMessageId,
  CouncilParticipantId,
  CouncilSessionId,
  MessageId,
  ThreadId,
  type CouncilHandoffInput,
  type CouncilHandoffResult,
  type CouncilMessageMetadata,
  type CouncilResolveHandoffInput,
  type CouncilResolveHandoffResult,
  type CouncilSessionSnapshot,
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
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CouncilStore from "./CouncilStore.ts";
import { collectWorktreeDiffSummary } from "./worktreeDiff.ts";

const DEFAULT_HANDOFF_TIMEOUT_MS = 300_000;
const DEFAULT_REVIEW_TIMEOUT_MS = 120_000;

const decodeDiffSummary = Schema.decodeUnknownOption(CouncilHandoffDiffSummary);

export class CouncilHandoffError extends Schema.TaggedError<CouncilHandoffError>()(
  "CouncilHandoffError",
  {
    sessionId: Schema.optional(Schema.String),
    reason: Schema.Literals([
      "invalid_mode",
      "session_terminal",
      "session_in_progress",
      "not_waiting_approval",
      "invalid_worktree_base",
      "launch_failed",
      "missing_run",
      "wait_failed",
      "timed_out",
      "builder_failed",
      "builder_cancelled",
      "reply_read_failed",
      "review_failed",
      "review_timed_out",
      "review_cancelled",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.sessionId === undefined
      ? `Council hand-off failed (${this.reason}).`
      : `Council hand-off failed for session ${this.sessionId} (${this.reason}).`;
  }
}

export type CouncilHandoffServiceError = CouncilHandoffError | CouncilStore.CouncilStoreError;

export class CouncilHandoffService extends Context.Service<
  CouncilHandoffService,
  {
    readonly run: (
      input: CouncilHandoffInput,
    ) => Effect.Effect<CouncilHandoffResult, CouncilHandoffServiceError>;
    readonly resolve: (
      input: CouncilResolveHandoffInput,
    ) => Effect.Effect<CouncilResolveHandoffResult, CouncilHandoffServiceError>;
  }
>()("t3/council/CouncilHandoffService") {}

function buildBuilderPrompt(input: {
  readonly task: string;
  readonly baseRef: string;
  readonly branch?: string | undefined;
}): string {
  const branchNote = input.branch === undefined ? "" : ` on branch "${input.branch}"`;
  return [
    `You are the Council hand-off builder working in an isolated worktree branched from "${input.baseRef}"${branchNote}.`,
    "Complete the task below inside this isolated worktree, verify your changes, and summarize what changed, what you verified, and any remaining risks for host review.",
    input.task,
  ].join("\n\n");
}

function inlineCode(value: string): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

function buildDeterministicReviewSummary(params: {
  readonly baseRef: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly diffSummary: CouncilHandoffDiffSummary | null;
  readonly builderReply: string;
}): string {
  const sections: Array<string> = [
    "Hand-off ready for human approval.",
    [
      `- Base ref: ${inlineCode(params.baseRef)}`,
      `- Branch: ${inlineCode(params.branch ?? "unknown")}`,
      params.worktreePath === null
        ? "- Worktree: none reported (changes were not confirmed in an isolated worktree)."
        : `- Worktree: ${inlineCode(params.worktreePath)}`,
    ].join("\n"),
  ];
  if (params.diffSummary === null) {
    sections.push("Diff summary: unavailable.");
  } else {
    const heading = `Changed files (${params.diffSummary.changedFileCount} uncommitted/untracked in status, diff vs ${inlineCode(params.diffSummary.baseRef)}):`;
    const body =
      params.diffSummary.diffStat.trim().length > 0
        ? `\`\`\`text\n${params.diffSummary.diffStat.trimEnd()}\n\`\`\``
        : params.diffSummary.statusShort.trim().length > 0
          ? `\`\`\`text\n${params.diffSummary.statusShort.trimEnd()}\n\`\`\``
          : "No tracked or untracked changes detected.";
    sections.push(`${heading}\n\n${body}`);
    if (params.diffSummary.truncated) {
      sections.push("Note: git diff output was truncated.");
    }
  }
  if (params.builderReply.trim().length > 0) {
    sections.push(`Builder summary:\n\n${params.builderReply.trim()}`);
  }
  return sections.join("\n\n");
}

function buildHostReviewPrompt(params: {
  readonly task: string;
  readonly baseRef: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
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
    "You are the Council host reviewing an isolated builder hand-off before human approval.",
    `Original task:\n${params.task}`,
    `Worktree: ${params.worktreePath ?? "none reported"}\nBranch: ${params.branch ?? "unknown"}\nBase ref: ${params.baseRef}`,
    `Builder reply:\n${params.builderReply}`,
    diffSection,
    "Write a concise review summary covering what changed, notable risks or gaps, verification evidence, and a recommendation to approve or reject integration.",
  ].join("\n\n");
}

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

function resultFromSnapshot(
  snapshot: CouncilSessionSnapshot,
  fallbackBaseRef: string,
): Option.Option<CouncilHandoffResult> {
  const builder = snapshot.participants.find((participant) => participant.role === "builder");
  if (builder === undefined) return Option.none();
  const builderMessage = snapshot.messages.findLast(
    (message) => message.participantId === builder.participantId,
  );
  const reviewMessage = snapshot.messages.findLast(
    (message) => message.metadata?.kind === "host_review_summary",
  );
  const metadata = reviewMessage?.metadata ?? builderMessage?.metadata;
  const baseRef = readStringMetadata(metadata, "baseRef") ?? fallbackBaseRef;
  const worktreePath = readStringMetadata(metadata, "worktreePath") ?? null;
  const branch = readStringMetadata(metadata, "branch") ?? null;
  const rawDiff = reviewMessage?.metadata?.diffSummary;
  const diffSummary =
    rawDiff === null || rawDiff === undefined ? null : Option.getOrNull(decodeDiffSummary(rawDiff));
  return Option.some({
    session: snapshot.session,
    builder,
    worktreePath,
    branch,
    baseRef,
    builderReply: builderMessage?.content ?? "",
    reviewSummary: reviewMessage?.content ?? "",
    diffSummary,
    snapshot,
  });
}

const make = Effect.gen(function* () {
  const store = yield* CouncilStore.CouncilStore;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const random = yield* SecureRandom.SecureRandom;

  const collectDiffSummary = (worktreePath: string | null, baseRef: string) =>
    collectWorktreeDiffSummary(git, "council.handoff", worktreePath, baseRef);

  const markFailed = Effect.fnUntraced(function* (params: {
    readonly sessionId: CouncilSessionId;
    readonly builderParticipantId?: CouncilParticipantId;
    readonly builderStatus?: "failed" | "cancelled";
    readonly failureReason: string;
  }) {
    if (params.builderParticipantId !== undefined && params.builderStatus !== undefined) {
      yield* store
        .updateParticipantStatus({
          participantId: params.builderParticipantId,
          sessionId: params.sessionId,
          status: params.builderStatus,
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

  const run = Effect.fn("CouncilHandoffService.run")(function* (input: CouncilHandoffInput) {
    const generatedSessionId = yield* random.uuidV7();
    const sessionId = input.sessionId ?? CouncilSessionId.make(`csess-${generatedSessionId}`);
    const hostParticipantId =
      input.hostParticipantId ?? CouncilParticipantId.make(`${sessionId}:host`);

    const createdSession = yield* store.createSession({
      sessionId,
      projectId: input.projectId,
      hostThreadId: input.hostThreadId,
      mode: "handoff",
      title: input.title,
      idempotencyKey: input.idempotencyKey ?? null,
      initialHost: {
        participantId: hostParticipantId,
        providerInstanceId: input.hostModelSelection?.instanceId ?? null,
        modelId: input.hostModelSelection?.model ?? null,
        threadId: input.hostThreadId,
        status: "ready",
      },
    });
    const activeSessionId = createdSession.sessionId;

    if (createdSession.status === "waiting_approval" || createdSession.status === "completed") {
      const snapshot = yield* store.getSessionSnapshot(activeSessionId);
      const replayed = resultFromSnapshot(snapshot, input.baseRef);
      if (Option.isNone(replayed)) {
        return yield* new CouncilHandoffError({
          sessionId: activeSessionId,
          reason: "builder_failed",
        });
      }
      return replayed.value;
    }
    if (createdSession.status === "failed" || createdSession.status === "cancelled") {
      return yield* new CouncilHandoffError({
        sessionId: activeSessionId,
        reason: "session_terminal",
      });
    }
    if (createdSession.status !== "created") {
      return yield* new CouncilHandoffError({
        sessionId: activeSessionId,
        reason: "session_in_progress",
      });
    }

    const commandId = input.commandId ?? CommandId.make(`council-ho:${activeSessionId}`);
    const workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy = {
      type: "worktree",
      baseRef: input.baseRef,
      ...(input.branch === undefined ? {} : { branch: input.branch }),
      ...(input.startFromOrigin === undefined ? {} : { startFromOrigin: input.startFromOrigin }),
    };

    const failBeforeBuilder = (
      reason: CouncilHandoffError["reason"],
      failureReason: string,
      cause?: unknown,
    ) =>
      markFailed({
        sessionId: activeSessionId,
        failureReason,
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new CouncilHandoffError({
              sessionId: activeSessionId,
              reason,
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );

    yield* threadLaunch
      .checkWorktreeBase({
        projectId: input.projectId,
        workspaceStrategy,
        commandId,
      })
      .pipe(
        Effect.catch((cause) => failBeforeBuilder("invalid_worktree_base", cause.message, cause)),
      );

    const participants = yield* store.listParticipants(activeSessionId);
    const hostParticipant = participants.find((participant) => participant.role === "host");
    const effectiveHostId = hostParticipant?.participantId ?? hostParticipantId;
    const existingBuilder = participants.find((participant) => participant.role === "builder");
    const builderParticipantId =
      input.builderParticipantId ?? CouncilParticipantId.make(`${activeSessionId}:builder`);
    const builderThreadId =
      existingBuilder?.threadId ??
      input.builderThreadId ??
      ThreadId.make(`council-ho-${activeSessionId}-builder`);

    const builder =
      existingBuilder ??
      (yield* store.addParticipant({
        participantId: builderParticipantId,
        sessionId: activeSessionId,
        role: "builder",
        providerInstanceId: input.builderModelSelection.instanceId,
        modelId: input.builderModelSelection.model,
        threadId: builderThreadId,
        status: "ready",
      }));
    const activeBuilderThreadId = builder.threadId ?? builderThreadId;

    const runningSession = yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "running",
      expectedRevision: createdSession.revision,
    });
    yield* store.updateParticipantStatus({
      participantId: builder.participantId,
      sessionId: activeSessionId,
      status: "running",
    });

    const failBuilder = (
      reason: CouncilHandoffError["reason"],
      failureReason: string,
      builderStatus: "failed" | "cancelled" = "failed",
      cause?: unknown,
    ) =>
      markFailed({
        sessionId: activeSessionId,
        builderParticipantId: builder.participantId,
        builderStatus,
        failureReason,
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new CouncilHandoffError({
              sessionId: activeSessionId,
              reason,
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:ho:task`),
      sessionId: activeSessionId,
      participantId: effectiveHostId,
      round: 0,
      content: input.task,
      metadata: {
        kind: "handoff_task",
        baseRef: input.baseRef,
        branch: input.branch ?? null,
        startFromOrigin: input.startFromOrigin ?? false,
      },
    });

    const builderMessageId = MessageId.make(`council-ho-msg-${activeSessionId}-builder`);
    const launched = yield* threadLaunch
      .launch({
        commandId,
        threadId: activeBuilderThreadId,
        projectId: input.projectId,
        title: input.title,
        titleRenamed: true,
        modelSelection: input.builderModelSelection,
        runtimeMode: input.runtimeMode ?? "approval-required",
        interactionMode: input.interactionMode ?? "default",
        workspaceStrategy,
        initialMessage: {
          messageId: builderMessageId,
          text: buildBuilderPrompt({
            task: input.task,
            baseRef: input.baseRef,
            branch: input.branch,
          }),
          attachments: [],
        },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.catch((cause) =>
          failBuilder("launch_failed", "builder launch failed", "failed", cause),
        ),
      );

    const run = launched.projection.runs.find(
      (candidate) => candidate.userMessageId === builderMessageId,
    );
    if (run === undefined) {
      return yield* failBuilder("missing_run", "builder thread started without a run");
    }

    const waited = yield* threads
      .waitForThread({
        projectId: input.projectId,
        threadId: launched.threadId,
        runId: run.id,
        timeoutMs: input.timeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS,
      })
      .pipe(
        Effect.catch((cause) =>
          failBuilder("wait_failed", "failed waiting for builder run", "failed", cause),
        ),
      );

    if (waited.timedOut || waited.run === null) {
      return yield* failBuilder("timed_out", "builder run timed out");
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
      return yield* failBuilder(
        cancelled ? "builder_cancelled" : "builder_failed",
        errorMessage ? `${waited.run.status}: ${errorMessage}` : `builder run ${waited.run.status}`,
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
          failBuilder("reply_read_failed", "failed reading builder reply", "failed", cause),
        ),
      );

    const builderReply = subagentResultForRun(records, waited.run).text;
    const worktreePath = records.thread.worktreePath ?? null;
    const branch = records.thread.branch ?? input.branch ?? null;
    const diffSummary = yield* collectDiffSummary(worktreePath, input.baseRef);

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:ho:builder-reply`),
      sessionId: activeSessionId,
      participantId: builder.participantId,
      round: 1,
      content: builderReply,
      metadata: {
        kind: "builder_result",
        threadId: launched.threadId,
        runId: waited.run.id,
        worktreePath,
        branch,
        baseRef: input.baseRef,
      },
    });
    yield* store.updateParticipantStatus({
      participantId: builder.participantId,
      sessionId: activeSessionId,
      status: "completed",
    });

    let reviewSummary = buildDeterministicReviewSummary({
      baseRef: input.baseRef,
      worktreePath,
      branch,
      diffSummary,
      builderReply,
    });
    let reviewSource: "deterministic" | "model" = "deterministic";
    let reviewThreadId: ThreadId | null = null;

    if (input.hostModelSelection !== undefined) {
      reviewSource = "model";
      reviewThreadId = ThreadId.make(`council-ho-${activeSessionId}-review`);
      const reviewMessageId = MessageId.make(`council-ho-msg-${activeSessionId}-review`);
      // Passing interactionMode does not enforce read-only access at the provider boundary yet.
      const reviewLaunch = yield* threadLaunch
        .launch({
          commandId: CommandId.make(`council-ho:${activeSessionId}:review`),
          threadId: reviewThreadId,
          projectId: input.projectId,
          title: `${input.title} (review)`,
          titleRenamed: true,
          modelSelection: input.hostModelSelection,
          runtimeMode: input.runtimeMode ?? "approval-required",
          interactionMode: input.interactionMode ?? "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: reviewMessageId,
            text: buildHostReviewPrompt({
              task: input.task,
              baseRef: input.baseRef,
              worktreePath,
              branch,
              diffSummary,
              builderReply,
            }),
            attachments: [],
          },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.catch((cause) =>
            failBeforeBuilder("review_failed", "host review launch failed", cause),
          ),
        );

      const reviewRun = reviewLaunch.projection.runs.find(
        (candidate) => candidate.userMessageId === reviewMessageId,
      );
      if (reviewRun === undefined) {
        return yield* failBeforeBuilder(
          "review_failed",
          "host review thread started without a run",
        );
      }

      const reviewWaited = yield* threads
        .waitForThread({
          projectId: input.projectId,
          threadId: reviewLaunch.threadId,
          runId: reviewRun.id,
          timeoutMs: input.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
        })
        .pipe(
          Effect.catch((cause) =>
            failBeforeBuilder("review_failed", "failed waiting for host review run", cause),
          ),
        );
      if (reviewWaited.timedOut || reviewWaited.run === null) {
        return yield* failBeforeBuilder("review_timed_out", "host review run timed out");
      }
      if (reviewWaited.run.status !== "completed") {
        const cancelled =
          reviewWaited.run.status === "cancelled" || reviewWaited.run.status === "interrupted";
        return yield* failBeforeBuilder(
          cancelled ? "review_cancelled" : "review_failed",
          `host review run ${reviewWaited.run.status}`,
        );
      }

      const reviewRecords = yield* threads
        .getThreadRecords(reviewLaunch.threadId, ["messages", "turnItems", "providerTurns"], {
          messageRoles: ["assistant"],
          messageRunIds: [reviewWaited.run.id],
          turnItemRunId: reviewWaited.run.id,
          turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
          providerTurnAttemptIds:
            reviewWaited.run.activeAttemptId === null ? [] : [reviewWaited.run.activeAttemptId],
        })
        .pipe(
          Effect.catch((cause) =>
            failBeforeBuilder("review_failed", "failed reading host review reply", cause),
          ),
        );
      reviewThreadId = reviewLaunch.threadId;
      reviewSummary = subagentResultForRun(reviewRecords, reviewWaited.run).text;
    }

    yield* store.appendMessage({
      messageId: CouncilMessageId.make(`${activeSessionId}:ho:host-review`),
      sessionId: activeSessionId,
      participantId: effectiveHostId,
      round: 2,
      content: reviewSummary,
      metadata: {
        kind: "host_review_summary",
        source: reviewSource,
        reviewThreadId,
        worktreePath,
        branch,
        baseRef: input.baseRef,
        diffSummary,
      },
    });
    yield* store.transitionSession({
      sessionId: activeSessionId,
      toStatus: "waiting_approval",
      expectedRevision: runningSession.revision,
    });

    const snapshot = yield* store.getSessionSnapshot(activeSessionId);
    const completedBuilder =
      snapshot.participants.find(
        (participant) => participant.participantId === builder.participantId,
      ) ?? builder;
    return {
      session: snapshot.session,
      builder: completedBuilder,
      worktreePath,
      branch,
      baseRef: input.baseRef,
      builderReply,
      reviewSummary,
      diffSummary,
      snapshot,
    };
  });

  const resolve = Effect.fn("CouncilHandoffService.resolve")(function* (
    input: CouncilResolveHandoffInput,
  ) {
    const session = yield* store.getSession(input.sessionId);
    if (session.mode !== "handoff") {
      return yield* new CouncilHandoffError({
        sessionId: input.sessionId,
        reason: "invalid_mode",
      });
    }

    const targetStatus = input.decision === "approve" ? "completed" : "cancelled";
    if (session.status === targetStatus) {
      const snapshot = yield* store.getSessionSnapshot(input.sessionId);
      const recordedDecision = snapshot.messages.findLast(
        (message) => message.metadata?.kind === "handoff_decision",
      )?.metadata?.decision;
      if (recordedDecision === input.decision) {
        return {
          session: snapshot.session,
          decision: input.decision,
          snapshot,
        };
      }
      return yield* new CouncilHandoffError({
        sessionId: input.sessionId,
        reason: "not_waiting_approval",
      });
    }
    if (session.status !== "waiting_approval") {
      return yield* new CouncilHandoffError({
        sessionId: input.sessionId,
        reason: "not_waiting_approval",
      });
    }

    // Recording the decision does not merge or remove the isolated worktree; VCS flows own that.
    yield* store.transitionSession({
      sessionId: input.sessionId,
      toStatus: targetStatus,
      expectedRevision: input.expectedRevision ?? session.revision,
      ...(input.eventId === undefined ? {} : { eventId: input.eventId }),
    });

    const participants = yield* store.listParticipants(input.sessionId);
    const hostParticipant = participants.find((participant) => participant.role === "host");
    if (hostParticipant !== undefined) {
      const defaultContent =
        input.decision === "approve" ? "Hand-off approved for integration." : "Hand-off rejected.";
      yield* store.appendMessage({
        messageId: CouncilMessageId.make(`${input.sessionId}:ho:decision`),
        sessionId: input.sessionId,
        participantId: hostParticipant.participantId,
        round: 3,
        content: input.note ?? defaultContent,
        metadata: {
          kind: "handoff_decision",
          decision: input.decision,
          note: input.note ?? null,
        },
      });
    }

    const snapshot = yield* store.getSessionSnapshot(input.sessionId);
    return {
      session: snapshot.session,
      decision: input.decision,
      snapshot,
    };
  });

  return CouncilHandoffService.of({ run, resolve });
});

export const layer = Layer.effect(CouncilHandoffService, make);

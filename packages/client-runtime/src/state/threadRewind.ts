import type { CommandId, MessageId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  findProviderHandoffAtRewindBoundary,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts/orchestrationV2";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import {
  buildRevertedComposerDraft,
  type RestoredComposerAttachmentSummary,
} from "../composerPromptRecall.ts";
import { translatableError } from "../errors/index.ts";
import type { ThreadStructure } from "./models.ts";
import { findRevertCheckpoint, type ThreadCheckpointSummary } from "./threadCheckpoints.ts";
import type { ThreadHistoryGapSeam } from "./threadHistoryMerge.ts";
import type { rewindFileRestore } from "./threadRepositories.ts";

export interface RevertTimelineMessageEntry {
  readonly kind: "message";
  readonly message: {
    readonly id: MessageId;
    readonly role: string;
    readonly runId: RunId | null;
    readonly inputIntent?: OrchestrationV2UserMessageInputIntent | undefined;
  };
  readonly projectedItem?:
    | (Pick<OrchestrationV2ProjectedTurnItem, "visibility"> & {
        readonly item: { readonly ordinal?: number | undefined };
      })
    | undefined;
}

export interface RevertTimelineWorkEntry {
  readonly kind: "work";
  readonly entry: {
    readonly itemType: string;
    readonly runId: RunId | null;
    readonly projectedItem?:
      | (Pick<OrchestrationV2ProjectedTurnItem, "visibility"> & {
          readonly item: { readonly ordinal?: number | undefined };
        })
      | undefined;
  };
}

export type RevertTimelineEntry =
  | RevertTimelineMessageEntry
  | RevertTimelineWorkEntry
  | { readonly kind: string };

// A missing or failed snapshot (no git, a side chat, a capture error) still pins a
// conversation position; only restoring files needs a ready one.
function isRewindableCheckpoint(checkpoint: Pick<OrchestrationV2Checkpoint, "status">) {
  return checkpoint.status !== "stale";
}

export function hasThreadStartCheckpoint(
  projection:
    | Pick<ThreadStructure, "thread" | "checkpoints" | "checkpointScopes" | "visibleTurnItems">
    | null
    | undefined,
  hasMoreHistory: boolean,
): boolean {
  if (!projection || !findRevertCheckpoint(projection, 0)) return false;
  // The current fork's marker separates the paged parent prefix from all local runs.
  return (
    !hasMoreHistory ||
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "synthetic" &&
        row.item.type === "fork" &&
        row.item.targetThreadId === projection.thread.id,
    )
  );
}

/** A visible predecessor pins a rewind through its provider turn or the first destination handoff. */
export function deriveAvailableRevertTurnCounts(
  projection:
    | Pick<
        ThreadStructure,
        | "thread"
        | "providerThreads"
        | "checkpoints"
        | "checkpointScopes"
        | "attempts"
        | "providerTurns"
        | "runs"
        | "contextHandoffs"
      >
    | null
    | undefined,
): Map<RunId | null, number> {
  const available = new Map<RunId | null, number>();
  const providerThread = projection?.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (
    !providerThread?.providerSessionId ||
    providerThread.providerInstanceId !== projection?.thread.modelSelection.instanceId
  )
    return available;
  available.set(null, 0);
  const captured = new Set(
    projection.checkpoints.flatMap((checkpoint) =>
      checkpoint.runId !== null &&
      checkpoint.appRunOrdinal !== null &&
      checkpoint.status !== "stale"
        ? [checkpoint.runId]
        : [],
    ),
  );
  const attemptsById = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const providerTurnsById = new Map<
    OrchestrationV2ProviderTurn["id"],
    OrchestrationV2ProviderTurn
  >();
  const latestTurnByAttempt = new Map<RunAttemptId, OrchestrationV2ProviderTurn>();
  for (const turn of projection.providerTurns) {
    providerTurnsById.set(turn.id, turn);
    if (turn.runAttemptId === null) continue;
    const latest = latestTurnByAttempt.get(turn.runAttemptId);
    if (latest === undefined || turn.ordinal > latest.ordinal) {
      latestTurnByAttempt.set(turn.runAttemptId, turn);
    }
  }
  for (const run of projection.runs) {
    if (
      providerThread.firstRunOrdinal === run.ordinal + 1 &&
      findProviderHandoffAtRewindBoundary(providerThread, run, projection.contextHandoffs)?.delivery
        ?.status === "inline" &&
      findRevertCheckpoint(projection, run.ordinal)?.conversationOnly
    ) {
      available.set(run.id, run.ordinal);
    }
    if (run.activeAttemptId === null || !captured.has(run.id)) continue;
    const attempt = attemptsById.get(run.activeAttemptId);
    const providerTurn =
      latestTurnByAttempt.get(run.activeAttemptId) ??
      (attempt?.providerTurnId == null ? undefined : providerTurnsById.get(attempt.providerTurnId));
    // A ready file checkpoint alone cannot restore the provider conversation.
    if (providerTurn?.providerThreadId === providerThread.id) available.set(run.id, run.ordinal);
  }
  return available;
}

// Run ordinals keep increasing after a rewind; only visible local runs define predecessors.
export function deriveRevertTurnCountByUserMessageId(input: {
  readonly timelineEntries: ReadonlyArray<RevertTimelineEntry>;
  readonly checkpoints: ReadonlyArray<ThreadCheckpointSummary>;
  readonly historyGaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
  readonly threadStartCheckpointAvailable: boolean;
  readonly availableRevertTurnCounts?: ReadonlyMap<RunId | null, number> | undefined;
  readonly unsettledRunId?: RunId | null | undefined;
}): Map<MessageId, number> {
  const turnCountByRunId =
    input.availableRevertTurnCounts ??
    new Map(
      input.checkpoints
        .filter(isRewindableCheckpoint)
        .map((checkpoint) => [checkpoint.runId, checkpoint.checkpointTurnCount]),
    );
  const targetByRunId = new Map<RunId, number | undefined>();
  const byUserMessageId = new Map<MessageId, number>();
  const historyGaps = input.historyGaps ?? [];
  let nextGap = 0;
  let previousRunId: RunId | null = null;
  for (const entry of input.timelineEntries) {
    // Inherited history belongs to the source thread, not our checkpoint scope.
    if (entry.kind !== "message" && entry.kind !== "work") continue;
    const messageEntry = entry.kind === "message" ? (entry as RevertTimelineMessageEntry) : null;
    const workEntry = entry.kind === "work" ? (entry as RevertTimelineWorkEntry) : null;
    const projectedItem = messageEntry
      ? messageEntry.projectedItem
      : workEntry?.entry.projectedItem;
    if (projectedItem?.visibility === "inherited") continue;
    const ordinal = projectedItem?.item.ordinal;
    if (
      ordinal !== undefined &&
      nextGap < historyGaps.length &&
      ordinal >= historyGaps[nextGap]!.ordinal
    ) {
      while (nextGap < historyGaps.length && ordinal >= historyGaps[nextGap]!.ordinal) nextGap += 1;
      previousRunId = null;
      targetByRunId.clear();
    }
    const runId = messageEntry
      ? messageEntry.message.runId
      : workEntry?.entry.itemType === "notification"
        ? workEntry.entry.runId
        : null;
    if (runId == null) continue;
    if (!targetByRunId.has(runId)) {
      targetByRunId.set(
        runId,
        previousRunId === null
          ? nextGap === 0 &&
            input.threadStartCheckpointAvailable &&
            (input.availableRevertTurnCounts?.has(null) ?? true)
            ? 0
            : undefined
          : turnCountByRunId.get(previousRunId),
      );
      previousRunId = runId;
    }
    if (!messageEntry) continue;
    const { message } = messageEntry;
    if (message.role !== "user" || message.runId === input.unsettledRunId) continue;
    if (message.inputIntent !== "turn_start" && message.inputIntent !== "queued_turn") continue;
    const target = targetByRunId.get(runId);
    if (target !== undefined) byUserMessageId.set(message.id, target);
  }
  return byUserMessageId;
}

/**
 * Derives revert target turn counts directly from a thread projection's visible turn items,
 * matching web's `deriveRevertTurnCountByUserMessageId` rules for mobile clients.
 */
export function deriveProjectionRevertTurnCounts(input: {
  readonly projection:
    | Pick<
        ThreadStructure,
        | "thread"
        | "providerThreads"
        | "checkpoints"
        | "checkpointScopes"
        | "attempts"
        | "providerTurns"
        | "runs"
        | "contextHandoffs"
        | "visibleTurnItems"
      >
    | null
    | undefined;
  readonly supportsConversationRollback: boolean;
  readonly hasMoreHistory: boolean;
  readonly historyGaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
  readonly unsettledRunId?: RunId | null | undefined;
}): Map<MessageId, number> {
  if (!input.supportsConversationRollback || !input.projection) {
    return new Map();
  }
  const timelineEntries: RevertTimelineEntry[] = [];
  for (const row of input.projection.visibleTurnItems) {
    if (row.item.type === "user_message") {
      timelineEntries.push({
        kind: "message",
        message: {
          id: row.item.messageId,
          role: "user",
          runId: row.item.runId,
          inputIntent: row.item.inputIntent,
        },
        projectedItem: row,
      });
    } else if (row.item.type === "assistant_message") {
      timelineEntries.push({
        kind: "message",
        message: {
          id: row.item.messageId,
          role: "assistant",
          runId: row.item.runId,
        },
        projectedItem: row,
      });
    } else if (row.item.type === "notification") {
      timelineEntries.push({
        kind: "work",
        entry: {
          itemType: "notification",
          runId: row.item.runId,
          projectedItem: row,
        },
      });
    }
  }
  return deriveRevertTurnCountByUserMessageId({
    timelineEntries,
    checkpoints: [],
    historyGaps: input.historyGaps,
    threadStartCheckpointAvailable: hasThreadStartCheckpoint(
      input.projection,
      input.hasMoreHistory,
    ),
    availableRevertTurnCounts: deriveAvailableRevertTurnCounts(input.projection),
    unsettledRunId: input.unsettledRunId,
  });
}

export type ThreadRollbackProjection = Pick<ThreadStructure, "thread" | "providerThreads" | "runs">;

export interface ThreadRollbackLateResolution {
  readonly onSettled: (unrestoredRepositories: ReadonlyArray<string>) => void;
  readonly onFailed: (error: unknown) => void;
}

const ROLLBACK_OBSERVATION_TIMEOUT_BRAND = Symbol("t3.rollbackObservationTimeout");

function markPostAcceptanceTimeout(error: Error): Error {
  Object.defineProperty(error, ROLLBACK_OBSERVATION_TIMEOUT_BRAND, {
    value: true,
    enumerable: false,
  });
  return error;
}

function isPostAcceptanceTimeout(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ROLLBACK_OBSERVATION_TIMEOUT_BRAND in error &&
    (error as Record<symbol, unknown>)[ROLLBACK_OBSERVATION_TIMEOUT_BRAND] === true
  );
}

/**
 * Dispatches `revert` and waits for the projection to reflect rollback completion or failure.
 * With `onLateResolution`, a post-acceptance timeout rejects to unblock UI while staying subscribed.
 */
export async function waitForThreadCheckpointRollback(input: {
  readonly readProjection: () => ThreadRollbackProjection | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly turnCount: number;
  readonly requestId: CommandId;
  readonly revert: () => Promise<void>;
  readonly timeoutMs?: number;
  readonly onLateResolution?: ThreadRollbackLateResolution | undefined;
}): Promise<ReadonlyArray<string>> {
  const timeoutMs = input.timeoutMs ?? 120_000;
  const initial = input.readProjection();
  const providerThreadId = initial?.thread.activeProviderThreadId;
  const initialProviderThread = initial?.providerThreads.find(
    (providerThread) => providerThread.id === providerThreadId,
  );
  const initialProviderThreadIds = new Set(initial?.providerThreads.map((thread) => thread.id));
  // Paging can omit the source run. Rollback commits the entire settled suffix atomically.
  const witness = initial?.runs.reduce<(typeof initial.runs)[number] | undefined>((latest, run) => {
    if (
      run.ordinal <= input.turnCount ||
      (run.status !== "completed" &&
        run.status !== "interrupted" &&
        run.status !== "failed" &&
        run.status !== "cancelled")
    )
      return latest;
    return latest === undefined || run.ordinal > latest.ordinal ? run : latest;
  }, undefined);
  if (witness === undefined) {
    throw translatableError(msg("The thread has changed. Select a message to rewind again."));
  }
  return new Promise<ReadonlyArray<string>>((resolve, reject) => {
    let settled = false;
    let observingLate = false;
    let lateResolved = false;
    let accepted = false;
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    const stopObserving = () => {
      if (timeout !== undefined) {
        globalThis.clearTimeout(timeout);
        timeout = undefined;
      }
      unsubscribe();
      unsubscribe = () => {};
    };
    const readUnrestored = () => {
      const unrestored = input.readProjection()?.thread.rollbackUnrestored;
      return unrestored != null && unrestored.requestId === input.requestId
        ? unrestored.repositories
        : [];
    };
    const finish = (error?: unknown) => {
      if (settled) {
        if (!observingLate || lateResolved) return;
        lateResolved = true;
        stopObserving();
        if (error !== undefined) input.onLateResolution?.onFailed(error);
        else input.onLateResolution?.onSettled(readUnrestored());
        return;
      }
      settled = true;
      stopObserving();
      if (error !== undefined) return reject(error);
      resolve(readUnrestored());
    };
    const inspect = () => {
      const thread = input.readProjection();
      if (!thread) return;
      const failure = thread.thread.rollbackFailure;
      if (failure != null && failure.requestId === input.requestId) {
        finish(new Error(failure.message));
        return;
      }
      if (
        accepted &&
        thread.providerThreads.some(
          (providerThread) =>
            (providerThread.id === providerThreadId ||
              // Claude resets to a fresh root session when rewinding to thread start.
              ((input.turnCount === 0 ||
                initialProviderThread?.firstRunOrdinal === input.turnCount + 1) &&
                providerThread.ownerNodeId === null &&
                providerThread.appThreadId === initial?.thread.id &&
                providerThread.providerInstanceId === initialProviderThread?.providerInstanceId &&
                !initialProviderThreadIds.has(providerThread.id))) &&
            providerThread.lastRunOrdinal === (input.turnCount === 0 ? null : input.turnCount),
        ) &&
        thread.runs.some((run) => run.id === witness.id && run.status === "rolled_back")
      )
        finish();
    };
    unsubscribe = input.subscribe(inspect);
    // oxlint-disable-next-line effecttsgo/global-timers -- Atom subscriptions run outside an Effect runtime.
    timeout = globalThis.setTimeout(() => {
      const timeoutError = translatableError(msg("Timed out waiting for the thread to rewind."));
      if (accepted && input.onLateResolution !== undefined && !settled) {
        settled = true;
        observingLate = true;
        timeout = undefined;
        reject(markPostAcceptanceTimeout(timeoutError));
        return;
      }
      finish(timeoutError);
    }, timeoutMs);
    Promise.resolve()
      .then(input.revert)
      .then(() => {
        accepted = true;
        inspect();
      }, finish);
  });
}

export interface RevertConfirmDialogCopy {
  readonly title: string;
  readonly message: string;
  readonly cancelLabel: string;
  readonly keepChangesLabel: string;
  readonly restoreFilesLabel: string | null;
}

export function supportsThreadConversationRollback(input: {
  readonly canOperateThread: boolean;
  readonly isProviderSubagent: boolean;
  readonly providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly supportsConversationRollback?: boolean | undefined;
  }>;
  readonly activeProviderInstanceId: string | null | undefined;
  readonly fallbackProviderInstanceId: string | null | undefined;
}): boolean {
  if (!input.canOperateThread || input.isProviderSubagent) return false;
  const status =
    input.providers.find((provider) => provider.instanceId === input.activeProviderInstanceId) ??
    input.providers.find((provider) => provider.instanceId === input.fallbackProviderInstanceId) ??
    null;
  return status !== null && status.supportsConversationRollback !== false;
}

export function resolveRevertConfirmDialogCopy(
  fileRestore: ReturnType<typeof rewindFileRestore>,
  resolve: M = mSource,
): RevertConfirmDialogCopy {
  const title = resolve(msg("Edit from here?"));
  const cancelLabel = resolve(msg("Cancel"));
  const keepChangesLabel = resolve(msg("Revert and keep changes"));
  if (fileRestore === "repositories") {
    return {
      title,
      message: resolve(
        msg(
          "Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert repositories too” also undoes your own edits in this thread’s repository worktrees. Files in the project folder itself stay as they are.",
        ),
      ),
      cancelLabel,
      keepChangesLabel,
      restoreFilesLabel: resolve(msg("Revert repositories too")),
    };
  }
  if (fileRestore === "files") {
    return {
      title,
      message: resolve(
        msg(
          "Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert files too” also undoes your own edits.",
        ),
      ),
      cancelLabel,
      keepChangesLabel,
      restoreFilesLabel: resolve(msg("Revert files too")),
    };
  }
  return {
    title,
    message: resolve(
      msg(
        "Rewind chat to before this message. Your prompt and attachments return to the composer.",
      ),
    ),
    cancelLabel,
    keepChangesLabel,
    restoreFilesLabel: null,
  };
}

export interface ComposerCheckpointRewindResult<TResult> {
  readonly applied: TResult;
  readonly unrestoredRepositories: ReadonlyArray<string>;
}

/**
 * Shared mobile rewind orchestration: reserves attachment capacity and validates pending imports
 * before touching the server, downloads/persists message attachments, waits for rollback
 * completion (retaining recoverable recall state if observation times out after server acceptance),
 * reconstructs recalled prompt/context, and cleans up unreferenced files on failure.
 */
export async function runComposerCheckpointRewind<TAttachment, TResult>(input: {
  readonly message: {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  };
  readonly composerHasPendingAttachments: boolean;
  readonly existingAttachmentCount: number;
  readonly turnCount: number;
  readonly requestId: CommandId;
  readonly readProjection: () => ThreadRollbackProjection | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly reserveAttachmentSlots?: ((count: number) => () => void) | undefined;
  readonly restoreAttachment: (attachment: ChatAttachment) => Promise<TAttachment>;
  readonly summarizeAttachment: (attachment: TAttachment) => RestoredComposerAttachmentSummary;
  readonly discardAttachments: (attachments: ReadonlyArray<TAttachment>) => Promise<void> | void;
  readonly revert: () => Promise<void>;
  readonly applyDraft: (
    draft: {
      readonly text: string;
      readonly records: ReadonlyArray<ComposerContextRecord>;
      readonly attachments: ReadonlyArray<TAttachment>;
    },
    markDraftPublished: () => void,
  ) => Promise<TResult> | TResult;
  readonly onLateApplied?: ((result: ComposerCheckpointRewindResult<TResult>) => void) | undefined;
  readonly timeoutMs?: number;
}): Promise<ComposerCheckpointRewindResult<TResult>> {
  if (input.composerHasPendingAttachments) {
    throw translatableError(msg("Wait for attachments to finish preparing before rewinding."));
  }
  const originalAttachments = input.message.attachments ?? [];
  if (
    input.existingAttachmentCount + originalAttachments.length >
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS
  ) {
    throw translatableError(
      msg("Make room for this message's attachments in the composer before rewinding."),
    );
  }

  let releaseSlots: (() => void) | null =
    originalAttachments.length > 0 && input.reserveAttachmentSlots !== undefined
      ? input.reserveAttachmentSlots(originalAttachments.length)
      : null;
  const releaseReservedSlots = () => {
    const release = releaseSlots;
    releaseSlots = null;
    release?.();
  };

  const restoredAttachments: TAttachment[] = [];
  let draftPublished = false;
  const markDraftPublished = () => {
    draftPublished = true;
  };
  const applyRecalledDraft = async () => {
    const recalled = buildRevertedComposerDraft(
      input.message,
      restoredAttachments.map(input.summarizeAttachment),
    );
    releaseReservedSlots();
    return input.applyDraft(
      {
        text: recalled.text,
        records: recalled.records,
        attachments: restoredAttachments,
      },
      markDraftPublished,
    );
  };
  const cleanupUnpublishedAttachments = async () => {
    releaseReservedSlots();
    if (!draftPublished && restoredAttachments.length > 0) {
      await Promise.resolve(input.discardAttachments(restoredAttachments)).catch(() => {});
    }
  };

  try {
    for (const attachment of originalAttachments) {
      if (attachment.type !== "image" && attachment.type !== "file") {
        throw translatableError(msg("This message has an attachment that cannot be restored."));
      }
      restoredAttachments.push(await input.restoreAttachment(attachment));
    }

    const unrestoredRepositories = await waitForThreadCheckpointRollback({
      readProjection: input.readProjection,
      subscribe: input.subscribe,
      turnCount: input.turnCount,
      requestId: input.requestId,
      revert: input.revert,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      onLateResolution: {
        onSettled: (lateUnrestored) => {
          void applyRecalledDraft().then(
            (applied) => {
              input.onLateApplied?.({ applied, unrestoredRepositories: lateUnrestored });
            },
            () => {
              void cleanupUnpublishedAttachments();
            },
          );
        },
        onFailed: () => {
          void cleanupUnpublishedAttachments();
        },
      },
    });

    const applied = await applyRecalledDraft();
    return { applied, unrestoredRepositories };
  } catch (error) {
    // Keep reserved slots and restored attachments alive when the server accepted rollback
    // and observation merely timed out; onLateResolution will either apply or discard them.
    if (!isPostAcceptanceTimeout(error)) {
      await cleanupUnpublishedAttachments();
    }
    throw error;
  }
}

export function resolveUnrestoredRepositoriesWarning(
  repositories: ReadonlyArray<string>,
  resolve: M = mSource,
): { readonly title: string; readonly description: string } {
  return {
    title: resolve(msg("Some repositories were not rewound")),
    description: resolve(
      msg`${plural(
        { count: repositories.length },
        {
          one: part`${{ repositories: repositories.join(", ") }} had no snapshot from before these turns, so it keeps the changes. Check the uncommitted changes there.`,
          other: part`${{ repositories: repositories.join(", ") }} had no snapshot from before these turns, so they keep the changes. Check the uncommitted changes there.`,
        },
      )}`,
    ),
  };
}

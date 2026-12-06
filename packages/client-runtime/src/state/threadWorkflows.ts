import {
  type ChatAttachment,
  goalCommandStopsActiveRun,
  isCompactionCommandMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  parseGoalCommand,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { isNativeMaintenanceCommand, isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { compactionBlocksSteering } from "./composerDispatch.ts";
import type { ThreadStructure } from "./models.ts";

type Projection = ThreadStructure;
type Run = Projection["runs"][number];
type Message = Projection["messages"][number];
type ProviderSession = Projection["providerSessions"][number];

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running", "waiting"]);
const MERGE_BACK_RUN_STATUSES = new Set<Run["status"]>(["waiting", "completed"]);
const MERGE_BACK_BLOCKING_RUN_STATUSES = new Set<Run["status"]>([
  "preparing",
  "starting",
  "running",
]);

export type QueuedRunPromotionAction = "steer" | "interrupt_and_run" | "move_first" | "blocked";

export interface QueuedThreadRun {
  readonly run: Run;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly messageId: Message["id"];
  readonly context?: Message["context"];
  /** True when the active turn's state prevents promoting this queued row (except fresh-context rows). */
  readonly stopBlocksPromotion: boolean;
  /** What Send now will do for this queued row while an active turn is running. */
  readonly promotionAction: QueuedRunPromotionAction;
  /** Carries the attribution a sent message shows: automation, agent sender, or guest. */
  readonly message?: Message;
}

export interface ThreadQueueWorkflowState {
  readonly activeRun: Run | null;
  readonly queuedRuns: ReadonlyArray<QueuedThreadRun>;
  readonly isHeld: boolean;
  readonly canPromoteToSteer: boolean;
  /** The active run is a compaction, so promoting a queued message stops it instead of steering. */
  readonly promoteSkipsCompaction: boolean;
  readonly stopRequested: boolean;
  readonly canSendNow: boolean;
}

export function resolveActiveThreadRun(projection: Pick<Projection, "runs">): Run | null {
  return projection.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
}

/**
 * A successfully finished provider turn remains in `waiting` while its
 * checkpoint is captured. Keep that newest turn available for merge-back
 * instead of falling through to an older fully checkpointed run.
 */
export function resolveLatestMergeBackRun(projection: Projection): Run | null {
  const latestProviderFinishedRun = projection.runs.reduce<Run | null>(
    (latest, run) =>
      MERGE_BACK_RUN_STATUSES.has(run.status) && (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  if (latestProviderFinishedRun === null) return null;

  const hasNewerActiveRun = projection.runs.some(
    (run) =>
      run.ordinal > latestProviderFinishedRun.ordinal &&
      MERGE_BACK_BLOCKING_RUN_STATUSES.has(run.status),
  );
  return hasNewerActiveRun ? null : latestProviderFinishedRun;
}

function resolveThreadProviderSession(projection: Projection): ProviderSession | null {
  const activeRun = resolveActiveThreadRun(projection);
  const providerThreadId = activeRun?.providerThreadId ?? projection.thread.activeProviderThreadId;
  const activeProviderThread =
    providerThreadId === null
      ? null
      : (projection.providerThreads.find((thread) => thread.id === providerThreadId) ?? null);
  const attachedProviderThread =
    activeProviderThread ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.providerSessionId !== null,
    ) ??
    null;
  const sessionId = attachedProviderThread?.providerSessionId ?? null;
  if (sessionId !== null) {
    return projection.providerSessions.find((session) => session.id === sessionId) ?? null;
  }
  return (
    projection.providerSessions.findLast(
      (session) => session.status !== "stopped" && session.status !== "error",
    ) ?? null
  );
}

export function threadSteersDuringCompaction(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  return (
    resolveThreadProviderSession(projection)?.capabilities.turns.activeSteeringDuringCompaction ===
    true
  );
}

function supportsSteering(turns: OrchestrationV2ProviderCapabilities["turns"]): boolean {
  return (
    turns.supportsActiveSteering ||
    (turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

/** The server rejects a steer into a run that Stop has reached, though the run still reads as running. */
export function runStopRequested(
  projection: Pick<Projection, "turnItems"> | null | undefined,
  runId: Run["id"] | null | undefined,
): boolean {
  if (projection == null || runId == null) return false;
  return projection.turnItems.some(
    (item) =>
      item.runId === runId && item.type === "run_interrupt_request" && item.status !== "cancelled",
  );
}

export function threadCanSteer(
  projection: Projection | null,
  input: {
    readonly compactCommandIsActive: boolean;
    readonly compactionRunning: boolean;
    readonly activeRunId: Run["id"] | null | undefined;
  },
): boolean {
  const turns = projection && resolveThreadProviderSession(projection)?.capabilities.turns;
  // A steer submitted before the session attaches can wait for its provider turn.
  if (turns && !supportsSteering(turns)) return false;
  if (runStopRequested(projection, input.activeRunId)) return false;
  return !compactionBlocksSteering({
    compactCommandIsActive: input.compactCommandIsActive,
    compactionRunning: input.compactionRunning,
    steersDuringCompaction: turns?.activeSteeringDuringCompaction === true,
    run: projection?.runs.find((run) => run.id === input.activeRunId),
    messages: projection?.messages,
  });
}

export function threadSupportsProviderHandoff(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  const session = resolveThreadProviderSession(projection);
  if (session !== null) {
    return session.capabilities.sessions.supportsProviderSwitchingViaHandoff;
  }
  if (resolveActiveThreadRun(projection) !== null) return false;
  if (projection.thread.historyOrigin === "v1_import" || projection.runs.length === 0) return true;

  // Detaching a stopped session removes it from the projection. The server still
  // hands off from saved app history, which needs the source provider thread but
  // not its native ref.
  return projection.providerThreads.some(
    (thread) =>
      thread.id === projection.thread.activeProviderThreadId &&
      thread.appThreadId === projection.thread.id &&
      thread.providerInstanceId === projection.thread.modelSelection.instanceId,
  );
}

function getAutomaticCompletionMessageIds(
  projection: Pick<Projection, "messages">,
): ReadonlySet<Message["id"]> {
  return new Set(
    projection.messages
      .filter(
        (message) =>
          message.delegatedCompletion !== undefined || message.notification !== undefined,
      )
      .map((message) => message.id),
  );
}

export function getUserQueuedThreadRuns(
  projection: Pick<Projection, "runs" | "messages">,
): ReadonlyArray<Run> {
  if (!projection.runs.some((run) => run.status === "queued")) return [];

  const automaticCompletionMessageIds = getAutomaticCompletionMessageIds(projection);
  return projection.runs.filter(
    (run) => run.status === "queued" && !automaticCompletionMessageIds.has(run.userMessageId),
  );
}

export function deriveThreadQueueWorkflowState(
  projection: Projection,
  resolve: M = mFallback,
): ThreadQueueWorkflowState {
  const activeRun = resolveActiveThreadRun(projection);
  const session = resolveThreadProviderSession(projection);
  const capabilities = session?.capabilities.turns;
  const canSteer = capabilities !== undefined && supportsSteering(capabilities);
  const activeMessage = projection.messages.find(
    (message) => message.id === activeRun?.userMessageId,
  );
  const promoteSkipsCompaction =
    activeMessage !== undefined && isCompactionCommandMessage(activeMessage);
  const hasSteerableProviderTurn =
    activeRun?.status === "running" &&
    activeRun.activeAttemptId !== null &&
    projection.providerTurns.some(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
    );
  const canPromoteToSteer =
    promoteSkipsCompaction ||
    ((activeRun?.status === "preparing" || activeRun?.status === "starting") &&
      (capabilities === undefined || canSteer)) ||
    (hasSteerableProviderTurn && canSteer);
  // The server interrupts any live run for a queued command, even before its provider turn starts.
  const hasPromotableActiveRun =
    promoteSkipsCompaction ||
    activeRun?.status === "preparing" ||
    activeRun?.status === "starting" ||
    activeRun?.status === "running";
  const stopRequested = runStopRequested(projection, activeRun?.id) && !promoteSkipsCompaction;
  const activeIsMaintenance =
    activeMessage !== undefined &&
    isNativeMaintenanceCommand(activeMessage) &&
    !promoteSkipsCompaction;
  const activeSupportsInterrupt =
    capabilities === undefined || capabilities.supportsInterrupt !== false;
  const activePreparingWorktree =
    activeRun?.status === "preparing" && activeRun.workspacePreparation?.type === "worktree";
  const canInterruptForCommand =
    !stopRequested && !activeIsMaintenance && activeSupportsInterrupt && !activePreparingWorktree;
  const activeGoalStatus =
    activeRun?.providerThreadId == null
      ? null
      : (projection.providerThreads.find((candidate) => candidate.id === activeRun.providerThreadId)
          ?.goal?.status ?? null);
  const allQueuedRuns = projection.runs.filter((run) => run.status === "queued");
  const automaticCompletionMessageIds =
    allQueuedRuns.length > 0 ? getAutomaticCompletionMessageIds(projection) : null;
  // Server delivery interleaves completions by requestedAt, so an older unheld completion starts next.
  const unheldAutomaticCompletionRuns =
    automaticCompletionMessageIds === null
      ? []
      : allQueuedRuns.filter(
          (run) => run.queueHeld !== true && automaticCompletionMessageIds.has(run.userMessageId),
        );
  const userQueuedRuns =
    automaticCompletionMessageIds === null
      ? []
      : allQueuedRuns.filter((run) => !automaticCompletionMessageIds.has(run.userMessageId));
  const queuedRuns = copySorted(
    userQueuedRuns,
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  ).map((run, index) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    const goalCommand = message !== undefined ? parseGoalCommand(message) : null;
    const isCommand = goalCommand !== null || (message !== undefined && isSlashCommand(message));
    const needsOwnTurn = isCommand || run.needsOwnTurn === true;
    // A /goal that only shows the goal, or clears or pauses an inactive one, leaves the turn running.
    const goalAllowsStop =
      goalCommand === null || goalCommandStopsActiveRun(goalCommand, activeGoalStatus);
    const automaticCompletionAhead =
      unheldAutomaticCompletionRuns.length > 0 &&
      DateTime.isDateTime(run.requestedAt) &&
      unheldAutomaticCompletionRuns.some(
        (completion) =>
          DateTime.isDateTime(completion.requestedAt) &&
          DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(run.requestedAt),
      );
    const promotionAction: QueuedRunPromotionAction =
      activeRun === null
        ? "blocked"
        : promoteSkipsCompaction
          ? "interrupt_and_run"
          : run.freshContext === true
            ? "blocked"
            : needsOwnTurn
              ? hasPromotableActiveRun &&
                canInterruptForCommand &&
                goalAllowsStop &&
                !automaticCompletionAhead
                ? "interrupt_and_run"
                : index > 0
                  ? "move_first"
                  : "blocked"
              : hasPromotableActiveRun && canPromoteToSteer && !stopRequested
                ? "steer"
                : "blocked";
    const stopBlocksPromotion =
      hasPromotableActiveRun &&
      promotionAction === "blocked" &&
      (run.freshContext !== true || promoteSkipsCompaction) &&
      (needsOwnTurn ? !canInterruptForCommand && goalAllowsStop : canPromoteToSteer);
    return {
      run,
      // A queued guest message shows the guest's words; the agent still gets the attributed text.
      text: message?.context?.guest?.text ?? message?.text ?? resolve(msg("Queued message")),
      attachments: message?.attachments ?? [],
      messageId: run.userMessageId,
      stopBlocksPromotion,
      promotionAction,
      ...(message?.context ? { context: message.context } : {}),
      ...(message ? { message } : {}),
    };
  });

  return {
    activeRun,
    queuedRuns,
    isHeld: projection.runs.some((run) => run.status === "queued" && run.queueHeld === true),
    canSendNow:
      activeRun === null &&
      projection.thread.archivedAt == null &&
      projection.thread.deletedAt == null,
    canPromoteToSteer,
    promoteSkipsCompaction,
    stopRequested,
  };
}

export function canForkProjectedAssistantItem(input: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly capabilities?: OrchestrationV2ProviderCapabilities | undefined;
}): boolean {
  const item = input.projectedItem.item;
  if (item.type !== "assistant_message" || item.runId === null || item.status !== "completed") {
    return false;
  }
  if (input.capabilities === undefined) {
    // Historical and inherited rows may outlive their provider-session record.
    // Keep the portable server-side fallback available when capability evidence
    // is absent; a known incapable provider is rejected below.
    return true;
  }
  const capabilities = input.capabilities;
  const canForkNatively =
    capabilities.threads.canForkThread &&
    capabilities.threads.canForkFromTurn &&
    capabilities.identity.nativeThreadIds === "strong";
  return canForkNatively || capabilities.context.supportsFullThreadHandoff;
}

export function canDetachThreadProviderSession(projection: Projection): boolean {
  const session = resolveThreadProviderSession(projection);
  return session !== null && session.status !== "stopped" && session.status !== "error";
}

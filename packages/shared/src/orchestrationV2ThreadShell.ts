import {
  idleCompactionOf,
  isProviderNativeSubagentThread,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ProjectedTurnItem,
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { pendingGuestMessageCount } from "@t3tools/contracts/guestShare";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RunId, RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import { createOrchestrationV2TurnItemVisibility } from "./orchestrationV2Timeline.ts";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
  deriveRunningSubagentCount,
  deriveWorkflowAgentCounts,
} from "./orchestrationV2PendingBackgroundWork.ts";
import {
  latestRootProviderFailure,
  latestUnheldRun,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
} from "./orchestrationV2ThreadError.ts";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "./toolOutput.ts";

export function activeLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  return projection.turnItems.filter(isVisible).map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

export function pendingRuntimeRequestSummary(
  request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if (request === null) return null;
  return {
    id: request.id,
    kind: request.kind,
    createdAt: request.createdAt,
    blocking: request.responseCapability.type !== "message",
  };
}

export function secretRequestAsPendingInput(
  item: OrchestrationV2TurnItem | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if ((item?.type !== "secret_request" && item?.type !== "link_request") || item.nodeId === null)
    return null;
  return {
    id: RuntimeRequestId.make(item.id),
    kind: "user_input",
    createdAt: item.startedAt ?? item.updatedAt,
    blocking: true,
    userOnly: true,
  };
}

/**
 * A secret card is answered while its agent waits in the run. A link card's
 * agent asked without waiting, so the card waits on the user after its run,
 * until the user writes in the thread again or a later run completes, either of
 * which moves past it. The shell SQL checks the later run in its link queries.
 */
const waitsOnUser = (
  item: OrchestrationV2TurnItem,
  liveRunIds: ReadonlySet<RunId>,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
  latestCompletedRunRequestedAt: DateTime.Utc | null,
) =>
  (item.type === "link_request" &&
    linkCardStillAsks(item, latestUserAuthoredMessageAt) &&
    linkCardStillAsks(item, latestCompletedRunRequestedAt)) ||
  (item.type === "secret_request" && item.runId !== null && liveRunIds.has(item.runId));

export const linkCardStillAsks = (item: OrchestrationV2TurnItem, movedOnAt: DateTime.Utc | null) =>
  movedOnAt === null || !DateTime.isGreaterThan(movedOnAt, item.startedAt ?? item.updatedAt);

/**
 * A provider-native subagent thread never gets runs; its work is a runless root turn whose status
 * follows the subagent, so the shell presents that turn as its activity.
 */
export const runlessWorkActivityStatus = (
  status: string | null,
): NonNullable<OrchestrationV2ThreadShell["activityRunStatus"]> | null =>
  status === "pending" ? "starting" : status === "running" || status === "waiting" ? status : null;

/**
 * The shell row a thread's projection presents, as ProjectionStore serves it. `threadPullRequestsOf`
 * reads the thread's pull request links with the caller's source control registry.
 */
export function threadShellFromProjection(
  projection: OrchestrationV2ThreadProjection,
  threadPullRequestsOf: (
    thread: OrchestrationV2ThreadProjection["thread"],
  ) => OrchestrationV2ThreadShell["pullRequests"],
): OrchestrationV2ThreadShell {
  const providerSession =
    projection.providerSessions
      .filter((session) => session.providerInstanceId === projection.thread.providerInstanceId)
      .slice()
      .sort(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0] ?? null;
  // T3 Code's own idle compactions stay out of the shell unless they fail, so thread lists,
  // notifications and the relay keep presenting the user's last turn.
  const runs = projection.runs.filter((run) => !isSilentRunForShell(run, projection));
  const latestRun =
    usageLimitRunPresentedAsLatest(
      runs,
      projection.turnItems,
      providerSession?.lastError ?? null,
    ) ?? latestUnheldRun(runs);
  const activeRun =
    runs
      .filter(isInterruptibleRunForShell)
      .slice()
      .sort((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const activityRun =
    runs
      .filter(isActivityRunForShell)
      .slice()
      .sort((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const liveRunIds = new Set(runs.filter(isActivityRunForShell).map((run) => run.id));
  const runlessWork =
    activityRun === null && isProviderNativeSubagentThread(projection.thread)
      ? (projection.nodes.findLast((node) => node.kind === "root_turn" && node.runId === null) ??
        null)
      : null;
  const runlessWorkStatus = runlessWorkActivityStatus(runlessWork?.status ?? null);
  let pendingRuntimeRequest = pendingRuntimeRequestSummary(
    projection.runtimeRequests
      .filter((request) => request.status === "pending")
      .slice()
      .sort(
        (left, right) =>
          Number(left.kind === "user_input") - Number(right.kind === "user_input") ||
          DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
      )[0] ?? null,
  );

  const userMessages = projection.messages
    .filter((message) => message.role === "user" && idleCompactionOf(message) === undefined)
    .slice()
    .sort(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
  const latestUserAuthoredMessageAt =
    userMessages.find(
      (message) => message.createdBy === "user" && message.scheduledTaskId === undefined,
    )?.updatedAt ?? null;
  const latestCompletedRunRequestedAt =
    runs
      .filter((run) => run.status === "completed")
      .slice()
      .sort(
        (left, right) =>
          DateTime.toEpochMillis(right.requestedAt) - DateTime.toEpochMillis(left.requestedAt),
      )[0]?.requestedAt ?? null;
  if (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") {
    const waitingCard = secretRequestAsPendingInput(
      projection.turnItems
        .filter(
          (item) =>
            item.status === "waiting" &&
            waitsOnUser(
              item,
              liveRunIds,
              latestUserAuthoredMessageAt,
              latestCompletedRunRequestedAt,
            ),
        )
        .slice()
        .sort(
          (left, right) =>
            DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
        )[0] ?? null,
    );
    if (
      waitingCard !== null &&
      (pendingRuntimeRequest === null ||
        DateTime.toEpochMillis(waitingCard.createdAt) >=
          DateTime.toEpochMillis(pendingRuntimeRequest.createdAt))
    ) {
      pendingRuntimeRequest = waitingCard;
    }
  }
  const latestUserMessage = userMessages[0] ?? null;
  const pendingBackgroundTasks = derivePendingBackgroundWork({
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs,
    pullRequests: projection.thread.pullRequests,
  });
  const runningSubagentCount = deriveRunningSubagentCount({
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs,
    workflowAgents: deriveWorkflowAgentCounts(projection.subagents),
  });
  return {
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    pullRequests: threadPullRequestsOf(projection.thread),
    ...(projection.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: projection.thread.linkedPullRequest }),
    ...(projection.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: projection.thread.branchPullRequest }),
    ...(projection.thread.issues === undefined ? {} : { issues: projection.thread.issues }),
    ...(projection.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: projection.thread.activeOrderKey }),
    ...(projection.thread.activeOrderKey == null
      ? {}
      : { activeOrderAt: projection.thread.activeOrderAt ?? null }),
    lineage: projection.thread.lineage,
    forkedFrom: projection.thread.forkedFrom,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    ...(projection.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: projection.thread.historyOrigin }),
    ...(projection.thread.linkOrigin === undefined
      ? {}
      : { linkOrigin: projection.thread.linkOrigin }),
    ...(projection.thread.delegatedFrom === undefined
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    ...(projection.thread.workflowRun === undefined
      ? {}
      : { workflowRun: projection.thread.workflowRun }),
    ...(projection.thread.handoff === undefined ? {} : { handoff: projection.thread.handoff }),
    ...(projection.thread.movedFrom === undefined
      ? {}
      : { movedFrom: projection.thread.movedFrom }),
    latestRunId: latestRun?.id ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    latestRunStopRequested:
      latestRun != null &&
      projection.turnItems.some(
        (item) =>
          item.runId === latestRun.id &&
          item.type === "run_interrupt_request" &&
          item.status !== "cancelled",
      ),
    latestRunBackgroundWake:
      latestRun != null && isBackgroundWakeRunForShell(latestRun, projection),
    latestRunQuiet: latestRun != null && isQuietRunForShell(latestRun, projection),
    latestRunPermissionDenied:
      latestRun?.status === "completed" && latestRun.permissionDenied === true,
    activeRunId: activeRun?.id ?? null,
    blockedOnThreadWait: deriveBlockedOnThreadWait({ activeRun, turnItems: projection.turnItems }),
    // Every run, silent and held ones too, as ThreadHandoff.start checks them.
    ...(projection.runs.some((run) =>
      ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
    )
      ? { handoffBlocked: true as const }
      : {}),
    activityRunStatus: activityRun?.status ?? runlessWorkStatus,
    activityRunStartedAt:
      activityRun !== null
        ? orchestrationV2RunWorkStartedAt(activityRun)
        : runlessWorkStatus === null
          ? null
          : (runlessWork?.startedAt ?? null),
    status: latestRun?.status ?? "idle",
    ...threadErrorSummary(
      latestRootProviderFailure(latestRun, projection.turnItems),
      providerSession?.lastError ?? null,
    ),
    pendingRuntimeRequest,
    pendingGuestMessageCount: pendingGuestMessageCount(projection.thread.guestShare),
    // Thread detail owns message bodies. Keeping them out of shell rows makes
    // initial hydration and streaming updates independent of transcript size.
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessage?.updatedAt ?? null,
    latestUserAuthoredMessageAt,
    hasActionableProposedPlan: projection.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    ),
    pendingBackgroundTasks: [...pendingBackgroundTasks],
    ...(runningSubagentCount > 0 || pendingBackgroundTasks.some((task) => task.kind === "subagent")
      ? { runningSubagentCount }
      : {}),
    providerInstanceHistory: providerInstanceHistoryForShell({
      threadId: projection.thread.id,
      providerThreads: projection.providerThreads,
    }),
    goal: activeProviderGoalForShell(
      projection.providerThreads,
      projection.thread.activeProviderThreadId,
    ),
    itemCount: activeLocalTurnItems(projection).length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: projection.thread.createdAt,
    updatedAt: projection.thread.updatedAt,
    archivedAt: projection.thread.archivedAt,
    settledOverride: projection.thread.settledOverride,
    settledAt: projection.thread.settledAt,
    unsettledAt: projection.thread.unsettledAt ?? null,
    snoozedUntil: projection.thread.snoozedUntil ?? null,
    snoozedAt: projection.thread.snoozedAt ?? null,
    pinnedAt: projection.thread.pinnedAt ?? null,

    autoSettleDisabledAt: projection.thread.autoSettleDisabledAt ?? null,
    pinOrderKey: projection.thread.pinOrderKey ?? null,
    ...(projection.thread.group ? { group: projection.thread.group } : {}),
    ...(projection.thread.captain ? { captain: projection.thread.captain } : {}),
    ...(projection.thread.tags?.length ? { tags: projection.thread.tags } : {}),
    ...(projection.thread.toolOverrides === undefined
      ? {}
      : { toolOverrides: projection.thread.toolOverrides }),
    lastResultAt: projection.thread.lastResultAt ?? null,
    lastVisitedAt: projection.thread.lastVisitedAt,
    opens: projection.thread.opens ?? null,
    titleRegeneration: projection.thread.titleRegeneration ?? null,
    lastTitleRegeneration: projection.thread.lastTitleRegeneration ?? null,
    limitRecovery: projection.thread.limitRecovery ?? null,
    deletedAt: projection.thread.deletedAt,
  };
}

export function providerInstanceHistoryForShell(input: {
  readonly threadId: ThreadId;
  readonly providerThreads: ReadonlyArray<
    OrchestrationV2ThreadProjection["providerThreads"][number]
  >;
}): ReadonlyArray<ProviderInstanceId> {
  const history: Array<ProviderInstanceId> = [];
  for (const providerThread of input.providerThreads
    .filter((thread) => thread.appThreadId === input.threadId && thread.ownerNodeId === null)
    .slice()
    .sort(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
        left.id.localeCompare(right.id),
    )) {
    if (!history.includes(providerThread.providerInstanceId)) {
      history.push(providerThread.providerInstanceId);
    }
  }
  return history;
}

export function activeProviderGoalForShell(
  providerThreads: ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>,
  activeProviderThreadId: OrchestrationV2ThreadProjection["thread"]["activeProviderThreadId"],
): OrchestrationV2ThreadShell["goal"] {
  return providerThreads.find((thread) => thread.id === activeProviderThreadId)?.goal ?? null;
}

export function isSilentRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
): boolean {
  return (
    run.status !== "failed" &&
    projection.messages.some(
      (message) => message.id === run.userMessageId && idleCompactionOf(message) !== undefined,
    ) &&
    !projection.turnItems.some(
      (item) => item.runId === run.id && item.type === "compaction" && item.status === "failed",
    )
  );
}

const BACKGROUND_WAKE_SOURCE_KINDS = new Set(["background_task", "command", "monitor"]);

function isBackgroundWakeRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return (
    message?.delegatedCompletion === undefined &&
    // Only progress wakes; a terminal one ("Command … finished") is the work reporting its end.
    message?.notification?.outcome === "updated" &&
    BACKGROUND_WAKE_SOURCE_KINDS.has(message.notification.source.kind) &&
    // A follow-up the user steered into the wake makes the run theirs.
    !projection.messages.some(
      (candidate) => candidate.runId === run.id && candidate.createdBy === "user",
    )
  );
}

/**
 * A scheduled task run that completed and said nothing: no text, attachment, steer, output,
 * sent message or rendered page. A captain's own text is hidden, so only a sent message counts.
 */
export function isQuietRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages" | "turnItems">,
): boolean {
  const showedSomething = projection.turnItems.some(
    (item) =>
      item.runId === run.id &&
      item.type === "dynamic_tool" &&
      item.status === "completed" &&
      isToolReply(item),
  );
  if (projection.thread.captain != null) return run.status === "completed" && !showedSomething;
  return (
    !showedSomething &&
    run.status === "completed" &&
    run.output === undefined &&
    projection.messages.some(
      (message) => message.id === run.userMessageId && message.scheduledTaskId !== undefined,
    ) &&
    !projection.messages.some(
      (message) =>
        message.runId === run.id &&
        message.id !== run.userMessageId &&
        (message.text.trim() !== "" || message.attachments.length > 0),
    )
  );
}

/** A tool call that showed the user a message or page, which counts as the run's reply. */
export function isToolReply(item: { readonly toolName: string | null; readonly output?: unknown }) {
  return sentMessageFromToolItem(item) !== undefined || htmlRenderFromToolItem(item) !== undefined;
}

export function isInterruptibleRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

export type ShellActivityRunStatus = "preparing" | "running" | "starting" | "waiting";

export function isActivityRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
): run is OrchestrationV2ThreadProjection["runs"][number] & {
  readonly status: ShellActivityRunStatus;
} {
  return isInterruptibleRunForShell(run) || run.status === "waiting";
}

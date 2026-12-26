import type { MessageId, RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { isLiveSubagentTurnItem } from "@t3tools/client-runtime/state/subagentRuntime";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineRow, TimelineLatestRun } from "./MessagesTimeline.logic";
import { userMessagePreview } from "./timelineMinimapItems";

export type TaskAccordionStatus = "active" | "failed" | "interrupted" | "completed";

export type TaskAccordionRun = Pick<OrchestrationV2Run, "id" | "ordinal"> & {
  readonly status?: OrchestrationV2Run["status"];
  readonly userMessageId?: MessageId;
  readonly manualContinuationOfRunId?: RunId | undefined;
  readonly restartContinuationOfRunId?: RunId | undefined;
  readonly usageLimitContinuationOfRunId?: RunId | undefined;
};

export interface TaskHeaderRow {
  readonly kind: "task-header";
  readonly id: string;
  readonly taskId: string;
  readonly createdAt: string;
  readonly status: TaskAccordionStatus;
  readonly expanded: boolean;
  readonly promptText: string;
  readonly promptPreview: string | null;
  readonly assistantPreview: string | null;
  readonly retryCount: number;
  readonly steerCount: number;
  readonly historyEndOrdinal?: number | undefined;
}

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

function continuationParentOf(run: TaskAccordionRun): RunId | undefined {
  return (
    run.manualContinuationOfRunId ??
    run.restartContinuationOfRunId ??
    run.usageLimitContinuationOfRunId
  );
}

function buildRunProvenance(runs: ReadonlyArray<TaskAccordionRun> | undefined) {
  const runById = new Map<RunId, TaskAccordionRun>();
  const childrenByRoot = new Map<RunId, TaskAccordionRun[]>();
  const rootCache = new Map<RunId, RunId>();

  if (!runs || runs.length === 0) {
    return {
      runById,
      childrenByRoot,
      rootRunId: (runId: RunId) => runId,
      isContinuation: (_runId: RunId) => false,
    };
  }

  for (const run of runs) {
    runById.set(run.id, run);
  }

  const rootRunId = (runId: RunId): RunId => {
    const cached = rootCache.get(runId);
    if (cached !== undefined) return cached;
    const visited = new Set<RunId>();
    let current = runId;
    while (!visited.has(current)) {
      visited.add(current);
      const run = runById.get(current);
      const parent = run ? continuationParentOf(run) : undefined;
      if (!parent || visited.has(parent)) break;
      current = parent;
    }
    for (const id of visited) rootCache.set(id, current);
    return current;
  };

  for (const run of runs) {
    const root = rootRunId(run.id);
    const list = childrenByRoot.get(root) ?? [];
    list.push(run);
    childrenByRoot.set(root, list);
  }

  const isContinuation = (runId: RunId): boolean => {
    const run = runById.get(runId);
    return run !== undefined && continuationParentOf(run) !== undefined;
  };

  return { runById, childrenByRoot, rootRunId, isContinuation };
}

function isSteerMessage(message: { readonly inputIntent?: string | undefined }): boolean {
  return message.inputIntent === "steer" || message.inputIntent === "promoted_queued_to_steer";
}

function rowRunIds(row: MessagesTimelineRow): RunId[] {
  switch (row.kind) {
    case "message":
    case "assistant-meta":
      return row.message.runId ? [row.message.runId] : [];
    case "turn-fold":
    case "attempt-fold":
      return [row.runId];
    case "work-toggle":
      return row.runId ? [row.runId] : [];
    case "work":
    case "work-live": {
      const ids = new Set<RunId>();
      for (const entry of row.groupedEntries) {
        if (entry.runId) ids.add(entry.runId);
      }
      return [...ids];
    }
    case "event":
      return row.projectedItem.item.runId ? [row.projectedItem.item.runId] : [];
    case "proposed-plan":
      return row.proposedPlan.runId ? [row.proposedPlan.runId] : [];
    default:
      return [];
  }
}

function rowHasPendingApproval(
  row: MessagesTimelineRow,
  pendingApprovalRequestIds: ReadonlySet<RuntimeRequestId> | undefined,
): boolean {
  if (!pendingApprovalRequestIds || pendingApprovalRequestIds.size === 0) return false;
  if (row.kind !== "work" && row.kind !== "work-live") return false;
  return row.groupedEntries.some((entry) => {
    const item = entry.projectedItem?.item;
    return item?.type === "approval_request" && pendingApprovalRequestIds.has(item.requestId);
  });
}

function rowIsActiveSignal(row: MessagesTimelineRow): boolean {
  if (row.kind === "working" || row.kind === "thinking") return true;
  if (row.kind === "work-live" && row.active) return true;
  if (row.kind === "context-compaction" && row.active) return true;
  if (row.kind === "message" && row.message.streaming) return true;
  if (row.kind === "event") {
    const items = row.subagents ?? [row.projectedItem];
    if (
      items.some(
        (projected) => projected.item.type === "subagent" && isLiveSubagentTurnItem(projected.item),
      )
    ) {
      return true;
    }
  }
  return false;
}

function isSectionBoundaryDivider(row: MessagesTimelineRow): boolean {
  if (row.kind === "context-compaction") return true;
  if (row.kind === "event" && row.projectedItem.item.type === "handoff") return true;
  return false;
}

function rowHasTerminalFailure(row: MessagesTimelineRow): boolean {
  if (row.kind === "event") {
    const item = row.projectedItem.item;
    return item.type === "error" && item.status === "failed" && item.parentItemId === null;
  }
  if (row.kind === "work") {
    return row.groupedEntries.some((entry) => {
      const item = entry.projectedItem?.item;
      return (
        (item?.type === "error" && item.status === "failed" && item.parentItemId === null) ||
        entry.sourceActivityKind === "runtime.error"
      );
    });
  }
  return false;
}

function rowIsSystemResumeNotification(row: MessagesTimelineRow): boolean {
  if (row.kind !== "work") return false;
  return row.groupedEntries.some((entry) => {
    const item = entry.projectedItem?.item;
    return (
      item?.type === "notification" &&
      item.source.kind === "system" &&
      (item.summary === "Resumed thread" ||
        item.summary === "Retrying after a retryable error" ||
        item.summary === "Retrying swarm lead after a retryable error")
    );
  });
}

function rowHistoryEndOrdinal(row: MessagesTimelineRow): number | undefined {
  switch (row.kind) {
    case "message":
      return row.projectedItem?.item.ordinal;
    case "event":
      return row.subagents?.at(-1)?.item.ordinal ?? row.projectedItem.item.ordinal;
    case "work":
    case "work-live":
      return row.groupedEntries.findLast((entry) => entry.projectedItem)?.projectedItem?.item
        .ordinal;
    default:
      return row.historyEndOrdinal;
  }
}

interface TaskSection {
  readonly taskId: string;
  readonly userRow: Extract<MessagesTimelineRow, { kind: "message" }>;
  readonly rootRunId: RunId | null;
  readonly rows: MessagesTimelineRow[];
}

export function findTaskIdForEntryId(input: {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly runs?: ReadonlyArray<TaskAccordionRun> | undefined;
  readonly entryId: string;
}): string | null {
  const provenance = buildRunProvenance(input.runs);
  let currentTaskId: string | null = null;
  let currentRootRunId: RunId | null = null;

  for (const entry of input.timelineEntries) {
    if (
      entry.kind === "message" &&
      entry.message.role === "user" &&
      !isSteerMessage(entry.message) &&
      !isCompactionCommandMessage(entry.message)
    ) {
      const runId = entry.message.runId ?? null;
      const root = runId ? provenance.rootRunId(runId) : null;
      const isRetryOfCurrent =
        runId !== null &&
        (provenance.isContinuation(runId) ||
          (currentRootRunId !== null && root === currentRootRunId));
      if (!isRetryOfCurrent) {
        currentTaskId = entry.message.id;
        currentRootRunId = root;
      }
    }
    if (
      entry.id === input.entryId ||
      (entry.kind === "message" && entry.message.id === input.entryId)
    ) {
      return currentTaskId;
    }
  }
  return null;
}

export function applyTaskAccordion(input: {
  readonly rows: MessagesTimelineRow[];
  readonly runs?: ReadonlyArray<TaskAccordionRun> | undefined;
  readonly latestRun?: TimelineLatestRun | null | undefined;
  readonly runningRunId?: RunId | null | undefined;
  readonly isWorking: boolean;
  readonly pendingApprovalRequestIds?: ReadonlySet<RuntimeRequestId> | undefined;
  readonly taskFoldOverrides?: ReadonlyMap<string, boolean> | undefined;
  readonly forcedExpandedTaskIds?: ReadonlySet<string> | undefined;
}): MessagesTimelineRow[] {
  const { rows } = input;
  if (rows.length === 0) return rows;

  const provenance = buildRunProvenance(input.runs);
  const prefixRows: MessagesTimelineRow[] = [];
  const sections: TaskSection[] = [];

  for (const row of rows) {
    const isTaskStartUserMessage =
      row.kind === "message" &&
      row.message.role === "user" &&
      !isSteerMessage(row.message) &&
      !isCompactionCommandMessage(row.message);

    if (isTaskStartUserMessage) {
      const runId = row.message.runId ?? null;
      const root = runId ? provenance.rootRunId(runId) : null;
      const current = sections.at(-1);
      const isRetryOfCurrent =
        current !== undefined &&
        runId !== null &&
        (provenance.isContinuation(runId) ||
          (current.rootRunId !== null && root === current.rootRunId));

      if (!isRetryOfCurrent) {
        sections.push({
          taskId: row.message.id,
          userRow: row,
          rootRunId: root,
          rows: [row],
        });
        continue;
      }
    }

    const current = sections.at(-1);
    if (current) {
      current.rows.push(row);
    } else {
      prefixRows.push(row);
    }
  }

  // Keep single-task timelines clean with zero accordion chrome.
  if (sections.length < 2) {
    return rows;
  }

  const nextRows: MessagesTimelineRow[] = [...prefixRows];

  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]!;
    const isLatest = index === sections.length - 1;

    const sectionRunIds = new Set<RunId>();
    const sectionRootRunIds = new Set<RunId>();
    if (section.rootRunId) sectionRootRunIds.add(section.rootRunId);

    for (const member of section.rows) {
      for (const runId of rowRunIds(member)) {
        sectionRunIds.add(runId);
        sectionRootRunIds.add(provenance.rootRunId(runId));
      }
    }

    const chainRuns: TaskAccordionRun[] = [];
    const seenChainRunIds = new Set<RunId>();
    for (const rootId of sectionRootRunIds) {
      for (const run of provenance.childrenByRoot.get(rootId) ?? []) {
        if (run.status !== "rolled_back" && !seenChainRunIds.has(run.id)) {
          seenChainRunIds.add(run.id);
          chainRuns.push(run);
        }
      }
    }
    for (const runId of sectionRunIds) {
      const run = provenance.runById.get(runId);
      if (run && run.status !== "rolled_back" && !seenChainRunIds.has(run.id)) {
        seenChainRunIds.add(run.id);
        chainRuns.push(run);
      }
    }
    chainRuns.sort((a, b) => a.ordinal - b.ordinal);
    const latestChainRun = chainRuns.at(-1);

    const hasPendingApproval = section.rows.some((member) =>
      rowHasPendingApproval(member, input.pendingApprovalRequestIds),
    );
    const hasActiveRow = section.rows.some(rowIsActiveSignal);
    const matchesRunningRun =
      input.runningRunId != null &&
      (sectionRunIds.has(input.runningRunId) ||
        sectionRootRunIds.has(provenance.rootRunId(input.runningRunId)));
    const matchesLatestRun =
      input.latestRun != null &&
      (sectionRunIds.has(input.latestRun.runId) ||
        sectionRootRunIds.has(provenance.rootRunId(input.latestRun.runId)));

    const latestRunStatus =
      latestChainRun?.status ?? (matchesLatestRun ? input.latestRun?.status : undefined);

    let lastAssistantIndex = -1;
    let lastFailureIndex = -1;
    let lastInterruptIndex = -1;
    let assistantPreview: string | null = null;
    let steerCount = 0;
    let systemResumeCount = 0;

    for (let i = 0; i < section.rows.length; i += 1) {
      const member = section.rows[i]!;
      if (
        member.kind === "message" &&
        member.message.role === "user" &&
        isSteerMessage(member.message)
      ) {
        steerCount += 1;
      }
      if (
        member.kind === "message" &&
        member.message.role === "assistant" &&
        /\S/.test(member.message.text)
      ) {
        lastAssistantIndex = i;
        assistantPreview = member.message.text;
      }
      if (rowHasTerminalFailure(member)) {
        lastFailureIndex = i;
      }
      if (member.kind === "event" && member.projectedItem.item.type === "run_interrupt_result") {
        lastInterruptIndex = i;
      }
      if (rowIsSystemResumeNotification(member)) {
        systemResumeCount += 1;
      }
    }

    const continuationRunCount = chainRuns.filter((run) =>
      provenance.isContinuation(run.id),
    ).length;
    const retryCount = Math.max(continuationRunCount, systemResumeCount);

    let status: TaskAccordionStatus;
    if (
      hasPendingApproval ||
      hasActiveRow ||
      (input.isWorking && (isLatest || matchesRunningRun)) ||
      (latestRunStatus !== undefined && ACTIVE_RUN_STATUSES.has(latestRunStatus))
    ) {
      status = "active";
    } else if (
      latestRunStatus === "failed" ||
      (latestRunStatus !== "completed" && lastFailureIndex > lastAssistantIndex)
    ) {
      status = "failed";
    } else if (
      latestRunStatus === "interrupted" ||
      latestRunStatus === "cancelled" ||
      (latestRunStatus !== "completed" && lastInterruptIndex > lastAssistantIndex)
    ) {
      status = "interrupted";
    } else {
      status = "completed";
    }

    const forcedOpen =
      hasPendingApproval || input.forcedExpandedTaskIds?.has(section.taskId) === true;
    const manualOverride = input.taskFoldOverrides?.get(section.taskId);
    const defaultExpanded = status === "active" || status === "failed" || isLatest;
    const expanded = forcedOpen ? true : (manualOverride ?? defaultExpanded);

    const rawPrompt = isAttachmentOnlyBootstrapPrompt(section.userRow.message.text)
      ? ""
      : section.userRow.message.text;
    const promptPreview = rawPrompt ? userMessagePreview(rawPrompt) : null;

    let lastOrdinal: number | undefined;
    for (let i = section.rows.length - 1; i >= 0; i -= 1) {
      const ord = rowHistoryEndOrdinal(section.rows[i]!);
      if (ord !== undefined) {
        lastOrdinal = ord;
        break;
      }
    }

    const headerRow: TaskHeaderRow = {
      kind: "task-header",
      id: `task-header:${section.taskId}`,
      taskId: section.taskId,
      createdAt: section.userRow.createdAt,
      status,
      expanded,
      promptText: rawPrompt,
      promptPreview,
      assistantPreview: expanded ? null : assistantPreview,
      retryCount,
      steerCount,
      historyEndOrdinal: expanded ? rowHistoryEndOrdinal(section.userRow) : lastOrdinal,
    };

    nextRows.push(headerRow);
    if (expanded) {
      nextRows.push(...section.rows);
    } else {
      for (const member of section.rows) {
        if (isSectionBoundaryDivider(member)) {
          nextRows.push(member);
        }
      }
    }
  }

  return nextRows;
}

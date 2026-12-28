import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/shell";
import {
  deriveLatestThreadRun,
  deriveProviderSubagentStatus,
  deriveResumableRunId,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadPendingBackgroundTasks,
  deriveThreadStructureRuntime,
  makeBackgroundWorkTurnItemsSelector,
  type ProviderDrivers,
} from "@t3tools/client-runtime/state/thread-execution";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { stopRequestedRunIds } from "@t3tools/client-runtime/state/thread-workflows";
import { isCompleteTurnItemRow } from "@t3tools/client-runtime/state/threads";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { hasThreadStartCheckpoint } from "../ChatView.logic";
import { isPendingRequestItem } from "./pendingRequestItems";

// ChatView reads these through useThreadStructureValue and useQuietThreadVisibleTurnItemsValue,
// which hold each result while it is equal. A tool call's start and finish replace rows and
// nodes, so reading the rows themselves would render the whole chat screen for each one.

type Rows = ReadonlyArray<ThreadStructureVisibleTurnItem>;

type LastErrorRowItem = Pick<ThreadStructureVisibleTurnItem["item"], "id" | "type">;

/** An error's source starts with the id of the row that reports it, when it has one. */
export function lastErrorHasRow(
  structure: { readonly visibleTurnItems: ReadonlyArray<{ readonly item: LastErrorRowItem }> },
  source: string | null,
): boolean {
  return (
    source !== null &&
    structure.visibleTurnItems.some(
      ({ item }) => item.type === "error" && source.startsWith(`${item.id}@`),
    )
  );
}

function deriveRunState(structure: ThreadStructure | null, providers: ProviderDrivers | undefined) {
  if (structure === null) return null;
  const runtime = deriveThreadStructureRuntime(structure);
  return {
    latestRun: deriveLatestThreadRun(structure),
    activityRun: deriveThreadActivityRun(structure, providers),
    runtime,
    lastErrorShownInChat: lastErrorHasRow(structure, runtime?.lastErrorSource ?? null),
    runlessWorkStartedAt: deriveRunlessWorkStartedAt(structure),
    providerSubagentStatus: deriveProviderSubagentStatus(structure),
    resumableRunId: deriveResumableRunId(structure, runtime),
  };
}

type RunStateSelector = (structure: ThreadStructure | null) => ReturnType<typeof deriveRunState>;

const selectRunStateWithoutProviders: RunStateSelector = (structure) =>
  deriveRunState(structure, undefined);
const runStateSelectors = new WeakMap<ProviderDrivers, RunStateSelector>();

/** One selector per provider list, so the list's identity decides when the value is re-read. */
export function runStateSelector(providers: ProviderDrivers | undefined): RunStateSelector {
  if (providers === undefined) return selectRunStateWithoutProviders;
  let select = runStateSelectors.get(providers);
  if (select === undefined) {
    select = (structure) => deriveRunState(structure, providers);
    runStateSelectors.set(providers, select);
  }
  return select;
}

export const selectRowCounts = (structure: ThreadStructure | null) =>
  structure === null
    ? null
    : {
        itemCount: structure.turnItems.length,
        visibleItemCount: structure.visibleTurnItems.length,
      };

export const selectPendingRequests = (structure: ThreadStructure | null) =>
  structure === null ? null : derivePendingThreadRequests(structure);

/** Open requests asked in this thread; an inherited one is answered where it was asked. */
export const selectPendingRequestItems = (rows: Rows) =>
  rows.flatMap(({ item, visibility }) =>
    visibility === "local" && isPendingRequestItem(item) ? [item] : [],
  );

export const selectStopRequestedRunIds = (structure: ThreadStructure | null) =>
  stopRequestedRunIds(structure);

export const selectPendingBackgroundTasks = (structure: ThreadStructure | null) =>
  deriveThreadPendingBackgroundTasks(structure);

export const selectHasLiveSubagents = (structure: ThreadStructure | null) =>
  structure?.turnItems.some(
    (item) => item.type === "subagent" && isOrchestrationV2WorkActive(item.status),
  ) ?? false;

/**
 * The pill also lists a live run's subagents, and finds that run by the last item that has one.
 * The run's first item stands in for it, since the last changes with every tool call.
 */
export function makeDockTurnItemsSelector(
  tasks: Parameters<typeof makeBackgroundWorkTurnItemsSelector>[0],
) {
  const selectTaskItems = makeBackgroundWorkTurnItemsSelector(tasks);
  return (structure: ThreadStructure | null): ThreadStructure["turnItems"] => {
    if (structure === null) return [];
    const { turnItems } = structure;
    const taskItems = new Set(selectTaskItems(structure));
    const lastRunId = turnItems.findLast((item) => item.runId !== null)?.runId;
    const runItem = turnItems.find((item) => item.runId === lastRunId);
    return [
      ...turnItems.filter((item) => item.type === "subagent" || taskItems.has(item)),
      ...(lastRunId != null && runItem ? [runItem] : []),
    ];
  };
}

export const selectRetryableWorkspacePreparationRunIds = (structure: ThreadStructure | null) =>
  [...workspacePreparationRetryRunIds(structure?.runs ?? [], structure?.turnItems ?? [])].join(
    "\n",
  );

export const selectThreadStartCheckpointInFullHistory = (structure: ThreadStructure | null) =>
  hasThreadStartCheckpoint(structure, false);
export const selectThreadStartCheckpointInPagedHistory = (structure: ThreadStructure | null) =>
  hasThreadStartCheckpoint(structure, true);

/**
 * What the pending handoff reads: the runs, whether any row is loaded (one kept row stands for
 * that), and user messages of scheduled tasks, which it looks for only under an unstarted fresh run.
 */
export const selectPendingHandoffSource = (structure: ThreadStructure | null) => {
  if (structure === null) return null;
  const latest = structure.runs.findLast((run) => run.status !== "rolled_back");
  const scheduled =
    latest?.freshContext === true && latest.startedAt === null
      ? structure.visibleTurnItems.filter(
          ({ item }) => item.type === "user_message" && item.scheduledTaskId !== undefined,
        )
      : [];
  return {
    runs: structure.runs,
    visibleTurnItems: scheduled.length === 0 ? structure.visibleTurnItems.slice(0, 1) : scheduled,
  };
};

/** User messages and question cards: every row ChatView reads unless it anchors or shows feedback. */
export const selectConversationRows = (rows: Rows) =>
  rows.filter(
    (row): row is OrchestrationV2ProjectedTurnItem =>
      isCompleteTurnItemRow(row) &&
      (row.item.type === "user_message" || row.item.type === "user_input_request"),
  );

export const selectCompactionRows = (rows: Rows) =>
  rows.filter((row) => row.item.type === "compaction");

export const selectHasDeferredTurnWork = (rows: Rows) =>
  rows.some((row) => row.item.deferredWork?.deferredTurn === true);

/** Whether the run has nothing left to do itself until its subagents answer. */
export const selectTurnWaitsOnSubagents = (rows: Rows) => {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { item } = rows[index]!;
    if (item.type === "assistant_message" && item.status === "completed") continue;
    if (
      item.type === "dynamic_tool" &&
      item.status === "completed" &&
      resolveT3McpToolDefinition(item.toolName)?.summaryAction === "delegate"
    ) {
      continue;
    }
    return item.type === "subagent" && isOrchestrationV2WorkActive(item.status);
  }
  return false;
};

/** What the thread is doing at this moment, for the pill that names it. */
export const selectRunningTurnRows = (rows: Rows) =>
  rows.filter(({ item }) => item.status === "running");

import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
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
  type ProviderDrivers,
} from "@t3tools/client-runtime/state/thread-execution";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { stopRequestedRunIds } from "@t3tools/client-runtime/state/thread-workflows";
import { isCompleteTurnItemRow } from "@t3tools/client-runtime/state/threads";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import { findLatestProposedPlan } from "../../session-logic";
import { hasThreadStartCheckpoint } from "../ChatView.logic";

// ChatView reads these through useThreadStructureValue and useQuietThreadVisibleTurnItemsValue,
// which hold each result while it is equal. A tool call's start and finish replace rows and
// nodes, so reading the rows themselves would render the whole chat screen for each one.

type Rows = ReadonlyArray<ThreadStructureVisibleTurnItem>;

function deriveRunState(structure: ThreadStructure | null, providers: ProviderDrivers | undefined) {
  if (structure === null) return null;
  const runtime = deriveThreadStructureRuntime(structure);
  return {
    latestRun: deriveLatestThreadRun(structure),
    activityRun: deriveThreadActivityRun(structure, providers),
    runtime,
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

export const selectStopRequestedRunIds = (structure: ThreadStructure | null) =>
  stopRequestedRunIds(structure);

export const selectPendingBackgroundTasks = (structure: ThreadStructure | null) =>
  deriveThreadPendingBackgroundTasks(structure);

export const selectLatestProposedPlan = (structure: ThreadStructure | null) =>
  structure === null
    ? null
    : findLatestProposedPlan(structure, deriveLatestThreadRun(structure)?.runId ?? null);

export const selectErrorItems = (structure: ThreadStructure | null) =>
  structure?.turnItems.filter((item) => item.type === "error") ?? [];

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

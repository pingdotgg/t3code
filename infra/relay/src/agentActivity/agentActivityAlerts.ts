import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface AgentActivityAlert {
  readonly title: string;
  readonly body: string;
}

const TERMINAL_NOTIFICATION_FRESHNESS_MS = 2 * 60 * 1_000;

function isFreshTerminalNotification(updatedAt: string, nowMs: number): boolean {
  const timestamp = Option.getOrNull(DateTime.make(updatedAt));
  return (
    timestamp !== null && nowMs - timestamp.epochMilliseconds <= TERMINAL_NOTIFICATION_FRESHNESS_MS
  );
}

type TransitionInput = {
  readonly previousAggregate: Pick<RelayAgentActivityAggregateState, "activities"> | null;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly preferences: RelayAgentAwarenessPreferences | null;
};

function rowKey(row: RelayAgentActivityAggregateRow): string {
  return JSON.stringify([row.environmentId, row.threadId]);
}

export function rowPhasesChanged(
  previousAggregate: RelayAgentActivityAggregateState,
  nextAggregate: RelayAgentActivityAggregateState,
): boolean {
  if (previousAggregate.activities.length !== nextAggregate.activities.length) return true;
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.completionStage ?? row.phase]),
  );
  return nextAggregate.activities.some(
    (row) => previousPhases.get(rowKey(row)) !== (row.completionStage ?? row.phase),
  );
}

function isAttentionPhase(phase: string): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function alertAllowedForPhase(
  preferences: RelayAgentAwarenessPreferences | null,
  phase: string,
): boolean {
  if (preferences === null) return true;
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
    default:
      return false;
  }
}

// A missing baseline is a replay, not a transition that should buzz the phone.
export function attentionTransitionRows(input: TransitionInput) {
  if (input.previousAggregate === null) return [];
  const previouslyAttention = new Set(
    input.previousAggregate.activities.filter((row) => isAttentionPhase(row.phase)).map(rowKey),
  );
  return input.nextAggregate.activities.filter(
    (row) =>
      isAttentionPhase(row.phase) &&
      !previouslyAttention.has(rowKey(row)) &&
      alertAllowedForPhase(input.preferences, row.phase),
  );
}

function notificationPhase(
  row: Pick<RelayAgentActivityAggregateRow, "phase" | "completionStage">,
  preferences: RelayAgentAwarenessPreferences | null,
) {
  if (preferences?.notifyAfterSubagentsFinish === false) {
    if (row.phase === "running" && row.completionStage === "parent") return "completed";
    if (row.phase === "completed" && row.completionStage === "subagents") return null;
  }
  return row.phase;
}

function newlyTerminalRows(
  previousAggregate: TransitionInput["previousAggregate"],
  nextAggregate: RelayAgentActivityAggregateState,
  preferences: RelayAgentAwarenessPreferences | null,
  includeUnobserved = false,
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  if (previousAggregate === null) return [];
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), notificationPhase(row, preferences)]),
  );
  return nextAggregate.activities.filter((row) => {
    const phase = notificationPhase(row, preferences);
    if (phase !== "completed" && phase !== "failed") return false;
    const previousPhase = previousPhases.get(rowKey(row));
    return (
      (includeUnobserved || previousPhase !== undefined) &&
      previousPhase !== "completed" &&
      previousPhase !== "failed"
    );
  });
}

export function terminalTransitionRows(
  input: TransitionInput & { readonly nowMs: number; readonly includeUnobserved?: boolean },
) {
  return newlyTerminalRows(
    input.previousAggregate,
    input.nextAggregate,
    input.preferences,
    input.includeUnobserved,
  ).filter((row) => {
    return (
      alertAllowedForPhase(input.preferences, notificationPhase(row, input.preferences) ?? "") &&
      isFreshTerminalNotification(row.updatedAt, input.nowMs)
    );
  });
}

export function alertForActivityRows(
  rows: ReadonlyArray<RelayAgentActivityAggregateRow>,
): AgentActivityAlert | null {
  const first = rows[0];
  if (!first) return null;
  if (rows.length === 1) {
    return {
      title: first.threadTitle,
      body: `${first.completionStage === "parent" ? "Agent finished" : first.status}: ${first.projectTitle}`,
    };
  }
  return {
    title: `${rows.length} agents ${isAttentionPhase(first.phase) ? "need attention" : "finished"}`,
    body: rows.map((row) => row.threadTitle).join(", "),
  };
}

export function alertForAttentionTransition(input: TransitionInput): AgentActivityAlert | null {
  return alertForActivityRows(attentionTransitionRows(input));
}

export function alertForNewlyTerminal(
  input: TransitionInput & { readonly nowMs: number; readonly includeUnobserved?: boolean },
): AgentActivityAlert | null {
  return alertForActivityRows(terminalTransitionRows(input));
}

/**
 * Without a delivered baseline, only the row that was just published is known to be a new result;
 * the others may have alerted already.
 */
export function alertForFirstResult(
  input: Omit<TransitionInput, "previousAggregate"> & {
    readonly nowMs: number;
    readonly isPublished: (row: RelayAgentActivityAggregateRow) => boolean;
  },
): AgentActivityAlert | null {
  return alertForNewlyTerminal({
    previousAggregate: { activities: [] },
    nextAggregate: {
      ...input.nextAggregate,
      activities: input.nextAggregate.activities.filter(input.isPublished),
    },
    preferences: input.preferences,
    nowMs: input.nowMs,
    includeUnobserved: true,
  });
}

export function alertForTerminalAggregate(input: {
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly preferences: RelayAgentAwarenessPreferences | null;
}): AgentActivityAlert | null {
  const row = input.aggregate?.activities[0];
  if (!row || (row.phase !== "completed" && row.phase !== "failed")) return null;
  return alertAllowedForPhase(input.preferences, notificationPhase(row, input.preferences) ?? "")
    ? alertForActivityRows([row])
    : null;
}

export function shouldAlertForActivity(input: {
  readonly completionStage?: RelayAgentActivityAggregateRow["completionStage"];
  readonly phase: RelayAgentActivityAggregateRow["phase"];
  readonly updatedAt: string;
  readonly preferences: RelayAgentAwarenessPreferences | null;
  readonly nowMs: number;
}): boolean {
  const phase = notificationPhase(input, input.preferences);
  return (
    input.preferences?.notificationsEnabled === true &&
    phase !== null &&
    alertAllowedForPhase(input.preferences, phase) &&
    ((phase !== "completed" && phase !== "failed") ||
      isFreshTerminalNotification(input.updatedAt, input.nowMs))
  );
}

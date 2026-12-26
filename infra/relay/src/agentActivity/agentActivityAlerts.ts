import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { aggregateRowForState } from "./agentActivityAggregate.ts";
import { isTerminalPhase, sanitizeAgentActivityAggregateRow } from "./agentActivityPayloads.ts";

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

// Keep result times in Android delivery history, outside the five-row display payload.
export function androidAlertRow(state: RelayAgentActivityState): RelayAgentActivityAggregateRow {
  return sanitizeAgentActivityAggregateRow({
    ...aggregateRowForState(state),
    runCompletedAt: state.runCompletedAt,
  });
}

export function androidAlertBaseline(
  card: RelayAgentActivityAggregateState,
  states: ReadonlyArray<RelayAgentActivityState>,
  nowMs: number,
  previousAggregate: TransitionInput["previousAggregate"] = null,
): RelayAgentActivityAggregateState {
  const rows = new Map(card.activities.map((row) => [rowKey(row), row]));
  const previous = new Map(previousAggregate?.activities.map((row) => [rowKey(row), row]));
  for (const state of states) {
    if (!isTerminalPhase(state)) continue;
    const key = rowKey(state);
    if (!rows.has(key) && !isFreshTerminalNotification(state.updatedAt, nowMs)) continue;
    // A delayed older result must not roll back the acknowledgement of a later run.
    const prior = previous.get(key);
    rows.set(
      key,
      prior?.runCompletedAt && state.runCompletedAt && prior.runCompletedAt > state.runCompletedAt
        ? prior
        : androidAlertRow(state),
    );
  }
  return { ...card, activities: [...rows.values()] };
}

type TransitionInput = {
  readonly previousAggregate: Pick<RelayAgentActivityAggregateState, "activities"> | null;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly preferences: RelayAgentAwarenessPreferences | null;
};

function rowKey(row: Pick<RelayAgentActivityAggregateRow, "environmentId" | "threadId">): string {
  return JSON.stringify([row.environmentId, row.threadId]);
}

// A concurrent card update won the write after FCM accepted our alert. Merge
// only the rows we alerted for, without rolling back a newer turn on the same thread.
export function reconcileAndroidAlerts(
  current: RelayAgentActivityAggregateState,
  alertedRows: ReadonlyArray<RelayAgentActivityAggregateRow>,
): RelayAgentActivityAggregateState {
  const rows = new Map(current.activities.map((row) => [rowKey(row), row]));
  for (const row of alertedRows) {
    const key = rowKey(row);
    const previous = rows.get(key);
    if (previous?.runCompletedAt && row.runCompletedAt) {
      if (previous.runCompletedAt < row.runCompletedAt) rows.set(key, row);
      continue;
    }
    if (previous && previous.updatedAt > row.updatedAt) continue;
    if (
      previous?.updatedAt === row.updatedAt &&
      (previous.phase === "completed" || previous.phase === "failed")
    )
      continue;
    rows.set(key, row);
  }
  return { ...current, activities: [...rows.values()] };
}

export function rowPhasesChanged(
  previousAggregate: RelayAgentActivityAggregateState,
  nextAggregate: RelayAgentActivityAggregateState,
): boolean {
  if (previousAggregate.activities.length !== nextAggregate.activities.length) return true;
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return nextAggregate.activities.some((row) => previousPhases.get(rowKey(row)) !== row.phase);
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

export function terminalTransitionRows(
  input: TransitionInput & {
    readonly nowMs: number;
    readonly includeUnobserved?: boolean;
    readonly includeNewerResults?: boolean;
  },
) {
  if (input.previousAggregate === null) return [];
  const previousRows = new Map(input.previousAggregate.activities.map((row) => [rowKey(row), row]));
  return input.nextAggregate.activities.filter((row) => {
    if (row.phase !== "completed" && row.phase !== "failed") return false;
    const previous = previousRows.get(rowKey(row));
    if (!previous && !input.includeUnobserved) return false;
    if (previous?.phase === "completed" || previous?.phase === "failed") {
      // Older hosts have no stable result time. Keep phase-only deduplication for them.
      if (
        !input.includeNewerResults ||
        !row.runCompletedAt ||
        row.runCompletedAt <= (previous.runCompletedAt ?? previous.updatedAt)
      )
        return false;
    }
    return (
      alertAllowedForPhase(input.preferences, row.phase) &&
      isFreshTerminalNotification(row.updatedAt, input.nowMs)
    );
  });
}

export function androidAlertDelivery(
  input: TransitionInput & {
    readonly nowMs: number;
    readonly allowedEnvironments: ReadonlySet<string>;
  },
) {
  const allowed = (row: RelayAgentActivityAggregateRow) =>
    input.allowedEnvironments.has(row.environmentId);
  const attention = attentionTransitionRows(input).filter(allowed);
  // A full card can hide a restart before a late acknowledgement lands.
  // Android alert IDs include the result time, so a newer result can still alert.
  const results = terminalTransitionRows({
    ...input,
    includeUnobserved: true,
    includeNewerResults: true,
  }).filter(allowed);
  if (attention.length === 0) return { rows: results, baseline: input.nextAggregate };

  // One push carries one alert. An approval or question takes priority, so
  // leave new results pending for the next job without forgetting older alerts.
  const pending = new Set(results);
  return {
    rows: attention,
    baseline: {
      ...input.nextAggregate,
      activities: input.nextAggregate.activities.filter((row) => !pending.has(row)),
    },
  };
}

export function alertForActivityRows(
  rows: ReadonlyArray<RelayAgentActivityAggregateRow>,
): AgentActivityAlert | null {
  const first = rows[0];
  if (!first) return null;
  if (rows.length === 1) {
    return { title: first.threadTitle, body: `${first.status}: ${first.projectTitle}` };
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
  return alertAllowedForPhase(input.preferences, row.phase) ? alertForActivityRows([row]) : null;
}

export function shouldAlertForActivity(input: {
  readonly phase: RelayAgentActivityAggregateRow["phase"];
  readonly updatedAt: string;
  readonly preferences: RelayAgentAwarenessPreferences | null;
  readonly nowMs: number;
}): boolean {
  return (
    input.preferences?.notificationsEnabled === true &&
    alertAllowedForPhase(input.preferences, input.phase) &&
    ((input.phase !== "completed" && input.phase !== "failed") ||
      isFreshTerminalNotification(input.updatedAt, input.nowMs))
  );
}

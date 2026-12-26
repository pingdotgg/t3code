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

// Keep result times in the delivery history, outside the five-row display payload.
export function alertHistoryRow(state: RelayAgentActivityState): RelayAgentActivityAggregateRow {
  return sanitizeAgentActivityAggregateRow({
    ...aggregateRowForState(state),
    runCompletedAt: state.runCompletedAt,
  });
}

/** The card's rows plus finished threads it has no room for, so those can alert exactly once. */
export function activityAlertHistory(
  card: RelayAgentActivityAggregateState,
  states: ReadonlyArray<RelayAgentActivityState>,
  nowMs: number,
  previousAggregate: TransitionInput["previousAggregate"],
): RelayAgentActivityAggregateState {
  const rows = new Map(card.activities.map((row) => [rowKey(row), row]));
  const previous = new Map(previousAggregate?.activities.map((row) => [rowKey(row), row]));
  for (const state of states) {
    if (!isTerminalPhase(state)) continue;
    const key = rowKey(state);
    const prior = previous.get(key);
    // Keep delivered results past the freshness window: a rename makes them look fresh again.
    if (
      !rows.has(key) &&
      !(prior && isTerminalPhase(prior)) &&
      !isFreshTerminalNotification(state.updatedAt, nowMs)
    )
      continue;
    // A delayed older result must not roll back the acknowledgement of a later run.
    rows.set(
      key,
      prior?.runCompletedAt && state.runCompletedAt && prior.runCompletedAt > state.runCompletedAt
        ? prior
        : alertHistoryRow(state),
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
    if (previous?.updatedAt === row.updatedAt && isTerminalPhase(previous)) continue;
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

export function terminalTransitionRows(input: TransitionInput & { readonly nowMs: number }) {
  if (input.previousAggregate === null) return [];
  const previousRows = new Map(input.previousAggregate.activities.map((row) => [rowKey(row), row]));
  return input.nextAggregate.activities.filter((row) => {
    if (!isTerminalPhase(row)) return false;
    const previous = previousRows.get(rowKey(row));
    // A full card can hide a restart, so a later result time is a new result. Older hosts
    // send no result time. Keep phase-only deduplication for them.
    if (
      previous &&
      isTerminalPhase(previous) &&
      (!row.runCompletedAt || row.runCompletedAt <= (previous.runCompletedAt ?? previous.updatedAt))
    )
      return false;
    return (
      alertAllowedForPhase(input.preferences, row.phase) &&
      isFreshTerminalNotification(row.updatedAt, input.nowMs)
    );
  });
}

export function activityAlertDelivery(
  input: TransitionInput & {
    readonly nowMs: number;
    readonly allowedEnvironments?: ReadonlySet<string>;
  },
) {
  const allowed = (row: RelayAgentActivityAggregateRow) =>
    input.allowedEnvironments?.has(row.environmentId) ?? true;
  const attention = attentionTransitionRows(input).filter(allowed);
  const results = terminalTransitionRows(input).filter(allowed);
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

/** What a delivery without an alert acknowledges: never a new result the card does not show. */
export function silentDeliveryBaseline(
  input: TransitionInput & {
    readonly nowMs: number;
    readonly card: RelayAgentActivityAggregateState;
  },
): RelayAgentActivityAggregateState {
  if (input.preferences?.notificationsEnabled === false) return input.nextAggregate;
  const shown = new Set(input.card.activities.map(rowKey));
  const pending = new Set(terminalTransitionRows(input).filter((row) => !shown.has(rowKey(row))));
  return {
    ...input.nextAggregate,
    activities: input.nextAggregate.activities.filter((row) => !pending.has(row)),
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
  return alertForActivityRows(
    terminalTransitionRows({
      previousAggregate: { activities: [] },
      nextAggregate: {
        ...input.nextAggregate,
        activities: input.nextAggregate.activities.filter(input.isPublished),
      },
      preferences: input.preferences,
      nowMs: input.nowMs,
    }),
  );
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

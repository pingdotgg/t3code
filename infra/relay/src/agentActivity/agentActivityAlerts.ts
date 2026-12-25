import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { aggregateRowForState } from "./agentActivityAggregate.ts";
import {
  isTerminalPhase,
  MAX_ACTIVITY_ROWS,
  sanitizeAgentActivityAggregateRow,
} from "./agentActivityPayloads.ts";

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

// The card can be full of running threads. Keep fresh results in the Android
// delivery baseline so they alert once, even if they later move onto the card.
export function androidAlertBaseline(
  card: RelayAgentActivityAggregateState,
  states: ReadonlyArray<RelayAgentActivityState>,
  nowMs: number,
): RelayAgentActivityAggregateState {
  if (card.activities.length < MAX_ACTIVITY_ROWS) return card;
  const hidden = states.filter(
    (state) =>
      isTerminalPhase(state) &&
      isFreshTerminalNotification(state.updatedAt, nowMs) &&
      !card.activities.some(
        (row) => row.environmentId === state.environmentId && row.threadId === state.threadId,
      ),
  );
  if (hidden.length === 0) return card;
  return {
    ...card,
    activities: [
      ...card.activities,
      ...hidden.map((state) => sanitizeAgentActivityAggregateRow(aggregateRowForState(state))),
    ],
  };
}

type TransitionInput = {
  readonly previousAggregate: Pick<RelayAgentActivityAggregateState, "activities"> | null;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly preferences: RelayAgentAwarenessPreferences | null;
};

function rowKey(row: RelayAgentActivityAggregateRow): string {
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

function newlyTerminalRows(
  previousAggregate: TransitionInput["previousAggregate"],
  nextAggregate: RelayAgentActivityAggregateState,
  includeUnobserved = false,
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  if (previousAggregate === null) return [];
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return nextAggregate.activities.filter((row) => {
    if (row.phase !== "completed" && row.phase !== "failed") return false;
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
    input.includeUnobserved,
  ).filter((row) => {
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
  const results = terminalTransitionRows({ ...input, includeUnobserved: true }).filter(allowed);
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

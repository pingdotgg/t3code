import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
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

export function rowKey(row: RelayAgentActivityAggregateRow | RelayAgentActivityState): string {
  return JSON.stringify([row.environmentId, row.threadId]);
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

function alertForActivityRows(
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

// Old jobs stored only the rendered alert. A card has at most five rows, and titles
// can contain commas, so compare the possible groups without splitting the text.
export function legacyAlertRows(
  rows: ReadonlyArray<RelayAgentActivityAggregateRow>,
  alert: AgentActivityAlert,
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  let match: ReadonlyArray<RelayAgentActivityAggregateRow> | undefined;
  for (const candidates of [
    rows.filter((row) => row.phase === "completed" || row.phase === "failed"),
    rows.filter((row) => isAttentionPhase(row.phase)),
  ]) {
    for (let mask = 1; mask < 1 << candidates.length; mask++) {
      const group = candidates.filter((_, index) => (mask & (1 << index)) !== 0);
      const rendered = alertForActivityRows(group);
      if (rendered?.title !== alert.title || rendered.body !== alert.body) continue;
      // Identical titles can hide which link contributed. Never guess across muted links.
      if (match) return [];
      match = group;
    }
  }
  return match ?? [];
}

export function alertForTransitions(input: TransitionInput & { readonly nowMs: number }) {
  const attention = attentionTransitionRows(input);
  const finished = terminalTransitionRows({ ...input, includeUnobserved: true });
  const activities = [...attention, ...finished];
  const alert =
    attention.length && finished.length
      ? {
          title: `${attention.length} need${attention.length === 1 ? "s" : ""} attention, ${finished.length} finished`,
          body: activities.map((row) => `${row.status}: ${row.threadTitle}`).join(", "),
        }
      : alertForActivityRows(activities);
  return { activities, alert };
}

export function alertForLiveActivity(
  input: TransitionInput & {
    readonly nowMs: number;
    readonly state: RelayAgentActivityState | null | undefined;
  },
) {
  let nextAggregate = input.nextAggregate;
  // With no baseline, only the just-published result is known to be new.
  if (!input.previousAggregate) {
    if (!input.state) return null;
    const published = rowKey(input.state);
    nextAggregate = {
      ...nextAggregate,
      activities: nextAggregate.activities.filter(
        (row) => (row.phase === "completed" || row.phase === "failed") && rowKey(row) === published,
      ),
    };
  }
  const { alert, activities } = alertForTransitions({
    ...input,
    previousAggregate: input.previousAggregate ?? { activities: [] },
    nextAggregate,
  });
  if (!alert) return null;
  return {
    ...alert,
    rowIndexes: activities.map((row) => input.nextAggregate.activities.indexOf(row)),
  };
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

import {
  RelayAgentActivityAggregateState,
  type RelayAgentActivityAggregateRow,
  type RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS } from "./agentActivityAggregate.ts";

/**
 * What a device was last sent. `alertedResults` names results that alerted while the card had no
 * row for them, so they stay quiet when a row opens up. It is absent unless that happened.
 */
export const DeliveredAgentActivity = Schema.Struct({
  ...RelayAgentActivityAggregateState.fields,
  alertedResults: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environmentId: Schema.String,
        threadId: Schema.String,
        updatedAt: Schema.String,
      }),
    ),
  ),
});
export type DeliveredAgentActivity = typeof DeliveredAgentActivity.Type;
type AlertedResults = NonNullable<DeliveredAgentActivity["alertedResults"]>;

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
  readonly previousAggregate: Pick<DeliveredAgentActivity, "activities" | "alertedResults"> | null;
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

type ThreadRef = { readonly environmentId: string; readonly threadId: string };

function sameThread(a: ThreadRef, b: ThreadRef): boolean {
  return a.environmentId === b.environmentId && a.threadId === b.threadId;
}

type TerminalTransitionInput = TransitionInput & {
  readonly nowMs: number;
  readonly includeUnobserved?: boolean;
  /**
   * The published row, when the publish ended a run. It alerts even without a row on the card,
   * and is a new result whatever `alertedResults` says about the thread.
   */
  readonly finishedResult?: RelayAgentActivityAggregateRow | null;
};

function newlyTerminalRows(
  input: TerminalTransitionInput,
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  const { previousAggregate, finishedResult } = input;
  if (previousAggregate === null) return [];
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return input.nextAggregate.activities.filter((row) => {
    if (row.phase !== "completed" && row.phase !== "failed") return false;
    const previousPhase = previousPhases.get(rowKey(row));
    if (previousPhase === undefined) {
      return (
        input.includeUnobserved === true &&
        ((finishedResult != null && sameThread(finishedResult, row)) ||
          previousAggregate.alertedResults?.some((alerted) => sameThread(alerted, row)) !== true)
      );
    }
    return previousPhase !== "completed" && previousPhase !== "failed";
  });
}

export function terminalTransitionRows(input: TerminalTransitionInput) {
  return newlyTerminalRows(input).filter((row) => {
    return (
      alertAllowedForPhase(input.preferences, row.phase) &&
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
    return { title: first.threadTitle, body: `${first.status}: ${first.projectTitle}` };
  }
  return {
    title: `${rows.length} agents ${isAttentionPhase(first.phase) ? "need attention" : "finished"}`,
    body: rows.map((row) => row.threadTitle).join(", "),
  };
}

/**
 * The rows a delivery alerts for: threads that newly need attention, else newly finished ones.
 * Holds `finishedResult` itself when that result has no row on the card.
 */
export function alertRowsForTransition(
  input: TerminalTransitionInput,
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  const attention = attentionTransitionRows(input);
  if (attention.length > 0) return attention;
  const terminal = terminalTransitionRows({ ...input, includeUnobserved: true });
  const result = input.finishedResult;
  return result != null &&
    (result.phase === "completed" || result.phase === "failed") &&
    !input.nextAggregate.activities.some((row) => sameThread(row, result)) &&
    alertAllowedForPhase(input.preferences, result.phase) &&
    isFreshTerminalNotification(result.updatedAt, input.nowMs)
    ? [...terminal, result]
    : terminal;
}

/**
 * `alertedResults` for the next delivered baseline. An entry lasts as long as a finished row
 * stays on a card, and is left out once empty so the common baseline is unchanged.
 */
export function alertedResultsAfter(input: {
  readonly previous: AlertedResults | undefined;
  readonly alerted: RelayAgentActivityAggregateRow | null;
  readonly nowMs: number;
}): { readonly alertedResults?: AlertedResults } {
  const { alerted } = input;
  if (input.previous === undefined && alerted === null) return {};
  const kept = (input.previous ?? []).filter(
    (entry) =>
      (alerted === null || !sameThread(entry, alerted)) &&
      input.nowMs - Date.parse(entry.updatedAt) <= TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
  );
  const alertedResults =
    alerted === null
      ? kept
      : [
          ...kept,
          {
            environmentId: alerted.environmentId,
            threadId: alerted.threadId,
            updatedAt: alerted.updatedAt,
          },
        ];
  return alertedResults.length > 0 ? { alertedResults } : {};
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
      includeUnobserved: true,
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

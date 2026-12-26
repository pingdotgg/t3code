import {
  RelayAgentActivityAggregateState,
  type RelayAgentActivityAggregateRow,
  type RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Runs whose result a device already handled but that have no row on its card: they alerted
 * without one, or lost theirs to a busier thread. A Live Activity registration keeps only this
 * part of the baseline, so the card repaints while a rename of a handled result stays quiet.
 */
export const HandledRuns = Schema.Struct({
  alertedResults: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environmentId: Schema.String,
        threadId: Schema.String,
        runCompletedAt: Schema.String,
      }),
    ),
  ),
});
export type HandledRuns = typeof HandledRuns.Type;

/** What a device was last sent. `alertedResults` is absent unless a run needed remembering. */
export const DeliveredAgentActivity = Schema.Struct({
  ...RelayAgentActivityAggregateState.fields,
  ...HandledRuns.fields,
});
export type DeliveredAgentActivity = typeof DeliveredAgentActivity.Type;
type AlertedResults = NonNullable<HandledRuns["alertedResults"]>;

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

type RunRef = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly runCompletedAt?: string | undefined;
};

function sameThread(a: RunRef, b: RunRef): boolean {
  return a.environmentId === b.environmentId && a.threadId === b.threadId;
}

/** Hosts that predate `runCompletedAt` name no run, so their results never match. */
function sameRun(a: RunRef, b: RunRef): boolean {
  return (
    a.runCompletedAt !== undefined && a.runCompletedAt === b.runCompletedAt && sameThread(a, b)
  );
}

function isTerminalRow(row: Pick<RelayAgentActivityAggregateRow, "phase">): boolean {
  return row.phase === "completed" || row.phase === "failed";
}

type TerminalTransitionInput = TransitionInput & {
  readonly nowMs: number;
  readonly includeUnobserved?: boolean;
  /**
   * The row a publish just stored. Its result alerts even when five busier threads leave it no
   * row on the card.
   */
  readonly publishedRow?: RelayAgentActivityAggregateRow | null;
};

function newlyTerminalRows(
  input: TerminalTransitionInput,
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  const { previousAggregate } = input;
  if (previousAggregate === null) return [];
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return input.nextAggregate.activities.filter((row) => {
    if (!isTerminalRow(row)) return false;
    const previousPhase = previousPhases.get(rowKey(row));
    if (previousPhase === undefined) {
      return (
        input.includeUnobserved === true &&
        previousAggregate.alertedResults?.some((alerted) => sameRun(alerted, row)) !== true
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

/**
 * The published result, when it has no row on the card and the device has not handled its run.
 * The run must have just ended: a rename republishes an old result with a new `updatedAt`.
 */
function hiddenResult(input: TerminalTransitionInput): RelayAgentActivityAggregateRow | null {
  const { previousAggregate, publishedRow: row } = input;
  return row != null &&
    previousAggregate !== null &&
    isTerminalRow(row) &&
    row.runCompletedAt !== undefined &&
    isFreshTerminalNotification(row.runCompletedAt, input.nowMs) &&
    isFreshTerminalNotification(row.updatedAt, input.nowMs) &&
    alertAllowedForPhase(input.preferences, row.phase) &&
    !input.nextAggregate.activities.some((shown) => sameThread(shown, row)) &&
    !previousAggregate.activities.some((shown) => isTerminalRow(shown) && sameRun(shown, row)) &&
    previousAggregate.alertedResults?.some((alerted) => sameRun(alerted, row)) !== true
    ? row
    : null;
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
 * Holds `publishedRow` itself when that result has no row on the card.
 */
export function alertRowsForTransition(
  input: TerminalTransitionInput,
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  const attention = attentionTransitionRows(input);
  if (attention.length > 0) return attention;
  const terminal = terminalTransitionRows({ ...input, includeUnobserved: true });
  const hidden = hiddenResult(input);
  return hidden === null ? terminal : [...terminal, hidden];
}

/**
 * `alertedResults` for the next delivered baseline: the one that alerted without a row, finished
 * rows the card just dropped, and earlier entries. An entry lasts as long as its run counts as
 * just ended, and the key is left out when empty so the common baseline is unchanged.
 */
export function alertedResultsAfter(input: {
  readonly previous:
    | (HandledRuns & { readonly activities?: DeliveredAgentActivity["activities"] })
    | null;
  readonly next: Pick<RelayAgentActivityAggregateState, "activities"> | null;
  readonly alerted: RelayAgentActivityAggregateRow | null;
  readonly nowMs: number;
}): { readonly alertedResults?: AlertedResults } {
  const next = input.next?.activities ?? [];
  const runs: ReadonlyArray<RunRef> = [
    ...(input.previous?.alertedResults ?? []),
    ...(input.previous?.activities ?? []).filter(
      (row) => isTerminalRow(row) && !next.some((shown) => sameThread(shown, row)),
    ),
    ...(input.alerted === null ? [] : [input.alerted]),
  ];
  if (runs.length === 0) return {};
  // One entry per thread; the latest run wins.
  const byThread = new Map<string, AlertedResults[number]>();
  for (const run of runs) {
    if (
      run.runCompletedAt !== undefined &&
      isFreshTerminalNotification(run.runCompletedAt, input.nowMs)
    ) {
      byThread.set(JSON.stringify([run.environmentId, run.threadId]), {
        environmentId: run.environmentId,
        threadId: run.threadId,
        runCompletedAt: run.runCompletedAt,
      });
    }
  }
  return byThread.size > 0 ? { alertedResults: [...byThread.values()] } : {};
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

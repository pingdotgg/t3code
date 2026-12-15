import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import { RelayAgentActivityAggregateState as RelayAgentActivityAggregateStateSchema } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface AgentActivityAlert {
  readonly title: string;
  readonly body: string;
}

const TERMINAL_NOTIFICATION_FRESHNESS_MS = 2 * 60 * 1_000;
const MAX_OBSERVED_TERMINALS = 64;

export const ObservedTerminalActivity = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  phase: Schema.Literals(["completed", "failed"]),
  updatedAt: Schema.String,
});
export type ObservedTerminalActivity = typeof ObservedTerminalActivity.Type;

export const StoredLiveActivityBaseline = Schema.Struct({
  ...RelayAgentActivityAggregateStateSchema.fields,
  observedTerminals: Schema.optional(Schema.Array(ObservedTerminalActivity)),
});
export type StoredLiveActivityBaseline = typeof StoredLiveActivityBaseline.Type;

export interface DeliveryBaseline {
  readonly aggregate: RelayAgentActivityAggregateState;
  readonly observedTerminals: ReadonlyArray<ObservedTerminalActivity>;
}

const decodeStoredBaseline = Schema.decodeUnknownOption(
  Schema.fromJsonString(StoredLiveActivityBaseline),
);

function parseEpochMs(value: string): number | null {
  return Option.match(DateTime.make(value), {
    onNone: () => null,
    onSome: (dt) => dt.epochMilliseconds,
  });
}

function isFreshTerminalNotification(updatedAt: string, nowMs: number): boolean {
  const timestampMs = parseEpochMs(updatedAt);
  return timestampMs !== null && nowMs - timestampMs <= TERMINAL_NOTIFICATION_FRESHNESS_MS;
}

function terminalKey(entry: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly phase: string;
  readonly updatedAt: string;
}): string {
  return JSON.stringify([entry.environmentId, entry.threadId, entry.phase, entry.updatedAt]);
}

export function parseDeliveryBaseline(value: string | null): DeliveryBaseline | null {
  if (!value) return null;
  const decoded = Option.getOrNull(decodeStoredBaseline(value));
  if (decoded === null) return null;
  const { observedTerminals = [], ...aggregate } = decoded;
  return { aggregate, observedTerminals };
}

export function withObservedTerminals(input: {
  readonly previousBaseline: DeliveryBaseline | null;
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly nowMs: number;
}): StoredLiveActivityBaseline | null {
  if (input.aggregate === null) return null;
  const entries = new Map<string, ObservedTerminalActivity>();
  const add = (entry: ObservedTerminalActivity) => {
    if (!isFreshTerminalNotification(entry.updatedAt, input.nowMs)) return;
    const key = terminalKey(entry);
    entries.delete(key);
    entries.set(key, entry);
  };
  for (const entry of input.previousBaseline?.observedTerminals ?? []) {
    add(entry);
  }
  for (const row of [
    ...(input.previousBaseline?.aggregate.activities ?? []),
    ...input.aggregate.activities,
  ]) {
    if (row.phase === "completed" || row.phase === "failed") {
      add({
        environmentId: row.environmentId,
        threadId: row.threadId,
        phase: row.phase,
        updatedAt: row.updatedAt,
      });
    }
  }
  const observedTerminals = [...entries.values()].slice(-MAX_OBSERVED_TERMINALS);
  return observedTerminals.length > 0 ? { ...input.aggregate, observedTerminals } : input.aggregate;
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
  observedTerminals: ReadonlyArray<ObservedTerminalActivity> = [],
): ReadonlyArray<RelayAgentActivityAggregateRow> {
  if (previousAggregate === null) return [];
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  const seenTerminals = new Set(observedTerminals.map(terminalKey));
  return nextAggregate.activities.filter((row) => {
    if (row.phase !== "completed" && row.phase !== "failed") return false;
    const previousPhase = previousPhases.get(rowKey(row));
    // Rows already terminal on the card must not re-alert on metadata updates (renames/model edits) that bump updatedAt.
    if (previousPhase === "completed" || previousPhase === "failed") return false;
    if (previousPhase !== undefined) return true;
    return includeUnobserved && !seenTerminals.has(terminalKey(row));
  });
}

export function terminalTransitionRows(
  input: TransitionInput & {
    readonly nowMs: number;
    readonly includeUnobserved?: boolean;
    readonly observedTerminals?: ReadonlyArray<ObservedTerminalActivity> | undefined;
  },
) {
  return newlyTerminalRows(
    input.previousAggregate,
    input.nextAggregate,
    input.includeUnobserved,
    input.observedTerminals,
  ).filter((row) => {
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

export function alertForAttentionTransition(input: TransitionInput): AgentActivityAlert | null {
  return alertForActivityRows(attentionTransitionRows(input));
}

export function alertForNewlyTerminal(
  input: TransitionInput & {
    readonly nowMs: number;
    readonly includeUnobserved?: boolean;
    readonly observedTerminals?: ReadonlyArray<ObservedTerminalActivity> | undefined;
  },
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

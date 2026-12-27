import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import { isAttentionPhase } from "@t3tools/shared/agentActivity";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import {
  agentActivityExpiresAt,
  isExpiredAgentActivityState,
  isTerminalPhase,
  MAX_ACTIVITY_ROWS,
  sanitizeAgentActivityAggregateState,
} from "./agentActivityPayloads.ts";

export function statusForPhase(phase: RelayAgentActivityState["phase"]): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      // Match the web sidebar's wording in Sidebar.logic.ts.
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

function aggregateRowForState(state: RelayAgentActivityState) {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    status: statusForPhase(state.phase),
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  };
}

function terminalAggregateState(state: RelayAgentActivityState): RelayAgentActivityAggregateState {
  return sanitizeAgentActivityAggregateState({
    title: "T3 Code",
    subtitle: state.phase === "failed" ? "Agent work failed" : "Agent work completed",
    activeCount: 0,
    attentionCount: 0,
    updatedAt: state.updatedAt,
    activities: [aggregateRowForState(state)],
  });
}

export const TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS = 15 * 60 * 1_000;

function isRecentTerminalState(state: RelayAgentActivityState, nowMs: number): boolean {
  if (!isTerminalPhase(state)) {
    return false;
  }
  const updatedAtMs = Option.match(DateTime.make(state.updatedAt), {
    onNone: () => Number.NaN,
    onSome: (dt) => dt.epochMilliseconds,
  });
  if (Number.isNaN(updatedAtMs)) {
    return false;
  }
  return nowMs - updatedAtMs <= TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS;
}

/** When the relay stops showing every row of the aggregate, in epoch milliseconds. */
export function aggregateExpiresAt(aggregate: RelayAgentActivityAggregateState): number {
  return Math.max(
    0,
    ...aggregate.activities.map((row) =>
      row.phase === "completed" || row.phase === "failed"
        ? Date.parse(row.updatedAt) + TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS
        : agentActivityExpiresAt(row),
    ),
  );
}

export function makeAggregateState(input: {
  readonly activeStates: ReadonlyArray<RelayAgentActivityState>;
  readonly terminalState: RelayAgentActivityState | null;
  readonly nowMs: number;
}): RelayAgentActivityAggregateState | null {
  const activeStates = input.activeStates.filter(
    (state) => !isTerminalPhase(state) && !isExpiredAgentActivityState(state, input.nowMs),
  );
  if (activeStates.length === 0) {
    if (input.terminalState !== null) {
      return terminalAggregateState(input.terminalState);
    }
    // Alerts compare with the delivered aggregate; replays must repaint without buzzing.
    const recentTerminal = input.activeStates
      .filter((state) => isRecentTerminalState(state, input.nowMs))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const newest = recentTerminal[0];
    if (!newest) {
      return null;
    }
    return sanitizeAgentActivityAggregateState({
      title: "T3 Code",
      subtitle: newest.phase === "failed" ? "Agent work failed" : "Agent work completed",
      activeCount: 0,
      attentionCount: 0,
      updatedAt: newest.updatedAt,
      activities: recentTerminal.slice(0, MAX_ACTIVITY_ROWS).map(aggregateRowForState),
    });
  }
  const attentionCount = activeStates.filter((state) => isAttentionPhase(state.phase)).length;
  const recentTerminalStates = input.activeStates
    .filter((state) => isRecentTerminalState(state, input.nowMs))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const displayedStates = [
    ...activeStates
      .toSorted((a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase))
      .slice(0, MAX_ACTIVITY_ROWS),
    ...recentTerminalStates,
  ].slice(0, MAX_ACTIVITY_ROWS);
  const updatedAt = [...activeStates, ...recentTerminalStates].reduce((latest, state) =>
    state.updatedAt.localeCompare(latest.updatedAt) > 0 ? state : latest,
  ).updatedAt;
  return sanitizeAgentActivityAggregateState({
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: activeStates.length,
    attentionCount,
    updatedAt,
    activities: displayedStates.map(aggregateRowForState),
  });
}

export function activityPhasePriority(phase: RelayAgentActivityState["phase"]): number {
  if (isAttentionPhase(phase)) return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

type ActivityIdentity = Pick<
  RelayAgentActivityState,
  "environmentId" | "threadId" | "phase" | "updatedAt"
>;

function sameActivity(left: ActivityIdentity, right: ActivityIdentity): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.phase === right.phase &&
    left.updatedAt === right.updatedAt
  );
}

// Hidden rows may expire or lose access in the queue. Refresh the counts only while
// the preview that determined the queued alert still applies.
export function currentQueuedAggregate(
  queued: RelayAgentActivityAggregateState,
  states: ReadonlyArray<RelayAgentActivityState>,
  nowMs: number,
): RelayAgentActivityAggregateState | null {
  // A terminal publish can show its result alone even when other recent results exist.
  const result =
    queued.activeCount === 0 && queued.activities.length === 1 ? queued.activities[0] : null;
  const current = makeAggregateState({
    activeStates: states,
    terminalState: result
      ? (states.find(
          (state) => sameActivity(state, result) && isRecentTerminalState(state, nowMs),
        ) ?? null)
      : null,
    nowMs,
  });
  if (!current) return null;
  if (queued.activeCount === 0) {
    return current.activities.length === queued.activities.length &&
      current.activities.every((row, index) => sameActivity(row, queued.activities[index]!))
      ? current
      : null;
  }
  const isActiveRow = (row: Pick<RelayAgentActivityState, "phase">) =>
    row.phase !== "completed" && row.phase !== "failed";
  const queuedActive = queued.activities.filter(isActiveRow);
  const currentActive = current.activities.filter(isActiveRow);
  if (
    current.activeCount === 0 ||
    currentActive.length !== queuedActive.length ||
    !currentActive.every((row, index) => sameActivity(row, queuedActive[index]!))
  ) {
    return null;
  }
  const currentByThread = new Map(
    states.map((state) => [`${state.environmentId}\u0000${state.threadId}`, state]),
  );
  // Every queued row must still match its stored state so changed or revoked rows fail the gate,
  // while terminal rows whose 15-minute display window elapsed may drop out of `current`.
  const allQueuedStoredUnchanged = queued.activities.every((row) => {
    const stored = currentByThread.get(`${row.environmentId}\u0000${row.threadId}`);
    return stored !== undefined && sameActivity(stored, row);
  });
  if (!allQueuedStoredUnchanged) return null;
  const currentMatchesQueuedSubset = current.activities.every((row) =>
    queued.activities.some((queuedRow) => sameActivity(row, queuedRow)),
  );
  return currentMatchesQueuedSubset ? current : null;
}

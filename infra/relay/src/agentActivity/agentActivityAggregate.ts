import { deviceThreadKey } from "@t3tools/shared/deviceThreadMute";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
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

export function isMutedForDevice(
  keys: ReadonlyArray<string> | undefined,
  row: { readonly environmentId: string; readonly threadId: string },
): boolean {
  return keys?.includes(deviceThreadKey(row.environmentId, row.threadId)) === true;
}

/** A preference replay repaints silently. Keep undelivered transitions for the next event,
 * while restoring newly unmuted rows silently at their current phase. */
export function preferenceReplayBaseline(
  previous: Pick<RelayAgentActivityAggregateState, "activities"> | null,
  current: RelayAgentActivityAggregateState | null,
  restoredThreadKeys: ReadonlyArray<string> | undefined,
  acknowledgedRows?: RelayAgentActivityAggregateState["activities"],
): RelayAgentActivityAggregateState | null {
  if (!current || (!restoredThreadKeys && !acknowledgedRows)) return current;
  const acknowledged =
    acknowledgedRows ??
    current.activities.filter((row) => isMutedForDevice(restoredThreadKeys, row));
  const activities = current.activities.flatMap((row) => {
    const matches = (entry: typeof row) =>
      entry.environmentId === row.environmentId && entry.threadId === row.threadId;
    const old = previous?.activities.find(matches);
    // A redelivered replay must not roll back a transition already handled by its own job.
    if (old?.phase === row.phase && old.updatedAt === row.updatedAt) return [old];
    const baseline = acknowledged.find(matches) ?? old;
    return baseline ? [baseline] : [];
  });
  return { ...current, activities };
}

export function isActiveAt(state: RelayAgentActivityState, nowMs: number): boolean {
  return !isTerminalPhase(state) && !isExpiredAgentActivityState(state, nowMs);
}

export function makeAggregateState(input: {
  readonly mutedThreadKeys?: ReadonlyArray<string> | undefined;
  readonly activeStates: ReadonlyArray<RelayAgentActivityState>;
  readonly terminalState: RelayAgentActivityState | null;
  readonly nowMs: number;
}): RelayAgentActivityAggregateState | null {
  const visibleStates = input.activeStates.filter(
    (row) => !isMutedForDevice(input.mutedThreadKeys, row),
  );
  const activeStates = visibleStates.filter((state) => isActiveAt(state, input.nowMs));
  if (activeStates.length === 0) {
    if (
      input.terminalState !== null &&
      !isMutedForDevice(input.mutedThreadKeys, input.terminalState)
    ) {
      return terminalAggregateState(input.terminalState);
    }
    // Alerts compare with the delivered aggregate; replays must repaint without buzzing.
    const recentTerminal = visibleStates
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
      updatedAt: newest.updatedAt,
      activities: recentTerminal.slice(0, MAX_ACTIVITY_ROWS).map(aggregateRowForState),
    });
  }
  const recentTerminalStates = visibleStates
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
    updatedAt,
    activities: displayedStates.map(aggregateRowForState),
  });
}

export function activityPhasePriority(phase: RelayAgentActivityState["phase"]): number {
  if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import {
  matchesActivityRun,
  type OrchestrationV2DelegatedTaskActivityReason,
  type OrchestrationV2DelegatedTaskActivityState,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";
import { isTerminalSubagentStatus } from "./subagentRuntime.ts";

type EvidenceRow = Pick<OrchestrationV2Subagent, "status" | "activity" | "lastProgressAt"> & {
  readonly id: string;
  readonly childThreadId: string | null;
};

export interface DelegatedTaskEvidence {
  readonly observation: NonNullable<OrchestrationV2Subagent["activity"]>["evidence"];
  readonly state: OrchestrationV2DelegatedTaskActivityState;
  readonly reason: OrchestrationV2DelegatedTaskActivityReason | undefined;
  readonly label: string | undefined;
  readonly sinceMs: number;
  /** Null until the server has seen the child make progress. */
  readonly lastProgressAtMs: number | null;
}

/** The task row behind a pending background task, by its subagent id or its child thread. */
export function findDelegatedTaskRow<Row extends EvidenceRow>(
  rows: ReadonlyArray<Row>,
  key: { readonly subagentId?: string | undefined; readonly childThreadId?: string | undefined },
): Row | undefined {
  // Follow-up tasks share a child thread, so the exact task wins over the thread match.
  return (
    (key.subagentId === undefined
      ? undefined
      : rows.findLast((row) => row.id === key.subagentId)) ??
    (key.childThreadId === undefined
      ? undefined
      : rows.findLast((row) => row.childThreadId === key.childThreadId))
  );
}

/** Null for a settled task, whose last activity no longer describes anything. */
export function delegatedTaskEvidence(row: EvidenceRow | undefined): DelegatedTaskEvidence | null {
  if (row?.activity === undefined || isTerminalSubagentStatus(row.status)) return null;
  const { activity } = row;
  return {
    state: activity.state,
    observation: activity.evidence,
    reason: activity.reason,
    label: activity.label?.replace(/\s+/gu, " ").trim() || undefined,
    sinceMs: DateTime.toEpochMillis(activity.since),
    lastProgressAtMs:
      row.lastProgressAt === undefined ? null : DateTime.toEpochMillis(row.lastProgressAt),
  };
}

/** A native child can reuse the same thread with no run ID. Its start time scopes the sample. */
export function threadWorkEvidence(
  shell: OrchestrationV2ThreadShell | null | undefined,
): DelegatedTaskEvidence | null {
  if (!shell?.workActivity || !matchesActivityRun(shell, shell.workActivity)) return null;
  const activity = shell.workActivity;
  return {
    state: activity.state,
    observation: activity.evidence,
    reason: activity.reason,
    label: undefined,
    sinceMs: Date.parse(activity.since),
    lastProgressAtMs: Date.parse(activity.lastProgressAt),
  };
}

export function subagentWorkEvidence(
  row: Pick<ThreadSubagentOverviewRow, "active" | "childShell" | "subagent">,
): DelegatedTaskEvidence | null {
  if (!row.active) return null;
  return row.childShell === null
    ? delegatedTaskEvidence(row.subagent ?? undefined)
    : threadWorkEvidence(row.childShell);
}

export function threadWorkText(
  evidence: DelegatedTaskEvidence,
  nowMs: number,
  resolve: M = mSource,
): string {
  return `${delegatedTaskStateText(evidence, resolve)} · ${delegatedTaskRecencyText(evidence, nowMs, resolve)}`;
}

/** The evidence a summary line should show: a quiet task first, else the most recent progress. */
export function pickDelegatedTaskEvidence(
  evidence: ReadonlyArray<DelegatedTaskEvidence>,
): DelegatedTaskEvidence | null {
  const recency = (item: DelegatedTaskEvidence) => item.lastProgressAtMs ?? item.sinceMs;
  const quiet = evidence.filter((item) => item.state === "quiet");
  if (quiet.length > 0) return quiet.reduce((a, b) => (recency(b) < recency(a) ? b : a));
  return evidence.length === 0
    ? null
    : evidence.reduce((a, b) => (recency(b) > recency(a) ? b : a));
}

// The server records progress at most once a minute from a once-a-minute sweep, so a
// busy task's timestamp can trail by up to two minutes. Finer copy would read as stalling.
const RECENT_ACTIVITY_MS = 2 * 60_000;

function formatMinutes(durationMs: number, resolve: M): string {
  const totalMinutes = Math.floor(durationMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return resolve(msg`${{ minutes }}m`);
  return minutes === 0 ? resolve(msg`${{ hours }}h`) : resolve(msg`${{ hours }}h ${{ minutes }}m`);
}

/** Ticks with the clock: pass the current time rather than caching the result. */
export function delegatedTaskRecencyText(
  evidence: DelegatedTaskEvidence,
  nowMs: number,
  resolve: M = mSource,
): string {
  const elapsedMs = Math.max(0, nowMs - (evidence.lastProgressAtMs ?? evidence.sinceMs));
  if (evidence.state !== "quiet" && elapsedMs < RECENT_ACTIVITY_MS) {
    return resolve(msg`Recent activity`);
  }
  const ago = formatMinutes(elapsedMs, resolve);
  return evidence.state === "quiet"
    ? resolve(msg`No activity for ${{ ago }}`)
    : resolve(msg`Last activity ${{ ago }} ago`);
}

export function delegatedTaskStateText(
  evidence: DelegatedTaskEvidence,
  resolve: M = mSource,
): string {
  switch (evidence.observation?.kind) {
    case "command_process":
      return resolve(msg("Running a command"));
    case "stop_unresponsive":
      return resolve(msg("Not responding to Stop"));
    case "unknown":
      return resolve(msg("Unknown"));
    case "command_record":
      return resolve(msg`Waiting on a command`);
  }
  if (evidence.state === "active") return resolve(msg({ context: "task activity" })`Active`);
  if (evidence.state === "quiet" && evidence.observation?.kind !== "dependency")
    return resolve(msg({ context: "task activity" })`Quiet`);
  switch (evidence.reason) {
    case "command":
      return resolve(msg`Waiting on a command`);
    case "background_task":
      return resolve(msg`Waiting on a background task`);
    case "child_task":
      return resolve(msg`Waiting on a subtask`);
    case "question":
      return resolve(msg`Waiting on a question`);
    case "approval":
      return resolve(msg`Waiting on an approval`);
    case undefined:
      return resolve(msg({ context: "task activity" })`Waiting`);
  }
}

const STALL_THRESHOLD_PRESET_MINUTES: ReadonlyArray<number> = [0, 5, 15, 30, 60];

/** The shared threshold in minutes, or null when the environments enforce different thresholds. */
export function delegatedTaskUniformStallMinutes(
  thresholds: ReadonlyArray<Duration.Duration>,
): number | null {
  const [first, ...rest] = thresholds.map(Duration.toMillis);
  if (first === undefined || rest.some((millis) => millis !== first)) return null;
  return Math.ceil(first / 60_000);
}

/** The preset minutes, plus the current value when it is not one of them. */
export function delegatedTaskStallOptions(currentMinutes: number | null): ReadonlyArray<number> {
  return currentMinutes === null || STALL_THRESHOLD_PRESET_MINUTES.includes(currentMinutes)
    ? STALL_THRESHOLD_PRESET_MINUTES
    : [...STALL_THRESHOLD_PRESET_MINUTES, currentMinutes].sort((a, b) => a - b);
}

export function delegatedTaskStallOptionLabel(minutes: number, resolve: M = mSource): string {
  return minutes === 0
    ? resolve(msg({ context: "delegated task alert threshold" })`Off`)
    : resolve(msg`${{ minutes }} minutes`);
}

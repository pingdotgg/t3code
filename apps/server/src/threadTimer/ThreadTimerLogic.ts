import type { ThreadId } from "@t3tools/contracts";

export interface ThreadTimerRecord {
  readonly threadId: ThreadId;
  readonly startEpochMs: number;
  readonly deadlineEpochMs: number;
  readonly budgetSeconds: number;
  readonly label: string | null;
  readonly pausedRemainingSeconds: number | null;
  readonly expiredNotifiedAtMs: number | null;
  readonly updatedAtMs: number;
}

export interface ThreadTimerStatus {
  readonly active: boolean;
  readonly paused: boolean;
  readonly elapsedSeconds: number;
  readonly remainingSeconds: number;
  readonly percentUsed: number;
  readonly expired: boolean;
  readonly budgetSeconds?: number;
  readonly startEpochMs?: number;
  readonly deadlineEpochMs?: number;
  readonly label?: string | null;
}

export type ParsedTimerSlashCommand =
  | { readonly kind: "start"; readonly budgetSeconds: number; readonly label: string | null }
  | { readonly kind: "clear" }
  | { readonly kind: "status" }
  | { readonly kind: "invalid"; readonly message: string };

const MAX_BUDGET_SECONDS = 24 * 60 * 60;
const TIMER_COMMAND_PATTERN = /^\s*\/timer(?:\s+([\s\S]*))?$/iu;
const DURATION_SEGMENT_PATTERN =
  /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)/giu;
const EXPIRY_NOTIFICATION_PREFIX = "[Time budget expired";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Formats seconds in the compact wall-clock style used by timer banners:
 * `6m12s`, `3m48s`, `10m00s`, or `1h05m00s` for durations of an hour or more.
 */
export function formatTimerDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return `${hours}h${pad2(minutes)}m${pad2(seconds)}s`;
  }
  return `${minutes}m${pad2(seconds)}s`;
}

export function computeThreadTimerStatus(
  record: ThreadTimerRecord | null,
  nowMs: number,
): ThreadTimerStatus {
  if (record === null) {
    return {
      active: false,
      paused: false,
      elapsedSeconds: 0,
      remainingSeconds: 0,
      percentUsed: 0,
      expired: false,
    };
  }
  if (record.pausedRemainingSeconds !== null) {
    const elapsedSeconds = Math.max(0, record.budgetSeconds - record.pausedRemainingSeconds);
    return {
      active: true,
      paused: true,
      elapsedSeconds,
      remainingSeconds: record.pausedRemainingSeconds,
      percentUsed:
        record.budgetSeconds <= 0
          ? 100
          : Math.min(100, Math.round((elapsedSeconds / record.budgetSeconds) * 100)),
      expired: false,
      budgetSeconds: record.budgetSeconds,
      startEpochMs: record.startEpochMs,
      deadlineEpochMs: record.deadlineEpochMs,
      label: record.label,
    };
  }
  const elapsedMs = Math.max(0, nowMs - record.startEpochMs);
  const elapsedSeconds = Math.floor(elapsedMs / 1000);
  const expired = nowMs >= record.deadlineEpochMs;
  const remainingSeconds = expired ? 0 : Math.max(0, record.budgetSeconds - elapsedSeconds);
  const percentUsed =
    record.budgetSeconds <= 0
      ? 100
      : expired
        ? 100
        : Math.min(100, Math.round((elapsedSeconds / record.budgetSeconds) * 100));
  return {
    active: true,
    paused: false,
    elapsedSeconds,
    remainingSeconds,
    percentUsed,
    expired,
    budgetSeconds: record.budgetSeconds,
    startEpochMs: record.startEpochMs,
    deadlineEpochMs: record.deadlineEpochMs,
    label: record.label,
  };
}

function formatLabelSuffix(label: string | null | undefined): string {
  const trimmed = label?.trim();
  return trimmed && trimmed.length > 0 ? ` (${trimmed})` : "";
}

export function formatPassiveTimerLine(record: ThreadTimerRecord, nowMs: number): string {
  const status = computeThreadTimerStatus(record, nowMs);
  const labelSuffix = formatLabelSuffix(record.label);
  const elapsed = formatTimerDuration(status.elapsedSeconds);
  const budget = formatTimerDuration(record.budgetSeconds);
  if (status.paused) {
    return `[Time budget paused${labelSuffix}: ${formatTimerDuration(status.remainingSeconds)} remaining of ${budget}]`;
  }
  if (status.expired) {
    return `[Time budget expired${labelSuffix}: ${elapsed} elapsed of ${budget}]`;
  }
  const remaining = formatTimerDuration(status.remainingSeconds);
  return `[Time budget${labelSuffix}: ${elapsed} elapsed / ${remaining} remaining of ${budget} (${status.percentUsed}% used)]`;
}

export function formatExpiryNotification(record: ThreadTimerRecord, nowMs: number): string {
  const status = computeThreadTimerStatus(record, nowMs);
  const labelSuffix = formatLabelSuffix(record.label);
  const elapsed = formatTimerDuration(Math.max(record.budgetSeconds, status.elapsedSeconds));
  return `[Time budget expired${labelSuffix}: ${elapsed} elapsed]`;
}

function isTimerNotificationText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(EXPIRY_NOTIFICATION_PREFIX) || trimmed.startsWith("[Time budget started")
  );
}

export function withPassiveTimerLine(text: string, line: string | null): string {
  if (line === null || line === "" || isTimerNotificationText(text)) {
    return text;
  }
  return text === "" ? line : `${line}\n\n${text}`;
}

export function parseDurationSeconds(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) return null;

  // Bare number defaults to minutes (e.g. `/timer 10` -> 10m).
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const minutes = Number(trimmed);
    const seconds = Math.round(minutes * 60);
    return Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_BUDGET_SECONDS
      ? seconds
      : null;
  }

  let totalSeconds = 0;
  let consumedLength = 0;
  for (const match of trimmed.matchAll(DURATION_SEGMENT_PATTERN)) {
    if (match.index !== consumedLength) {
      return null;
    }
    const rawValue = Number(match[1]);
    const unit = match[2]?.toLowerCase() ?? "";
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      return null;
    }
    if (unit.startsWith("h")) {
      totalSeconds += rawValue * 3600;
    } else if (unit.startsWith("m")) {
      totalSeconds += rawValue * 60;
    } else {
      totalSeconds += rawValue;
    }
    consumedLength += match[0].length;
  }

  if (consumedLength !== trimmed.length) {
    return null;
  }
  const rounded = Math.round(totalSeconds);
  return rounded > 0 && rounded <= MAX_BUDGET_SECONDS ? rounded : null;
}

export function parseTimerSlashCommand(text: string): ParsedTimerSlashCommand | null {
  const match = TIMER_COMMAND_PATTERN.exec(text);
  if (!match) return null;

  const rest = (match[1] ?? "").trim();
  if (rest.length === 0) {
    return { kind: "status" };
  }

  const firstSpace = rest.search(/\s/u);
  const firstToken = (firstSpace === -1 ? rest : rest.slice(0, firstSpace)).trim();
  const remainder = firstSpace === -1 ? "" : rest.slice(firstSpace + 1).trim();
  const normalizedFirst = firstToken.toLowerCase();

  if (
    normalizedFirst === "clear" ||
    normalizedFirst === "stop" ||
    normalizedFirst === "cancel" ||
    normalizedFirst === "off"
  ) {
    return { kind: "clear" };
  }
  if (normalizedFirst === "status") {
    return { kind: "status" };
  }

  const budgetSeconds = parseDurationSeconds(firstToken);
  if (budgetSeconds === null) {
    return {
      kind: "invalid",
      message:
        "Usage: /timer <duration> [label] (e.g. /timer 10m, /timer 90s, /timer 1h30m), /timer status, or /timer clear",
    };
  }

  return {
    kind: "start",
    budgetSeconds,
    label: remainder.length > 0 ? remainder : null,
  };
}

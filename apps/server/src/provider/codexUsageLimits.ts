import type {
  ProviderUsageLimitsUpdate,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type * as CodexErrors from "effect-codex-app-server/errors";

import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { planUsageWindows } from "@t3tools/shared/usageLimits";

interface CodexRateLimitWindow {
  readonly usedPercent: number;
  readonly resetsAt?: number | null;
  readonly windowDurationMins?: number | null;
}

export interface CodexRateLimitSnapshot {
  readonly limitId?: string | null;
  readonly planType?: string | null;
  readonly rateLimitReachedType?: string | null;
  /** Set by `codexAccountRead` only. Notifications never carry it, so it outlasts them. */
  readonly ordinaryUsageDenied?: boolean;
  readonly primary?: CodexRateLimitWindow | null;
  readonly secondary?: CodexRateLimitWindow | null;
  readonly individualLimit?: {
    readonly remainingPercent: number;
    readonly resetsAt: number;
  } | null;
}

const WORKSPACE_BLOCKS = new Set([
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
  "workspace_owner_usage_limit_reached",
  "workspace_member_usage_limit_reached",
]);

// Model-specific snapshots describe their own allowance; older CLIs omit limit IDs.
function isMainCodexSnapshot(snapshot: CodexRateLimitSnapshot): boolean {
  return !snapshot.limitId || snapshot.limitId === "codex";
}

function isWorkspaceBlocked(snapshot: CodexRateLimitSnapshot): boolean {
  return (
    isMainCodexSnapshot(snapshot) &&
    typeof snapshot.rateLimitReachedType === "string" &&
    WORKSPACE_BLOCKS.has(snapshot.rateLimitReachedType)
  );
}

function exhaustedPlanWindows(snapshot: CodexRateLimitSnapshot, nowMs: number | undefined) {
  return planUsageWindows("codex", codexRateLimitsToWindows(snapshot)).filter(
    (window) =>
      window.usedPercent >= 100 &&
      (nowMs === undefined || !window.resetsAt || !(Date.parse(window.resetsAt) <= nowMs)),
  );
}

/**
 * The main snapshot of an account read, with its permission settled once at the time of the read.
 * A denial beside an exhausted plan window alone is a timed limit, and like an unknown permission
 * leaves the last answer standing. Deciding later would deny a limit when its window expires.
 */
export function codexAccountRead(
  response: {
    readonly rateLimits: CodexRateLimitSnapshot;
    readonly rateLimitsByLimitId?:
      | Readonly<Record<string, CodexRateLimitSnapshot>>
      | null
      | undefined;
    readonly ordinaryUsageAllowed?: boolean | null | undefined;
  },
  readAtMs: number,
): CodexRateLimitSnapshot {
  const { ordinaryUsageDenied: _unread, ...snapshot } =
    response.rateLimitsByLimitId?.codex ?? response.rateLimits;
  if (response.ordinaryUsageAllowed == null) return snapshot;
  if (response.ordinaryUsageAllowed) return { ...snapshot, ordinaryUsageDenied: false };
  return isWorkspaceBlocked(snapshot) || exhaustedPlanWindows(snapshot, readAtMs).length === 0
    ? { ...snapshot, ordinaryUsageDenied: true }
    : snapshot;
}

/** Whether Codex refuses the account for a reason no window reset lifts. */
export function isCodexUsageBlocked(snapshot: CodexRateLimitSnapshot | undefined): boolean {
  return (
    snapshot !== undefined &&
    (isWorkspaceBlocked(snapshot) || snapshot.ordinaryUsageDenied === true)
  );
}

export interface CodexResetCreditsSummary {
  readonly availableCount: number;
  readonly credits?: ReadonlyArray<{
    readonly status: string;
    readonly expiresAt?: number | null;
  }> | null;
}

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function kindForDuration(mins: number): ServerProviderUsageWindow["kind"] {
  if (mins >= MONTH_MINS) return "monthly";
  if (mins >= WEEK_MINS) return "weekly";
  return "session";
}

function labelForKind(kind: ServerProviderUsageWindow["kind"]): string {
  return kind === "session" ? "Session" : kind === "weekly" ? "Weekly" : "Monthly";
}

/** primary/secondary are positions; without windowDurationMins, paid plans use 5-hour/weekly windows and Free/Go use monthly. */
function codexRateLimitsToWindows(
  snapshot: CodexRateLimitSnapshot,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (!isMainCodexSnapshot(snapshot)) return [];
  const isMonthlyPlan = snapshot.planType === "free" || snapshot.planType === "go";
  const positions = [
    ["primary", snapshot.primary, isMonthlyPlan ? MONTH_MINS : SESSION_MINS],
    ["secondary", snapshot.secondary, WEEK_MINS],
  ] as const;
  const windows: ServerProviderUsageWindow[] = [];
  for (const [id, window, fallbackMins] of positions) {
    if (!window || !Number.isFinite(window.usedPercent)) continue;
    const windowDurationMins =
      typeof window.windowDurationMins === "number" ? window.windowDurationMins : fallbackMins;
    const kind = kindForDuration(windowDurationMins);
    const resetsAt = isoFromEpochSeconds(window.resetsAt);
    windows.push({
      id,
      kind,
      label: labelForKind(kind),
      usedPercent: clampPercent(window.usedPercent),
      windowDurationMins,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  const individualLimit = snapshot.individualLimit;
  if (individualLimit && Number.isFinite(individualLimit.remainingPercent)) {
    const resetsAt = isoFromEpochSeconds(individualLimit.resetsAt);
    windows.push({
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: clampPercent(100 - individualLimit.remainingPercent),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return windows;
}

function codexResetCreditsToContract(
  summary: CodexResetCreditsSummary | null | undefined,
): ServerProviderResetCredits | undefined {
  if (!summary) return undefined;
  const expiries = (summary.credits ?? [])
    .filter((credit) => credit.status === "available")
    .map((credit) => credit.expiresAt)
    .filter((value): value is number => typeof value === "number");
  const nextExpiresAt =
    expiries.length > 0 ? isoFromEpochSeconds(Math.min(...expiries)) : undefined;
  return {
    availableCount: Math.max(0, summary.availableCount),
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
  };
}

export function codexRateLimitsToLimits(input: {
  readonly snapshot: CodexRateLimitSnapshot;
  readonly rateLimitsByLimitId?:
    | Readonly<Record<string, CodexRateLimitSnapshot>>
    | null
    | undefined;
  readonly resetCredits?: CodexResetCreditsSummary | null | undefined;
  readonly ordinaryUsageAllowed?: boolean | null | undefined;
  readonly checkedAt: string;
}): ServerProviderUsageLimits {
  const resetCredits = codexResetCreditsToContract(input.resetCredits);
  const snapshot = codexAccountRead(
    {
      rateLimits: input.snapshot,
      rateLimitsByLimitId: input.rateLimitsByLimitId,
      ordinaryUsageAllowed: input.ordinaryUsageAllowed,
    },
    Date.parse(input.checkedAt),
  );
  const { ordinaryUsageDenied } = snapshot;
  return {
    ...makeUsageLimits({
      checkedAt: input.checkedAt,
      windows: codexRateLimitsToWindows(snapshot),
    }),
    ...(isWorkspaceBlocked(snapshot) ? { usageBlocked: true } : {}),
    ...(ordinaryUsageDenied !== undefined ? { ordinaryUsageDenied } : {}),
    ...(resetCredits ? { resetCredits } : {}),
  };
}

export function codexRateLimitsToUpdate(
  snapshot: CodexRateLimitSnapshot,
  previous?: CodexRateLimitSnapshot,
): ProviderUsageLimitsUpdate | undefined {
  const previousWindows = previous ? codexRateLimitsToWindows(previous) : [];
  // Token ticks repeat session-cached limits that may predate an account probe or reset.
  const windows = codexRateLimitsToWindows(snapshot).filter((window) => {
    const existing = previousWindows.find((candidate) => candidate.id === window.id);
    return (
      !existing ||
      existing.kind !== window.kind ||
      existing.usedPercent !== window.usedPercent ||
      existing.resetsAt !== window.resetsAt ||
      existing.windowDurationMins !== window.windowDurationMins
    );
  });
  // Null clears a block here, but a repeated cached null must not undo a newer account probe,
  // so the flag only travels with a change: its own, or a window's.
  const blocked =
    isMainCodexSnapshot(snapshot) && snapshot.rateLimitReachedType !== undefined
      ? isWorkspaceBlocked(snapshot)
      : undefined;
  const blockChanged =
    blocked !== undefined &&
    (previous?.rateLimitReachedType === undefined || blocked !== isWorkspaceBlocked(previous));
  if (windows.length === 0 && !blockChanged) return undefined;
  return { windows, ...(blocked !== undefined ? { usageBlocked: blocked } : {}) };
}

export function codexRateLimitsFailureMessage(error: CodexErrors.CodexAppServerError): string {
  switch (error._tag) {
    case "CodexAppServerRequestError":
      return `Codex could not read usage (JSON-RPC ${error.code}).`;
    case "CodexAppServerSpawnError":
      return "Codex could not be started to read usage.";
    case "CodexAppServerProcessExitedError":
      return "Codex exited before it could report usage.";
    default:
      return "Codex did not answer the usage request.";
  }
}

/** Rate-limit notifications are partial: omitted fields preserve earlier session values. */
export function mergeCodexRateLimits(
  previous: CodexRateLimitSnapshot | undefined,
  update: CodexRateLimitSnapshot,
): CodexRateLimitSnapshot | undefined {
  // Model-specific snapshots must not overwrite the main allowance.
  if (update.limitId && update.limitId !== "codex") return previous;
  if (!previous) return update;
  return {
    ...previous,
    ...(update.limitId !== undefined ? { limitId: update.limitId } : {}),
    ...(update.planType !== undefined ? { planType: update.planType } : {}),
    ...(update.rateLimitReachedType !== undefined
      ? { rateLimitReachedType: update.rateLimitReachedType }
      : {}),
    ...(update.ordinaryUsageDenied !== undefined
      ? { ordinaryUsageDenied: update.ordinaryUsageDenied }
      : {}),
    ...(update.primary !== undefined ? { primary: update.primary } : {}),
    ...(update.secondary !== undefined ? { secondary: update.secondary } : {}),
    ...(update.individualLimit !== undefined ? { individualLimit: update.individualLimit } : {}),
  };
}

export function activeCodexUsageLimit(
  snapshot: CodexRateLimitSnapshot | undefined,
  now?: DateTime.Utc,
) {
  if (!snapshot) return undefined;
  const nowMs = now === undefined ? undefined : DateTime.toEpochMillis(now);
  if (isCodexUsageBlocked(snapshot)) return { resetAt: null };
  let resetAt: string | undefined;
  for (const window of exhaustedPlanWindows(snapshot, nowMs)) {
    // All exhausted windows must reset before a continuation can run.
    if (!window.resetsAt) return { resetAt: null };
    if (resetAt === undefined || Date.parse(window.resetsAt) > Date.parse(resetAt)) {
      resetAt = window.resetsAt;
    }
  }
  return resetAt === undefined ? undefined : { resetAt };
}

export function codexUsageLimitResetAt(
  snapshot: CodexRateLimitSnapshot | undefined,
): string | null {
  return activeCodexUsageLimit(snapshot)?.resetAt ?? null;
}

const CODEX_RESET_TEXT =
  /[Tt]ry again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([AP]M)\./;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The zone Codex prints reset times in: its own `TZ`, else the server's. */
export function codexTimeZone(
  environment: Readonly<Record<string, string | undefined>>,
): DateTime.TimeZone {
  return Option.getOrElse(
    DateTime.zoneMakeNamed(environment.TZ?.replace(/^:/, "") ?? ""),
    DateTime.zoneMakeLocal,
  );
}

/**
 * Codex writes a usage limit's reset into its error text in its own local time:
 * "Try again at 3:37 PM." for today, else "try again at Nov 11th, 2026 3:37 PM.".
 * It is the only reset left when a proxy such as CLIProxyAPI strips the rate-limit snapshot.
 * `failedAt` is when Codex reported the failure, which fixes the date of today's form.
 */
export function codexMessageResetAt(
  message: string,
  failedAt: DateTime.DateTime,
  zone: DateTime.TimeZone,
): string | null {
  const match = CODEX_RESET_TEXT.exec(message);
  if (!match) return null;
  const [, month, day, year, hour, minute, meridiem] = match;
  const monthIndex = month === undefined ? undefined : MONTHS.indexOf(month);
  if (monthIndex === -1) return null;
  const today = DateTime.toParts(DateTime.setZone(failedAt, zone));
  const reset = DateTime.makeZoned(
    {
      year: monthIndex === undefined ? today.year : Number(year),
      month: monthIndex === undefined ? today.month : monthIndex + 1,
      day: monthIndex === undefined ? today.day : Number(day),
      hour: (Number(hour) % 12) + (meridiem === "PM" ? 12 : 0),
      minute: Number(minute),
    },
    // The repeated hour at a DST fall-back takes its later instant so a resume never fires early.
    { timeZone: zone, adjustForTimeZone: true, disambiguation: "later" },
  );
  if (Option.isNone(reset)) return null;
  // Codex drops the seconds, so the next minute is the first one past the reset.
  const resetAt = DateTime.add(reset.value, { minutes: 1 });
  return DateTime.isGreaterThan(resetAt, failedAt) ? DateTime.formatIso(resetAt) : null;
}

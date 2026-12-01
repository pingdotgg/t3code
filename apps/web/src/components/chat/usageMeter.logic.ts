import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  elapsedShare,
  type LimitPace,
  paceOf,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import { m, type MessageResolver } from "~/i18n/messages";

export type UsageMeterFreshness = "live" | "stale" | "unavailable";
export type UsageMeterTone = "error" | "warning" | null;

export interface UsageMeterWindow {
  readonly window: ServerProviderUsageWindow;
  readonly shortLabel: string;
  readonly lengthLabel: string | null;
  readonly usedPercent: number;
  readonly elapsedPercent: number | null;
  readonly pace: LimitPace | null;
  readonly tone: UsageMeterTone;
  readonly resetsAt: number | null;
}

export interface UsageMeterModel {
  readonly freshness: UsageMeterFreshness;
  readonly staleReason: "disconnected" | "window-reset" | null;
  readonly notice: string | null;
  readonly header: readonly UsageMeterWindow[];
  readonly rows: readonly UsageMeterWindow[];
}

function windowLabels(window: ServerProviderUsageWindow) {
  if (window.windowDurationMins === undefined) {
    return { shortLabel: window.label, lengthLabel: null };
  }
  const shortLabel =
    formatDuration(window.windowDurationMins * 60_000).match(/^\d+[hd]/)?.[0] ?? "0h";
  const count = shortLabel.slice(0, -1);
  const unit = shortLabel.endsWith("h") ? "hour" : "day";
  return { shortLabel, lengthLabel: `${count} ${unit}${count === "1" ? "" : "s"}` };
}

function meterWindow(window: ServerProviderUsageWindow, now: number): UsageMeterWindow {
  // Round at the used side of a half-percent tie before taking the complement.
  const usedPercent =
    100 - remainingPercent({ ...window, usedPercent: Math.round(window.usedPercent) });
  const elapsed = elapsedShare(window, now);
  const resetsAt = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  return {
    window,
    ...windowLabels(window),
    usedPercent,
    elapsedPercent: elapsed === null ? null : elapsed * 100,
    pace: paceOf(window, now),
    tone: usedPercent >= 90 ? "error" : usedPercent >= 80 ? "warning" : null,
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
  };
}

/** Returns null when the provider reports no limits object, so no meter row renders. */
export function usageMeterModel(
  input: {
    readonly limits: ServerProviderUsageLimits | undefined;
    readonly environmentConnected: boolean;
    readonly now: number;
  },
  resolve: MessageResolver = m,
): UsageMeterModel | null {
  const { limits, environmentConnected, now } = input;
  if (limits === undefined) return null;
  const notice = limitsNotice(limits, resolve);
  if (notice !== null) {
    return { freshness: "unavailable", staleReason: null, notice, header: [], rows: [] };
  }

  const rows = limits.windows.map((window) => meterWindow(window, now));
  const session = rows.find(({ window }) => window.kind === "session");
  const longer =
    rows.find(({ window }) => window.kind === "weekly") ??
    rows.find(({ window }) => window.kind === "monthly");
  const header = rows.filter((row) => row === session || row === longer);
  const staleReason = !environmentConnected
    ? "disconnected"
    : header.some(({ resetsAt }) => resetsAt !== null && resetsAt < now)
      ? "window-reset"
      : null;
  return {
    freshness: staleReason === null ? "live" : "stale",
    staleReason,
    notice: null,
    header,
    rows,
  };
}

function escapeDismissId(id: string): string {
  return id.replaceAll("%", "%25").replaceAll(":", "%3A");
}

export function usageMeterDismissKey(providerInstanceId: string, row: UsageMeterWindow): string {
  return `${escapeDismissId(providerInstanceId)}:${escapeDismissId(row.window.id)}:${row.resetsAt ?? ""}`;
}

const DISMISS_KEY = /^(?:[^:%]|%25|%3A)+:(?:[^:%]|%25|%3A)+:(-?\d*)$/;

export function liveUsageMeterDismissals(keys: readonly string[], now: number): readonly string[] {
  return keys.filter((key) => {
    const resetsAt = DISMISS_KEY.exec(key)?.[1];
    if (resetsAt === undefined) return false;
    // A window without a reset time never expires, so its dismissal stays.
    if (resetsAt === "") return true;
    return Number.isSafeInteger(Number(resetsAt)) && Number(resetsAt) >= now;
  });
}

/** The header window the composer should warn about, or null. */
export function composerUsageFallback(input: {
  readonly model: UsageMeterModel | null;
  readonly providerInstanceId: string | null;
  readonly meterOnScreen: boolean;
  readonly dismissed: readonly string[];
  readonly now: number;
}): UsageMeterWindow | null {
  const { model, providerInstanceId, meterOnScreen, dismissed, now } = input;
  if (meterOnScreen || model?.freshness !== "live" || providerInstanceId === null) return null;

  let best: UsageMeterWindow | null = null;
  for (const row of model.header) {
    if (row.usedPercent <= (best?.usedPercent ?? 80)) continue;
    if (
      (row.resetsAt === null || row.resetsAt >= now) &&
      dismissed.includes(usageMeterDismissKey(providerInstanceId, row))
    )
      continue;
    best = row;
  }
  return best;
}

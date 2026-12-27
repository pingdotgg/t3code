// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { parseDay } from "./usageRange.ts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg, type M } from "gt-i18n";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { forecastLimits, type LimitSample, type UsageSpan } from "@t3tools/shared/limitForecast";
import {
  collectLimitAccounts,
  type LimitPool,
  displayLimitWindows,
  remainingPercent,
  type LimitPoolWindow,
  paceRemainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";

const MINUTE = 60_000;
/** Longer than any view shows, plus the hours its first rate averages over. */
const KEPT = 21 * 24 * 60;
const SPACING = 10;

// [minute read, percent left, minute it resets or 0]: a busy fortnight stays in the tens of kilobytes.
const Reading = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]);
export const LimitHistorySchema = Schema.Record(Schema.String, Schema.Array(Reading));
export type LimitHistory = typeof LimitHistorySchema.Type;
type Reading = typeof Reading.Type;
export const EMPTY_HISTORY: LimitHistory = {};

const limitHistoryKey = (accountKey: string, windowId: string) => `${accountKey} ${windowId}`;

/** Adds a reading, or moves the last one along while nothing changes. Null when there is nothing new. */
function withReading(readings: readonly Reading[], next: Reading): readonly Reading[] | null {
  const last = readings.at(-1);
  if (last && next[0] <= last[0]) return null;
  const same = (a: Reading | undefined, b: Reading) =>
    a !== undefined && a[1] === b[1] && Math.abs(a[2] - b[2]) <= 2;
  const isRefill = last !== undefined && next[1] > last[1];
  if (last && !isRefill && next[0] - last[0] < SPACING) return null;
  const kept = readings.filter(([minute]) => next[0] - minute <= KEPT);
  return same(last, next) && same(readings.at(-2), next)
    ? [...kept.slice(0, -1), next]
    : [...kept, next];
}

type Presentations = Parameters<typeof collectLimitAccounts>[0];

export function recordLimitHistory(
  history: LimitHistory,
  presentations: Presentations,
): LimitHistory {
  const changed: Record<string, readonly Reading[]> = {};
  for (const { key, limits } of collectLimitAccounts(presentations)) {
    if (!Number.isFinite(Date.parse(limits.checkedAt))) continue;
    for (const window of limits.windows) {
      const at = limitHistoryKey(key, window.id);
      const readings = withReading(history[at] ?? [], [
        Math.round(Date.parse(limits.checkedAt) / MINUTE),
        Math.round((100 - window.usedPercent) * 10) / 10,
        window.resetsAt ? Math.round(Date.parse(window.resetsAt) / MINUTE) || 0 : 0,
      ]);
      if (readings) changed[at] = readings;
    }
  }

  if (!Object.keys(changed).length) return history;
  const newest = Math.max(...Object.values(changed).map((readings) => readings.at(-1)![0]));
  const kept = Object.entries(history).filter(
    ([, readings]) => newest - (readings.at(-1)?.[0] ?? 0) <= KEPT,
  );
  return { ...Object.fromEntries(kept), ...changed };
}

export function createLimitHistoryAtom(presentations: Atom.Atom<Presentations>) {
  return Atom.make((get) =>
    recordLimitHistory(
      Option.getOrElse(get.self<LimitHistory>(), () => EMPTY_HISTORY),
      get(presentations),
    ),
  ).pipe(Atom.keepAlive, Atom.withLabel("usage-limit-history"));
}

export function historyReader(history: LimitHistory) {
  return (accountKey: string, windowId: string): readonly LimitSample[] =>
    (history[limitHistoryKey(accountKey, windowId)] ?? []).map(([minute, remaining, reset]) => ({
      at: minute * MINUTE,
      remaining,
      resetsAt: reset === 0 ? null : reset * MINUTE,
    }));
}

export function evenPaceMark(window: ServerProviderUsageWindow, now: number, showUsed: boolean) {
  const remaining = paceRemainingPercent(window, now);
  return remaining === null ? null : usageLimitDisplayPercent(remaining, showUsed);
}

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How much of the past and the future a window of each kind is worth looking at. */
const RANGE: Record<LimitPoolWindow["kind"], { readonly back: number; readonly ahead: number }> = {
  session: { back: 12 * HOUR, ahead: 18 * HOUR },
  weekly: { back: 3 * DAY, ahead: 7 * DAY },
  monthly: { back: 14 * DAY, ahead: 30 * DAY },
  other: { back: 4 * DAY, ahead: 7 * DAY },
};
export const LIMIT_HISTORY_DAYS = 16;
export const LIMIT_VIEW_BACK_MS = RANGE.weekly.back;
const FACTOR = {
  same: 1,
  double: 2,
  half: 0.5,
  none: 0,
};
export function forecastWindow(
  { kind, members }: LimitPoolWindow,
  usage: readonly UsageSpan[],
  historyOf: ReturnType<typeof historyReader>,
  now: number,
  view: {
    readonly future: keyof typeof FACTOR;
    readonly burnHours: number;
    readonly chart?: "rate" | "remaining";
  } = {
    future: "same",
    burnHours: 6,
  },
) {
  const since = now - RANGE[kind].back;
  const until = now + RANGE[kind].ahead;
  const forecast = forecastLimits({
    accounts: members.map(({ account, window }) => ({
      key: account.key,
      now: {
        at: now,
        remaining: 100 - window.usedPercent,
        resetsAt: window.resetsAt ? Date.parse(window.resetsAt) || null : null,
      },
      periodMs:
        window.windowDurationMins && window.windowDurationMins > 0
          ? window.windowDurationMins * MINUTE
          : null,
      samples: historyOf(account.key, window.id),
    })),
    usage,
    now,
    since,
    until,
    burnHours: view.burnHours,
    factor: FACTOR[view.future],
    includeRateHistory: view.chart === "rate",
  });
  return { since, until, forecast };
}

// Mobile bars show a pool as 100%, while the chart gives each account its own 100%.
export function limitForecastSummary(
  pool: LimitPoolWindow,
  history: LimitHistory,
  now: number,
  resolve: M,
  locale: string,
) {
  const { forecast, until } = forecastWindow(pool, [], historyReader(history), now);
  const { burnPerHour, emptyAt, nextReset } = forecast;
  const rate = new Intl.NumberFormat(locale, { maximumSignificantDigits: 2 }).format(
    burnPerHour / pool.members.length,
  );
  const duration = (at: number) => formatDuration(at - now, resolve);
  const burn = resolve(msg`Burn rate: ${{ rate }}%/h`);
  const depletion =
    emptyAt === null
      ? resolve(msg`Lasts at least ${{ time: duration(until) }}`)
      : emptyAt <= now
        ? resolve(msg("Empty now"))
        : resolve(msg`Runs out in ${{ time: duration(emptyAt) }}`);
  const reset = nextReset
    ? resolve(
        msg`Next reset: +${{ percent: Math.round(nextReset.restores / pool.members.length) }}% in ${{ time: duration(nextReset.at) }}`,
      )
    : null;
  return [burn, depletion, reset].filter(Boolean).join(" · ");
}

/** A limit on some models only; the provider's own limit speaks for it. */
const isScoped = ({ id }: LimitPoolWindow) => id.startsWith("seven_day_");

/** The provider's limit of the wanted length, or the closest it has. */
export function mainWindow(pool: LimitPool, wanted: "weekly" | "session") {
  const windows = displayLimitWindows(pool);
  const order =
    wanted === "session"
      ? (["session", "weekly", "monthly", "other"] as const)
      : (["weekly", "monthly", "other", "session"] as const);
  for (const kind of order) {
    const ofKind = windows.filter((window) => window.kind === kind);
    const found = ofKind.find((window) => !isScoped(window)) ?? ofKind[0];
    if (found) return found;
  }
  return undefined;
}

/** When a pool with nothing usable comes back, or null while any account can still work. */
export function blockedUntil(pool: LimitPool, now: number) {
  const mains = (["session", "weekly", "monthly"] as const).flatMap((kind) => {
    const found = displayLimitWindows(pool).find(
      (window) => window.kind === kind && !isScoped(window),
    );
    return found ? [found] : [];
  });
  const returns = pool.accounts.map((_, row) => {
    const spent = mains.flatMap(({ columns }) => {
      const window = columns[row]?.window;
      return window && remainingPercent(window) === 0 ? [window] : [];
    });
    if (spent.length === 0) return now;
    return Math.max(
      ...spent.map(({ resetsAt }) => (resetsAt ? Date.parse(resetsAt) : Number.POSITIVE_INFINITY)),
    );
  });
  const first = Math.min(...returns);
  return first > now ? first : null;
}

export function limitUsageSpans(
  provider: UsageProviderKind,
  daily: MergedUsage["daily"],
  hourly: MergedUsage["hourly"],
  hoursFrom: number,
  now: number,
) {
  const recent = hourly.flatMap((entry): UsageSpan[] => {
    const from = Math.max(hoursFrom, Date.parse(entry.hourStart));
    const to = Math.min(now, Date.parse(entry.hourStart) + HOUR);
    const amount = entry.byProvider.get(provider)?.costUsd ?? 0;
    return amount > 0 && to > from ? [{ from, to, amount }] : [];
  });
  const older = daily.flatMap((entry): UsageSpan[] => {
    const start = parseDay(entry.day);
    const from = start.getTime();
    const dayEnd = start.setDate(start.getDate() + 1);
    const to = Math.min(hoursFrom, dayEnd);
    const alreadyByHour = recent
      .filter((span) => span.from >= from && span.from < dayEnd)
      .reduce((sum, span) => sum + span.amount, 0);
    const amount = (entry.byProvider.get(provider)?.costUsd ?? 0) - alreadyByHour;
    return amount > 0 && to > from ? [{ from, to, amount }] : [];
  });
  return [...older, ...recent];
}

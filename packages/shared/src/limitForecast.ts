// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
/**
 * Every account of one provider as a single pool, 100% each: what was left, and what will be.
 * The rules follow CLIProxyAPI's quota pool, so the figures mean the same in both.
 */

const HOUR = 3_600_000;
/** Below this, rounding in a provider's report is all that is left. */
const EMPTY = 0.5;
const MAX_STEPS = 4_000;

export interface LimitSample {
  readonly at: number;
  readonly remaining: number;
  readonly resetsAt: number | null;
}

export interface LimitPoint {
  readonly at: number;
  readonly value: number;
}

export interface ForecastAccount {
  readonly key: string;
  readonly now: LimitSample;
  /** Null when the provider does not say how long its window is. */
  readonly periodMs: number | null;
  /** Earlier readings, oldest first. */
  readonly samples: readonly LimitSample[];
}

/** What was spent over a stretch of time, in any unit that grows with use of the limit. */
export interface UsageSpan {
  readonly from: number;
  readonly to: number;
  readonly amount: number;
}

const clamp = (value: number) => Math.max(0, Math.min(100, value));

function spentBetween(usage: readonly UsageSpan[], from: number, to: number) {
  let total = 0;
  for (const span of usage) {
    const overlap = Math.min(to, span.to) - Math.max(from, span.from);
    if (overlap > 0) total += (span.amount * overlap) / (span.to - span.from);
  }
  return total;
}

/** How much of a window must have passed before it says anything about the ones before it. */
const TELLING_SHARE = 0.25;

/**
 * What was left before the first reading, scaled from the activity in that reading's window. Without
 * any activity to go by, the window is assumed to have been spent evenly. Earlier windows count only
 * while the scale holds: one that would have run dry says the scale is off, not that it did.
 */
function estimateBefore(
  anchor: LimitSample,
  periodMs: number | null,
  usage: readonly UsageSpan[],
  since: number,
): LimitPoint[] {
  if (anchor.resetsAt === null || periodMs === null || periodMs <= 0) {
    return anchor.remaining >= 100 ? [{ at: since, value: 100 }] : [];
  }
  const start = anchor.resetsAt - periodMs;
  const used = 100 - anchor.remaining;
  const spent = spentBetween(usage, start, anchor.at);
  if (start >= anchor.at) return [];
  if (spent <= 0) {
    return used <= 0
      ? [{ at: Math.max(since, start), value: 100 }]
      : [
          {
            at: Math.max(since, start),
            value: since <= start ? 100 : 100 - (used * (since - start)) / (anchor.at - start),
          },
        ];
  }
  const points: LimitPoint[] = [];
  let windowStart = start;
  let windowEnd = anchor.at;
  while (windowEnd > since && points.length < MAX_STEPS) {
    const begin = windowStart;
    if (
      begin < start &&
      (anchor.at - start < periodMs * TELLING_SHARE ||
        (used * spentBetween(usage, begin, windowEnd)) / spent >= 100)
    )
      break;
    const cuts = new Set([Math.max(since, begin), windowEnd]);
    for (const { from, to } of usage) {
      for (const cut of [from, to])
        if (cut > begin && cut < windowEnd && cut > since) cuts.add(cut);
    }
    const inWindow = [...cuts]
      .sort((a, b) => a - b)
      .map((at) => ({ at, value: clamp(100 - (used * spentBetween(usage, begin, at)) / spent) }));
    points.unshift(...inWindow);
    windowEnd = begin;
    windowStart = begin - periodMs;
  }
  // The anchor itself follows, so its own time is not repeated.
  if (points.at(-1)?.at === anchor.at) points.pop();
  return points;
}

/** One account's line up to now. Two points at one time are a reset. */
function accountTrack(account: ForecastAccount, usage: readonly UsageSpan[], since: number) {
  const readings = [
    ...account.samples.filter((sample) => sample.at < account.now.at && sample.at >= since),
    account.now,
  ];
  const first = readings[0]!;
  const track = estimateBefore(first, account.periodMs, usage, since);
  readings.forEach((reading, index) => {
    const previous = readings[index - 1];
    if (
      previous?.resetsAt != null &&
      previous.resetsAt > previous.at &&
      previous.resetsAt <= reading.at
    ) {
      track.push({ at: previous.resetsAt, value: previous.remaining });
      track.push({ at: previous.resetsAt, value: 100 });
    } else if (previous && reading.remaining > previous.remaining + EMPTY) {
      // Refilled early, by a reset credit for one: a jump, not a climb.
      track.push({ at: reading.at, value: previous.remaining });
    }
    track.push({ at: reading.at, value: clamp(reading.remaining) });
  });
  return { track, measuredFrom: first.at };
}

/** The value at a time; at a jump, the one before or after it. */
export function limitValueAt(
  points: readonly LimitPoint[],
  at: number,
  side: "before" | "after" = "after",
): number | null {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const point = points[middle]!;
    if (side === "after" ? point.at <= at : point.at < at) low = middle + 1;
    else high = middle;
  }
  const left = points[low - 1];
  const right = points[low];
  if (side === "after" ? left?.at === at : right?.at === at) {
    return (side === "after" ? left : right)!.value;
  }
  if (!left || !right) return null;
  return left.value + ((right.value - left.value) * (at - left.at)) / (right.at - left.at);
}

function sumTracks(tracks: readonly (readonly LimitPoint[])[], from: number, to: number) {
  const times = new Set([from, to]);
  for (const track of tracks) for (const { at } of track) if (at > from && at < to) times.add(at);
  const total = (at: number, side: "before" | "after") =>
    tracks.reduce((sum, track) => sum + (limitValueAt(track, at, side) ?? 0), 0);
  return [...times]
    .sort((a, b) => a - b)
    .flatMap((at): LimitPoint[] => {
      const after = total(at, "after");
      const before = at === from ? after : total(at, "before");
      return Math.abs(before - after) < 1e-6
        ? [{ at, value: after }]
        : [
            { at, value: before },
            { at, value: after },
          ];
    });
}

/** Percentage points spent between two times. Refills do not count against it. */
function drained(track: readonly LimitPoint[], from: number, to: number) {
  let total = 0;
  for (let index = 1; index < track.length; index += 1) {
    const left = track[index - 1]!;
    const right = track[index]!;
    if (right.value >= left.value) continue;
    if (left.at === right.at) {
      if (left.at > from && left.at <= to) total += left.value - right.value;
      continue;
    }
    const overlap = Math.min(to, right.at) - Math.max(from, left.at);
    if (overlap > 0) total += ((left.value - right.value) * overlap) / (right.at - left.at);
  }
  return total;
}

export interface LimitForecast {
  /** 100 for every account. */
  readonly capacity: number;
  readonly current: number;
  /** Percentage points an hour, over the chosen hours. */
  readonly burnPerHour: number;
  readonly history: readonly LimitPoint[];
  /** From here on every account's line was measured; before it, some are estimated. */
  readonly measuredFrom: number;
  readonly projected: readonly LimitPoint[];
  readonly historyRate: readonly LimitPoint[];
  readonly projectedRate: readonly LimitPoint[];
  /** When every account is spent. */
  readonly emptyAt: number | null;
  readonly nextReset: { readonly at: number; readonly restores: number } | null;
  readonly accounts: ReadonlyMap<string, readonly LimitPoint[]>;
}

export function forecastLimits({
  accounts,
  usage,
  now,
  since,
  until,
  burnHours,
  factor,
  includeRateHistory = true,
}: {
  readonly accounts: readonly ForecastAccount[];
  /** Everything these accounts spent, for the time before the first reading. */
  readonly usage: readonly UsageSpan[];
  readonly now: number;
  readonly since: number;
  readonly until: number;
  readonly burnHours: number;
  /** How future use compares to the burn: 1 is the same. */
  readonly factor: number;
  readonly includeRateHistory?: boolean;
}): LimitForecast {
  // Reaches back past the view, so the rate at its left edge has hours to average over.
  const reach = Math.min(since, now) - burnHours * HOUR;
  const past = accounts.map((account) =>
    accountTrack({ ...account, now: { ...account.now, at: now } }, usage, reach),
  );
  const known = Math.max(...past.map(({ track }) => track[0]?.at ?? now), reach);
  const from = Math.min(now, Math.max(since, known));
  const rateAt = (at: number) => {
    const start = Math.max(known, at - burnHours * HOUR);
    // Under a quarter of an hour of data, one rounded percent would read as a sprint.
    if (at - start < HOUR / 4) return 0;
    return (
      past.reduce((sum, { track }) => sum + drained(track, start, at), 0) / ((at - start) / HOUR)
    );
  };
  const burnPerHour = rateAt(now);
  const rate = burnPerHour * factor;

  const state = accounts.map((account) => ({
    key: account.key,
    left: clamp(account.now.remaining),
    resetsAt:
      account.now.resetsAt !== null && account.now.resetsAt > now ? account.now.resetsAt : null,
    periodMs: account.periodMs,
    line: [{ at: now, value: clamp(account.now.remaining) }] as LimitPoint[],
  }));
  const upcoming = state.flatMap(({ resetsAt }) => (resetsAt === null ? [] : [resetsAt]));
  const projectedRate: LimitPoint[] = [];
  let emptyAt: number | null = null;
  let nextReset: LimitForecast["nextReset"] = null;
  let at = now;
  for (let step = 0; step < MAX_STEPS && at < until; step += 1) {
    const spending = state
      .filter((account) => account.left > EMPTY)
      .sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
    if (!spending && emptyAt === null && state.length > 0) emptyAt = at;
    const burning = spending && rate > 0 ? spending : undefined;
    // An untouched window starts with its first use.
    if (burning && burning.resetsAt === null && burning.periodMs !== null && burning.left >= 100)
      burning.resetsAt = at + burning.periodMs;
    const reset = Math.min(...state.map(({ resetsAt }) => resetsAt ?? Infinity));
    const spent = burning ? at + (burning.left / rate) * HOUR : Infinity;
    const next = Math.min(until, reset, spent);
    projectedRate.push({ at, value: burning ? rate : 0 }, { at: next, value: burning ? rate : 0 });
    for (const account of state) {
      if (account === burning)
        account.left = next === spent ? 0 : account.left - (rate * (next - at)) / HOUR;
      account.line.push({ at: next, value: account.left });
      if (account.resetsAt !== null && account.resetsAt <= next) {
        const restores = 100 - account.left;
        if (upcoming.includes(account.resetsAt) && restores > EMPTY) {
          if (nextReset === null) nextReset = { at: next, restores };
          else if (nextReset.at === next)
            nextReset = { at: next, restores: nextReset.restores + restores };
        }
        account.left = 100;
        account.line.push({ at: next, value: 100 });
        account.resetsAt = account.periodMs === null ? null : account.resetsAt + account.periodMs;
      }
    }
    at = next;
  }

  const rateStep = Math.max((now - from) / 160, 1);
  return {
    capacity: accounts.length * 100,
    current: state.reduce((sum, { line }) => sum + line[0]!.value, 0),
    burnPerHour,
    history: sumTracks(
      past.map(({ track }) => track),
      from,
      now,
    ),
    measuredFrom: Math.max(from, ...past.map(({ measuredFrom }) => Math.min(now, measuredFrom))),
    projected: sumTracks(
      state.map(({ line }) => line),
      now,
      until,
    ),
    historyRate:
      !includeRateHistory || from >= now
        ? []
        : Array.from({ length: 161 }, (_, index) => {
            const time = Math.min(now, from + index * rateStep);
            return { at: time, value: rateAt(time) };
          }),
    projectedRate,
    emptyAt,
    nextReset,
    accounts: new Map(
      state.map(({ key, line }, index) => [key, [...past[index]!.track, ...line.slice(1)]]),
    ),
  };
}

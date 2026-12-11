import type {
  ProviderInstanceId,
  UsageLimitEstimate,
  UsageLimitEstimateAccount,
  UsageLimitEstimateBucket,
  UsageLimitEstimateWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { UsageLimitSample } from "./UsageLimitHistory.ts";

export const LIMIT_ESTIMATE_SLOT_MS = 10 * 60 * 1000;

const MINUTE_MS = 60 * 1000;
const LIMIT_WINDOWS = [
  { id: "five_hour", lengthMs: 300 * MINUTE_MS },
  { id: "seven_day", lengthMs: 10_080 * MINUTE_MS },
] as const;

export interface PricedSlot {
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
  /** Start of the ten-minute UTC slot the spend fell in. */
  readonly slotStartMs: number;
  readonly usd: number;
}

interface Reading {
  readonly atMs: number;
  readonly sample: UsageLimitSample;
}

interface SlotSpend {
  readonly slotStartMs: number;
  readonly initiative: string | null;
  readonly usd: number;
}

const formatIso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

// Probes and stream events can report one reset with different sub-second precision; no two
// resets fall within a minute of each other, so the minute names the reset period.
const resetPeriod = (resetsAt: string | undefined) => {
  const ms = resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
  return Number.isFinite(ms) ? Math.round(ms / MINUTE_MS) : null;
};

/** Sums the rise within each reset period, so the drop at a reset is never counted. */
const changeAcrossResets = (points: ReadonlyArray<{ period: number | null; used: number }>) => {
  let change = 0;
  let first = points[0];
  for (const [index, point] of points.entries()) {
    const next = points[index + 1];
    if (next !== undefined && next.period === point.period) continue;
    change += point.used - first!.used;
    first = next;
  }
  return change;
};

const lastIndexAtOrBefore = (times: ReadonlyArray<number>, limit: number) => {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle]! <= limit) low = middle + 1;
    else high = middle;
  }
  return low - 1;
};

function estimateWindow(
  window: (typeof LIMIT_WINDOWS)[number],
  readings: ReadonlyArray<Reading>,
  spend: ReadonlyArray<SlotSpend>,
  nowMs: number,
): UsageLimitEstimateWindow | undefined {
  const points = readings.flatMap(({ atMs, sample }) => {
    const reading = sample.windows.find((candidate) => candidate.id === window.id);
    return reading === undefined ? [] : [{ atMs, reading }];
  });
  const latest = points.at(-1);
  if (latest === undefined) return undefined;
  const latestResetMs =
    latest.reading.resetsAt === undefined ? Number.NaN : Date.parse(latest.reading.resetsAt);
  const startMs = (Number.isFinite(latestResetMs) ? latestResetMs : nowMs) - window.lengthMs;
  const inWindow = points.filter((point) => point.atMs >= startMs);
  if (inWindow.length === 0) return undefined;

  const changePercent = changeAcrossResets(
    inWindow.map(({ reading }) => ({
      period: resetPeriod(reading.resetsAt),
      used: reading.usedPercent,
    })),
  );
  if (!(changePercent > 0)) return undefined;

  // Spend before the first reading in the window has no reading to measure it against.
  const spendStartMs = inWindow[0]!.atMs;
  const byInitiative = new Map<string | null, number>([[null, 0]]);
  for (const slot of spend) {
    if (slot.slotStartMs < spendStartMs) continue;
    byInitiative.set(slot.initiative, (byInitiative.get(slot.initiative) ?? 0) + slot.usd);
  }
  let pricedUsd = 0;
  for (const usd of byInitiative.values()) pricedUsd += usd;
  if (!(pricedUsd > 0)) return undefined;

  const buckets: UsageLimitEstimateBucket[] = [...byInitiative]
    .map(([initiative, usd]) => ({
      initiative,
      usd,
      percent: (changePercent * usd) / pricedUsd,
    }))
    .toSorted(
      (a, b) =>
        b.usd - a.usd ||
        Number(a.initiative === null) - Number(b.initiative === null) ||
        (a.initiative ?? "").localeCompare(b.initiative ?? ""),
    );
  return {
    windowId: window.id,
    since: formatIso(startMs),
    until: formatIso(nowMs),
    changePercent,
    pricedUsd,
    buckets,
  };
}

/**
 * Splits each Claude account's 5-hour and weekly window change by priced spend share:
 * a bucket's percent is the window's change times its dollars over all priced dollars.
 */
export function estimateLimitWindows(input: {
  readonly nowMs: number;
  readonly samples: ReadonlyArray<UsageLimitSample>;
  readonly slots: ReadonlyArray<PricedSlot>;
  readonly initiativeBySession: ReadonlyMap<string, string>;
}): UsageLimitEstimate {
  const { nowMs } = input;
  const readings = input.samples
    .map((sample) => ({ atMs: Date.parse(sample.at), sample }))
    .filter((reading) => Number.isFinite(reading.atMs) && reading.atMs <= nowMs)
    .toSorted((a, b) => a.atMs - b.atMs);

  const byAccount = new Map<string, Reading[]>();
  const timelines = new Map<ProviderInstanceId, { times: number[]; accounts: string[] }>();
  for (const reading of readings) {
    const { account, instanceId } = reading.sample;
    const accountReadings = byAccount.get(account);
    if (accountReadings === undefined) byAccount.set(account, [reading]);
    else accountReadings.push(reading);
    let timeline = timelines.get(instanceId);
    if (timeline === undefined) {
      timeline = { times: [], accounts: [] };
      timelines.set(instanceId, timeline);
    }
    timeline.times.push(reading.atMs);
    timeline.accounts.push(account);
  }

  const spendByAccount = new Map<string, SlotSpend[]>();
  for (const slot of input.slots) {
    const timeline = timelines.get(slot.instanceId);
    if (timeline === undefined || slot.slotStartMs > nowMs || !(slot.usd > 0)) continue;
    // An account switch applies at the slot's end; spend before an instance's first reading
    // belongs to the account that reading names.
    const index = lastIndexAtOrBefore(timeline.times, slot.slotStartMs + LIMIT_ESTIMATE_SLOT_MS);
    const account = timeline.accounts[Math.max(index, 0)]!;
    const spend = {
      slotStartMs: slot.slotStartMs,
      initiative: input.initiativeBySession.get(slot.sessionId) ?? null,
      usd: slot.usd,
    };
    const accountSpend = spendByAccount.get(account);
    if (accountSpend === undefined) spendByAccount.set(account, [spend]);
    else accountSpend.push(spend);
  }

  const accounts: UsageLimitEstimateAccount[] = [];
  for (const [account, accountReadings] of [...byAccount].toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const spend = spendByAccount.get(account) ?? [];
    const windows = LIMIT_WINDOWS.flatMap((window) => {
      const estimate = estimateWindow(window, accountReadings, spend, nowMs);
      return estimate === undefined ? [] : [estimate];
    });
    if (windows.length === 0) continue;
    accounts.push({
      instanceIds: [...new Set(accountReadings.map(({ sample }) => sample.instanceId))].toSorted(),
      lastSampleAt: accountReadings.at(-1)!.sample.at,
      windows,
    });
  }
  return { accounts };
}

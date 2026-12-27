// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { expect, it } from "vite-plus/test";

import { forecastLimits, limitValueAt, type ForecastAccount } from "./limitForecast.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = 100 * DAY;
const account = (
  key: string,
  remaining: number,
  resetsIn: number | null,
  samples: ForecastAccount["samples"] = [],
): ForecastAccount => ({
  key,
  now: { at: now, remaining, resetsAt: resetsIn === null ? null : now + resetsIn },
  periodMs: 7 * DAY,
  samples,
});
const forecast = (
  accounts: readonly ForecastAccount[],
  usage = [{ from: now - 9 * DAY, to: now, amount: 9 }],
) =>
  forecastLimits({
    accounts,
    usage,
    now,
    since: now - 4 * DAY,
    until: now + 7 * DAY,
    burnHours: 6,
    factor: 1,
  });

it("spends the account that resets first, then refills it, and says when all are empty", () => {
  // 40% over two days is 20% a day; the other account adds 10% over five.
  const pool = forecast([account("late", 90, 2 * DAY), account("soon", 60, 5 * DAY)]);
  expect(pool.capacity).toBe(200);
  expect(pool.current).toBe(150);
  expect(pool.burnPerHour * 24).toBeCloseTo(22);
  // "late" resets first, so it alone is spent until then and gets all of that back.
  expect(pool.nextReset?.at).toBe(now + 2 * DAY);
  expect(pool.nextReset?.restores).toBeCloseTo(54);
  expect(limitValueAt(pool.projected, now + 2 * DAY, "before")).toBeCloseTo(106);
  expect(limitValueAt(pool.projected, now + 2 * DAY, "after")).toBeCloseTo(160);
  expect(pool.emptyAt).toBeNull();

  const alone = forecast([account("only", 22, 5 * DAY)]);
  expect(alone.burnPerHour * 24).toBeCloseTo(39);
  expect((alone.emptyAt! - now) / DAY).toBeCloseTo(22 / 39);
  expect(limitValueAt(alone.projected, now + 4 * DAY)).toBe(0);
});

it("follows readings where there are any and estimates only what came before them", () => {
  const readings = [
    { at: now - 2 * DAY, remaining: 80, resetsAt: now - DAY },
    { at: now - DAY / 2, remaining: 95, resetsAt: now + 6 * DAY },
  ];
  const pool = forecast([account("a", 90, 6 * DAY, readings)]);
  expect(pool.measuredFrom).toBe(now - 2 * DAY);
  expect(limitValueAt(pool.history, now - DAY, "before")).toBe(80);
  expect(limitValueAt(pool.history, now - DAY, "after")).toBe(100);
  // Its window began six days earlier, so a third of that spend lay ahead of the view's start.
  expect(limitValueAt(pool.history, now - 4 * DAY)).toBeCloseTo(100 - (20 * 4) / 6);
});

it("claims nothing about earlier windows when the current one says too little", () => {
  const starts = (remaining: number, resetsIn: number) =>
    (now - forecast([account("a", remaining, resetsIn)]).history[0]!.at) / DAY;
  // Hours into a window, and at a pace that would have emptied the one before.
  expect(starts(70, 6.7 * DAY)).toBeCloseTo(0.3);
  expect(starts(30, 5 * DAY)).toBeCloseTo(2);
  // Two days at 10% a day hold for the week before as well.
  expect(starts(80, 5 * DAY)).toBeCloseTo(4);
});

it("keeps a pool with no spending flat", () => {
  const pool = forecast([account("fresh", 100, null)], []);
  expect(pool).toMatchObject({ burnPerHour: 0, emptyAt: null, nextReset: null });
  expect(pool.projected.every(({ value }) => value === 100)).toBe(true);
});

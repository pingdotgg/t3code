// @effect-diagnostics globalDate:off -- Local-time instants keep the working-hours boundaries deterministic in any zone.
import { describe, expect, it } from "vite-plus/test";

import {
  ADO_LIVE_WINDOW_OFF_HOURS_MS,
  ADO_LIVE_WINDOW_WORKING_MS,
  ADO_SLOW_WINDOW_MS,
  adoFreshnessWindowMs,
  isAdoWorkingHours,
  isStale,
  shouldAdoPoll,
} from "./adoFreshness.ts";

// Local-time constructors, so the boundaries hold in any time zone. 2026-12-07 is a Monday.
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).getTime();
const monday = 7;
const friday = 11;
const saturday = 12;
const sunday = 13;

describe("isAdoWorkingHours", () => {
  it.each([
    [monday, 8, 59, false],
    [monday, 9, 0, true],
    [monday, 18, 59, true],
    [monday, 19, 0, false],
    [friday, 12, 0, true],
    [saturday, 12, 0, false],
    [sunday, 10, 0, false],
  ])("day %i at %i:%i is %s", (day, hour, minute, expected) => {
    expect(isAdoWorkingHours(at(day, hour, minute))).toBe(expected);
  });
});

describe("adoFreshnessWindowMs", () => {
  it("keeps live data a minute in working hours and an hour outside them", () => {
    expect(adoFreshnessWindowMs("live", at(monday, 10))).toBe(ADO_LIVE_WINDOW_WORKING_MS);
    expect(ADO_LIVE_WINDOW_WORKING_MS).toBe(60_000);
    expect(adoFreshnessWindowMs("live", at(monday, 20))).toBe(ADO_LIVE_WINDOW_OFF_HOURS_MS);
    expect(adoFreshnessWindowMs("live", at(saturday, 10))).toBe(ADO_LIVE_WINDOW_OFF_HOURS_MS);
    expect(ADO_LIVE_WINDOW_OFF_HOURS_MS).toBe(60 * 60_000);
  });

  it("keeps slow data six hours at any time", () => {
    expect(adoFreshnessWindowMs("slow", at(monday, 10))).toBe(ADO_SLOW_WINDOW_MS);
    expect(adoFreshnessWindowMs("slow", at(sunday, 3))).toBe(6 * 60 * 60_000);
  });
});

describe("isStale", () => {
  it("treats nothing read yet as stale", () => {
    expect(isStale(null, at(monday, 10), "live")).toBe(true);
    expect(isStale(undefined, at(monday, 10), "slow")).toBe(true);
  });

  it("reads live data again after a minute in working hours", () => {
    const now = at(monday, 10);
    expect(isStale(now - 59_000, now, "live")).toBe(false);
    expect(isStale(now - 60_000, now, "live")).toBe(true);
  });

  it("keeps live data an hour outside working hours", () => {
    const evening = at(monday, 19, 30);
    expect(isStale(evening - 30 * 60_000, evening, "live")).toBe(false);
    expect(isStale(evening - 60 * 60_000, evening, "live")).toBe(true);
    const weekend = at(saturday, 11);
    expect(isStale(weekend - 10 * 60_000, weekend, "live")).toBe(false);
  });

  it("keeps slow data six hours even in working hours", () => {
    const now = at(monday, 15);
    expect(isStale(now - 5 * 60 * 60_000, now, "slow")).toBe(false);
    expect(isStale(now - 6 * 60 * 60_000, now, "slow")).toBe(true);
  });

  it("always reads on a manual refresh", () => {
    const now = at(monday, 10);
    expect(isStale(now, now, "live", "manual")).toBe(true);
    expect(isStale(now, now, "slow", "manual")).toBe(true);
  });
});

describe("shouldAdoPoll", () => {
  it("polls a focused, visible view during working hours only", () => {
    const view = { focused: true, visible: true };
    expect(shouldAdoPoll(at(monday, 10), view)).toBe(true);
    expect(shouldAdoPoll(at(monday, 20), view)).toBe(false);
    expect(shouldAdoPoll(at(sunday, 10), view)).toBe(false);
    expect(shouldAdoPoll(at(monday, 10), { focused: false, visible: true })).toBe(false);
    expect(shouldAdoPoll(at(monday, 10), { focused: true, visible: false })).toBe(false);
  });
});

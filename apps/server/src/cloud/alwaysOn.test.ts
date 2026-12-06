import { describe, expect, it } from "vite-plus/test";

import { classifyAlwaysOn, recordUptime, type UptimeHistory } from "./alwaysOn.ts";

const SLOT = 5 * 60_000;
const DAY = 288;
const NOW_SLOT = 600_000;
const NOW = NOW_SLOT * SLOT;

/** A history that answered `answered[n]` slots in the day that ended `n` days ago. */
const history = (answered: ReadonlyArray<number>): UptimeHistory => ({
  since: NOW_SLOT + 1 - DAY * answered.length,
  slots: answered
    .flatMap((count, day) =>
      Array.from({ length: count }, (_, index) => NOW_SLOT - DAY * day - index),
    )
    .toSorted((left, right) => left - right),
});

describe("classifyAlwaysOn", () => {
  it.each([
    { name: "a server that missed one check a day", answered: [288, 287, 287], expected: true },
    { name: "a server with one day of maintenance", answered: [100, 288, 288], expected: true },
    { name: "a server back after two days off", answered: [288, 0, 0], expected: false },
    // The most a travelling MacBook was awake in its three best days of a measured week.
    { name: "a laptop on its best days", answered: [251, 212, 204], expected: false },
    { name: "the 22 hour boundary", answered: [264, 264, 263], expected: true },
    { name: "one day below the boundary twice", answered: [263, 263, 288], expected: false },
    { name: "one measured day", answered: [288], expected: undefined },
    { name: "two measured days that disagree", answered: [288, 0], expected: undefined },
    { name: "two measured days that agree", answered: [288, 288], expected: true },
  ])("$name", ({ answered, expected }) => {
    expect(classifyAlwaysOn(history(answered), NOW)).toBe(expected);
  });

  it("builds a history that classifies from recorded checks", () => {
    let recorded: UptimeHistory | null = null;
    // Two days and one check, every five minutes, then asleep for a day.
    for (let slot = 0; slot <= DAY * 2; slot++) recorded = recordUptime(recorded, slot * SLOT);
    const awake = recorded!;
    expect(recordUptime(awake, DAY * 2 * SLOT + 1)).toBe(awake);
    expect(classifyAlwaysOn(awake, DAY * 2 * SLOT)).toBe(true);
    expect(classifyAlwaysOn(awake, DAY * 3 * SLOT)).toBe(true);
    expect(classifyAlwaysOn(awake, DAY * 4 * SLOT)).toBe(false);
    // Slots older than three days are dropped.
    expect(recordUptime(awake, DAY * 6 * SLOT).slots).toEqual([DAY * 6]);
  });
});

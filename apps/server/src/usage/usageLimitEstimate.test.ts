import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type UsageLimitEstimate } from "@t3tools/contracts";

import type { UsageLimitSample } from "./UsageLimitHistory.ts";
import { estimateLimitWindows, type PricedSlot } from "./usageLimitEstimate.ts";

const MAIN = ProviderInstanceId.make("claudeAgent");
const WORK = ProviderInstanceId.make("claudeWork");
const NOW = "2026-12-10T12:00:00.000Z";
const at = (time: string) => `2026-12-10T${time}:00.000Z`;

const sample = (
  time: string,
  windows: UsageLimitSample["windows"],
  account = "a@example.com",
  instanceId = MAIN,
): UsageLimitSample => ({ at: at(time), instanceId, account, windows });
const fiveHour = (usedPercent: number, resetsAt: string) => ({
  id: "five_hour",
  usedPercent,
  resetsAt,
});
const sevenDay = (usedPercent: number, resetsAt: string) => ({
  id: "seven_day",
  usedPercent,
  resetsAt,
});
const slot = (time: string, sessionId: string, usd: number, instanceId = MAIN): PricedSlot => ({
  instanceId,
  sessionId,
  slotStartMs: Date.parse(at(time)),
  usd,
});

const INITIATIVES = new Map([
  ["sess-alpha", "alpha"],
  ["sess-beta", "beta"],
]);

interface Case {
  readonly name: string;
  readonly samples: ReadonlyArray<UsageLimitSample>;
  readonly slots: ReadonlyArray<PricedSlot>;
  readonly expected: UsageLimitEstimate;
}

const cases: ReadonlyArray<Case> = [
  {
    // 5-hour: start 14:00 − 5 h = 09:00, change 10 → 30 = 20 points, priced 6 + 3 + 1 = $10.
    // Weekly: start Dec 14 − 7 d = Dec 7, change 40 → 46 = 6 points over the same $10.
    // The work instance reports the same account; its slot predates its first reading, so it
    // takes the account that first reading names.
    name: "splits a 5-hour and a weekly window into three buckets",
    samples: [
      sample("10:00", [fiveHour(10, at("14:00")), sevenDay(40, "2026-12-14T00:00:00.000Z")]),
      sample("11:00", [fiveHour(20, at("14:00"))], "a@example.com", WORK),
      sample("11:50", [fiveHour(30, at("14:00")), sevenDay(46, "2026-12-14T00:00:00.000Z")]),
    ],
    slots: [
      slot("10:00", "sess-alpha", 6),
      slot("10:30", "sess-beta", 3, WORK),
      slot("11:00", "sess-none", 1),
    ],
    expected: {
      accounts: [
        {
          instanceIds: [MAIN, WORK],
          lastSampleAt: at("11:50"),
          windows: [
            {
              windowId: "five_hour",
              since: at("09:00"),
              until: NOW,
              changePercent: 20,
              pricedUsd: 10,
              buckets: [
                { initiative: "alpha", usd: 6, percent: 12 },
                { initiative: "beta", usd: 3, percent: 6 },
                { initiative: null, usd: 1, percent: 2 },
              ],
            },
            {
              windowId: "seven_day",
              since: "2026-12-07T00:00:00.000Z",
              until: NOW,
              changePercent: 6,
              pricedUsd: 10,
              buckets: [
                { initiative: "alpha", usd: 6, percent: 3.6 },
                { initiative: "beta", usd: 3, percent: 1.8 },
                { initiative: null, usd: 1, percent: 0.6 },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    // Only the 16:00 reset period counts: it rises 2 → 10 = 8 points. The earlier 11:40 period
    // (20 → 50, and 90 before it) is a different window, and the drop to 2 is not a change.
    // The 11:45 reading names the reset with sub-second precision, which is still the same period.
    // The 11:10 slot predates the first 16:00 reading, so only the 11:50 slot is priced.
    name: "counts the rise of the latest reset period only",
    samples: [
      sample("10:30", [fiveHour(90, at("11:40"))]),
      sample("11:10", [fiveHour(20, at("11:40"))]),
      sample("11:30", [fiveHour(50, "2026-12-10T11:40:00.412Z")]),
      sample("11:45", [fiveHour(2, "2026-12-10T16:00:00.412Z")]),
      sample("11:55", [fiveHour(10, at("16:00"))]),
    ],
    slots: [slot("11:10", "sess-none", 7), slot("11:50", "sess-none", 4)],
    expected: {
      accounts: [
        {
          instanceIds: [MAIN],
          lastSampleAt: at("11:55"),
          windows: [
            {
              windowId: "five_hour",
              since: at("11:00"),
              until: NOW,
              changePercent: 8,
              pricedUsd: 4,
              buckets: [{ initiative: null, usd: 4, percent: 8 }],
            },
          ],
        },
      ],
    },
  },
  {
    // The 5-hour window is idle: its latest reading has no reset time, so the 10 → 60 rise
    // belongs to a window that has already reset.
    name: "leaves out a window whose latest reading has no reset time",
    samples: [
      sample("10:00", [fiveHour(10, at("11:30"))]),
      sample("11:00", [fiveHour(60, at("11:30"))]),
      sample("11:50", [{ id: "five_hour", usedPercent: 0 }]),
    ],
    slots: [slot("10:30", "sess-alpha", 5)],
    expected: { accounts: [] },
  },
  {
    name: "leaves out a window whose latest reading has already reset",
    samples: [
      sample("10:00", [fiveHour(10, at("11:30"))]),
      sample("11:00", [fiveHour(60, at("11:30"))]),
    ],
    slots: [slot("10:30", "sess-alpha", 5), slot("11:40", "sess-alpha", 5)],
    expected: { accounts: [] },
  },
  {
    name: "leaves out a window that resets at this very moment",
    samples: [sample("10:00", [fiveHour(10, NOW)]), sample("11:00", [fiveHour(60, NOW)])],
    slots: [slot("10:30", "sess-alpha", 5)],
    expected: { accounts: [] },
  },
  {
    // The first in-window reading is 11:00: the 10:50 slot is before it, the 11:00 slot starts
    // on it, and the 12:10 slot is after now. Priced $2 + $2 = $4 of a 5-point change.
    name: "counts only slots from the first in-window reading to now",
    samples: [
      sample("11:00", [fiveHour(10, at("15:00"))]),
      sample("11:50", [fiveHour(15, at("15:00"))]),
    ],
    slots: [
      slot("10:50", "sess-alpha", 10),
      slot("11:00", "sess-alpha", 2),
      slot("11:20", "sess-none", 2),
      slot("12:10", "sess-beta", 50),
    ],
    expected: {
      accounts: [
        {
          instanceIds: [MAIN],
          lastSampleAt: at("11:50"),
          windows: [
            {
              windowId: "five_hour",
              since: at("10:00"),
              until: NOW,
              changePercent: 5,
              pricedUsd: 4,
              buckets: [
                { initiative: "alpha", usd: 2, percent: 2.5 },
                { initiative: null, usd: 2, percent: 2.5 },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    // The instance switches to account b at 10:55. A slot belongs to the latest reading at or
    // before its end: 10:30 and 10:40 end by 10:50 (a), 10:50 ends at 11:00 (b, but it starts
    // before b's first reading so b does not count it), 11:00 belongs to b.
    name: "moves slots after an account switch to the new account",
    samples: [
      sample("10:00", [fiveHour(10, at("14:00"))], "a@example.com"),
      sample("10:40", [fiveHour(20, at("14:00"))], "a@example.com"),
      sample("10:55", [fiveHour(5, at("15:00"))], "b@example.com"),
      sample("11:50", [fiveHour(25, at("15:00"))], "b@example.com"),
    ],
    slots: [
      slot("10:30", "sess-none", 2),
      slot("10:40", "sess-none", 3),
      slot("10:50", "sess-none", 4),
      slot("11:00", "sess-alpha", 5),
    ],
    expected: {
      accounts: [
        {
          instanceIds: [MAIN],
          lastSampleAt: at("10:40"),
          windows: [
            {
              windowId: "five_hour",
              since: at("09:00"),
              until: NOW,
              changePercent: 10,
              pricedUsd: 5,
              buckets: [{ initiative: null, usd: 5, percent: 10 }],
            },
          ],
        },
        {
          instanceIds: [MAIN],
          lastSampleAt: at("11:50"),
          windows: [
            {
              windowId: "five_hour",
              since: at("10:00"),
              until: NOW,
              changePercent: 20,
              pricedUsd: 5,
              buckets: [
                { initiative: "alpha", usd: 5, percent: 20 },
                { initiative: null, usd: 0, percent: 0 },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    name: "leaves out a window whose change is zero or negative",
    samples: [
      sample("10:00", [fiveHour(30, at("14:00")), sevenDay(50, "2026-12-14T00:00:00.000Z")]),
      sample("11:00", [fiveHour(30, at("14:00")), sevenDay(45, "2026-12-14T00:00:00.000Z")]),
    ],
    slots: [slot("10:30", "sess-alpha", 5)],
    expected: { accounts: [] },
  },
  {
    name: "leaves out a window with no priced spend",
    samples: [
      sample("10:00", [fiveHour(10, at("14:00"))]),
      sample("11:00", [fiveHour(30, at("14:00"))]),
      sample("10:00", [fiveHour(10, at("14:00"))], "b@example.com", WORK),
      sample("11:00", [fiveHour(30, at("14:00"))], "b@example.com", WORK),
    ],
    slots: [slot("10:30", "sess-alpha", 0, WORK)],
    expected: { accounts: [] },
  },
  {
    name: "returns no accounts without readings",
    samples: [],
    slots: [slot("10:30", "sess-alpha", 5)],
    expected: { accounts: [] },
  },
  {
    // smith:usage's worked example: 20 points, an initiative spent $50 of $200 priced ≈ 5%.
    name: "reproduces smith's worked number",
    samples: [
      sample("10:00", [sevenDay(30, "2026-12-14T00:00:00.000Z")]),
      sample("11:00", [sevenDay(50, "2026-12-14T00:00:00.000Z")]),
    ],
    slots: [slot("10:00", "sess-alpha", 50), slot("10:10", "sess-none", 150)],
    expected: {
      accounts: [
        {
          instanceIds: [MAIN],
          lastSampleAt: at("11:00"),
          windows: [
            {
              windowId: "seven_day",
              since: "2026-12-07T00:00:00.000Z",
              until: NOW,
              changePercent: 20,
              pricedUsd: 200,
              buckets: [
                { initiative: null, usd: 150, percent: 15 },
                { initiative: "alpha", usd: 50, percent: 5 },
              ],
            },
          ],
        },
      ],
    },
  },
];

const approximately = (estimate: UsageLimitEstimate) => ({
  accounts: estimate.accounts.map((account) => ({
    ...account,
    windows: account.windows.map((window) => ({
      ...window,
      changePercent: expect.closeTo(window.changePercent, 9),
      pricedUsd: expect.closeTo(window.pricedUsd, 9),
      buckets: window.buckets.map((bucket) => ({
        ...bucket,
        usd: expect.closeTo(bucket.usd, 9),
        percent: expect.closeTo(bucket.percent, 9),
      })),
    })),
  })),
});

describe("estimateLimitWindows", () => {
  it.each(cases)("$name", ({ samples, slots, expected }) => {
    const estimate = estimateLimitWindows({
      nowMs: Date.parse(NOW),
      samples,
      slots,
      initiativeBySession: INITIATIVES,
    });
    expect(estimate).toEqual(approximately(expected));
  });
});

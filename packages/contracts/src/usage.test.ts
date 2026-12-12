import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { UsageSummary, UsageSummaryInput } from "./usage.ts";

const input = { sinceDay: "2026-12-10", untilDay: "2026-12-11", timeZone: "UTC" };
const summary = {
  ...input,
  contractVersion: 6,
  readAt: "2026-12-11T20:00:00Z",
  buckets: [],
  sources: [],
  pricing: { status: "unavailable", source: "test", fetchedAt: null, knownModels: 0 },
  scanDurationMs: 0,
};

const initiativeBucket = { initiative: "usage-estimate", usd: 1.25, percent: 2.5 };
const otherBucket = { initiative: null, usd: 3.75, percent: 7.5 };
const fiveHour = {
  windowId: "five_hour",
  since: "2026-12-11T15:00:00Z",
  until: "2026-12-11T20:00:00Z",
  changePercent: 10,
  pricedUsd: 5,
  buckets: [initiativeBucket, otherBucket],
};
const sevenDay = {
  windowId: "seven_day",
  since: "2026-12-05T08:00:00Z",
  until: "2026-12-11T20:00:00Z",
  changePercent: 120.5,
  pricedUsd: 61.75,
  buckets: [{ initiative: null, usd: 61.75, percent: 120.5 }],
};
const primaryAccount = {
  instanceIds: ["claude-personal", "claude-local"],
  lastSampleAt: "2026-12-11T19:59:00Z",
  windows: [fiveHour, sevenDay],
};
const secondaryAccount = {
  instanceIds: ["claude-work"],
  lastSampleAt: "2026-12-11T19:58:00Z",
  windows: [{ ...fiveHour, changePercent: 2.5, pricedUsd: 1.25, buckets: [initiativeBucket] }],
};

const inputWire = Schema.toCodecJson(UsageSummaryInput);
const decodeInput = Schema.decodeUnknownSync(inputWire);
const encodeInput = Schema.encodeSync(inputWire);
const summaryWire = Schema.toCodecJson(UsageSummary);
const decodeSummary = Schema.decodeUnknownSync(summaryWire);
const encodeSummary = Schema.encodeSync(summaryWire);
const decodeInputStrict = Schema.decodeUnknownSync(UsageSummaryInput);
const decodeSummaryStrict = Schema.decodeUnknownSync(UsageSummary);

describe("UsageSummaryInput", () => {
  it("keeps the legacy input shape when limitEstimate is omitted", () => {
    const decoded = decodeInput(input);

    expect(decoded).toStrictEqual(input);
    expect(encodeInput(decoded)).toStrictEqual(input);
  });

  it.each([true, false])("preserves limitEstimate: %s on the wire", (limitEstimate) => {
    const wire = { ...input, limitEstimate };
    const decoded = decodeInput(wire);

    expect(decoded).toStrictEqual(wire);
    expect(encodeInput(decoded)).toStrictEqual(wire);
  });

  it.each([null, "", "true", 0])("rejects a non-Boolean limitEstimate: %j", (limitEstimate) => {
    expect(() => decodeInputStrict({ ...input, limitEstimate })).toThrow(/limitEstimate/);
  });
});

describe("UsageSummary", () => {
  it("keeps the legacy response shape when limitEstimate is omitted", () => {
    const decoded = decodeSummary(summary);

    expect(decoded).toStrictEqual(summary);
    expect(encodeSummary(decoded)).toStrictEqual(summary);
  });

  it("preserves separate accounts, both window IDs, and slug and null buckets", () => {
    const wire = { ...summary, limitEstimate: { accounts: [primaryAccount, secondaryAccount] } };
    const decoded = decodeSummary(wire);

    expect(decoded).toStrictEqual(wire);
    expect(encodeSummary(decoded)).toStrictEqual(wire);
  });

  it.each([
    ["zero", 0],
    ["negative fractional", -0.25],
    ["maximum safe integer", 9_007_199_254_740_991],
    ["one past the maximum safe integer", 9_007_199_254_740_992],
  ])("preserves %s numeric fields", (_label, value) => {
    const wire = {
      ...summary,
      limitEstimate: {
        accounts: [
          {
            ...primaryAccount,
            windows: [
              {
                ...fiveHour,
                changePercent: value,
                pricedUsd: value,
                buckets: [{ initiative: null, usd: value, percent: value }],
              },
            ],
          },
        ],
      },
    };
    const decoded = decodeSummary(wire);

    expect(decoded).toStrictEqual(wire);
    expect(encodeSummary(decoded)).toStrictEqual(wire);
  });

  it.each([
    ["accounts", []],
    ["instance IDs", [{ ...primaryAccount, instanceIds: [] }]],
    ["windows", [{ ...primaryAccount, windows: [] }]],
    ["buckets", [{ ...primaryAccount, windows: [{ ...fiveHour, buckets: [] }] }]],
  ])("preserves empty %s arrays", (_label, accounts) => {
    const wire = { ...summary, limitEstimate: { accounts } };
    const decoded = decodeSummary(wire);

    expect(decoded).toStrictEqual(wire);
    expect(encodeSummary(decoded)).toStrictEqual(wire);
  });

  it("trims identifiers, preserves a new window ID, and exposes no account email", () => {
    const wire = {
      ...summary,
      limitEstimate: {
        accounts: [
          {
            ...primaryAccount,
            email: "person@example.test",
            windows: [
              {
                ...fiveHour,
                windowId: " monthly ",
                buckets: [{ ...initiativeBucket, initiative: " usage-estimate " }],
              },
            ],
          },
        ],
      },
    };
    const expected = {
      ...summary,
      limitEstimate: {
        accounts: [
          {
            ...primaryAccount,
            windows: [{ ...fiveHour, windowId: "monthly", buckets: [initiativeBucket] }],
          },
        ],
      },
    };
    const decoded = decodeSummary(wire);

    expect(decoded).toStrictEqual(expected);
    expect(encodeSummary(decoded)).toStrictEqual(expected);
  });

  it.each([null, false, {}, { accounts: null }, { accounts: {} }])(
    "rejects a malformed estimate: %j",
    (limitEstimate) => {
      expect(() => decodeSummaryStrict({ ...summary, limitEstimate })).toThrow(/limitEstimate/);
    },
  );

  it.each([
    ["missing instance IDs", { lastSampleAt: primaryAccount.lastSampleAt, windows: [] }],
    ["malformed instance ID", { ...primaryAccount, instanceIds: ["invalid instance!"] }],
    ["missing sample timestamp", { instanceIds: primaryAccount.instanceIds, windows: [] }],
    ["malformed sample timestamp", { ...primaryAccount, lastSampleAt: 0 }],
    [
      "missing windows",
      { instanceIds: primaryAccount.instanceIds, lastSampleAt: primaryAccount.lastSampleAt },
    ],
    ["malformed windows", { ...primaryAccount, windows: null }],
  ])("skips an account with %s and preserves its sibling", (_label, account) => {
    const wire = { ...summary, limitEstimate: { accounts: [account, secondaryAccount] } };
    const expected = { ...summary, limitEstimate: { accounts: [secondaryAccount] } };

    expect(decodeSummary(wire)).toStrictEqual(expected);
  });

  it.each([
    ["missing ID", "windowId", undefined],
    ["empty ID", "windowId", ""],
    ["blank ID", "windowId", " "],
    ["malformed ID", "windowId", 5],
    ["missing start", "since", undefined],
    ["malformed start", "since", 0],
    ["missing end", "until", undefined],
    ["malformed end", "until", 0],
    ["missing change", "changePercent", undefined],
    ["malformed change", "changePercent", "10"],
    ["missing priced spend", "pricedUsd", undefined],
    ["malformed priced spend", "pricedUsd", "5"],
    ["missing buckets", "buckets", undefined],
    ["malformed buckets", "buckets", {}],
  ])("skips a window with %s and preserves its sibling", (_label, key, value) => {
    const wire = {
      ...summary,
      limitEstimate: {
        accounts: [{ ...primaryAccount, windows: [{ ...fiveHour, [key]: value }, sevenDay] }],
      },
    };
    const expected = {
      ...summary,
      limitEstimate: { accounts: [{ ...primaryAccount, windows: [sevenDay] }] },
    };

    expect(decodeSummary(JSON.parse(JSON.stringify(wire)))).toStrictEqual(expected);
  });

  it.each([
    ["missing initiative", "initiative", undefined],
    ["empty initiative", "initiative", ""],
    ["blank initiative", "initiative", " "],
    ["malformed initiative", "initiative", 1],
    ["missing dollars", "usd", undefined],
    ["malformed dollars", "usd", "1.25"],
    ["missing percentage points", "percent", undefined],
    ["malformed percentage points", "percent", "2.5"],
  ])("skips a bucket with %s and preserves its sibling", (_label, key, value) => {
    const wire = {
      ...summary,
      limitEstimate: {
        accounts: [
          {
            ...primaryAccount,
            windows: [
              { ...fiveHour, buckets: [{ ...initiativeBucket, [key]: value }, otherBucket] },
            ],
          },
        ],
      },
    };
    const expected = {
      ...summary,
      limitEstimate: {
        accounts: [{ ...primaryAccount, windows: [{ ...fiveHour, buckets: [otherBucket] }] }],
      },
    };

    expect(decodeSummary(JSON.parse(JSON.stringify(wire)))).toStrictEqual(expected);
  });
});

import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  composerUsageFallback,
  liveUsageMeterDismissals,
  usageMeterDismissKey,
  usageMeterModel,
  type UsageMeterModel,
  type UsageMeterWindow,
} from "./usageMeter.logic";

const NOW = Date.parse("2026-01-08T00:00:00Z");
const SESSION_RESET = "2026-01-08T02:30:00Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 60,
  windowDurationMins: 300,
  resetsAt: SESSION_RESET,
} satisfies ServerProviderUsageWindow;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 10,
  windowDurationMins: 10_080,
  resetsAt: "2026-01-13T06:00:00Z",
} satisfies ServerProviderUsageWindow;
const opus = { ...weekly, id: "seven_day_opus", label: "Weekly · Opus", modelIds: ["opus"] };
const spend = {
  id: "monthly_spend",
  kind: "monthly",
  label: "Monthly spend",
  usedPercent: 25,
  resetsAt: "2026-01-01T00:00:00Z",
} satisfies ServerProviderUsageWindow;
const monthly = {
  id: "primary",
  kind: "monthly",
  label: "Monthly",
  windowDurationMins: 43_200,
  usedPercent: 65,
} satisfies ServerProviderUsageWindow;

function limits(...windows: ServerProviderUsageWindow[]): ServerProviderUsageLimits {
  return { checkedAt: "2025-01-01T00:00:00Z", windows };
}

const usedAndTone = [
  { used: -1, expected: 0, tone: null },
  { used: 0, expected: 0, tone: null },
  { used: 12.5, expected: 13, tone: null },
  { used: 79, expected: 79, tone: null },
  { used: 80, expected: 80, tone: "warning" },
  { used: 89, expected: 89, tone: "warning" },
  { used: 90, expected: 90, tone: "error" },
  { used: 100, expected: 100, tone: "error" },
  { used: 101, expected: 100, tone: "error" },
] as const;

describe("usageMeterModel", () => {
  it.each([
    {
      name: "uses elapsed share and both primary tracks, and retains scoped and spend rows",
      input: limits(session, weekly, opus, spend),
      expected: {
        freshness: "live",
        staleReason: null,
        notice: null,
        header: [
          {
            window: session,
            shortLabel: "5h",
            lengthLabel: "5 hours",
            usedPercent: 60,
            elapsedPercent: 50,
            pace: "ahead",
            tone: null,
            resetsAt: Date.parse(SESSION_RESET),
          },
          {
            window: weekly,
            shortLabel: "7d",
            lengthLabel: "7 days",
            usedPercent: 10,
            elapsedPercent: 25,
            pace: "under",
            tone: null,
            resetsAt: Date.parse("2026-01-13T06:00:00Z"),
          },
        ],
        rows: [
          { window: session },
          { window: weekly },
          { window: opus, shortLabel: "7d", lengthLabel: "7 days", elapsedPercent: 25 },
          {
            window: spend,
            shortLabel: "Monthly spend",
            lengthLabel: null,
            elapsedPercent: null,
            pace: null,
          },
        ],
      },
    },
    {
      name: "accepts the only monthly primary without inventing a reset or a second track",
      input: limits(monthly),
      expected: {
        header: [
          {
            window: monthly,
            shortLabel: "30d",
            lengthLabel: "30 days",
            resetsAt: null,
            elapsedPercent: null,
            pace: null,
          },
        ],
      },
    },
    {
      name: "chooses the first session and weekly in producer order even with an earlier monthly",
      input: limits(monthly, weekly, session, { ...session, id: "second_session" }, opus),
      expected: { header: [{ window: weekly }, { window: session }] },
    },
    {
      name: "falls back to the first monthly when a weekly window is absent",
      input: limits(session, monthly, spend),
      expected: { header: [{ window: session }, { window: monthly }] },
    },
    {
      name: "does not promote other windows to the header",
      input: limits({ ...spend, kind: "other" }),
      expected: { freshness: "live", header: [], rows: [{ shortLabel: "Monthly spend" }] },
    },
    {
      name: "uses hours below 24 hours and whole days from 24 hours onward",
      input: limits(
        ...[59, 60, 1439, 1440, 1470].map((windowDurationMins, index) => ({
          ...session,
          id: `duration_${index}`,
          windowDurationMins,
        })),
      ),
      expected: {
        rows: [
          { shortLabel: "0h", lengthLabel: "0 hours" },
          { shortLabel: "1h", lengthLabel: "1 hour" },
          { shortLabel: "23h", lengthLabel: "23 hours" },
          { shortLabel: "1d", lengthLabel: "1 day" },
          { shortLabel: "1d", lengthLabel: "1 day" },
        ],
      },
    },
    {
      name: "does not show elapsed pace for a zero duration or an invalid reset",
      input: limits({ ...session, windowDurationMins: 0 }, { ...weekly, resetsAt: "invalid" }),
      expected: {
        freshness: "live",
        header: [
          { shortLabel: "0h", lengthLabel: "0 hours", elapsedPercent: null, pace: null },
          { resetsAt: null, elapsedPercent: null, pace: null },
        ],
      },
    },
    {
      name: "clamps the tick to zero before the window starts",
      input: limits({ ...session, resetsAt: "2026-01-08T05:00:00.001Z" }),
      expected: { freshness: "live", header: [{ elapsedPercent: 0 }] },
    },
    {
      name: "preserves a fractional tick on the used-fill track",
      input: limits({ ...session, windowDurationMins: 160, resetsAt: SESSION_RESET }),
      expected: { header: [{ elapsedPercent: 6.25 }] },
    },
    {
      name: "returns no model without a limits object",
      input: undefined,
      expected: null,
    },
    {
      name: "clears retained tracks and uses the probe failure message even when disconnected",
      input: {
        ...limits(session),
        unavailable: { reason: "probeFailed", message: "Probe timed out." },
      } satisfies ServerProviderUsageLimits,
      connected: false,
      expected: {
        freshness: "unavailable",
        staleReason: null,
        notice: "Probe timed out.",
        header: [],
        rows: [],
      },
    },
    {
      name: "uses the shared default notice for an unsupported account",
      input: {
        ...limits(),
        unavailable: { reason: "unsupported" },
      } satisfies ServerProviderUsageLimits,
      expected: {
        freshness: "unavailable",
        staleReason: null,
        notice: "This account has no subscription limits.",
        header: [],
        rows: [],
      },
    },
    {
      name: "uses the shared empty-window notice",
      input: limits(),
      expected: {
        freshness: "unavailable",
        staleReason: null,
        notice: "No limits reported.",
        header: [],
        rows: [],
      },
    },
    {
      name: "retains tracks while disconnected",
      input: limits(session),
      connected: false,
      expected: {
        freshness: "stale",
        staleReason: "disconnected",
        notice: null,
        header: [{ window: session }],
      },
    },
    {
      name: "marks data stale a millisecond after the second header reset",
      input: limits(session, { ...weekly, resetsAt: "2026-01-07T23:59:59.999Z" }),
      expected: {
        freshness: "stale",
        staleReason: "window-reset",
        notice: null,
        header: [{ window: session }, { elapsedPercent: 100 }],
      },
    },
    {
      name: "uses disconnection as the stale reason when both conditions hold",
      input: limits({ ...session, resetsAt: "2026-01-07T23:59:59.999Z" }),
      connected: false,
      expected: { freshness: "stale", staleReason: "disconnected" },
    },
    {
      name: "stays live at the exact reset instant despite an old checkedAt",
      input: limits({ ...session, usedPercent: 100, resetsAt: "2026-01-08T00:00:00Z" }),
      expected: {
        freshness: "live",
        staleReason: null,
        header: [{ elapsedPercent: 100, pace: "on" }],
      },
    },
    ...usedAndTone.map(({ used, expected, tone }) => ({
      name: `rounds and clamps ${used}% used to ${expected}% with ${tone ?? "no"} tone`,
      input: limits({ ...session, usedPercent: used }),
      expected: { header: [{ usedPercent: expected, tone }] },
    })),
  ])("$name", (row) => {
    const model = usageMeterModel({
      limits: row.input,
      environmentConnected: "connected" in row ? row.connected : true,
      now: NOW,
    });
    if (row.expected === null) expect(model).toBeNull();
    else expect(model).toMatchObject(row.expected);
  });
});

const nearSession = {
  window: session,
  shortLabel: "5h",
  lengthLabel: "5 hours",
  usedPercent: 81,
  elapsedPercent: null,
  pace: null,
  tone: "warning",
  resetsAt: 1000,
} satisfies UsageMeterWindow;
const nearWeekly = {
  ...nearSession,
  window: weekly,
  shortLabel: "7d",
  lengthLabel: "7 days",
  usedPercent: 92,
  tone: "error",
  resetsAt: 2000,
} satisfies UsageMeterWindow;

describe("usageMeterDismissKey", () => {
  it.each([
    { provider: "claude", id: "five_hour", resetsAt: 1000, expected: "claude:five_hour:1000" },
    { provider: "personal", id: "five_hour", resetsAt: 1000, expected: "personal:five_hour:1000" },
    { provider: "claude", id: "seven_day", resetsAt: 1000, expected: "claude:seven_day:1000" },
    { provider: "claude", id: "five_hour", resetsAt: 1001, expected: "claude:five_hour:1001" },
    { provider: "claude", id: "five_hour", resetsAt: 0, expected: "claude:five_hour:0" },
    { provider: "claude", id: "five_hour", resetsAt: null, expected: "claude:five_hour:" },
    {
      provider: "claude:work",
      id: "five:hour%3A",
      resetsAt: 1000,
      expected: "claude%3Awork:five%3Ahour%253A:1000",
    },
  ])("keys $provider/$id at $resetsAt as $expected", ({ provider, id, resetsAt, expected }) => {
    expect(
      usageMeterDismissKey(provider, { ...nearSession, window: { ...session, id }, resetsAt }),
    ).toBe(expected);
  });
});

describe("liveUsageMeterDismissals", () => {
  it.each([
    { name: "empty", keys: [], now: 1000, expected: [] },
    {
      name: "before, at and after the reset",
      keys: ["p:w:1001", "p:w:999", "p:w:1000", "p:w:1001"],
      now: 1000,
      expected: ["p:w:1001", "p:w:1000", "p:w:1001"],
    },
    {
      name: "the epoch and a pre-epoch reset",
      keys: ["p:w:0", "p:w:-1"],
      now: -1,
      expected: ["p:w:0", "p:w:-1"],
    },
    {
      name: "a key without a reset time",
      keys: ["p:w:", "claude:five_hour:"],
      now: 1000,
      expected: ["p:w:", "claude:five_hour:"],
    },
    {
      name: "an escaped id",
      keys: ["claude%3Awork:five%3Ahour%253A:1000"],
      now: 1000,
      expected: ["claude%3Awork:five%3Ahour%253A:1000"],
    },
    ...[
      "",
      "p:w",
      "p:w:nope",
      "p:w:1001ms",
      "p:w:1e3",
      "p:w:-",
      "p:w:1000.5",
      "p:w:0x400",
      "p:w: 1000",
      "p:w:Infinity",
      "p:w:9007199254740993",
      "p:other:w:1000",
      ":w:1000",
      "p::1000",
      "p:w%XX:1000",
    ].map((key) => ({
      name: `malformed key ${JSON.stringify(key)}`,
      keys: [key],
      now: 0,
      expected: [],
    })),
  ])("keeps only parseable, unexpired dismissals for $name", ({ keys, now, expected }) => {
    expect(liveUsageMeterDismissals(keys, now)).toEqual(expected);
  });
});

function modelWith(header: readonly UsageMeterWindow[]): UsageMeterModel {
  return { freshness: "live", staleReason: null, notice: null, header, rows: header };
}

describe("composerUsageFallback", () => {
  const atThreshold = { ...nearSession, usedPercent: 80 };
  const withoutReset = { ...nearSession, resetsAt: null };
  const nextSession = { ...nearSession, resetsAt: 3000 };
  const live = modelWith([nearSession]);
  const input = {
    model: live,
    providerInstanceId: "claude",
    meterOnScreen: false,
    dismissed: [],
    now: 1000,
  };

  it.each([
    {
      name: "no window at exactly 80 percent",
      overrides: { model: modelWith([atThreshold]) },
      expected: null,
    },
    { name: "the window at 81 percent", overrides: {}, expected: nearSession },
    {
      name: "no window while the meter is visible",
      overrides: { meterOnScreen: true },
      expected: null,
    },
    {
      name: "no window when disconnected",
      overrides: {
        model: {
          ...live,
          freshness: "stale",
          staleReason: "disconnected",
        } satisfies UsageMeterModel,
      },
      expected: null,
    },
    {
      name: "no window after a header reset",
      overrides: {
        model: {
          ...live,
          freshness: "stale",
          staleReason: "window-reset",
        } satisfies UsageMeterModel,
      },
      expected: null,
    },
    {
      name: "no window when limits are unavailable",
      overrides: {
        model: {
          ...live,
          freshness: "unavailable",
          notice: "Could not read limits.",
        } satisfies UsageMeterModel,
      },
      expected: null,
    },
    { name: "no window without a meter model", overrides: { model: null }, expected: null },
    {
      name: "no window without a provider instance",
      overrides: { providerInstanceId: null },
      expected: null,
    },
    {
      name: "no window when only a popover row is near its limit",
      overrides: { model: { ...modelWith([]), rows: [nearSession] } },
      expected: null,
    },
    {
      name: "no window when its dismissal is still valid at reset",
      overrides: { dismissed: ["claude:five_hour:1000"] },
      expected: null,
    },
    {
      name: "the window when the matching dismissal has expired",
      overrides: { dismissed: ["claude:five_hour:1000"], now: 1001 },
      expected: nearSession,
    },
    {
      name: "no window when a resetless window's key is dismissed",
      overrides: { model: modelWith([withoutReset]), dismissed: ["claude:five_hour:"] },
      expected: null,
    },
    {
      name: "a window dismissed for another provider",
      overrides: { dismissed: ["other:five_hour:1000"] },
      expected: nearSession,
    },
    {
      name: "the most used of two windows",
      overrides: { model: modelWith([nearSession, nearWeekly]) },
      expected: nearWeekly,
    },
    {
      name: "the most used window even when it is first",
      overrides: { model: modelWith([nearWeekly, nearSession]) },
      expected: nearWeekly,
    },
    {
      name: "the first window when usage is tied",
      overrides: { model: modelWith([nearSession, { ...nearWeekly, usedPercent: 81 }]) },
      expected: nearSession,
    },
    {
      name: "the lower eligible window when the highest is dismissed",
      overrides: {
        model: modelWith([nearSession, nearWeekly]),
        dismissed: ["claude:seven_day:2000"],
      },
      expected: nearSession,
    },
    {
      name: "the next window after the dismissed one resets",
      overrides: {
        model: modelWith([nextSession]),
        dismissed: ["claude:five_hour:1000"],
        now: 1001,
      },
      expected: nextSession,
    },
  ])("selects $name", ({ overrides, expected }) => {
    expect(composerUsageFallback({ ...input, ...overrides })).toBe(expected);
  });
});

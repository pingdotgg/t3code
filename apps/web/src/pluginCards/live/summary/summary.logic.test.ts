import { EnvironmentId, type PluginDispatchSummary } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { pickSummary, summaryView } from "./summary.logic";

const generatedAt = "2026-12-09T12:00:00Z";
const now = Date.parse("2026-12-09T12:15:00Z");
const emptySummary = {
  hub: { machine: "devbox", account: "operator" },
  isHub: true,
  generatedAt,
  attention: [],
  allowance: [],
  pauseCandidates: [],
  counts: { needsYou: 0, openPairs: 0, running: 0, queued: 0 },
  machines: [],
} satisfies PluginDispatchSummary;

function entry(label: string, summary: PluginDispatchSummary | undefined) {
  return { environmentId: EnvironmentId.make(label.toLowerCase()), label, summary };
}

it("returns null for no environments or only entries without a summary", () => {
  expect(pickSummary([])).toBeNull();
  expect(pickSummary([entry("Devbox", undefined), entry("Laptop", undefined)])).toBeNull();
});

it("chooses the newest hub ahead of a newer cache in either ordering", () => {
  const older = entry("Older", { ...emptySummary, generatedAt: "2026-12-09T11:59:59Z" });
  const hub = entry("Devbox", emptySummary);
  const cache = entry("Laptop", {
    ...emptySummary,
    generatedAt: "2026-12-09T12:00:01Z",
    isHub: false,
  });
  expect(pickSummary([cache, hub, older])).toStrictEqual({ ...hub, cached: false });
  expect(pickSummary([older, hub, cache])).toStrictEqual({ ...hub, cached: false });
});

it("chooses the newest timestamp among cached copies, preserving its source label", () => {
  const older = entry("Laptop", { ...emptySummary, isHub: false });
  const newest = entry("Office", {
    ...emptySummary,
    generatedAt: "2026-12-09T07:01:00-05:00",
    isHub: false,
  });
  expect(pickSummary([older, newest])).toStrictEqual({ ...newest, cached: true });
  expect(pickSummary([newest, older])).toStrictEqual({ ...newest, cached: true });
});

it("keeps the first entry for equal timestamps and tolerates duplicate entries", () => {
  const first = entry("Devbox", emptySummary);
  const second = entry("Office", emptySummary);
  expect(pickSummary([first, second, first])).toStrictEqual({ ...first, cached: false });
});

it("skips a malformed date without hiding a usable cache", () => {
  const cache = entry("Laptop", { ...emptySummary, isHub: false });
  const invalidHub = entry("Devbox", { ...emptySummary, generatedAt: "invalid" });
  expect(pickSummary([invalidHub, cache])).toStrictEqual({ ...cache, cached: true });
  expect(pickSummary([invalidHub])).toBeNull();
});

it("keeps dp's attention order and applies each level's tone", () => {
  const urgent = { level: "urgent", text: "Approve rollout", kind: "needs-you" } as const;
  const info = { level: "info", text: "First machine stale", kind: "machine-stale" } as const;
  const warn = {
    level: "warn",
    text: "Second machine offline",
    kind: "machine-unreachable",
  } as const;
  const view = summaryView(
    {
      ...emptySummary,
      attention: [urgent, info, warn, urgent].map((row) => ({
        ...row,
        machine: null,
        account: null,
      })),
    },
    now,
  );
  expect(view.attention.map(({ text, tone }) => [text, tone])).toStrictEqual([
    ["Approve rollout", "destructive"],
    ["First machine stale", "muted"],
    ["Second machine offline", "warning"],
    ["Approve rollout", "destructive"],
  ]);
});

const forecastAt = "2026-12-09T16:00:00Z";
const allowance = {
  accountUuid: "account-id",
  organizationName: "Team",
  usedPercentage: 76,
  resetsAt: "2026-12-10T12:00:00Z",
  forecast: "runs-out",
  runsOutAt: forecastAt,
  warning: "early",
  hoursLeft: 4,
} satisfies PluginDispatchSummary["allowance"][number];

it.each([
  [
    {},
    {
      account: "Team",
      usedPercentage: 76,
      runOut: { at: forecastAt, hoursLeft: 4 },
      tone: "warning",
      icon: "circle",
    },
  ],
  [
    { organizationName: null, usedPercentage: 0, hoursLeft: 0, warning: "none" },
    {
      account: "account-id",
      usedPercentage: 0,
      runOut: { at: forecastAt, hoursLeft: 0 },
      tone: "muted",
      icon: "minus",
    },
  ],
  [
    { usedPercentage: 100, hoursLeft: null, warning: "urgent" },
    {
      account: "Team",
      usedPercentage: 100,
      runOut: { at: forecastAt, hoursLeft: null },
      tone: "destructive",
      icon: "x",
    },
  ],
  [
    { usedPercentage: 101.5, forecast: "within-budget", warning: "early" },
    { account: "Team", usedPercentage: 101.5, runOut: null, tone: "warning", icon: "circle" },
  ],
  [
    { usedPercentage: null, runsOutAt: null, warning: "none" },
    { account: "Team", usedPercentage: null, runOut: null, tone: "muted", icon: "minus" },
  ],
  [
    { runsOutAt: "invalid" },
    { account: "Team", usedPercentage: 76, runOut: null, tone: "warning", icon: "circle" },
  ],
] satisfies ReadonlyArray<readonly [Partial<PluginDispatchSummary["allowance"][number]>, object]>)(
  "projects allowance row with %j to %j",
  (overrides, expected) => {
    const view = summaryView({ ...emptySummary, allowance: [{ ...allowance, ...overrides }] }, now);
    expect(view.allowance).toStrictEqual([expected]);
  },
);

it("keeps pause rates and exact command text and represents unavailable commands as null", () => {
  const candidate = { machine: "devbox", account: "operator", initiative: "rollout" };
  const view = summaryView(
    {
      ...emptySummary,
      pauseCandidates: [
        { ...candidate, usdPerHour: 12.5, command: "dp pair pause rollout" },
        { ...candidate, initiative: "reports", usdPerHour: 0, command: null },
        { ...candidate, initiative: "cleanup", usdPerHour: 1, command: " " },
      ],
    },
    now,
  );
  expect(
    view.pauseCandidates.map(({ initiative, usdPerHour, command }) => [
      initiative,
      usdPerHour,
      command,
    ]),
  ).toStrictEqual([
    ["rollout", 12.5, "dp pair pause rollout"],
    ["reports", 0, null],
    ["cleanup", 1, null],
  ]);
});

it("keeps all four counts when attention and the other groups are empty", () => {
  const counts = { needsYou: 0, openPairs: 2, running: 3, queued: 4 };
  expect(summaryView({ ...emptySummary, counts }, now)).toStrictEqual({
    attention: [],
    allowance: [],
    pauseCandidates: [],
    counts: { needsYou: 0, openPairs: 2, running: 3, queued: 4 },
    outOfDate: true,
  });
});

it.each([
  ["2026-12-09T11:59:59.999Z", true],
  ["2026-12-09T12:00:00.000Z", true],
  ["2026-12-09T12:00:00.001Z", false],
  ["2026-12-09T12:15:00.000Z", false],
  ["2026-12-09T12:15:00.001Z", false],
  ["invalid", false],
])("sets out-of-date for a snapshot at %s to %s", (at, expected) => {
  expect(summaryView({ ...emptySummary, generatedAt: at }, now).outOfDate).toBe(expected);
});

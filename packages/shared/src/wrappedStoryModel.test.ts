import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageDay,
  type WrappedSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mergeWrappedSummaries } from "./wrappedMerge.ts";
import {
  buildWrappedStoryModel,
  formatWrappedHour,
  formatWrappedStreakSpan,
} from "./wrappedStoryModel.ts";

function makeSummary(
  overrides: Partial<{
    firstThreadAt: string | null;
    lastActivityAt: string | null;
    userMessages: number;
    totalRuns: number;
    userThreads: number;
    dailyActivity: { day: UsageDay; runs: number; threads: number }[];
    hourlyRuns: number[];
    usageStatus: WrappedSummary["usage"]["status"];
    accessRequests: WrappedSummary["usage"]["accessRequests"];
    models: WrappedSummary["usage"]["models"];
    outputTokens: number;
  }> = {},
): WrappedSummary {
  const hourlyRuns = overrides.hourlyRuns ?? Array.from({ length: 24 }, () => 0);
  return {
    contractVersion: 1,
    year: 2026,
    timeZone: "UTC",
    generatedAt: "2026-12-14T00:00:00.000Z",
    orchestration: {
      userThreads: overrides.userThreads ?? 40,
      subagentThreads: 0,
      forkThreads: 0,
      worktreeThreads: 0,
      sharedThreads: 0,
      totalRuns: overrides.totalRuns ?? 120,
      completedRuns: overrides.totalRuns ?? 120,
      userMessages: overrides.userMessages ?? 200,
      activeAgentSeconds: overrides.totalRuns === 0 ? 0 : 3600,
      longestTurnSeconds: overrides.totalRuns === 0 ? 0 : 120,
      firstThreadAt:
        overrides.firstThreadAt !== undefined
          ? overrides.firstThreadAt
          : "2026-06-01T12:00:00.000Z",
      lastActivityAt:
        overrides.lastActivityAt !== undefined
          ? overrides.lastActivityAt
          : "2026-12-10T12:00:00.000Z",
      deepestThread: null,
      tools: {
        commandExecutions: 0,
        dynamicTools: 0,
        fileChanges: 0,
        webSearches: 0,
        fileSearches: 0,
        subagentsSpawned: 0,
        compactions: 0,
        providerHandoffs: 0,
        plans: 0,
        approvalsResolved: 0,
        questionsAnswered: 0,
        checkpoints: 0,
        secretRequests: 0,
      },
      shipping: {
        linkedPullRequests: 0,
        threadsWithPullRequests: 0,
        workflowRuns: 0,
        scheduledTaskRuns: 0,
      },
      modes: {
        fullAccessThreads: 10,
        approvalRequiredThreads: 10,
        autoThreads: 20,
        planModeThreads: 5,
      },
      topProjects: [],
      dailyActivity: overrides.dailyActivity ?? [
        { day: UsageDay.make("2026-11-01"), runs: 10, threads: 3 },
        { day: UsageDay.make("2026-11-02"), runs: 25, threads: 4 },
        { day: UsageDay.make("2026-11-03"), runs: 15, threads: 2 },
        { day: UsageDay.make("2026-11-05"), runs: 25, threads: 5 },
        { day: UsageDay.make("2026-11-06"), runs: 8, threads: 1 },
      ],
      hourlyRuns,
    },
    usage: {
      status: overrides.usageStatus ?? "ok",
      pricingStatus: "fresh",
      accessRequests: overrides.accessRequests ?? [],
      sources: [],
      totals: {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: overrides.outputTokens ?? 0,
        reasoningTokens: 0,
      },
      costUsd: 0,
      cacheSavingsUsd: 0,
      speedPremiumUsd: 0,
      distinctSessions: 0,
      records: 0,
      unpricedRecords: 0,
      providers: [],
      models: overrides.models ?? [],
      dailyUsage: [
        {
          day: UsageDay.make("2026-11-01"),
          tokens: 0,
          costUsd: 0,
          records: 0,
        },
      ],
    },
    timingsMs: { sqliteMs: 10, usageMs: 1, totalMs: 11 },
  };
}

function build(overrides: Parameters<typeof makeSummary>[0] = {}) {
  const merged = mergeWrappedSummaries(
    [{ environmentId: EnvironmentId.make("env-1"), label: "Mac", summary: makeSummary(overrides) }],
    2026,
    "UTC",
  );
  return buildWrappedStoryModel(merged);
}

describe("buildWrappedStoryModel", () => {
  it("classifies T3 eras across alpha and beta boundaries", () => {
    expect(build({ firstThreadAt: "2026-02-20T10:00:00.000Z" }).era).toBe("before-alpha");
    expect(build({ firstThreadAt: "2026-03-02T10:00:00.000Z" }).era).toBe("alpha");
    expect(build({ firstThreadAt: "2026-10-15T10:00:00.000Z" }).era).toBe("beta");
  });

  it("picks Free Spirit on peak ties or flat hourly distributions, and Sunset Coder on a clear 5-8 PM peak", () => {
    const flat = Array.from({ length: 24 }, () => 10);
    expect(build({ hourlyRuns: flat }).timing).toBe("free-spirit");

    const tied = Array.from({ length: 24 }, () => 1);
    tied[17] = 50;
    tied[22] = 50;
    expect(build({ hourlyRuns: tied }).timing).toBe("free-spirit");

    const sunset = Array.from({ length: 24 }, () => 2);
    sunset[17] = 40;
    sunset[18] = 20;
    const model = build({ hourlyRuns: sunset });
    expect(model.timing).toBe("sunset-coder");
    expect(model.peakHour).toBe(17);
    expect(model.timingWindowCount).toBe(62);
  });

  it("classifies Solo act, On repeat, Duet, and Shuffle model habits", () => {
    const model = (records: number[]) =>
      build({
        models: records.map((count, idx) => ({
          provider: "claude" as const,
          model: `model-${idx + 1}`,
          tokens: count * 1000,
          costUsd: 0,
          records: count,
        })),
      });

    expect(model([100]).modelHabit).toBe("solo-act");
    expect(model([80, 15, 5]).modelHabit).toBe("on-repeat");
    expect(model([50, 40, 10]).modelHabit).toBe("duet");
    expect(model([40, 30, 20, 10]).modelHabit).toBe("shuffle");
  });

  it("ranks monthly favorites after merging devices and hides incomplete history", () => {
    const timeline = (...usages: Partial<WrappedSummary["usage"]>[]) => {
      const entries = usages.map((usage, index) => {
        const summary = makeSummary();
        return {
          environmentId: EnvironmentId.make(`env-${index}`),
          label: `Device ${index}`,
          summary: { ...summary, usage: { ...summary.usage, ...usage } },
        };
      });
      return buildWrappedStoryModel(mergeWrappedSummaries(entries, 2026, "UTC")).modelTimeline;
    };
    const opus = { provider: "claude", model: "claude-opus-5-5" } as const;
    const jan = { ...opus, monthIndex: 0, records: 4, tokens: 10 };
    const mar = { ...opus, monthIndex: 2, records: 0, tokens: 30 };
    const first = {
      monthlyModels: [mar, jan, { ...jan, model: "sonnet", records: 5, tokens: 900 }],
    };
    const second = {
      monthlyModels: [jan, { ...jan, model: "haiku", records: 7 }, { ...mar, model: "alpha" }],
    };
    const result = timeline(first, second);
    expect(result).toMatchObject([
      { monthIndex: 0, key: "claude:claude-opus-5-5", name: "Opus 5.5", share: 0.4 },
      { monthIndex: 2, key: "claude:alpha", share: 0.5 },
    ]);
    expect(timeline(second, first)).toEqual(result);
    expect(timeline(first, { records: 1 })).toEqual([]);
  });

  it("collapses personality slides on short history and preserves tied busiest days", () => {
    const short = build({ userMessages: 12, totalRuns: 12 });
    expect(short.isShortHistory).toBe(true);
    expect(short.slideIds).toEqual(["cover", "origin", "leverage", "time", "finale"]);

    const full = build();
    expect(full.isShortHistory).toBe(false);
    expect(full.busiestDays).toEqual(["2026-11-02", "2026-11-05"]);
    expect(full.streak).toEqual({ length: 3, start: "2026-11-01", end: "2026-11-03" });
  });

  it("detects empty history and pending usage folder access", () => {
    const empty = build({ userMessages: 0, totalRuns: 0, userThreads: 0, dailyActivity: [] });
    expect(empty.isEmpty).toBe(true);
    expect(empty.slideIds).toEqual([]);
    const threadsOnly = build({ userMessages: 0, totalRuns: 0, userThreads: 2, dailyActivity: [] });
    expect(threadsOnly.slideIds).toEqual(["cover", "origin", "finale"]);

    const usageOnly = build({
      userMessages: 0,
      totalRuns: 0,
      userThreads: 0,
      dailyActivity: [],
      outputTokens: 5_000,
      models: [
        { provider: "claude", model: "claude-opus-5-5", tokens: 5_000, costUsd: 1, records: 9 },
      ],
    });
    expect(usageOnly.isEmpty).toBe(false);
    expect(usageOnly.isUsageOnly).toBe(true);
    expect(usageOnly.slideIds).toEqual(["value", "models"]);
    expect(
      build({ userMessages: 0, totalRuns: 0, userThreads: 0, dailyActivity: [], outputTokens: 100 })
        .slideIds,
    ).toEqual(["value"]);

    const locked = build({
      usageStatus: "needs_access",
      accessRequests: [
        {
          instanceId: ProviderInstanceId.make("claude-default"),
          driver: ProviderDriverKind.make("claudeAgent"),
          provider: "claude",
          paths: ["/Users/test/.claude"],
        },
      ],
    });
    expect(locked.slideIds).toEqual(["cover", "origin", "leverage", "time", "finale"]);
    expect(formatWrappedHour(0)).toBe("12 AM");
    expect(formatWrappedHour(17)).toBe("5 PM");
    expect(formatWrappedStreakSpan("2026-11-01", "2026-11-14")).toBe("Nov 1–14");
    expect(formatWrappedStreakSpan("2026-11-01", "2026-12-14")).toBe("Nov 1 – Dec 14");
  });
});

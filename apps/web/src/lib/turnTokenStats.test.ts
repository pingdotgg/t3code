import { ProviderTurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTurnTokenStatsById,
  compactDuration,
  compactTokens,
  computeTurnTokenStats,
  formatTurnTokenStats,
  hasNoTurnUsage,
  turnTokenSegments,
  turnTokenStatsRows,
  turnTokenTotal,
} from "./turnTokenStats";

type Turn = Parameters<typeof computeTurnTokenStats>[0];

const completeUsage = {
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: false,
  inputTokens: 1000,
  outputTokens: 250,
  cachedInputTokens: 300,
  reasoningTokens: 50,
} as const;

const turn = (overrides: Partial<Turn> = {}): Turn => ({
  id: ProviderTurnId.make("turn-1"),
  startedAt: "2026-11-30T10:00:00.000Z",
  completedAt: "2026-11-30T10:00:05.000Z",
  model: "tokenlink/hy4",
  turnTokenUsage: completeUsage,
  ...overrides,
});

describe("turnTokenStats", () => {
  it("computes tokens, duration and tps for a complete turn", () => {
    const stats = computeTurnTokenStats(turn());
    expect(stats?.inputTokens).toBe(1000);
    expect(stats?.outputTokens).toBe(250);
    expect(stats?.cachedInputTokens).toBe(300);
    expect(stats?.reasoningTokens).toBe(50);
    expect(stats?.durationMs).toBe(5000);
    expect(stats?.tps).toBe(50);
    expect(formatTurnTokenStats(stats!)).toBe("250 out");
    expect(turnTokenStatsRows(stats!).find((row) => row.label === "Report")?.value).toBe(
      "complete",
    );
  });

  it("keeps a partial status and only the reported counters", () => {
    const stats = computeTurnTokenStats(
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: true,
          outputTokens: 90,
        } as const,
      }),
    );
    expect(stats?.usageStatus).toBe("partial");
    expect(stats?.inputTokens).toBeNull();
    expect(stats?.tps).toBe(18);
    expect(formatTurnTokenStats(stats!)).toBe("90 out");
    expect(turnTokenStatsRows(stats!).find((row) => row.label === "Report")?.value).toBe("partial");
  });

  it("reports unavailable turns without a tps", () => {
    const stats = computeTurnTokenStats(
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "unavailable",
          hasSubagents: false,
        } as const,
      }),
    );
    expect(stats?.tps).toBeNull();
    expect(hasNoTurnUsage(stats!)).toBe(true);
    expect(formatTurnTokenStats(stats!)).toBe("");
  });

  it("returns null when the provider reported no usage at all", () => {
    expect(computeTurnTokenStats(turn({ turnTokenUsage: undefined }))).toBeNull();
  });

  it("never yields NaN or Infinity for zero, reversed or missing durations", () => {
    expect(
      computeTurnTokenStats(turn({ completedAt: "2026-11-30T10:00:00.000Z" }))?.tps,
    ).toBeNull();
    expect(
      computeTurnTokenStats(
        turn({
          startedAt: "2026-11-30T10:00:09.000Z",
          completedAt: "2026-11-30T10:00:00.000Z",
        }),
      )?.tps,
    ).toBeNull();
    expect(computeTurnTokenStats(turn({ startedAt: null, completedAt: null }))?.tps).toBeNull();
  });

  it("discards negative and non-numeric counters", () => {
    const stats = computeTurnTokenStats(
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: -1,
          outputTokens: "oops",
        } as unknown as Turn["turnTokenUsage"],
      }),
    );
    expect(stats?.inputTokens).toBeNull();
    expect(stats?.outputTokens).toBeNull();
    expect(stats?.tps).toBeNull();
  });

  it("surfaces subagent usage from otherUsage", () => {
    const stats = computeTurnTokenStats(
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: true,
          inputTokens: 10,
          outputTokens: 20,
          otherUsage: { inputTokens: 400, outputTokens: 80 },
        } as const,
      }),
    );
    expect(stats?.hasSubagents).toBe(true);
    expect(turnTokenStatsRows(stats!).find((row) => row.label === "Subagents")?.value).toBe(
      "400 / 80",
    );
  });

  it("accepts decoded DateTime.Utc timestamps (epochMilliseconds)", () => {
    const stats = computeTurnTokenStats(
      turn({
        startedAt: {
          _tag: "Utc",
          epochMilliseconds: Date.parse("2026-11-30T10:00:00.000Z"),
        } as unknown as Turn["startedAt"],
        completedAt: {
          _tag: "Utc",
          epochMilliseconds: Date.parse("2026-11-30T10:00:05.000Z"),
        } as unknown as Turn["completedAt"],
      }),
    );
    expect(stats?.durationMs).toBe(5000);
    expect(stats?.tps).toBe(50);
  });

  it("indexes by provider turn id and skips turns without a report", () => {
    const map = buildTurnTokenStatsById([
      turn({ id: ProviderTurnId.make("t1") }),
      turn({ id: ProviderTurnId.make("t2"), turnTokenUsage: undefined }),
    ]);
    expect(map.size).toBe(1);
    expect(map.get("t1")?.outputTokens).toBe(250);
    expect(map.has("t2")).toBe(false);
  });
});

describe("compact formatting", () => {
  it("abbreviates the large counts from the screenshot", () => {
    expect(compactTokens(12_466_599)).toBe("12.5M");
    expect(compactTokens(12_388_352)).toBe("12.4M");
    expect(compactTokens(28_769)).toBe("28.8k");
    expect(compactTokens(19_544)).toBe("19.5k");
    expect(compactTokens(999)).toBe("999");
    expect(compactTokens(null)).toBe("-");
  });

  it("formats long durations as minutes and hours", () => {
    expect(compactDuration(5_000)).toBe("5.0s");
    expect(compactDuration(678_500)).toBe("11m 19s");
    expect(compactDuration(3_723_000)).toBe("1h 2m");
    expect(compactDuration(null)).toBe("-");
  });

  it("keeps full precision in the tooltip rows", () => {
    const rows = turnTokenStatsRows(computeTurnTokenStats(turn())!);
    expect(rows.find((row) => row.label === "Input")?.value).toBe("1,000");
    expect(rows.find((row) => row.label === "Cached input")?.value).toBe("300");
    expect(rows.find((row) => row.label === "Throughput")?.value).toBe("50.0 tok/s");
  });

  it("renders the screenshot-sized turn as a short badge", () => {
    const stats = computeTurnTokenStats(
      turn({
        startedAt: "2026-11-30T10:00:00.000Z",
        completedAt: "2026-11-30T10:11:18.500Z",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 12_466_599,
          outputTokens: 28_769,
          cachedInputTokens: 12_388_352,
          reasoningTokens: 19_544,
        } as const,
      }),
    );
    expect(formatTurnTokenStats(stats!)).toBe("28.8k out");
  });
});

describe("stacked bar segments", () => {
  it("splits input into cached and uncached buckets without double counting", () => {
    const stats = computeTurnTokenStats(turn())!;
    const segments = turnTokenSegments(stats);
    const byLabel = new Map(segments.map((segment) => [segment.label, segment.value]));
    expect(byLabel.get("Cached input")).toBe(300);
    expect(byLabel.get("Input")).toBe(700);
    expect(byLabel.get("Reasoning")).toBe(50);
    expect(byLabel.get("Output")).toBe(200);
    expect(segments.reduce((sum, segment) => sum + segment.value, 0)).toBe(turnTokenTotal(stats));
    expect(turnTokenTotal(stats)).toBe(1250);
  });

  it("clamps cached and reasoning counts that exceed their parents", () => {
    const stats = computeTurnTokenStats(
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 100,
          outputTokens: 20,
          cachedInputTokens: 500,
          reasoningTokens: 90,
        } as const,
      }),
    )!;
    const segments = turnTokenSegments(stats);
    expect(segments.find((segment) => segment.label === "Cached input")?.value).toBe(100);
    expect(segments.find((segment) => segment.label === "Reasoning")?.value).toBe(20);
    expect(segments.reduce((sum, segment) => sum + segment.value, 0)).toBe(turnTokenTotal(stats));
  });

  it("includes subagent usage as its own bucket", () => {
    const stats = computeTurnTokenStats(
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: true,
          inputTokens: 10,
          outputTokens: 20,
          otherUsage: { inputTokens: 400, outputTokens: 80 },
        } as const,
      }),
    )!;
    expect(turnTokenSegments(stats).find((segment) => segment.label === "Subagents")?.value).toBe(
      480,
    );
    expect(turnTokenTotal(stats)).toBe(510);
  });
});

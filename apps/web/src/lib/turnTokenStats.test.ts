import { ProviderTurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildTurnTokenStatsById,
  computeTurnTokenStats,
  formatTurnTokenStats,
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
    expect(formatTurnTokenStats(stats!)).toContain("50.0 tok/s");
    expect(formatTurnTokenStats(stats!)).toContain("complete");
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
    expect(formatTurnTokenStats(stats!)).toContain("partial");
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
    expect(formatTurnTokenStats(stats!)).toBe("usage unavailable");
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
    expect(formatTurnTokenStats(stats!)).toContain("sub 400/80");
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

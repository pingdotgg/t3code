import { describe, expect, it } from "@effect/vitest";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

import { createOverrideRateTable } from "../usage/usagePricing.ts";
import {
  costAlertThreshold,
  estimateRunCost,
  routineHealth,
  startsFailureStreak,
} from "./routineMath.ts";

const usage = (fields: Partial<TurnTokenUsage> = {}): TurnTokenUsage =>
  ({
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    ...fields,
  }) as TurnTokenUsage;

describe("estimateRunCost", () => {
  it("prices every provider turn of the run at its model's rate, cache reads at theirs", () => {
    const table = createOverrideRateTable({
      "claude-sonnet-4-5": {
        inputCostPerMillionTokens: 3,
        outputCostPerMillionTokens: 15,
        cacheReadCostPerMillionTokens: 0.3,
      },
    });
    const cost = estimateRunCost(
      [
        { model: "claude-sonnet-4-5", usage: usage({ cachedInputTokens: 500_000 }) },
        {
          model: "claude-sonnet-4-5",
          usage: usage({ otherUsage: { inputTokens: 1_000_000, outputTokens: 0 } }),
        },
      ],
      table,
    );
    // 0.5M×3 + 0.5M×0.3 + 0.1M×15, then 1M×3 + 0.1M×15 + 1M×3 for the subagent.
    expect(cost.costUsd).toBeCloseTo(1.5 + 0.15 + 1.5 + 3 + 1.5 + 3, 6);
    expect(cost.priced).toBe(true);
  });

  it("still attributes a cost when no rate is known, and says it was not priced", () => {
    const cost = estimateRunCost([{ model: "mystery-model", usage: usage() }], new Map());
    expect(cost.costUsd).toBeGreaterThan(0);
    expect(cost.priced).toBe(false);
  });

  it("prices a known family the table lacks at that family's list price", () => {
    const cost = estimateRunCost(
      [{ model: "claude-sonnet-9", usage: usage({ outputTokens: 0 }) }],
      new Map(),
    );
    expect(cost.costUsd).toBeCloseTo(3, 9);
  });
});

describe("costAlertThreshold", () => {
  it("is twice the median of earlier runs, once there are enough to judge", () => {
    expect(costAlertThreshold([0.1, 0.3, 0.2])).toBeCloseTo(0.4, 9);
    expect(costAlertThreshold([0.1, 0.3])).toBeNull();
  });
});

describe("routine health", () => {
  it("reads recent runs newest first", () => {
    expect(routineHealth([])).toBe("ok");
    expect(routineHealth([{ status: "completed" }, { status: "failed" }])).toBe("degraded");
    expect(routineHealth([{ status: "failed" }, { status: "failed" }, { status: "failed" }])).toBe(
      "failing",
    );
    expect(routineHealth([{ status: "failed", failureKind: "auth" }])).toBe("auth_failed");
  });

  it("pauses on exactly the third failure in a row", () => {
    expect(startsFailureStreak([{ status: "failed" }, { status: "failed" }])).toBe(false);
    expect(
      startsFailureStreak([{ status: "failed" }, { status: "failed" }, { status: "failed" }]),
    ).toBe(true);
    expect(
      startsFailureStreak([
        { status: "failed" },
        { status: "failed" },
        { status: "stopped_cost_cap" },
      ]),
    ).toBe(true);
    expect(
      startsFailureStreak([{ status: "failed" }, { status: "completed" }, { status: "failed" }]),
    ).toBe(false);
  });
});

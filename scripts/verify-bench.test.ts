import { describe, expect, it } from "vite-plus/test";

import {
  formatBenchComparison,
  runBenchSuite,
  summarizeSamples,
  type BenchReport,
} from "./verify-bench.ts";

describe("summarizeSamples", () => {
  it("computes median, p95, mean, and budget status deterministically", () => {
    const metric = summarizeSamples([10, 2, 4, 8, 6], 100, 10);
    expect(metric).toEqual({
      iterations: 100,
      samples: 5,
      medianMs: 6,
      p95Ms: 10,
      meanMs: 6,
      opsPerSec: 16_667,
      budgetMs: 10,
      ok: true,
    });
  });

  it("marks metrics over budget as failing", () => {
    expect(summarizeSamples([12, 15, 18], 50, 10).ok).toBe(false);
  });
});

describe("formatBenchComparison", () => {
  it("prints before/after median ms deltas and percentages", () => {
    const base: BenchReport = {
      version: 1,
      gitSha: "aaaa111",
      nodeVersion: "v26.12.0",
      recordedAt: "2026-12-14T00:00:00.000Z",
      totalMs: 100,
      benchmarks: {
        "preview.addressBar": {
          iterations: 200,
          samples: 5,
          medianMs: 4,
          p95Ms: 5,
          meanMs: 4.1,
          opsPerSec: 50_000,
          budgetMs: 250,
          ok: true,
        },
      },
    };
    const next: BenchReport = {
      ...base,
      gitSha: "bbbb222",
      benchmarks: {
        "preview.addressBar": {
          ...base.benchmarks["preview.addressBar"]!,
          medianMs: 2,
        },
      },
    };

    const table = formatBenchComparison(base, next);
    expect(table).toContain("| preview.addressBar | 4.000 ms | 2.000 ms | -2.000 ms (-50.0%) |");
  });
});

describe("runBenchSuite", () => {
  it("executes custom benchmark cases and aggregates pass status", () => {
    let calls = 0;
    const result = runBenchSuite(
      [
        {
          name: "noop.case",
          iterations: 5,
          budgetMs: 5_000,
          run: () => {
            calls += 1;
          },
        },
      ],
      { samples: 3, warmup: 1 },
    );

    expect(result.ok).toBe(true);
    expect(calls).toBe(20);
    expect(result.benchmarks["noop.case"]?.samples).toBe(3);
  });
});

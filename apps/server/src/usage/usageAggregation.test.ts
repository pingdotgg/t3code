import { describe, expect, it } from "@effect/vitest";

import { ProjectId } from "@t3tools/contracts";

import {
  mergeUsageCopies,
  resolveModelAliases,
  UsageAggregator,
  usageTimestampFilter,
} from "./usageAggregation.ts";
import type { RateTable } from "./usagePricing.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

const rates: RateTable = new Map([
  [
    "claude-fable-5",
    {
      inputCostPerToken: 1e-5,
      outputCostPerToken: 5e-5,
      cacheReadCostPerToken: 1e-6,
      cacheCreationCostPerToken: 1.25e-5,
      cacheCreation1hCostPerToken: 2e-5,
      fast: {
        inputCostPerToken: 2e-5,
        outputCostPerToken: 1e-4,
        cacheReadCostPerToken: 2e-6,
        cacheCreationCostPerToken: 2.5e-5,
        cacheCreation1hCostPerToken: 4e-5,
      },
      ultrafast: null,
      contextTiers: [],
    },
  ],
]);

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...overrides,
  };
}

function aggregate(
  records: readonly UsageRecord[],
  timeZone = "UTC",
  resolution: "day" | "hour" = "day",
) {
  const hourlyBounds =
    resolution === "hour"
      ? {
          sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
          untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
        }
      : {};
  const aggregator = new UsageAggregator({
    timeZone,
    sinceDay: "2026-08-01",
    untilDay: "2026-08-31",
    resolution,
    ...hourlyBounds,
    rates,
  });
  for (const item of records) aggregator.add(item);
  return aggregator.finish();
}

describe("UsageAggregator", () => {
  it("splits a bucket's cost by category and speed", () => {
    const [bucket] = aggregate([record(), record({ speed: "fast" })]).buckets;

    expect(bucket).toMatchObject({
      costUsd: expect.closeTo(0.016875),
      categoryCostUsd: {
        input: expect.closeTo(0.003),
        cacheRead: expect.closeTo(0.003),
        cacheWrite: expect.closeTo(0.000375),
        output: expect.closeTo(0.0075),
      },
      fastCostUsd: expect.closeTo(0.01125),
      speedPremiumUsd: expect.closeTo(0.005625),
    });
    expect(bucket).not.toHaveProperty("ultrafastCostUsd");
  });

  it("merges partial copies of a key by channel maximum in the first copy's bucket", () => {
    const zeroTotals = {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    const partial = record({
      dedupeKey: "msg_1:",
      speed: "fast",
      reportedCostUsd: 1,
      totals: { ...record().totals, cachedInputTokens: 1200, outputTokens: 3, reasoningTokens: 5 },
    });
    const complete = record({
      dedupeKey: "msg_1:",
      model: "claude-fable-5[1m]",
      timestampMs: Date.parse("2026-08-08T12:00:00Z"),
      sessionId: "session-fork",
      reportedCostUsd: 2,
      totals: {
        uncachedInputTokens: 2,
        cachedInputTokens: 1000,
        cacheCreationTokens: 40,
        outputTokens: 264,
        reasoningTokens: 135,
      },
    });
    const zero = { ...partial, totals: zeroTotals, reportedCostUsd: null };
    const merged = {
      reportedCostUsd: 2,
      totals: { ...complete.totals, uncachedInputTokens: 100, cachedInputTokens: 1200 },
    };

    for (const copies of [
      [zero, partial, complete, complete],
      [complete, partial, zero, zero],
    ]) {
      const aggregator = new UsageAggregator({
        timeZone: "UTC",
        sinceDay: "2026-08-01",
        untilDay: "2026-08-31",
        rates,
      });
      copies.forEach((copy, index) => aggregator.add(copy, `${index}.jsonl`));
      const result = aggregator.finish();
      const expected = aggregate([{ ...copies[0]!, ...merged }]).buckets[0];

      expect(result.duplicatesDropped).toBe(3);
      expect(result.buckets).toEqual([{ ...expected, sourcePath: "0.jsonl" }]);
    }
  });

  it("keeps a live Grok turn over a saved pre-v17 maximum in either source order", () => {
    const turn = (timestampMs: number, outputTokens: number) =>
      record({
        provider: "grok",
        model: "grok-4.5",
        timestampMs,
        dedupeKey: `s:p:${timestampMs}:grok-4.5`,
        reportedCostUsd: outputTokens / 10,
        totals: { ...record().totals, uncachedInputTokens: 0, outputTokens },
      });
    const first = turn(Date.parse("2026-08-08T10:00:00Z"), 10);
    const resumed = turn(Date.parse("2026-08-08T11:00:00Z"), 20);
    const savedMaximum = { ...first, totals: resumed.totals, reportedCostUsd: 2 };

    const expected = aggregate([first, resumed]).buckets;

    for (const order of [
      [first, resumed, savedMaximum],
      [savedMaximum, first, resumed],
    ]) {
      const result = aggregate(order);
      expect(result.duplicatesDropped).toBe(1);
      expect(result.buckets).toEqual(expected);
    }
  });

  it("does not count a key whose first copy fell outside the window", () => {
    const result = aggregate([
      record({ dedupeKey: "msg_1:", timestampMs: Date.parse("2026-07-01T12:00:00Z") }),
      record({ dedupeKey: "msg_1:", totals: { ...record().totals, outputTokens: 500 } }),
    ]);

    expect(result.duplicatesDropped).toBe(1);
    expect(result.outOfWindow).toBe(1);
    expect(result.buckets).toHaveLength(0);
  });

  it("buckets by the day in the requested time zone", () => {
    const utc = aggregate([record()], "UTC");
    const losAngeles = aggregate([record()], "America/Los_Angeles");

    expect(utc.buckets[0]?.day).toBe("2026-08-07");
    expect(losAngeles.buckets[0]?.day).toBe("2026-08-06");
  });

  it("finds the day at a quarter-hour zone's midnight across interleaved buckets", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-01T18:14:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-01T18:15:00.000Z") }),
        record({ timestampMs: Date.parse("2026-08-01T18:15:00.000Z"), model: "claude-opus-5" }),
        record({ timestampMs: Date.parse("2026-08-01T18:16:00.000Z") }),
      ],
      "Asia/Kathmandu",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.model, bucket.records])).toEqual([
      ["2026-08-01", "claude-fable-5", 1],
      ["2026-08-02", "claude-fable-5", 2],
      ["2026-08-02", "claude-opus-5", 1],
    ]);
  });

  it("finds the day at a fixed offset's midnight between quarter hours", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-01T23:58:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-01T23:59:00.000Z") }),
      ],
      "+00:01",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.records])).toEqual([
      ["2026-08-01", 1],
      ["2026-08-02", 1],
    ]);
  });

  it("splits an hourly request into fixed buckets anchored to its exact start", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-07T02:40:13.944Z") }),
        record({ timestampMs: Date.parse("2026-08-07T03:40:13.944Z") }),
      ],
      "America/Los_Angeles",
      "hour",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.hourStart])).toEqual([
      ["2026-08-06", "2026-08-07T02:37:00.000Z"],
      ["2026-08-06", "2026-08-07T03:37:00.000Z"],
    ]);
  });

  it("uses an inclusive start and exclusive end for rolling windows", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-06T04:36:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-06T04:37:00.000Z") }),
        record({ timestampMs: Date.parse("2026-08-07T04:36:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-07T04:37:00.000Z") }),
      ],
      "UTC",
      "hour",
    );

    expect(result.outOfWindow).toBe(2);
    expect(result.buckets.map((bucket) => bucket.hourStart)).toEqual([
      "2026-08-06T04:37:00.000Z",
      "2026-08-07T03:37:00.000Z",
    ]);
  });

  it("counts tokens but not cost for a model with no rate", () => {
    const result = aggregate([record({ model: "kimi-k3" })]);

    expect(result.buckets[0]?.costUsd).toBe(0);
    expect(result.buckets[0]?.costSource).toBe("unpriced");
    expect(result.buckets[0]?.unpricedRecords).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);
  });

  it("prefers a reported cost over the rate table", () => {
    const result = aggregate([record({ reportedCostUsd: 1.25 })]);

    expect(result.buckets[0]?.costUsd).toBe(1.25);
    expect(result.buckets[0]?.costSource).toBe("providerReported");
  });

  it("folds a mapped model into its target and prices it there", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelAliases: resolveModelAliases({ "example-preview": "claude-fable-5" }),
      rateModel: () => "claude-fable",
    });
    aggregator.add(record());
    aggregator.add(record({ model: "example-preview", rateModel: "example-preview-high" }));
    const result = aggregator.finish();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.model).toBe("claude-fable-5");
    expect(result.buckets[0]?.records).toBe(2);
    expect(result.buckets[0]?.costUsd).toBeCloseTo(0.00925, 9);
    expect(result.buckets[0]?.unpricedRecords).toBe(0);
  });

  it("totals each project per source from only the records that count", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelFilter: { exclude: [{ model: "claude-opus-5" }] },
      attributeProject: (item, transcriptPath) =>
        (item.sessionId === "session-a" && transcriptPath === "/first.jsonl") ||
        (item.sessionId === "session-b" && transcriptPath === "/other.jsonl")
          ? ProjectId.make("p1")
          : null,
    });
    const partial = record({
      dedupeKey: "msg_1:",
      totals: { ...record().totals, outputTokens: 3 },
    });
    const complete = record({
      dedupeKey: "msg_1:",
      sessionId: "session-b",
      totals: { ...record().totals, outputTokens: 264 },
    });
    aggregator.add(partial, "/claude", "/first.jsonl");
    aggregator.add(complete, "/fork", "/other.jsonl");
    aggregator.add(
      record({ timestampMs: Date.parse("2026-07-01T00:00:00Z") }),
      "/claude",
      "/first.jsonl",
    );
    aggregator.add(record({ model: "claude-opus-5" }), "/claude", "/first.jsonl");
    aggregator.add(record({ sessionId: "session-b", model: "kimi-k3" }), "/claude");
    const later = record({ timestampMs: Date.parse("2026-08-09T00:00:00Z") });
    aggregator.add(later, "/claude", "/first.jsonl");
    const result = aggregator.finish();
    const merged = mergeUsageCopies(partial, complete);
    const projectCost = aggregate([merged, later]).buckets.reduce(
      (sum, bucket) => sum + bucket.costUsd,
      0,
    );

    expect(result.projectTotals).toEqual([
      {
        projectId: "p1",
        provider: "claude",
        sourcePath: "/claude",
        totals: {
          uncachedInputTokens: 200,
          cachedInputTokens: 2000,
          cacheCreationTokens: 20,
          outputTokens: 314,
          reasoningTokens: 0,
        },
        costUsd: expect.closeTo(projectCost, 9),
        records: 2,
        unpricedRecords: 0,
      },
      {
        provider: "claude",
        sourcePath: "/claude",
        totals: expect.objectContaining({ outputTokens: 50 }),
        costUsd: 0,
        records: 1,
        unpricedRecords: 1,
      },
    ]);
    const bucketCost = result.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0);
    expect(bucketCost).toBeCloseTo(projectCost, 9);
    expect(aggregate([record()]).projectTotals).toBeUndefined();

    for (const copyProject of ["p1", "p2", null]) {
      for (const copies of [
        [partial, complete, partial],
        [complete, partial, complete],
      ]) {
        const copied = new UsageAggregator({
          timeZone: "UTC",
          sinceDay: "2026-08-01",
          untilDay: "2026-08-31",
          rates,
          attributeProject: (item) =>
            item.sessionId === "session-a"
              ? ProjectId.make("p1")
              : copyProject === null
                ? null
                : ProjectId.make(copyProject),
        });
        for (const copy of copies) copied.add(copy, "/claude");
        const copiedResult = copied.finish();
        expect(copiedResult.projectTotals).toEqual([
          {
            ...(copyProject === "p1" ? { projectId: "p1" } : {}),
            provider: "claude",
            sourcePath: "/claude",
            totals: merged.totals,
            costUsd: expect.closeTo(copiedResult.buckets[0]!.costUsd, 9),
            records: 1,
            unpricedRecords: 0,
          },
        ]);
        expect(copiedResult.buckets[0]!.totals).toEqual(merged.totals);
        expect(copiedResult.duplicatesDropped).toBe(2);
      }
    }
  });
  it("preserves the bucket source when a model alias contains a NUL", () => {
    const model = "team\u0000variant";
    const sourcePath = "/fixtures/claude/projects";
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelAliases: resolveModelAliases({ demo: model }),
    });
    aggregator.add(record({ model: "demo", dedupeKey: "req_1:msg_1" }), sourcePath);

    expect(aggregator.finish().buckets).toMatchObject([{ model, sourcePath }]);
  });

  it("skips records with out-of-range or non-finite timestamps instead of failing", () => {
    const valid = record({ dedupeKey: "grok:ok" });
    const result = aggregate([
      valid,
      record({ dedupeKey: "grok:above-max", timestampMs: 8_640_000_000_000_001 }),
      record({ dedupeKey: "grok:below-min", timestampMs: -8_640_000_000_000_001 }),
      record({ dedupeKey: "grok:nan", timestampMs: Number.NaN }),
      record({ dedupeKey: "grok:inf", timestampMs: Number.POSITIVE_INFINITY }),
      record({ dedupeKey: "grok:at-max", timestampMs: 8_640_000_000_000_000 }),
    ]);

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.records).toBe(1);
    expect(result.outOfWindow).toBe(5);

    const inWindow = usageTimestampFilter({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
    });
    expect(inWindow(valid.timestampMs)).toBe(true);
    expect(inWindow(8_640_000_000_000_001)).toBe(false);
    expect(inWindow(Number.NaN)).toBe(false);
    expect(inWindow(8_640_000_000_000_000)).toBe(false);
  });
});

describe("resolveModelAliases", () => {
  it("follows chains to the final model and drops chains that enter a loop", () => {
    expect([
      ...resolveModelAliases({
        "preview[1m]": "preview",
        preview: "example-model",
        shared: "preview",
        intoLoop: "loop",
        loop: "back",
        back: "loop",
        laterIntoLoop: "back",
        deepIntoLoop: "intoLoop",
        self: "self",
        validAfterLoops: "shared",
      }),
    ]).toEqual([
      ["preview[1m]", "example-model"],
      ["preview", "example-model"],
      ["shared", "example-model"],
      ["validAfterLoops", "example-model"],
    ]);
  });
});

import { describe, expect, it } from "vite-plus/test";

import {
  buildChartModel,
  CHART_HEIGHT,
  CHART_MAX_POINTS,
  CHART_MAX_SERIES,
  CHART_WIDTH,
} from "./chartGeometry";

const inBox = (value: number, limit: number) => value >= 0 && value <= limit;

describe("buildChartModel", () => {
  it("lays out bars from the baseline", () => {
    const model = buildChartModel({
      kind: "bar",
      labels: ["a", "b", "c"],
      series: [{ name: "n", values: [1, 2, 4] }],
    });
    expect(model.count).toBe(3);
    expect(model.bars).toHaveLength(3);
    expect(model.bars.map((bar) => bar.height)).toEqual(
      model.bars.map((bar) => bar.height).sort((a, b) => a - b),
    );
    for (const bar of model.bars) {
      expect(bar.y + bar.height).toBeCloseTo(model.zeroY, 1);
    }
  });

  it("splits a line at a missing value", () => {
    const model = buildChartModel({
      kind: "line",
      labels: ["a", "b", "c", "d"],
      series: [{ name: "n", values: [1, 2, Number.NaN, 3] }],
    });
    expect(model.lines[0]?.runs).toHaveLength(2);
    expect(model.lines[0]?.dots).toHaveLength(3);
    expect(model.series[0]?.values).toEqual([1, 2, null, 3]);
  });

  it("draws nothing for no data without throwing", () => {
    for (const kind of ["bar", "line"] as const) {
      const model = buildChartModel({ kind, labels: [], series: [] });
      expect(model.count).toBe(0);
      expect(model.bars).toEqual([]);
      expect(model.lines).toEqual([]);
      expect(model.max).toBeGreaterThan(model.min);
    }
    const noValues = buildChartModel({
      kind: "bar",
      labels: ["a"],
      series: [{ name: "n", values: [] }],
    });
    expect(noValues.bars).toEqual([]);
  });

  it("treats NaN, Infinity and non-numbers as missing", () => {
    const model = buildChartModel({
      kind: "bar",
      labels: ["a", "b", "c", "d", "e"],
      series: [{ name: "n", values: [Number.NaN, Infinity, -Infinity, "7", 3] }],
    });
    expect(model.series[0]?.values).toEqual([null, null, null, null, 3]);
    expect(model.bars).toHaveLength(1);
  });

  it("clamps huge values so every coordinate stays in the box", () => {
    const model = buildChartModel({
      kind: "line",
      labels: ["a", "b"],
      series: [{ name: "n", values: [Number.MAX_VALUE, -Number.MAX_VALUE] }],
    });
    for (const dot of model.lines[0]?.dots ?? []) {
      expect(inBox(dot.x, CHART_WIDTH)).toBe(true);
      expect(inBox(dot.y, CHART_HEIGHT)).toBe(true);
    }
  });

  it("keeps all-negative and all-equal data drawable", () => {
    const negative = buildChartModel({
      kind: "bar",
      labels: ["a", "b"],
      series: [{ name: "n", values: [-5, -2] }],
    });
    expect(negative.max).toBe(0);
    expect(negative.bars.every((bar) => inBox(bar.y, CHART_HEIGHT))).toBe(true);
    const flat = buildChartModel({
      kind: "bar",
      labels: ["a", "b"],
      series: [{ name: "n", values: [0, 0] }],
    });
    expect(flat.bars.every((bar) => Number.isFinite(bar.y) && Number.isFinite(bar.height))).toBe(
      true,
    );
  });

  it("caps points and series, and says so", () => {
    const points = buildChartModel({
      kind: "line",
      labels: [],
      series: [{ name: "n", values: Array.from({ length: 5_000 }, (_, index) => index) }],
    });
    expect(points.count).toBe(CHART_MAX_POINTS);
    expect(points.labels).toHaveLength(CHART_MAX_POINTS);
    expect(points.lines[0]?.dots).toHaveLength(CHART_MAX_POINTS);
    expect(points.truncated).toBe(true);

    const many = buildChartModel({
      kind: "bar",
      labels: ["a"],
      series: Array.from({ length: 50 }, (_, index) => ({ name: `s${index}`, values: [1] })),
    });
    expect(many.series).toHaveLength(CHART_MAX_SERIES);
    expect(many.truncated).toBe(true);
  });

  it("names unlabeled points by position and shortens long labels", () => {
    const model = buildChartModel({
      kind: "bar",
      labels: ["a-very-long-label-indeed"],
      series: [{ name: "n", values: [1, 2] }],
    });
    expect(model.labels).toEqual(["a-very-long-label-indeed", "2"]);
    expect(model.xTicks[0]?.text).toBe("a-very-lo…");
  });

  it("thins x labels on long series", () => {
    const model = buildChartModel({
      kind: "line",
      labels: Array.from({ length: 100 }, (_, index) => `p${index}`),
      series: [{ name: "n", values: Array.from({ length: 100 }, () => 1) }],
    });
    expect(model.xTicks.length).toBeLessThanOrEqual(9);
  });
});

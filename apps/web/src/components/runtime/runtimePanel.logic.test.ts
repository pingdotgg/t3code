import type { RuntimePanelResult, RuntimePanelRow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterResultForThread,
  formatSummaryValue,
  hasThreadRows,
  rowTimeSource,
  summaryFill,
} from "./runtimePanel.logic";

const row = (overrides: Partial<RuntimePanelRow> = {}): RuntimePanelRow => ({
  id: "job-1",
  label: "Job",
  state: "ok",
  ...overrides,
});

const resultOf = (...rows: ReadonlyArray<RuntimePanelRow>): RuntimePanelResult => ({
  summary: [],
  sections: [{ id: "jobs", title: "Jobs", rows }],
});

describe("rowTimeSource", () => {
  it("uses the estimate for a queued row", () => {
    expect(rowTimeSource(row({ state: "queued", estimateSeconds: 30 }))).toEqual({
      kind: "estimate",
      seconds: 30,
    });
  });

  it("uses elapsed time since startedAt for a running row", () => {
    expect(rowTimeSource(row({ state: "running", startedAt: "2026-12-07T20:00:00.000Z" }))).toEqual(
      { kind: "elapsed", since: "2026-12-07T20:00:00.000Z" },
    );
  });

  it("uses endedAt for a finished row", () => {
    expect(
      rowTimeSource(
        row({
          state: "ok",
          startedAt: "2026-12-07T20:00:00.000Z",
          endedAt: "2026-12-07T20:01:00.000Z",
        }),
      ),
    ).toEqual({ kind: "ago", at: "2026-12-07T20:01:00.000Z" });
  });

  it("does not show elapsed time for a queued row without an estimate", () => {
    expect(
      rowTimeSource(row({ state: "queued", startedAt: "2026-12-07T20:00:00.000Z" })),
    ).toBeNull();
  });
});

describe("thread filtering", () => {
  it("offers the toggle only when some row has a threadId", () => {
    expect(hasThreadRows(resultOf(row(), row({ id: "b" })))).toBe(false);
    expect(hasThreadRows(resultOf(row(), row({ id: "b", threadId: "t1" })))).toBe(true);
  });

  it("keeps only the rows of the thread and drops rows without a threadId", () => {
    const filtered = filterResultForThread(
      resultOf(row({ id: "mine", threadId: "t1" }), row({ id: "other", threadId: "t2" }), row()),
      "t1",
    );
    expect(filtered.empty).toBe(false);
    expect(filtered.sections.map((section) => section.rows.map((entry) => entry.id))).toEqual([
      ["mine"],
    ]);
  });

  it("is empty when no row matches", () => {
    const filtered = filterResultForThread(resultOf(row({ threadId: "t2" }), row()), "t1");
    expect(filtered.empty).toBe(true);
    expect(filtered.sections).toEqual([]);
  });

  it("returns every row for All", () => {
    const result = resultOf(row({ threadId: "t2" }), row({ id: "b" }));
    expect(filterResultForThread(result, null)).toEqual({
      sections: result.sections,
      empty: false,
    });
  });
});

describe("summary meter", () => {
  const item = (value: number | string, max?: number, unit?: string) => ({
    label: "Pool",
    value,
    state: "ok" as const,
    ...(max === undefined ? {} : { max }),
    ...(unit === undefined ? {} : { unit }),
  });

  it("clamps the fill to 0..100", () => {
    expect(summaryFill(item(8, 16))).toBe(50);
    expect(summaryFill(item(32, 16))).toBe(100);
    expect(summaryFill(item(-4, 16))).toBe(0);
  });

  it("has no fill without max or for a string value", () => {
    expect(summaryFill(item(8))).toBeNull();
    expect(summaryFill(item("21.5 GB", 16))).toBeNull();
  });

  it("formats the value with and without max", () => {
    expect(formatSummaryValue(item(5.23, 16, "GB"))).toBe("5.2 / 16 GB");
    expect(formatSummaryValue(item(5.23, undefined, "GB"))).toBe("5.2 GB");
    expect(formatSummaryValue(item("21.5 GB"))).toBe("21.5 GB");
  });
});

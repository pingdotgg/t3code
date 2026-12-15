import { describe, expect, it } from "vite-plus/test";

import synthetic from "../fixtures/factory-status.synthetic.json";
import type { FactoryStatus } from "../types";
import {
  boundTitle,
  deriveAlmanacConditions,
  deriveWorkingNow,
  NEEDS_YOU_TITLE_LIMIT,
} from "./conditions";

const status = synthetic as unknown as FactoryStatus;
const completeStatus = {
  ...status,
  omitted: { ...status.omitted, workers: 0 },
};

describe("Almanac hero", () => {
  it("checklist 8: derives working and attention counts only from complete arrays", () => {
    expect(deriveWorkingNow(completeStatus)).toBe(
      completeStatus.workers.filter((worker) => worker.stage === "building").length,
    );
    expect(deriveAlmanacConditions(completeStatus)).toEqual([
      { kind: "crews-live", count: 1 },
      { kind: "crews-capped", count: 1 },
      { kind: "jobs-building", count: 3 },
    ]);
  });

  it("checklist 8: working now is unknown, never 0, when workers were omitted", () => {
    const omitted = { ...status, omitted: { ...status.omitted, workers: 1 } };
    expect(deriveWorkingNow(omitted)).toBeNull();
    expect(deriveAlmanacConditions(omitted).at(-1)).toEqual({ kind: "jobs-unknown" });
  });

  it("checklist 8: working now is unknown when the jobs source is unhealthy", () => {
    const sources = {
      ...completeStatus.sources,
      workers: { ...completeStatus.sources.workers, ok: false },
    };
    expect(deriveWorkingNow({ ...completeStatus, sources })).toBeNull();
  });

  it("checklist 28: bounds a long first Needs you title in the data", () => {
    expect(boundTitle("x".repeat(500)).length).toBe(NEEDS_YOU_TITLE_LIMIT);
    expect(boundTitle("short")).toBe("short");
  });
});

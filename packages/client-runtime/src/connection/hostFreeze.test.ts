import { describe, expect, it } from "@effect/vitest";

import { hostFreezeNotice } from "./hostFreeze.ts";

const stall = (loadAverage: number, cpuCount: number) => ({
  detectedAt: "2026-11-29T00:00:00.000Z",
  durationMs: 5000,
  loadAverage,
  cpuCount,
});

describe("hostFreezeNotice", () => {
  it("says core, not cores, for a single-core host", () => {
    expect(hostFreezeNotice("vps", stall(2.1, 1))).toEqual({
      title: "vps froze for 5s",
      description: "Its CPU is overloaded (load 2 on 1 core).",
    });
  });

  it("says cores for a multi-core host", () => {
    expect(hostFreezeNotice("box", stall(9.4, 4))?.description).toBe(
      "Its CPU is overloaded (load 9 on 4 cores).",
    );
  });
});

import { describe, expect, it } from "vite-plus/test";
import { compareMetrics, heapRetainers, retainerGrowth, ServerMetrics } from "./report.ts";

type Quiet = {
  cpuPct: number;
  wakeupsPerSec: number | null;
  rssPeakMB: number;
  loopDelayP99Ms?: number;
  loopDelayMaxMs?: number;
  gcPauseMs?: number;
};
const loopAtRest = {
  loopDelayP50Ms: 0.1,
  loopDelayP99Ms: 1.5,
  loopDelayMaxMs: 8,
  gcCount: 12,
  gcPauseMs: 6,
};
const meta = { commit: "abc", platform: "linux-x64", noAgentScope: true };
const quietRuns = (...runs: Quiet[]) =>
  ({
    meta,
    runs: runs.map((quiet) => ({
      quiet: { ...loopAtRest, ...quiet, rssMB: 500, heapAfterGcMB: 200 },
    })),
  }) satisfies ServerMetrics;
const base: Quiet = { cpuPct: 0.3, wakeupsPerSec: 7, rssPeakMB: 500 };
const cpuRuns = (...values: number[]) =>
  quietRuns(...values.map((cpuPct) => ({ ...base, cpuPct })));

// Fixed floors, so these cases test how compare gates rather than the calibrated table.
const gatedRules = [
  { pattern: /cpuPct$/, floor: 1, gate: true },
  { pattern: /wakeupsPerSec$/, floor: 20, gate: true },
  { pattern: /MB$/, floor: 15, gate: true },
  { pattern: /loopDelayP99Ms$/, floor: 5, gate: true },
  { pattern: /loopDelayMaxMs$/, floor: 20, gate: true },
  { pattern: /gcPauseMs$/, floor: 10, gate: true },
  { pattern: /./, floor: 300, gate: true },
];

describe("compareMetrics", () => {
  it.each([
    ["a CPU jump past both the percentage and the floor", { cpuPct: 18.6 }, ["quiet.cpuPct"], []],
    ["a large relative change under the 1 point CPU floor", { cpuPct: 0.9 }, [], []],
    [
      "an improvement past the floors",
      { cpuPct: 0.1, wakeupsPerSec: 7, rssPeakMB: 400 },
      [],
      ["quiet.rssPeakMB"],
    ],
  ])("one run each: %s", (_name, change, regressed, improved) => {
    const result = compareMetrics(
      quietRuns(base),
      quietRuns({ ...base, ...change }),
      10,
      gatedRules,
    );
    expect(result.regressed).toEqual(regressed);
    expect(result.improved).toEqual(improved);
  });

  it("flags repeated runs only when the whole interval clears the limit", () => {
    const steady = cpuRuns(26.1, 27.4, 25.8);
    const fixed = cpuRuns(2.2, 2.5, 2.1);
    expect(compareMetrics(steady, fixed, 10, gatedRules).improved).toContain("quiet.cpuPct");
    expect(compareMetrics(fixed, steady, 10, gatedRules).regressed).toContain("quiet.cpuPct");
    // The medians differ by 2.8 points, past the floor, but a resampled median can match.
    expect(compareMetrics(fixed, cpuRuns(2.2, 5, 9), 10, gatedRules).regressed).toEqual([]);
  });
});

describe("compareMetrics on working throughput", () => {
  const working = (turnsPerMin: number) =>
    ({
      meta,
      runs: [
        {
          working: {
            active: {
              "20": {
                ...loopAtRest,
                cpuPct: 90,
                wakeupsPerSec: 1_600,
                rssPeakMB: 700,
                rssMB: 560,
                heapAfterGcMB: 218,
                turnsPerMin,
                toRequestMs: { median: 4_000, p90: 9_000 },
                turnEndMs: { median: 16_000, p90: 25_000 },
                turnMs: { median: 24_000, p90: 36_000 },
              },
            },
            heapMBPerThread: 0.2,
            rssMBPerThread: 0.8,
            cpuPctPerThread: 0,
            loopDelayP99MsPerThread: 0,
          },
        },
      ],
    }) satisfies ServerMetrics;
  const rules = [{ pattern: /turnsPerMin$/, floor: 2, gate: true }];
  it.each([["fewer turns a minute", 20, ["working.active.20.turnsPerMin"], []]])(
    "%s",
    (_name, turnsPerMin, regressed, improved) => {
      const result = compareMetrics(working(33), working(turnsPerMin), 5, rules);
      expect(result.regressed).toEqual(regressed);
      expect(result.improved).toEqual(improved);
    },
  );
});

describe("heapRetainers", () => {
  it("sums what each object alone keeps alive and names only code on the way to it", () => {
    // root → Holder.cache → Map → [0] array → [0] string; Holder also points at the string weakly.
    const node = (type: number, name: number, id: number, size: number, edges: number) => [
      type,
      name,
      id,
      size,
      edges,
    ];
    const retainers = heapRetainers(
      {
        snapshot: {
          meta: {
            node_fields: ["type", "name", "id", "self_size", "edge_count"],
            node_types: [["synthetic", "object", "array", "string"]],
            edge_fields: ["type", "name_or_index", "to_node"],
            edge_types: [["property", "element", "weak", "hidden"]],
          },
        },
        nodes: [
          ...node(0, 4, 1, 0, 1),
          ...node(1, 1, 3, 100, 2),
          ...node(1, 2, 5, 50, 1),
          ...node(2, 0, 7, 1_000, 1),
          ...node(3, 5, 9, 500, 0),
        ],
        edges: [0, 6, 5, 0, 3, 10, 2, 0, 20, 3, 0, 15, 1, 0, 20],
        strings: ["", "Holder", "Map", "cache", "(GC roots)", "a secret", "holder"],
      },
      0,
      0,
    );
    expect(retainers.get(5)).toEqual({
      retained: 1_550,
      dominator: 3,
      path: "holder → Holder.cache → Map",
    });
    expect(retainers.get(3)?.retained).toBe(1_650);
    expect(retainers.get(9)?.path).toBe("holder → Holder.cache → Map.[0] → (array).[0] → (string)");
  });
});

describe("retainerGrowth", () => {
  const at = (sizes: Record<number, number>) =>
    new Map(
      Object.entries(sizes).map(([id, retained]) => [
        Number(id),
        { retained, dominator: Number(id) === 3 ? undefined : 3, path: `node ${id}` },
      ]),
    );
  it("reports the deepest object holding the growth, and only growth at every snapshot", () => {
    const growth = retainerGrowth([
      at({ 3: 1_000_000, 5: 900_000, 7: 2_000_000 }),
      at({ 3: 3_000_000, 5: 2_900_000, 7: 4_000_000 }),
      at({ 3: 5_000_000, 5: 4_900_000, 7: 3_500_000 }),
    ]);
    expect(growth).toEqual([{ path: "node 5", MB: 4, retainedMB: 4.9 }]);
  });
});

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { loadWarnings } from "../core/report.ts";
import {
  compareMetrics,
  heapRetainers,
  noiseReport,
  noisePairProblem,
  retainerGrowth,
  ServerMetrics,
} from "./report.ts";

const decodeMetrics = Schema.decodeSync(ServerMetrics);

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

  it("compares the unequal run counts an ab that stopped early leaves", () => {
    const steady = cpuRuns(26.1, 27.4, 25.8);
    const partial = compareMetrics(steady, cpuRuns(2.2, 2.5), 10, gatedRules);
    expect(partial.improved).toContain("quiet.cpuPct");
    expect(partial.table).toContain("(3 runs), after `abc` (2 runs)");
    const single = compareMetrics(steady, cpuRuns(2.2), 10, gatedRules);
    expect(single.improved).toContain("quiet.cpuPct");
    expect(single.table).toContain("| quiet.cpuPct | 26.1 | 2.2 | -92% |  | better |");
    expect(compareMetrics(steady, cpuRuns(), 10, gatedRules).compared).toBe(0);
  });

  it("reads a file written before loop delay and GC were recorded", () => {
    const older = decodeMetrics({
      meta,
      runs: [
        {
          quiet: { cpuPct: 0.3, wakeupsPerSec: 7, rssPeakMB: 500, rssMB: 500, heapAfterGcMB: 200 },
        },
      ],
    });
    const result = compareMetrics(older, quietRuns(base));
    expect(result.compared).toBe(5);
    expect(result.table).toContain("| quiet.loopDelayP99Ms | – | 1.5 | n/a | | |");
  });

  it("does not compare wakeups counted with and without the delay sampler", () => {
    const sampled = quietRuns({ ...base, wakeupsPerSec: 160 });
    const withSamples: ServerMetrics = {
      meta,
      runs: sampled.runs.map((run) => ({ quiet: { ...run.quiet, loopSamples: 2_900 } })),
    };
    const result = compareMetrics(quietRuns(base), withSamples);
    expect(result.regressed).toEqual([]);
    expect(result.table).toContain("| quiet.wakeupsPerSec | 7 | 160 | not comparable | | |");
    // The per-thread fit comes from the quiet windows, so it follows their method.
    const scaling = (wakeupsPerThread: number) => ({
      heapMBPerThread: 1,
      rssMBPerThread: 2,
      cpuPctPerThread: 0.1,
      wakeupsPerThread,
      points: [],
    });
    const fitted = (metrics: ServerMetrics, wakeupsPerThread: number): ServerMetrics => ({
      meta,
      runs: metrics.runs.map((run) => ({ ...run, scaling: scaling(wakeupsPerThread) })),
    });
    const fit = compareMetrics(fitted(quietRuns(base), 0.5), fitted(withSamples, 6));
    expect(fit.regressed).toEqual([]);
    expect(fit.table).toContain("| scaling.wakeupsPerThread | 0.5 | 6 | not comparable | | |");
    expect(compareMetrics(withSamples, withSamples).compared).toBe(10);
  });

  it("counts how many metrics both sides share", () => {
    const startupOnly: ServerMetrics = { meta, runs: [{ startup: { readyMs: 9_000 } }] };
    expect(compareMetrics(startupOnly, quietRuns(base)).compared).toBe(0);
    expect(compareMetrics(quietRuns(base), quietRuns(base)).compared).toBe(10);
  });
});

describe("compareMetrics with noise rules", () => {
  const rules = [
    { pattern: /cpuPct$/, floor: 1, gate: true },
    { pattern: /loopDelayMaxMs$/, floor: 20, gate: false },
    { pattern: /./, floor: 1_000, gate: true },
  ];
  it.each([
    ["a gated metric past its floor", { cpuPct: 5 }, ["quiet.cpuPct"], []],
    ["an ungated metric far past its floor", { loopDelayMaxMs: 300 }, [], ["quiet.loopDelayMaxMs"]],
    ["an ungated metric under its floor", { loopDelayMaxMs: 20 }, [], []],
  ])("%s", (_name, change, regressed, informational) => {
    const result = compareMetrics(quietRuns(base), quietRuns({ ...base, ...change }), 10, rules);
    expect(result.regressed).toEqual(regressed);
    expect(result.informational).toEqual(informational);
  });

  it("marks an ungated metric in the table either way", () => {
    const result = compareMetrics(quietRuns(base), quietRuns(base), 10, rules);
    expect(result.table).toContain("| quiet.loopDelayMaxMs | 8 | 8 | 0% |  | noisy |");
  });
});

describe("compareMetrics on each platform's noise floors", () => {
  // The default floor for working.rssMBPerThread is 0.2 MB; Windows A/A runs needed 0.6.
  const onPlatform = (platform: string, rssMBPerThread: number) => {
    const working = {
      active: {},
      heapMBPerThread: 0.2,
      rssMBPerThread,
      cpuPctPerThread: 0,
      loopDelayP99MsPerThread: 0,
    };
    return {
      meta: { ...meta, platform },
      runs: [{ working }, { working }],
    } satisfies ServerMetrics;
  };
  const regressed = (before: ServerMetrics, after: ServerMetrics) =>
    compareMetrics(before, after, 10).regressed;

  it("gates Linux files on the default floor", () => {
    expect(regressed(onPlatform("linux-x64", 1), onPlatform("linux-x64", 1.4))).toEqual([
      "working.rssMBPerThread",
    ]);
  });

  it("gates Windows files on the Windows floor", () => {
    expect(regressed(onPlatform("win32-x64", 1), onPlatform("win32-x64", 1.4))).toEqual([]);
    expect(regressed(onPlatform("win32-x64", 1), onPlatform("win32-x64", 1.8))).toEqual([
      "working.rssMBPerThread",
    ]);
  });

  it("falls back to the default floor with a warning when the platforms differ", () => {
    const result = compareMetrics(onPlatform("linux-x64", 1), onPlatform("win32-x64", 1.4));
    expect(result.regressed).toEqual(["working.rssMBPerThread"]);
    expect(result.warnings).toEqual([
      "the files come from linux-x64 and win32-x64, so the default noise floors apply",
    ]);
  });

  it("marks the noise report against the platform's floor", () => {
    const pair = (platform: string) => [onPlatform(platform, 1), onPlatform(platform, 1)] as const;
    const floor = (platform: string) =>
      noiseReport([pair(platform)]).rows.find(({ metric }) => metric === "working.rssMBPerThread")
        ?.floor;
    expect(floor("linux-x64")).toBe(0.2);
    expect(floor("win32-x64")).toBe(0.6);
  });
});

describe("noisePairProblem", () => {
  const at = (commit: string | null): ServerMetrics => ({ meta: { ...meta, commit }, runs: [] });
  it.each([
    ["one commit against itself", at("abc"), at("abc"), undefined],
    [
      "an A/B directory",
      at("abc"),
      at("def"),
      "ab-out: a.json is abc and b.json def; noise floors need one commit against itself",
    ],
    [
      "a file with no commit",
      at(null),
      at(null),
      "ab-out: a.json or b.json records no commit, so it cannot be shown to be an A/A run",
    ],
  ])("%s", (_name, a, b, problem) => {
    expect(noisePairProblem("ab-out", a, b)).toBe(problem);
  });
});

describe("loadWarnings", () => {
  const loaded = (cpus: number | null, ...machines: Array<[number | null, number | null]>) =>
    ({
      meta: { ...meta, cpus },
      runs: machines.map(([load1, otherCpuCores]) => ({
        machine: { load1, otherCpuCores, minutes: 10 },
      })),
    }) satisfies ServerMetrics;
  it.each([
    ["a quiet machine", loaded(16, [4, 1], [5, 2]), 0],
    ["load past 0.75 per CPU with other processes unknown", loaded(16, [4, null], [12.5, null]), 1],
    ["high load from the run's own agents", loaded(16, [21, 1]), 0],
    ["other processes on a quarter of the cores", loaded(16, [4, 4.1]), 1],
    ["no CPU count", loaded(null, [40, 40]), 0],
    ["no machine state, as in older files", { meta: { ...meta, cpus: 16 }, runs: [{}] }, 0],
  ])("%s", (_name, metrics, count) => {
    expect(loadWarnings("before", metrics)).toHaveLength(count);
  });

  it("names the worst run", () => {
    expect(loadWarnings("after", loaded(16, [13, 4.5], [14.2, 5]))[0]).toContain(
      "after ran under heavy load in 2 of 2 runs (load up to 14.2 on 16 CPUs, other node/T2/agent processes up to 5 cores)",
    );
  });

  it("is reported by compareMetrics", () => {
    expect(compareMetrics(quietRuns(base), loaded(16, [20, null])).warnings).toHaveLength(1);
  });
});

describe("noiseReport", () => {
  it.each([
    // Resampled medians differ by -0.3 to 1.1: half-width 0.7, so the floor is 0.35.
    ["the A/A interval", cpuRuns(2, 2.2, 2.4), cpuRuns(2.1, 3.1, 2.3), 0.7, 0.1, 0.35],
    // Constant sides: no interval, and medians 2 and 3.25 differ by 1.25.
    ["the A/A median difference", cpuRuns(2, 2), cpuRuns(3.25, 3.25), 0, 1.25, 1.3],
  ])("estimates a floor from %s, rounded up", (_name, a, b, halfWidth, aaDifference, floor) => {
    const [row] = noiseReport([[a, b]]).rows.filter(({ metric }) => metric === "quiet.cpuPct");
    expect(row).toMatchObject({ halfWidth, aaDifference, suggestedFloor: floor });
  });

  it("leaves out wakeups counted with the delay sampler on one side only", () => {
    const sampled: ServerMetrics = {
      meta,
      runs: quietRuns({ ...base, wakeupsPerSec: 160 }).runs.map((run) => ({
        quiet: { ...run.quiet, loopSamples: 2_900 },
      })),
    };
    const metrics = noiseReport([[quietRuns(base), sampled]]).rows.map(({ metric }) => metric);
    expect(metrics).not.toContain("quiet.wakeupsPerSec");
    expect(metrics).toContain("quiet.cpuPct");
  });

  it("takes the widest pair, and calls a metric noisy when its interval passes half its median", () => {
    const quiet = [cpuRuns(2, 2.1), cpuRuns(2, 2.1)] as const;
    const wild = [cpuRuns(1, 4), cpuRuns(2, 2)] as const;
    const [row] = noiseReport([quiet, wild]).rows.filter(({ metric }) => metric === "quiet.cpuPct");
    expect(row?.halfWidth).toBe(1.5);
    expect(row?.suggestedGate).toBe(false);
  });

  it("leaves out fields that describe a run", () => {
    const withMachine = (metrics: ServerMetrics): ServerMetrics => ({
      ...metrics,
      runs: metrics.runs.map((run) => ({
        ...run,
        machine: { load1: 3, otherCpuCores: 1, minutes: 9 },
      })),
    });
    const rows = noiseReport([[withMachine(cpuRuns(1)), withMachine(cpuRuns(1))]]).rows;
    expect(rows.some(({ metric }) => metric.startsWith("machine."))).toBe(false);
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

import { expect, it } from "@effect/vitest";

import {
  flatten,
  PROBE_KEYS,
  reopenOf,
  soakCaseDeltas,
  soakGrowth,
  stepOf,
  summaryTable,
  WORKLOAD_KEYS,
  workloadDifferences,
  type MobileMetrics,
  type PerfWindow,
  type Timeline,
} from "./report.ts";

const frames = (from: number, count: number, gap = 1000 / 60) =>
  Array.from({ length: count }, (_, index) => from + index * gap);

const window = (overrides: Partial<PerfWindow>): PerfWindow => ({
  startedAt: 0,
  inputs: [],
  commits: [],
  content: [],
  keys: [],
  js: [],
  ui: [],
  renders: null,
  heapBytes: null,
  ...overrides,
});

it("times a tap from its touch end, and counts only what happened after it", () => {
  const step = stepOf(
    window({
      inputs: [
        { kind: "touch-start", at: 100 },
        { kind: "touch-end", at: 180 },
      ],
      // The first commit is the harness's own perfStart call, before the tap.
      commits: [
        { at: 50, ms: 9 },
        { at: 260, ms: 30 },
        { at: 420, ms: 12 },
      ],
      content: [
        { thread: "env:other", at: 200, frameAt: 210 },
        { thread: "env:target", at: 400, frameAt: 415 },
      ],
      js: frames(0, 60),
    }),
    { case: "switch-long", step: "open", visit: "first", round: 1 },
    "target",
  );
  expect(step).toMatchObject({ contentMs: 235, settledMs: 240, commits: 2, commitMs: 42 });
});

it("measures typing from the first key, and reports no content without a target", () => {
  const step = stepOf(
    window({
      inputs: [
        { kind: "key", at: 1000 },
        { kind: "key", at: 1100 },
      ],
      commits: [{ at: 1010, ms: 4 }],
      keys: [20, 12, 16],
    }),
    { case: "type", step: "keys", visit: "step", round: 1 },
    null,
  );
  expect(step).toMatchObject({ contentMs: null, settledMs: 10, keyP50Ms: 16, keyP90Ms: 20 });
});

it("takes each run's median as one sample, so steps of one launch never pass for runs", () => {
  const step = (contentMs: number) =>
    stepOf(
      window({
        inputs: [{ kind: "touch-end", at: 0 }],
        content: [{ thread: "t", at: contentMs, frameAt: contentMs }],
      }),
      { case: "switch-short", step: "open", visit: "revisit", round: 1 },
      "t",
    );
  const metrics: MobileMetrics = {
    meta: {},
    runs: [
      { steps: [step(100), step(300), step(200)], memory: [] },
      { steps: [step(400)], memory: [{ label: "launch", heapMB: 80, processMB: null }] },
    ],
  };
  const flat = flatten(metrics);
  expect(flat.get("switch-short.open.revisit.contentMs")).toEqual([200, 400]);
  expect(flat.get("memory.launch.heapMB")).toEqual([80]);
  expect(flat.has("memory.launch.processMB")).toBe(false);
});

it("times a native menu item from its JS handler, since the tap never reaches JS as a touch", () => {
  const step = stepOf(
    window({
      inputs: [{ kind: "menu-action", at: 500 }],
      commits: [
        { at: 520, ms: 10 },
        { at: 700, ms: 40 },
      ],
    }),
    { case: "diff", step: "review", visit: "step", round: 1 },
    null,
  );
  expect(step).toMatchObject({ settledMs: 200, commits: 2 });
});

it("fits soak growth past warm-up per iteration, and names the case that grew the heap", () => {
  const samples = [
    { iteration: 0, case: "start", heapMB: 90, processMB: null },
    // Warm-up: the first iteration loads code and caches.
    { iteration: 1, case: "a", heapMB: 140, processMB: null },
    { iteration: 1, case: "b", heapMB: 150, processMB: null },
    { iteration: 2, case: "a", heapMB: 150, processMB: null },
    { iteration: 2, case: "b", heapMB: 152, processMB: null },
    { iteration: 3, case: "a", heapMB: 152, processMB: null },
    { iteration: 3, case: "b", heapMB: 154, processMB: null },
  ];
  expect(soakGrowth(samples)).toMatchObject({ heapMB: 2 });
  expect(soakCaseDeltas(samples).find((entry) => entry.case === "b")?.medianMB).toBe(2);
});

it("measures cold reopen from min(jsStart, bundleStart) with pre-JS native time and home row paint", () => {
  const timeline: Timeline = {
    nativeStart: 100,
    bundleStart: 350,
    marks: [
      { at: 360, mark: "js-start" },
      { at: 500, mark: "home-rows-committed" },
      { at: 540, mark: "home-rows-loaded" },
      { at: 560, mark: "splash-hidden" },
      { at: 610, mark: "content:env1:t:sub" },
      { at: 720, mark: "connection:env1:connected" },
      { at: 850, mark: "shell:env1:live" },
      { at: 910, mark: "thread:t:sub:synchronizing:2" },
      { at: 990, mark: "thread:t:sub:live:4" },
    ],
  };
  const measured = reopenOf(
    timeline,
    { case: "reopen-cold", round: 1 },
    { thread: "t:sub", messages: 4 },
  );
  expect(measured).toEqual({
    case: "reopen-cold",
    round: 1,
    nativePreJsMs: 250,
    splashMs: 210,
    homeRowsCommittedMs: 150,
    homeRowsMs: 190,
    contentMs: 260,
    connectedMs: 370,
    shellMs: 500,
    freshMs: 640,
  });

  // Keeps homeRowsMs null until home-rows-loaded arrives instead of aliasing home-rows-committed.
  const atCommitOnly = reopenOf(
    {
      marks: [
        { at: 0, mark: "js-start" },
        { at: 215, mark: "connection:env1:connected" },
        { at: 218, mark: "shell:env1:live" },
        { at: 358, mark: "home-rows-committed" },
      ],
    },
    { case: "reopen-cold", round: 1 },
    { thread: "t1" },
  );
  expect(atCommitOnly).toMatchObject({
    nativePreJsMs: null,
    splashMs: null,
    homeRowsCommittedMs: 358,
    homeRowsMs: null,
    shellMs: 218,
  });

  const afterLoaded = reopenOf(
    {
      marks: [
        { at: 0, mark: "js-start" },
        { at: 215, mark: "connection:env1:connected" },
        { at: 218, mark: "shell:env1:live" },
        { at: 358, mark: "home-rows-committed" },
        { at: 475, mark: "home-rows-loaded" },
        { at: 476, mark: "splash-hidden" },
      ],
    },
    { case: "reopen-cold", round: 1 },
    { thread: "t1" },
  );
  expect(afterLoaded).toMatchObject({
    shellMs: 218,
    homeRowsCommittedMs: 358,
    homeRowsMs: 475,
    splashMs: 476,
  });
});

it("measures warm reopen from app:active after background and flattens/summarizes reopen metrics", () => {
  const timeline: Timeline = {
    nativeStart: 0,
    bundleStart: 100,
    marks: [
      { at: 110, mark: "js-start" },
      // Round 1 marks should be ignored when afterAt points to Round 2's background.
      { at: 1_000, mark: "app:background" },
      { at: 2_000, mark: "app:active" },
      { at: 2_100, mark: "connection:env1:connected" },
      { at: 2_200, mark: "shell:env1:live" },
      // Round 2: background -> disconnect -> active -> reconnect -> live -> thread fresh
      { at: 5_000, mark: "app:background" },
      { at: 5_200, mark: "connection:env1:backoff" },
      { at: 5_200, mark: "shell:env1:cached" },
      { at: 8_000, mark: "app:active" },
      { at: 8_180, mark: "connection:env1:connected" },
      { at: 8_340, mark: "shell:env1:live" },
      { at: 8_490, mark: "thread:t1:live:6" },
    ],
  };
  const homeWarm = reopenOf(
    timeline,
    { case: "reopen-warm", round: 2 },
    { origin: "app:active", afterAt: 5_000 },
  );
  expect(homeWarm).toEqual({
    case: "reopen-warm",
    round: 2,
    nativePreJsMs: null,
    splashMs: null,
    homeRowsCommittedMs: null,
    homeRowsMs: null,
    contentMs: null,
    connectedMs: 180,
    shellMs: 340,
    freshMs: null,
  });

  const threadWarm = reopenOf(
    timeline,
    { case: "reopen-warm-thread", round: 2 },
    { origin: "app:active", afterAt: 5_000, thread: "t1", messages: 6 },
  );
  expect(threadWarm).toMatchObject({
    connectedMs: 180,
    shellMs: 340,
    freshMs: 490,
  });

  const metrics: MobileMetrics = {
    meta: { commit: "abc1234", device: "iPhone 18 Pro", build: "release" },
    runs: [{ steps: [], memory: [], reopens: [homeWarm, threadWarm] }],
  };
  const flat = flatten(metrics);
  expect(flat.get("reopen-warm.connectedMs")).toEqual([180]);
  expect(flat.get("reopen-warm.shellMs")).toEqual([340]);
  expect(flat.has("reopen-warm.splashMs")).toBe(false);
  expect(flat.get("reopen-warm-thread.freshMs")).toEqual([490]);

  const table = summaryTable(metrics);
  expect(table).toContain("| reopen | n | pre-JS p50 | splash p50 | home rows p50 |");
  expect(table).toContain("| reopen-warm | 1 | – | – | – | – | 180 | 340 | – | – |");
  expect(table).toContain("| reopen-warm-thread | 1 | – | – | – | – | 180 | 340 | 490 | 490 |");
});

it("tracks minify, reopenThread, and seedFingerprint in WORKLOAD_KEYS and profile in PROBE_KEYS", () => {
  expect(WORKLOAD_KEYS).toContain("minify");
  expect(WORKLOAD_KEYS).toContain("reopenThread");
  expect(WORKLOAD_KEYS).toContain("seedFingerprint");
  expect(PROBE_KEYS).toContain("profile");

  const base: MobileMetrics = {
    meta: {
      cases: "reopen-cold",
      rounds: 3,
      longTurns: 40,
      device: "iPhone 18 Pro",
      build: "release",
      minify: true,
      platform: "ios-simulator",
      seeded: true,
      seedFingerprint: "aaaabbbbccccdddd",
      reopenThread: "thread-1",
      latencyMs: 50,
      https: true,
      renders: false,
      profile: false,
    },
    runs: [],
  };
  const changedWorkload: MobileMetrics = {
    ...base,
    meta: {
      ...base.meta,
      minify: false,
      seedFingerprint: "1111222233334444",
      reopenThread: "thread-2",
    },
  };
  expect(workloadDifferences(base, changedWorkload).differ).toEqual([
    "minify true vs false",
    "seedFingerprint aaaabbbbccccdddd vs 1111222233334444",
    "reopenThread thread-1 vs thread-2",
  ]);

  const profiled: MobileMetrics = {
    ...base,
    meta: { ...base.meta, profile: true },
  };
  expect(workloadDifferences(base, profiled).differ).toEqual([]);
  expect(workloadDifferences(base, profiled, PROBE_KEYS).differ).toEqual(["profile false vs true"]);
});

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ClientMetrics, compareClientMetrics, soakLeaks, type Switch } from "./report.ts";
import { analyzeTrace, END_LABEL, MARK_PREFIX, type TraceEvent } from "./trace.ts";

const decode = Schema.decodeSync(ClientMetrics);

const switchTo = (name: string, paintMs: number, overrides: Partial<Switch> = {}): Switch => ({
  case: name,
  visit: "revisit",
  round: 1,
  paintMs,
  contentMs: paintMs,
  firstFrameContent: true,
  loafMs: paintMs,
  ...overrides,
});

const file = (commit: string, paints: ReadonlyArray<ReadonlyArray<number>>) =>
  decode({
    meta: { commit, platform: "linux-x64", chromium: "1", cpus: 8 },
    runs: paints.map((run) => ({
      switches: run.map((paint) => switchTo("diff", paint)),
      memory: [{ label: "loaded", heapMB: 60, domNodes: 2_000, listeners: 1_000 }],
      idle: [
        {
          label: "on the working thread",
          seconds: 10,
          taskPct: 10,
          scriptPct: 5,
          stylePct: 1,
          layoutPct: 0,
        },
      ],
    })),
  });

describe("report math", () => {
  it("calls a change worse only past the threshold and the floor", () => {
    const before = file("a", [
      [100, 102, 98],
      [101, 99, 100],
    ]);
    const worse = compareClientMetrics(
      before,
      file("b", [
        [150, 152, 149],
        [151, 148, 150],
      ]),
    );
    expect(worse.regressed).toEqual([
      "switch.diff.revisit.contentMs",
      "switch.diff.revisit.loafMs",
      "switch.diff.revisit.paintMs",
    ]);
    const same = compareClientMetrics(
      before,
      file("b", [
        [104, 101, 103],
        [100, 102, 105],
      ]),
    );
    expect(same.regressed).toEqual([]);
    expect(same.improved).toEqual([]);
  });

  it("gates only across runs, never on samples from one page", () => {
    const result = compareClientMetrics(
      file("a", [[24, 24, 24, 24]]),
      file("b", [[48, 48, 48, 48]]),
    );
    expect(result.regressed).toEqual([]);
    expect(result.noisy).toContain("switch.diff.revisit.paintMs");
    expect(result.table).toContain("one run, not gated");
  });
});

describe("soak", () => {
  const curve = (heapAt: (iteration: number) => number) =>
    [0, 4, 8, 12, 16, 20, 24].map((iteration) => ({
      iteration,
      heapMB: heapAt(iteration),
      domNodes: 3_000,
      listeners: 1_350,
    }));

  it("does not call a warm-up that settles a leak", () => {
    // 1 MB per iteration at first, settling over ten iterations: caches filling, code compiling.
    expect(soakLeaks(curve((iteration) => 74 + 10 * (1 - Math.exp(-iteration / 4))))).toEqual([]);
  });

  it("calls steady growth a leak", () => {
    expect(soakLeaks(curve((iteration) => 74 + 0.2 * iteration))).toEqual(["heapMB"]);
  });
});

describe("analyzeTrace", () => {
  const main = { pid: 1, tid: 2 };
  const stack = [{ url: "http://x/assets/app.js", lineNumber: 1, columnNumber: 10 }];
  const frame = (url: string, line: number) => ({
    functionName: "f",
    url,
    lineNumber: line,
    columnNumber: 0,
  });
  const events: ReadonlyArray<TraceEvent> = [
    { ...main, ph: "M", name: "thread_name", args: { name: "CrRendererMain" } },
    { ...main, ph: "R", name: `${MARK_PREFIX}switch:diff`, ts: 500 },
    { ...main, ph: "X", name: "RunTask", ts: 1_000, dur: 20_500 },
    {
      ...main,
      ph: "X",
      name: "EventDispatch",
      ts: 1_100,
      dur: 40_000,
      args: { data: { type: "click" } },
    },
    {
      ...main,
      ph: "X",
      name: "UpdateLayoutTree",
      ts: 2_000,
      dur: 4_000,
      args: { beginData: { stackTrace: stack } },
    },
    {
      ...main,
      ph: "X",
      name: "Layout",
      ts: 7_000,
      dur: 6_000,
      args: { beginData: { stackTrace: stack } },
    },
    // The frame's own layout carries no stack, so it is not forced.
    { ...main, ph: "X", name: "Layout", ts: 30_000, dur: 9_000 },
    // A long task after the click's, and one after the step settled.
    { ...main, ph: "X", name: "RunTask", ts: 200_000, dur: 60_000 },
    { ...main, ph: "R", name: `${MARK_PREFIX}${END_LABEL}`, ts: 300_000 },
    { ...main, ph: "X", name: "RunTask", ts: 400_000, dur: 90_000 },
    // A step whose input task carries nothing to sample.
    { ...main, ph: "R", name: `${MARK_PREFIX}palette:key`, ts: 2_000_000 },
    { ...main, ph: "X", name: "RunTask", ts: 2_000_100, dur: 5_000 },
    {
      ...main,
      ph: "X",
      name: "EventDispatch",
      ts: 2_000_200,
      dur: 1_000,
      args: { data: { type: "keydown" } },
    },
    { ...main, ph: "P", name: "Profile", id: "0x1", args: { data: { startTime: 0 } } },
    {
      ...main,
      ph: "P",
      name: "ProfileChunk",
      id: "0x1",
      args: {
        data: {
          cpuProfile: {
            nodes: [
              { id: 1, callFrame: { functionName: "(root)" } },
              { id: 2, parent: 1, callFrame: frame("http://x/assets/react.js", 0) },
              { id: 3, parent: 2, callFrame: frame("http://x/assets/app.js", 0) },
              // The same file twice on one stack still counts once per sample.
              { id: 4, parent: 3, callFrame: frame("http://x/assets/app.js", 5) },
              { id: 5, parent: 4, callFrame: frame("http://x/assets/lib.js", 0) },
            ],
            // An app sample that began before the task (1 of its 1.5 ms inside), then 1 ms apart:
            // 10 ms in the app, 9.5 of the next 10 ms inside the task, an idle sample, and 10 ms in
            // the long task.
            samples: [4, ...Array(10).fill(4), ...Array(10).fill(5), 1, ...Array(10).fill(3), 1],
          },
          timeDeltas: [500, 1_500, ...Array(20).fill(1_000), 178_000, ...Array(10).fill(1_000)],
        },
      },
    },
  ];
  const mapper = (url: string, line: number) => {
    if (url.endsWith("react.js")) return { source: "node_modules/react-dom/index.js", line: 0 };
    if (url.endsWith("lib.js")) {
      return { source: "node_modules/.pnpm/x@1/node_modules/@base-ui/react/a.js", line: 0 };
    }
    if (url.endsWith("app.js")) return { source: "apps/web/src/Panel.tsx", line: line + 11 };
    return undefined;
  };

  it("splits each marked step's input task into forced work and JS by source", () => {
    const result = analyzeTrace(events, mapper)!;
    expect(result.profiled).toBe(true);
    expect(result.callSites).toEqual([{ site: "apps/web/src/Panel.tsx:12", ms: 10, count: 2 }]);
    const diff = result.steps.find((entry) => entry.label === "switch:diff")!;
    expect(diff).toMatchObject({
      windows: 1,
      inputTaskMs: 20.5,
      forcedStyleMs: 4,
      forcedLayoutMs: 6,
      sampledMs: 20.5,
    });
    expect(diff.selfByPackage).toEqual([
      { name: "apps/web", ms: 11 },
      { name: "nm:@base-ui/react", ms: 9.5 },
    ]);
    expect(diff.bySource).toEqual([
      { name: "apps/web/src/Panel.tsx", ms: 20.5 },
      { name: "nm:@base-ui/react/a.js", ms: 9.5 },
    ]);
    expect(diff.byPackage).toEqual([
      { name: "apps/web", ms: 20.5 },
      { name: "nm:@base-ui/react", ms: 9.5 },
    ]);
    expect(diff.longTasks).toEqual([
      { atMs: 200, ms: 60, top: [{ name: "apps/web/src/Panel.tsx", ms: 10 }] },
    ]);
    const key = result.steps.find((entry) => entry.label === "palette:key")!;
    expect(key).toMatchObject({ inputTaskMs: 5, sampledMs: 0, longTasks: [] });
    expect(result.steps.map((entry) => entry.label)).toEqual(["switch:diff", "palette:key"]);
  });

  it("reads the renderer carrying the marks over a busier one", () => {
    const other = { pid: 3, tid: 4 };
    const busier: ReadonlyArray<TraceEvent> = [
      { ...other, ph: "M", name: "thread_name", args: { name: "CrRendererMain" } },
      ...Array.from({ length: events.length }, (_, index) => ({
        ...other,
        ph: "X",
        name: "RunTask",
        ts: index * 10,
        dur: 1,
      })),
    ];
    const result = analyzeTrace([...busier, ...events], mapper)!;
    expect(result.steps.map((entry) => entry.label)).toEqual(["switch:diff", "palette:key"]);
  });
});

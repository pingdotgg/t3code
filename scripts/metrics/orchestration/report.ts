// The pure half of orchestration-scale: the result file's shape, latency summaries, the metrics
// `compare` gates on, and a CPU profile's hottest frames.
import * as Schema from "effect/Schema";

import { compareSeries, loadWarnings, MachineState, percentile, round } from "../core/report.ts";

export const Latency = Schema.Struct({
  count: Schema.Number,
  p50: Schema.NullOr(Schema.Number),
  p95: Schema.NullOr(Schema.Number),
  p99: Schema.NullOr(Schema.Number),
  max: Schema.NullOr(Schema.Number),
});
export type Latency = typeof Latency.Type;

export function latency(values: ReadonlyArray<number>): Latency {
  const at = (p: number) => {
    const value = percentile(values, p);
    return value === null ? null : round(value, 1);
  };
  return {
    count: values.length,
    p50: at(50),
    p95: at(95),
    p99: at(99),
    max: values.length ? round(Math.max(...values), 1) : null,
  };
}

export const LoopDelay = Schema.Struct({
  p50Ms: Schema.Number,
  p99Ms: Schema.Number,
  maxMs: Schema.Number,
});
export type LoopDelay = typeof LoopDelay.Type;

/** What a web-like client (shell plus the parent thread) received over its socket. */
export const Wire = Schema.Struct({ bytes: Schema.Number, messages: Schema.Number });
export type Wire = typeof Wire.Type;

export const Check = Schema.Struct({
  name: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.String,
});
export type Check = typeof Check.Type;

const Phase = Schema.Struct({
  loop: Schema.NullOr(LoopDelay),
  wire: Wire,
  /** Server CPU seconds spent in the phase. */
  cpuSeconds: Schema.Number,
});

export const ScaleCase = Schema.Struct({
  n: Schema.Number,
  concurrency: Schema.Number,
  /** Which stop path ran: bulk `task_cancel` or one call per task. Absent in older files. */
  control: Schema.Struct({ cancel: Schema.optional(Schema.Literals(["bulk", "loop"])) }),
  fanout: Schema.Struct({
    call: Latency,
    errors: Schema.Number,
    firstError: Schema.NullOr(Schema.String),
    wallMs: Schema.Number,
    /** From the first call to every child agent having received its prompt. */
    allRunningMs: Schema.NullOr(Schema.Number),
    /** From the first call to every child being finished, part-way, or waiting to start. */
    snapshotMs: Schema.NullOr(Schema.Number),
    phase: Phase,
  }),
  responsive: Schema.Struct({
    taskStatus: Latency,
    threadList: Latency,
    threadRead: Latency,
    /** User message dispatch to the parent agent receiving it, while children run. */
    userToTurnMs: Schema.NullOr(Schema.Number),
    /** User message dispatch to the client seeing the parent's reply. */
    userToReplyMs: Schema.NullOr(Schema.Number),
    /** Wake turns the parent ran before the user's message reached it. */
    wakesBeforeUser: Schema.Number,
    phase: Phase,
  }),
  stopPartial: Schema.Struct({
    targets: Schema.Number,
    /** Until every stop request returned, the task list included. */
    requestMs: Schema.NullOr(Schema.Number),
    /** With bulk control, the `list: true` pages that picked the targets. */
    listMs: Schema.optional(Schema.NullOr(Schema.Number)),
    /** Until every targeted child agent ended its turn. */
    stoppedMs: Schema.NullOr(Schema.Number),
    /** Until the held follow-up turn that issues the stop started, behind queued wakes. */
    controlTurnMs: Schema.NullOr(Schema.Number),
    /** Untargeted children that finished after the stop, measured until all of them did. */
    restFinishedMs: Schema.NullOr(Schema.Number),
    phase: Phase,
  }),
  stopAll: Schema.Struct({
    targets: Schema.Number,
    requestMs: Schema.NullOr(Schema.Number),
    stoppedMs: Schema.NullOr(Schema.Number),
    /** Until no child run is queued, starting, running or waiting in the database. */
    quietMs: Schema.NullOr(Schema.Number),
    activeRunsAfter: Schema.Number,
    agentProcessesAfter: Schema.Number,
    /** Child agent processes outside the server's process tree after the stop. */
    orphanProcesses: Schema.Number,
    phase: Phase,
  }),
  /** A full sweep of every task's status through the control adapter, at the end. */
  statusSweepMs: Schema.NullOr(Schema.Number),
  /** With bulk control, the same sweep as `list: true` pages. */
  listSweepMs: Schema.optional(Schema.NullOr(Schema.Number)),
  wakes: Schema.Struct({
    /** Children that finished on their own and so owe the parent a completion wake. */
    completions: Schema.Number,
    wakeTurns: Schema.Number,
    /** Wake turns that came after the drain window, behind the final sweep. */
    lateWakeTurns: Schema.optional(Schema.Number),
    /** The end of one wake prompt, to see what a wake tells the parent. */
    wakeSample: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  resources: Schema.Struct({
    rssPeakMB: Schema.Number,
    rssEndMB: Schema.Number,
    heapAfterGcMB: Schema.NullOr(Schema.Number),
    cpuSeconds: Schema.Number,
    fdsPeak: Schema.Number,
    agentProcessesPeak: Schema.Number,
    /** Resident memory of one child agent process, the median over the peak sample. */
    agentRssKB: Schema.NullOr(Schema.Number),
    /** Server RSS growth from before the fan-out to the peak, per child. */
    serverKBPerChild: Schema.Number,
    eventRows: Schema.Number,
    dbMB: Schema.Number,
    errorLines: Schema.Number,
    errorSample: Schema.Array(Schema.String),
    stuckRuns: Schema.Number,
  }),
  restart: Schema.optional(
    Schema.Struct({
      readyMs: Schema.Number,
      /** Until every run open at the restart reached a terminal state or ran again. */
      recoveredMs: Schema.NullOr(Schema.Number),
      activeRunsAfter: Schema.Number,
      /** Turns T3 resumed on held children after the restart, without their task. */
      continuations: Schema.optional(Schema.Number),
    }),
  ),
  checks: Schema.Array(Check),
  machine: MachineState,
});
export type ScaleCase = typeof ScaleCase.Type;

export const ScaleRun = Schema.Struct({ cases: Schema.Array(ScaleCase) }).check(
  Schema.makeFilter(
    ({ cases }) =>
      new Set(cases.map(({ n }) => n)).size === cases.length || "Duplicate child count in one run",
  ),
);
export type ScaleRun = typeof ScaleRun.Type;

export const ScaleMetrics = Schema.Struct({
  meta: Schema.Struct({
    platform: Schema.String,
    cpus: Schema.NullOr(Schema.Number),
    node: Schema.NullOr(Schema.String),
    commit: Schema.NullOr(Schema.String),
    workload: Schema.String,
    loadBefore: Schema.NullOr(Schema.String),
    loadAfter: Schema.optional(Schema.NullOr(Schema.String)),
    measuredAt: Schema.String,
  }),
  runs: Schema.Array(ScaleRun),
});
export type ScaleMetrics = typeof ScaleMetrics.Type;

/** Every number compare gates on, lower is better, keyed `n<N>.<metric>`. */
export function flatten(item: ScaleCase): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  const put = (key: string, value: number | null | undefined) => {
    if (value !== null && value !== undefined && Number.isFinite(value)) {
      out.set(`n${item.n}.${key}`, value);
    }
  };
  const putLatency = (key: string, value: Latency) => {
    put(`${key}.p50Ms`, value.p50);
    put(`${key}.p95Ms`, value.p95);
    put(`${key}.maxMs`, value.max);
  };
  const putPhase = (key: string, value: typeof Phase.Type) => {
    put(`${key}.loopP99Ms`, value.loop?.p99Ms);
    put(`${key}.loopMaxMs`, value.loop?.maxMs);
    put(`${key}.wireKB`, round(value.wire.bytes / 1024, 1));
    put(`${key}.wireMessages`, value.wire.messages);
    put(`${key}.cpuSeconds`, value.cpuSeconds);
  };
  putLatency("fanout.call", item.fanout.call);
  put("fanout.call.p99Ms", item.fanout.call.p99);
  put("fanout.errors", item.fanout.errors);
  put("fanout.wallMs", item.fanout.wallMs);
  put("fanout.allRunningMs", item.fanout.allRunningMs);
  put("fanout.snapshotMs", item.fanout.snapshotMs);
  putPhase("fanout", item.fanout.phase);
  putLatency("responsive.taskStatus", item.responsive.taskStatus);
  putLatency("responsive.threadList", item.responsive.threadList);
  putLatency("responsive.threadRead", item.responsive.threadRead);
  put("responsive.userToTurnMs", item.responsive.userToTurnMs);
  put("responsive.userToReplyMs", item.responsive.userToReplyMs);
  putPhase("responsive", item.responsive.phase);
  put("stopPartial.requestMs", item.stopPartial.requestMs);
  put("stopPartial.stoppedMs", item.stopPartial.stoppedMs);
  put("stopPartial.controlTurnMs", item.stopPartial.controlTurnMs);
  putPhase("stopPartial", item.stopPartial.phase);
  put("stopAll.requestMs", item.stopAll.requestMs);
  put("stopAll.stoppedMs", item.stopAll.stoppedMs);
  put("stopAll.quietMs", item.stopAll.quietMs);
  put("stopAll.activeRunsAfter", item.stopAll.activeRunsAfter);
  put("stopAll.orphanProcesses", item.stopAll.orphanProcesses);
  putPhase("stopAll", item.stopAll.phase);
  put("statusSweepMs", item.statusSweepMs);
  put("listSweepMs", item.listSweepMs);
  if (item.wakes.lateWakeTurns !== undefined)
    put("wakes.wakeTurns", item.wakes.wakeTurns + item.wakes.lateWakeTurns);
  put("wakes.lateWakeTurns", item.wakes.lateWakeTurns);
  put("resources.rssPeakMB", item.resources.rssPeakMB);
  put("resources.heapAfterGcMB", item.resources.heapAfterGcMB);
  put("resources.cpuSeconds", item.resources.cpuSeconds);
  put("resources.fdsPeak", item.resources.fdsPeak);
  put("resources.serverKBPerChild", item.resources.serverKBPerChild);
  put("resources.eventRows", item.resources.eventRows);
  put("resources.dbMB", item.resources.dbMB);
  put("resources.errorLines", item.resources.errorLines);
  put("resources.stuckRuns", item.resources.stuckRuns);
  put("checksFailed", item.checks.filter((check) => !check.ok).length);
  return out;
}

export function series(metrics: ScaleMetrics) {
  const out = new Map<string, number[]>();
  for (const run of metrics.runs) {
    for (const item of run.cases) {
      for (const [key, value] of flatten(item)) out.set(key, [...(out.get(key) ?? []), value]);
    }
  }
  return out;
}

export const failedChecks = (metrics: ScaleMetrics) =>
  metrics.runs.flatMap((run) =>
    run.cases.flatMap((each) =>
      each.checks
        .filter((item) => !item.ok)
        .map((item) => `N=${each.n}: ${item.name} ${item.detail}`),
    ),
  );

export function compareScale(before: ScaleMetrics, after: ScaleMetrics, threshold: number) {
  for (const [side, metrics] of [
    ["before", before],
    ["after", after],
  ] as const) {
    const failed = failedChecks(metrics);
    if (failed.length)
      return { mismatch: `Failed checks (${side}): ${failed.join("\n")}` } as const;
  }
  if (
    before.meta.platform !== after.meta.platform ||
    (before.meta.cpus !== null && after.meta.cpus !== null && before.meta.cpus !== after.meta.cpus)
  ) {
    return {
      mismatch: "Platform or CPU count differs. Run both revisions on the same machine.",
    } as const;
  }
  if (before.meta.workload !== after.meta.workload) {
    return {
      mismatch: `the files ran different workloads (${before.meta.workload} vs ${after.meta.workload}); rerun one with the other's flags`,
    } as const;
  }
  const methods = (metrics: ScaleMetrics) =>
    new Set(
      metrics.runs.flatMap((run) => run.cases.map((item) => item.control.cancel ?? "unknown")),
    );
  const a = methods(before);
  const b = methods(after);
  if (a.size > 1 || b.size > 1)
    return { mismatch: "Mixed stop methods within one revision" } as const;
  const left = series(before);
  const right = series(after);
  const incomplete: string[] = [];
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const x = left.get(name)?.length ?? 0;
    const y = right.get(name)?.length ?? 0;
    if ((x > 0 && x < before.runs.length) || (y > 0 && y < after.runs.length)) {
      incomplete.push(
        `${name}: inconclusive (${x}/${before.runs.length} before, ${y}/${after.runs.length} after)`,
      );
      left.delete(name);
      right.delete(name);
    }
  }
  const result = compareSeries(
    left,
    right,
    [
      `stop method: ${[...a].join()} vs ${[...b].join()}`,
      `orchestration-scale: ${before.meta.commit ?? "?"} (${before.runs.length} runs) vs ${after.meta.commit ?? "?"} (${after.runs.length} runs), ${before.meta.workload}`,
    ],
    threshold,
  );
  if (result.compared === 0)
    return { mismatch: "No comparable metrics in the two result files" } as const;
  return {
    ...result,
    warnings: [
      ...incomplete,
      ...loadWarnings("before", {
        meta: before.meta,
        runs: before.runs.flatMap((run) => run.cases),
      }),
      ...loadWarnings("after", { meta: after.meta, runs: after.runs.flatMap((run) => run.cases) }),
    ],
  } as const;
}

const cell = (value: number | null | undefined, digits = 0) =>
  value === null || value === undefined ? "–" : `${round(value, digits)}`;

/** One column per N: the numbers a reader checks first. */
export function summaryTable(cases: ReadonlyArray<ScaleCase>) {
  const rows: ReadonlyArray<readonly [string, (item: ScaleCase) => string]> = [
    [
      "fan-out call p50 / p95 / max ms",
      (c) => `${cell(c.fanout.call.p50)} / ${cell(c.fanout.call.p95)} / ${cell(c.fanout.call.max)}`,
    ],
    [
      "fan-out wall ms (ms per child)",
      (c) => `${cell(c.fanout.wallMs)} (${cell(c.fanout.wallMs / c.n, 1)})`,
    ],
    ["fan-out errors", (c) => `${c.fanout.errors}`],
    ["all children running ms", (c) => cell(c.fanout.allRunningMs)],
    [
      "task_status p50 / p95 ms",
      (c) => `${cell(c.responsive.taskStatus.p50)} / ${cell(c.responsive.taskStatus.p95)}`,
    ],
    [
      "t3_thread_list p50 / p95 ms",
      (c) => `${cell(c.responsive.threadList.p50)} / ${cell(c.responsive.threadList.p95)}`,
    ],
    [
      "t3_thread_read p50 / p95 ms",
      (c) => `${cell(c.responsive.threadRead.p50)} / ${cell(c.responsive.threadRead.p95)}`,
    ],
    [
      "user msg to turn / reply ms",
      (c) => `${cell(c.responsive.userToTurnMs)} / ${cell(c.responsive.userToReplyMs)}`,
    ],
    ["wakes before user msg", (c) => `${c.responsive.wakesBeforeUser}`],
    [
      "loop p99 / max ms (fan-out)",
      (c) => `${cell(c.fanout.phase.loop?.p99Ms)} / ${cell(c.fanout.phase.loop?.maxMs)}`,
    ],
    [
      "loop p99 / max ms (children running)",
      (c) => `${cell(c.responsive.phase.loop?.p99Ms)} / ${cell(c.responsive.phase.loop?.maxMs)}`,
    ],
    [
      "client KB / msgs (fan-out)",
      (c) => `${cell(c.fanout.phase.wire.bytes / 1024)} / ${c.fanout.phase.wire.messages}`,
    ],
    ["control turn start ms (behind wakes)", (c) => cell(c.stopPartial.controlTurnMs)],
    [
      "stop part-way: request / stopped ms",
      (c) => `${cell(c.stopPartial.requestMs)} / ${cell(c.stopPartial.stoppedMs)}`,
    ],
    [
      "stop all: request / stopped / quiet ms",
      (c) =>
        `${cell(c.stopAll.requestMs)} / ${cell(c.stopAll.stoppedMs)} / ${cell(c.stopAll.quietMs)}`,
    ],
    ["loop max ms (stop all)", (c) => cell(c.stopAll.phase.loop?.maxMs)],
    [
      "active runs / orphans after stop all",
      (c) => `${c.stopAll.activeRunsAfter} / ${c.stopAll.orphanProcesses}`,
    ],
    ["stop control", (c) => c.control.cancel ?? "–"],
    ["status sweep of all tasks ms", (c) => cell(c.statusSweepMs)],
    ["task list sweep of all tasks ms", (c) => cell(c.listSweepMs)],
    [
      "wake turns (late) / completions",
      (c) => `${c.wakes.wakeTurns} (${c.wakes.lateWakeTurns ?? "–"}) / ${c.wakes.completions}`,
    ],
    [
      "server RSS peak MB (KB per child)",
      (c) => `${c.resources.rssPeakMB} (${cell(c.resources.serverKBPerChild)})`,
    ],
    ["heap after GC MB", (c) => cell(c.resources.heapAfterGcMB, 1)],
    ["server CPU s", (c) => cell(c.resources.cpuSeconds, 1)],
    [
      "agent processes peak (KB each)",
      (c) => `${c.resources.agentProcessesPeak} (${cell(c.resources.agentRssKB)})`,
    ],
    ["fds peak", (c) => `${c.resources.fdsPeak}`],
    ["event rows / db MB", (c) => `${c.resources.eventRows} / ${cell(c.resources.dbMB, 1)}`],
    ["error log lines / stuck runs", (c) => `${c.resources.errorLines} / ${c.resources.stuckRuns}`],
    [
      "checks failed",
      (c) => `${c.checks.filter((check) => !check.ok).length} of ${c.checks.length}`,
    ],
  ];
  return [
    `| metric | ${cases.map((c) => `N=${c.n}${c.concurrency === 1 ? " seq" : ` c${c.concurrency}`}`).join(" | ")} |`,
    `| :-- | ${cases.map(() => "--:").join(" | ")} |`,
    ...rows.map(([name, read]) => `| ${name} | ${cases.map(read).join(" | ")} |`),
  ].join("\n");
}

/** Per N step, how much faster than linear each count grew: >1.3 per 10x of N is flagged. */
export function superlinear(cases: ReadonlyArray<ScaleCase>) {
  const ordered = cases.toSorted((a, b) => a.n - b.n);
  const flags: string[] = [];
  const watched: ReadonlyArray<readonly [string, (item: ScaleCase) => number | null]> = [
    ["fan-out wall ms", (c) => c.fanout.wallMs],
    ["fan-out call p50 ms", (c) => c.fanout.call.p50],
    ["all children running ms", (c) => c.fanout.allRunningMs],
    ["stop part-way stopped ms", (c) => c.stopPartial.stoppedMs],
    ["stop all quiet ms", (c) => c.stopAll.quietMs],
    ["status sweep ms", (c) => c.statusSweepMs],
    ["server CPU s", (c) => c.resources.cpuSeconds],
    ["event rows", (c) => c.resources.eventRows],
    ["client bytes during fan-out", (c) => c.fanout.phase.wire.bytes],
  ];
  for (let index = 1; index < ordered.length; index++) {
    const small = ordered[index - 1]!;
    const large = ordered[index]!;
    const ratio = large.n / small.n;
    for (const [name, read] of watched) {
      const a = read(small);
      const b = read(large);
      if (a === null || b === null || a <= 0) continue;
      const growth = b / a / ratio;
      if (growth > 1.3) {
        flags.push(`${name}: x${round(b / a, 1)} for x${ratio} children (N=${small.n}→${large.n})`);
      }
    }
  }
  return flags;
}

export interface CpuProfileShape {
  readonly nodes: ReadonlyArray<{
    readonly id: number;
    readonly callFrame: {
      readonly functionName: string;
      readonly url: string;
      readonly lineNumber: number;
    };
    readonly children?: ReadonlyArray<number>;
  }>;
  readonly samples?: ReadonlyArray<number>;
  readonly timeDeltas?: ReadonlyArray<number>;
  readonly startTime: number;
  readonly endTime: number;
}

const frameName = (frame: CpuProfileShape["nodes"][number]["callFrame"]) => {
  const file = frame.url
    .replace(/^file:\/\//, "")
    .replace(/^.*\/(apps|packages|node_modules)\//, "$1/");
  return `${frame.functionName || "(anonymous)"} ${file || "(native)"}:${frame.lineNumber + 1}`;
};

/** The hottest frames by self time and by inclusive time, each frame counted once per sample. */
export function topFrames(profile: CpuProfileShape, count = 15) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes)
    for (const child of node.children ?? []) parent.set(child, node.id);
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  let timestamp = profile.startTime;
  let measured = 0;
  for (let index = 0; index < samples.length; index++) {
    timestamp += deltas[index] ?? 0;
    const duration = index + 1 === samples.length ? profile.endTime - timestamp : deltas[index + 1];
    const ms = Math.max(0, duration ?? 0) / 1000;
    const node = byId.get(samples[index]!);
    if (node === undefined) continue;
    measured += ms;
    const name = frameName(node.callFrame);
    self.set(name, (self.get(name) ?? 0) + ms);
    const seen = new Set<string>();
    for (let at: number | undefined = node.id; at !== undefined; at = parent.get(at)) {
      const frame = byId.get(at);
      if (frame === undefined) break;
      const label = frameName(frame.callFrame);
      if (seen.has(label) || label.startsWith("(root)")) continue;
      seen.add(label);
      total.set(label, (total.get(label) ?? 0) + ms);
    }
  }
  const top = (map: Map<string, number>) =>
    [...map]
      .filter(([name]) => !/^\((idle|program|garbage collector)\)/.test(name) || map === self)
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, count)
      .map(([name, ms]) => ({
        name,
        ms: round(ms),
        pct: round((ms / Math.max(measured, 1)) * 100, 1),
      }));
  return { measuredMs: round(measured), self: top(self), inclusive: top(total) };
}

export interface SpanWindow {
  readonly name: string;
  readonly fromMs: number;
  readonly toMs: number;
}

interface SpanTotal {
  n: number;
  ms: number;
  max: number;
}

/**
 * Server trace spans that started inside each window: time by span name and by SQL text, each
 * span counted once. Durations nest, so a parent's total includes its children's.
 */
export function spanSummary(windows: ReadonlyArray<SpanWindow>, count = 25) {
  const seen = new Set<string>();
  const totals = windows.map(() => ({
    byName: new Map<string, SpanTotal>(),
    byQuery: new Map<string, SpanTotal>(),
  }));
  const add = (map: Map<string, SpanTotal>, key: string, ms: number) => {
    const entry = map.get(key) ?? { n: 0, ms: 0, max: 0 };
    entry.n++;
    entry.ms += ms;
    entry.max = Math.max(entry.max, ms);
    map.set(key, entry);
  };
  const addFile = (file: string) => {
    for (const line of file.split("\n")) {
      if (!line.startsWith('{"type":"effect-span"')) continue;
      let span: {
        spanId: string;
        name: string;
        startTimeUnixNano: string;
        durationMs: number;
        attributes?: Record<string, unknown>;
      };
      try {
        span = JSON.parse(line);
      } catch {
        continue;
      }
      if (seen.has(span.spanId)) continue;
      seen.add(span.spanId);
      const startMs = Number(BigInt(span.startTimeUnixNano) / 1_000_000n);
      const index = windows.findIndex(
        (window) => startMs >= window.fromMs && startMs <= window.toMs,
      );
      if (index < 0) continue;
      add(totals[index]!.byName, span.name, span.durationMs);
      const query = span.attributes?.["db.query.text"];
      if (typeof query === "string") {
        add(
          totals[index]!.byQuery,
          query.replace(/\s+/g, " ").trim().slice(0, 140),
          span.durationMs,
        );
      }
    }
  };
  const top = (map: Map<string, SpanTotal>) =>
    [...map]
      .toSorted((a, b) => b[1].ms - a[1].ms)
      .slice(0, count)
      .map(([name, entry]) => ({
        name,
        n: entry.n,
        totalMs: round(entry.ms),
        avgMs: round(entry.ms / entry.n, 2),
        maxMs: round(entry.max),
      }));
  const result = () =>
    windows.map((window, index) => ({
      phase: window.name,
      seconds: round((window.toMs - window.fromMs) / 1000, 1),
      spans: top(totals[index]!.byName),
      sql: top(totals[index]!.byQuery),
    }));
  return { addFile, result };
}

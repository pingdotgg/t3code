import type {
  BidirectionalWebSocketTransferTotals,
  HttpTransferMeasurement,
} from "./NetworkTransferMeasurement.integration.ts";

export type WireTransportMode = "remote" | "uncompressed";

export type WireBenchmarkBucketId =
  | "cold-connect-config"
  | "thread-open-paging"
  | "active-streaming-ws"
  | "reconnect-resume"
  | "terminal-vcs-diff-sse"
  | "telemetry-diagnostics";

export interface WireBenchmarkBucketDefinition {
  readonly id: WireBenchmarkBucketId;
  readonly label: string;
  readonly weight: number;
}

// Weights approximate one 30-minute active coding session across all 6 traffic areas.
export const WIRE_BENCHMARK_BUCKETS: ReadonlyArray<WireBenchmarkBucketDefinition> = [
  { id: "cold-connect-config", label: "Cold Connect and Config", weight: 1 },
  { id: "thread-open-paging", label: "Thread Open and Paging", weight: 3 },
  { id: "active-streaming-ws", label: "Active Streaming and WS Framing", weight: 6 },
  { id: "reconnect-resume", label: "Reconnect and Resume", weight: 2 },
  { id: "terminal-vcs-diff-sse", label: "Terminal, VCS, Diff and SSE", weight: 2 },
  { id: "telemetry-diagnostics", label: "Telemetry and Diagnostics", weight: 2 },
];

const WIRE_SCENARIO_IDS = [
  "config-cold-open",
  "config-late-discovery",
  "config-provider-refresh",
  "settings-single-field-edit",
  "server-lifecycle-subscribe",
  "shell-snapshot-cold",
  "shell-snapshot-conditional",
  "shell-live-updates",
  "thread-folded-cold-open",
  "thread-folded-socket-open",
  "thread-running-cold-open",
  "thread-history-page",
  "thread-work-page",
  "message-dispatch-tx",
  "turn-streaming-chunks",
  "command-output-stream",
  "ws-control-and-activity-tx",
  "shell-resume-check",
  "config-reconnect-unchanged",
  "resume-idle-thread",
  "resume-short-turn",
  "terminal-burst-and-reattach",
  "vcs-status-stream",
  "review-diff-preview",
  "projects-list-entries",
  "pr-diff-http",
  "sse-event-stream",
  "telemetry-history-poll",
] as const;

export type WireScenarioId = (typeof WIRE_SCENARIO_IDS)[number];

export interface WireMetricCeiling {
  readonly totalWireBytes: number;
  readonly totalDecodedBytes: number;
}

export interface WireScenarioMeasurement {
  readonly bucket: WireBenchmarkBucketId;
  readonly id: WireScenarioId;
  readonly label: string;
  readonly transport: "http-get" | "http-post" | "http-sse" | "ws";
  readonly rxWireBytes: number;
  readonly txWireBytes: number;
  readonly totalWireBytes: number;
  readonly rxDecodedBytes: number;
  readonly txDecodedBytes: number;
  readonly totalDecodedBytes: number;
  readonly rxMessages: number;
  readonly txMessages: number;
  readonly ceiling: WireMetricCeiling;
}

export interface WireScenarioInput {
  readonly bucket: WireBenchmarkBucketId;
  readonly id: WireScenarioId;
  readonly label: string;
  readonly transport: "http-get" | "http-post" | "http-sse" | "ws";
  readonly rxWireBytes: number;
  readonly txWireBytes: number;
  readonly totalWireBytes: number;
  readonly rxDecodedBytes: number;
  readonly txDecodedBytes: number;
  readonly totalDecodedBytes: number;
  readonly rxMessages: number;
  readonly txMessages: number;
}

export interface WireModeRun {
  readonly mode: WireTransportMode;
  readonly scenarios: ReadonlyArray<WireScenarioInput>;
}

export interface WireByteTotals {
  readonly rxWireBytes: number;
  readonly txWireBytes: number;
  readonly totalWireBytes: number;
  readonly rxDecodedBytes: number;
  readonly txDecodedBytes: number;
  readonly totalDecodedBytes: number;
}

export interface WireBucketSummary {
  readonly id: WireBenchmarkBucketId;
  readonly label: string;
  readonly weight: number;
  readonly raw: WireByteTotals;
  readonly weighted: WireByteTotals;
  readonly scenarios: ReadonlyArray<WireScenarioMeasurement>;
}

export interface WireModeSummary {
  readonly mode: WireTransportMode;
  readonly buckets: ReadonlyArray<WireBucketSummary>;
  readonly composite: WireByteTotals & { readonly ceiling: WireMetricCeiling };
}

export interface WireTransferBenchmarkReport {
  readonly schemaVersion: 1;
  readonly modes: Readonly<Record<WireTransportMode, WireModeSummary>>;
}

// Calibrated from measured main baselines (remote wire ~15% or +120 B floor; uncompressed/decoded ~8% or +100 B floor).
// Lower these ceilings as wire reductions land to prevent regressions.
const SCENARIO_CEILINGS: Readonly<
  Record<WireTransportMode, Readonly<Record<WireScenarioId, WireMetricCeiling>>>
> = {
  remote: {
    "config-cold-open": { totalWireBytes: 6_050, totalDecodedBytes: 41_200 },
    "config-late-discovery": { totalWireBytes: 15_200, totalDecodedBytes: 122_000 },
    "config-provider-refresh": { totalWireBytes: 300, totalDecodedBytes: 1_600 },
    "settings-single-field-edit": { totalWireBytes: 350, totalDecodedBytes: 7_900 },
    "server-lifecycle-subscribe": { totalWireBytes: 650, totalDecodedBytes: 1_100 },
    "shell-snapshot-cold": { totalWireBytes: 2_900, totalDecodedBytes: 50_500 },
    "shell-snapshot-conditional": { totalWireBytes: 2_900, totalDecodedBytes: 50_500 },
    "shell-live-updates": { totalWireBytes: 1_050, totalDecodedBytes: 9_600 },
    "thread-folded-cold-open": { totalWireBytes: 25_500, totalDecodedBytes: 428_000 },
    "thread-folded-socket-open": { totalWireBytes: 25_000, totalDecodedBytes: 429_000 },
    "thread-running-cold-open": { totalWireBytes: 10_900, totalDecodedBytes: 169_000 },
    "thread-history-page": { totalWireBytes: 50_000, totalDecodedBytes: 980_000 },
    "thread-work-page": { totalWireBytes: 11_400, totalDecodedBytes: 238_000 },
    "message-dispatch-tx": { totalWireBytes: 1_100, totalDecodedBytes: 3_400 },
    "turn-streaming-chunks": { totalWireBytes: 4_100, totalDecodedBytes: 133_500 },
    "command-output-stream": { totalWireBytes: 1_000, totalDecodedBytes: 5_900 },
    "ws-control-and-activity-tx": { totalWireBytes: 1_150, totalDecodedBytes: 4_600 },
    "shell-resume-check": { totalWireBytes: 500, totalDecodedBytes: 100 },
    "config-reconnect-unchanged": { totalWireBytes: 900, totalDecodedBytes: 1_550 },
    "resume-idle-thread": { totalWireBytes: 500, totalDecodedBytes: 750 },
    "resume-short-turn": { totalWireBytes: 1_450, totalDecodedBytes: 12_200 },
    "terminal-burst-and-reattach": { totalWireBytes: 4_200, totalDecodedBytes: 26_000 },
    "vcs-status-stream": { totalWireBytes: 1_350, totalDecodedBytes: 12_300 },
    "review-diff-preview": { totalWireBytes: 2_400, totalDecodedBytes: 66_500 },
    "projects-list-entries": { totalWireBytes: 650, totalDecodedBytes: 6_700 },
    "pr-diff-http": { totalWireBytes: 1_650, totalDecodedBytes: 27_000 },
    "sse-event-stream": { totalWireBytes: 22_000, totalDecodedBytes: 20_000 },
    "telemetry-history-poll": { totalWireBytes: 2_950, totalDecodedBytes: 43_800 },
  },
  uncompressed: {
    "config-cold-open": { totalWireBytes: 41_200, totalDecodedBytes: 41_200 },
    "config-late-discovery": { totalWireBytes: 122_000, totalDecodedBytes: 122_000 },
    "config-provider-refresh": { totalWireBytes: 1_600, totalDecodedBytes: 1_600 },
    "settings-single-field-edit": { totalWireBytes: 7_900, totalDecodedBytes: 7_900 },
    "server-lifecycle-subscribe": { totalWireBytes: 1_150, totalDecodedBytes: 1_100 },
    "shell-snapshot-cold": { totalWireBytes: 51_000, totalDecodedBytes: 50_500 },
    "shell-snapshot-conditional": { totalWireBytes: 51_000, totalDecodedBytes: 50_500 },
    "shell-live-updates": { totalWireBytes: 9_700, totalDecodedBytes: 9_600 },
    "thread-folded-cold-open": { totalWireBytes: 429_000, totalDecodedBytes: 428_000 },
    "thread-folded-socket-open": { totalWireBytes: 429_000, totalDecodedBytes: 429_000 },
    "thread-running-cold-open": { totalWireBytes: 169_500, totalDecodedBytes: 169_000 },
    "thread-history-page": { totalWireBytes: 980_000, totalDecodedBytes: 980_000 },
    "thread-work-page": { totalWireBytes: 238_000, totalDecodedBytes: 238_000 },
    "message-dispatch-tx": { totalWireBytes: 3_400, totalDecodedBytes: 3_400 },
    "turn-streaming-chunks": { totalWireBytes: 134_000, totalDecodedBytes: 133_500 },
    "command-output-stream": { totalWireBytes: 6_100, totalDecodedBytes: 5_900 },
    "ws-control-and-activity-tx": { totalWireBytes: 4_700, totalDecodedBytes: 4_600 },
    "shell-resume-check": { totalWireBytes: 500, totalDecodedBytes: 100 },
    "config-reconnect-unchanged": { totalWireBytes: 1_550, totalDecodedBytes: 1_550 },
    "resume-idle-thread": { totalWireBytes: 750, totalDecodedBytes: 750 },
    "resume-short-turn": { totalWireBytes: 12_200, totalDecodedBytes: 12_200 },
    "terminal-burst-and-reattach": { totalWireBytes: 26_500, totalDecodedBytes: 26_000 },
    "vcs-status-stream": { totalWireBytes: 12_400, totalDecodedBytes: 12_300 },
    "review-diff-preview": { totalWireBytes: 66_500, totalDecodedBytes: 66_500 },
    "projects-list-entries": { totalWireBytes: 6_700, totalDecodedBytes: 6_700 },
    "pr-diff-http": { totalWireBytes: 27_500, totalDecodedBytes: 27_000 },
    "sse-event-stream": { totalWireBytes: 20_500, totalDecodedBytes: 20_000 },
    "telemetry-history-poll": { totalWireBytes: 43_800, totalDecodedBytes: 43_800 },
  },
};

const COMPOSITE_CEILINGS: Readonly<Record<WireTransportMode, WireMetricCeiling>> = {
  remote: { totalWireBytes: 488_500, totalDecodedBytes: 8_330_000 },
  uncompressed: { totalWireBytes: 8_350_000, totalDecodedBytes: 8_330_000 },
};

export function httpScenarioInput(input: {
  readonly bucket: WireBenchmarkBucketId;
  readonly id: WireScenarioId;
  readonly label: string;
  readonly transport: "http-get" | "http-post" | "http-sse";
  readonly measurement: HttpTransferMeasurement;
}): WireScenarioInput {
  const { measurement } = input;
  return {
    bucket: input.bucket,
    id: input.id,
    label: input.label,
    transport: input.transport,
    rxWireBytes: measurement.rxWireBytes,
    txWireBytes: measurement.txWireBytes,
    totalWireBytes: measurement.totalWireBytes,
    rxDecodedBytes: measurement.decodedBodyBytes,
    txDecodedBytes: measurement.txBodyBytes,
    totalDecodedBytes: measurement.decodedBodyBytes + measurement.txBodyBytes,
    rxMessages: 1,
    txMessages: 1,
  };
}

export function wsScenarioInput(input: {
  readonly bucket: WireBenchmarkBucketId;
  readonly id: WireScenarioId;
  readonly label: string;
  readonly totals: BidirectionalWebSocketTransferTotals;
}): WireScenarioInput {
  const { totals } = input;
  return {
    bucket: input.bucket,
    id: input.id,
    label: input.label,
    transport: "ws",
    rxWireBytes: totals.rxWireBytes,
    txWireBytes: totals.txWireBytes,
    totalWireBytes: totals.totalWireBytes,
    rxDecodedBytes: totals.rxDecodedBytes,
    txDecodedBytes: totals.txDecodedBytes,
    totalDecodedBytes: totals.rxDecodedBytes + totals.txDecodedBytes,
    rxMessages: totals.rxMessages,
    txMessages: totals.txMessages,
  };
}

const ZERO_TOTALS: WireByteTotals = {
  rxWireBytes: 0,
  txWireBytes: 0,
  totalWireBytes: 0,
  rxDecodedBytes: 0,
  txDecodedBytes: 0,
  totalDecodedBytes: 0,
};

function addTotals(left: WireByteTotals, right: WireByteTotals): WireByteTotals {
  return {
    rxWireBytes: left.rxWireBytes + right.rxWireBytes,
    txWireBytes: left.txWireBytes + right.txWireBytes,
    totalWireBytes: left.totalWireBytes + right.totalWireBytes,
    rxDecodedBytes: left.rxDecodedBytes + right.rxDecodedBytes,
    txDecodedBytes: left.txDecodedBytes + right.txDecodedBytes,
    totalDecodedBytes: left.totalDecodedBytes + right.totalDecodedBytes,
  };
}

function scaleTotals(totals: WireByteTotals, weight: number): WireByteTotals {
  return {
    rxWireBytes: totals.rxWireBytes * weight,
    txWireBytes: totals.txWireBytes * weight,
    totalWireBytes: totals.totalWireBytes * weight,
    rxDecodedBytes: totals.rxDecodedBytes * weight,
    txDecodedBytes: totals.txDecodedBytes * weight,
    totalDecodedBytes: totals.totalDecodedBytes * weight,
  };
}

function summarizeMode(run: WireModeRun): WireModeSummary {
  const seenIds = new Set<WireScenarioId>();
  for (const scenario of run.scenarios) {
    if (seenIds.has(scenario.id)) {
      throw new Error(`Duplicate wire benchmark scenario ${scenario.id} in mode ${run.mode}`);
    }
    seenIds.add(scenario.id);
  }
  const missingIds = WIRE_SCENARIO_IDS.filter((id) => !seenIds.has(id));
  if (missingIds.length > 0) {
    throw new Error(
      `Missing wire benchmark scenarios in mode ${run.mode}: ${missingIds.join(", ")}`,
    );
  }

  const ceilings = SCENARIO_CEILINGS[run.mode];
  const buckets = WIRE_BENCHMARK_BUCKETS.map((definition): WireBucketSummary => {
    const scenarios = run.scenarios
      .filter((scenario) => scenario.bucket === definition.id)
      .map((scenario): WireScenarioMeasurement => ({
        ...scenario,
        ceiling: ceilings[scenario.id],
      }));
    const raw = scenarios.reduce<WireByteTotals>(
      (total, scenario) => addTotals(total, scenario),
      ZERO_TOTALS,
    );
    return {
      id: definition.id,
      label: definition.label,
      weight: definition.weight,
      raw,
      weighted: scaleTotals(raw, definition.weight),
      scenarios,
    };
  });

  const compositeTotals = buckets.reduce<WireByteTotals>(
    (total, bucket) => addTotals(total, bucket.weighted),
    ZERO_TOTALS,
  );

  return {
    mode: run.mode,
    buckets,
    composite: {
      ...compositeTotals,
      ceiling: COMPOSITE_CEILINGS[run.mode],
    },
  };
}

export function buildWireTransferBenchmarkReport(runs: {
  readonly remote: WireModeRun;
  readonly uncompressed: WireModeRun;
}): WireTransferBenchmarkReport {
  return {
    schemaVersion: 1,
    modes: {
      remote: summarizeMode(runs.remote),
      uncompressed: summarizeMode(runs.uncompressed),
    },
  };
}

export function wireTransferBenchmarkViolations(report: WireTransferBenchmarkReport): string[] {
  const violations: string[] = [];
  for (const mode of ["remote", "uncompressed"] as const) {
    const summary = report.modes[mode];
    if (summary.composite.totalWireBytes > summary.composite.ceiling.totalWireBytes) {
      violations.push(
        `${mode}: composite total wire bytes ${summary.composite.totalWireBytes} exceeded ceiling ${summary.composite.ceiling.totalWireBytes}`,
      );
    }
    if (summary.composite.totalDecodedBytes > summary.composite.ceiling.totalDecodedBytes) {
      violations.push(
        `${mode}: composite total decoded bytes ${summary.composite.totalDecodedBytes} exceeded ceiling ${summary.composite.ceiling.totalDecodedBytes}`,
      );
    }
    for (const bucket of summary.buckets) {
      for (const scenario of bucket.scenarios) {
        if (scenario.totalWireBytes > scenario.ceiling.totalWireBytes) {
          violations.push(
            `${mode}: ${scenario.id} total wire bytes ${scenario.totalWireBytes} exceeded ceiling ${scenario.ceiling.totalWireBytes}`,
          );
        }
        if (scenario.totalDecodedBytes > scenario.ceiling.totalDecodedBytes) {
          violations.push(
            `${mode}: ${scenario.id} total decoded bytes ${scenario.totalDecodedBytes} exceeded ceiling ${scenario.ceiling.totalDecodedBytes}`,
          );
        }
      }
    }
  }
  return violations;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes >= 1_024 * 1_024) {
    return `${(bytes / 1_024 / 1_024).toFixed(2)} MiB`;
  }
  return `${(bytes / 1_024).toFixed(1)} KiB`;
}

function sharePercent(part: number, whole: number): string {
  if (whole <= 0) return "0.0%";
  return `${((part / whole) * 100).toFixed(1)}%`;
}

export function formatWireBenchmarkMarkdown(report: WireTransferBenchmarkReport): string {
  const remote = report.modes.remote;
  const uncompressed = report.modes.uncompressed;
  const violations = wireTransferBenchmarkViolations(report);

  const lines = [
    "# Pipeline Wire Transfer Benchmark (RX + TX)",
    "",
    violations.length === 0
      ? "All weighted session totals and per-scenario RX+TX wire and decoded budgets passed."
      : `Budget violations detected (${violations.length}):`,
    ...(violations.length > 0 ? ["", ...violations.map((entry) => `- ${entry}`)] : []),
    "",
    "Measures real loopback TCP RX (`socket.bytesRead`) and TX (`socket.bytesWritten`, post-upgrade for WebSockets) plus decoded payload bytes across production HTTP/WebSocket handlers and the `eventStreamResponse` SSE helper.",
    "",
    "## Weighted Session Totals",
    "",
    "| Mode | RX Wire | TX Wire | Total Wire | Wire Ceiling | Decoded | Decoded Ceiling | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...[remote, uncompressed].map((summary) => {
      const ok =
        summary.composite.totalWireBytes <= summary.composite.ceiling.totalWireBytes &&
        summary.composite.totalDecodedBytes <= summary.composite.ceiling.totalDecodedBytes;
      return `| ${summary.mode} | ${formatBytes(summary.composite.rxWireBytes)} | ${formatBytes(summary.composite.txWireBytes)} | **${formatBytes(summary.composite.totalWireBytes)}** | ${formatBytes(summary.composite.ceiling.totalWireBytes)} | ${formatBytes(summary.composite.totalDecodedBytes)} | ${formatBytes(summary.composite.ceiling.totalDecodedBytes)} | ${ok ? "PASS" : "FAIL"} |`;
    }),
    "",
    "## Bucket Breakdown",
    "",
    "| Bucket | Weight | Remote RX | Remote TX | Remote Weighted | Remote Share | Uncompressed Weighted | Uncompressed Share |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (let index = 0; index < remote.buckets.length; index++) {
    const remoteBucket = remote.buckets[index]!;
    const uncompressedBucket = uncompressed.buckets[index]!;
    lines.push(
      `| ${remoteBucket.label} | ${remoteBucket.weight}x | ${formatBytes(remoteBucket.raw.rxWireBytes)} | ${formatBytes(remoteBucket.raw.txWireBytes)} | ${formatBytes(remoteBucket.weighted.totalWireBytes)} | ${sharePercent(remoteBucket.weighted.totalWireBytes, remote.composite.totalWireBytes)} | ${formatBytes(uncompressedBucket.weighted.totalWireBytes)} | ${sharePercent(uncompressedBucket.weighted.totalWireBytes, uncompressed.composite.totalWireBytes)} |`,
    );
  }

  lines.push(
    "",
    "## Scenario Detail",
    "",
    "| Bucket | Scenario | Transport | Remote RX | Remote TX | Remote Total | Remote Ceiling | Uncompressed Total | Decoded | Msgs (RX/TX) |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  const uncompressedById = new Map(
    uncompressed.buckets.flatMap((bucket) =>
      bucket.scenarios.map((scenario) => [scenario.id, scenario] as const),
    ),
  );

  for (const bucket of remote.buckets) {
    for (const remoteScenario of bucket.scenarios) {
      const uncompressedScenario = uncompressedById.get(remoteScenario.id);
      lines.push(
        `| ${bucket.label} | ${remoteScenario.label} | ${remoteScenario.transport} | ${formatBytes(remoteScenario.rxWireBytes)} | ${formatBytes(remoteScenario.txWireBytes)} | ${formatBytes(remoteScenario.totalWireBytes)} | ${formatBytes(remoteScenario.ceiling.totalWireBytes)} | ${uncompressedScenario ? formatBytes(uncompressedScenario.totalWireBytes) : "n/a"} | ${formatBytes(remoteScenario.totalDecodedBytes)} | ${remoteScenario.rxMessages}/${remoteScenario.txMessages} |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatWireBenchmarkJson(report: WireTransferBenchmarkReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

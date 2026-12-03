import type {
  BidirectionalWebSocketTransferTotals,
  HttpTransferMeasurement,
} from "./NetworkTransferMeasurement.integration.ts";

export type WireTransportMode = "remote" | "desktop-local";

export type WireScoreboardBucketId =
  | "cold-connect-bootstrap"
  | "thread-open-paging"
  | "active-streaming-turn"
  | "reconnect-resume"
  | "diff-vcs-pr-workspace"
  | "background-interactive";

export interface WireScoreboardBucketDefinition {
  readonly id: WireScoreboardBucketId;
  readonly label: string;
  readonly weight: number;
}

// Weights represent one 30-minute active coding session across all 6 traffic buckets.
export const WIRE_SCOREBOARD_BUCKETS: ReadonlyArray<WireScoreboardBucketDefinition> = [
  { id: "cold-connect-bootstrap", label: "Cold Connect & Bootstrap", weight: 1 },
  { id: "thread-open-paging", label: "Thread Open & History Paging", weight: 3 },
  { id: "active-streaming-turn", label: "Active Streaming Turn", weight: 6 },
  { id: "reconnect-resume", label: "Reconnect & Resume", weight: 2 },
  { id: "diff-vcs-pr-workspace", label: "Diff / VCS / PR / Workspace", weight: 2 },
  { id: "background-interactive", label: "Background & Interactive", weight: 4 },
];

export interface WireScenarioMeasurement {
  readonly bucket: WireScoreboardBucketId;
  readonly id: string;
  readonly label: string;
  readonly transport: "http-get" | "http-post" | "ws";
  readonly rxWireBytes: number;
  readonly txWireBytes: number;
  readonly totalWireBytes: number;
  readonly rxDecodedBytes: number;
  readonly txDecodedBytes: number;
  readonly totalDecodedBytes: number;
  readonly rxMessages: number;
  readonly txMessages: number;
  readonly upgradeRxBytes: number;
  readonly upgradeTxBytes: number;
}

export interface WireModeRun {
  readonly mode: WireTransportMode;
  readonly perMessageDeflate: boolean;
  readonly httpCompression: boolean;
  readonly scenarios: ReadonlyArray<WireScenarioMeasurement>;
}

export interface WireByteTotals {
  readonly rxWireBytes: number;
  readonly txWireBytes: number;
  readonly totalWireBytes: number;
  readonly rxDecodedBytes: number;
  readonly txDecodedBytes: number;
  readonly totalDecodedBytes: number;
  readonly upgradeRxBytes: number;
  readonly upgradeTxBytes: number;
}

export interface WireBucketSummary {
  readonly id: WireScoreboardBucketId;
  readonly label: string;
  readonly weight: number;
  readonly raw: WireByteTotals;
  readonly weighted: WireByteTotals;
  readonly shareOfCompositePercent: number;
  readonly scenarios: ReadonlyArray<WireScenarioMeasurement>;
}

export interface WireModeSummary {
  readonly mode: WireTransportMode;
  readonly perMessageDeflate: boolean;
  readonly httpCompression: boolean;
  readonly buckets: ReadonlyArray<WireBucketSummary>;
  readonly composite: WireByteTotals;
}

export interface WireTransferScoreboard {
  readonly schemaVersion: 1;
  readonly modes: Readonly<Record<WireTransportMode, WireModeSummary>>;
}

export function httpScenarioMeasurement(input: {
  readonly bucket: WireScoreboardBucketId;
  readonly id: string;
  readonly label: string;
  readonly method: "GET" | "POST";
  readonly measurement: HttpTransferMeasurement;
}): WireScenarioMeasurement {
  const { measurement } = input;
  return {
    bucket: input.bucket,
    id: input.id,
    label: input.label,
    transport: input.method === "POST" ? "http-post" : "http-get",
    rxWireBytes: measurement.rxWireBytes,
    txWireBytes: measurement.txWireBytes,
    totalWireBytes: measurement.totalWireBytes,
    rxDecodedBytes: measurement.decodedBodyBytes,
    txDecodedBytes: measurement.txBodyBytes,
    totalDecodedBytes: measurement.decodedBodyBytes + measurement.txBodyBytes,
    rxMessages: 1,
    txMessages: 1,
    upgradeRxBytes: 0,
    upgradeTxBytes: 0,
  };
}

export function wsScenarioMeasurement(input: {
  readonly bucket: WireScoreboardBucketId;
  readonly id: string;
  readonly label: string;
  readonly totals: BidirectionalWebSocketTransferTotals;
}): WireScenarioMeasurement {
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
    upgradeRxBytes: totals.upgradeRxBytes,
    upgradeTxBytes: totals.upgradeTxBytes,
  };
}

function sumScenarioTotals(scenarios: ReadonlyArray<WireScenarioMeasurement>): WireByteTotals {
  let rxWireBytes = 0;
  let txWireBytes = 0;
  let rxDecodedBytes = 0;
  let txDecodedBytes = 0;
  let upgradeRxBytes = 0;
  let upgradeTxBytes = 0;
  for (const scenario of scenarios) {
    rxWireBytes += scenario.rxWireBytes;
    txWireBytes += scenario.txWireBytes;
    rxDecodedBytes += scenario.rxDecodedBytes;
    txDecodedBytes += scenario.txDecodedBytes;
    upgradeRxBytes += scenario.upgradeRxBytes;
    upgradeTxBytes += scenario.upgradeTxBytes;
  }
  return {
    rxWireBytes,
    txWireBytes,
    totalWireBytes: rxWireBytes + txWireBytes,
    rxDecodedBytes,
    txDecodedBytes,
    totalDecodedBytes: rxDecodedBytes + txDecodedBytes,
    upgradeRxBytes,
    upgradeTxBytes,
  };
}

function scaleTotals(totals: WireByteTotals, factor: number): WireByteTotals {
  const rxWireBytes = totals.rxWireBytes * factor;
  const txWireBytes = totals.txWireBytes * factor;
  const rxDecodedBytes = totals.rxDecodedBytes * factor;
  const txDecodedBytes = totals.txDecodedBytes * factor;
  const upgradeRxBytes = totals.upgradeRxBytes * factor;
  const upgradeTxBytes = totals.upgradeTxBytes * factor;
  return {
    rxWireBytes,
    txWireBytes,
    totalWireBytes: rxWireBytes + txWireBytes,
    rxDecodedBytes,
    txDecodedBytes,
    totalDecodedBytes: rxDecodedBytes + txDecodedBytes,
    upgradeRxBytes,
    upgradeTxBytes,
  };
}

function sumByteTotals(items: ReadonlyArray<WireByteTotals>): WireByteTotals {
  let rxWireBytes = 0;
  let txWireBytes = 0;
  let rxDecodedBytes = 0;
  let txDecodedBytes = 0;
  let upgradeRxBytes = 0;
  let upgradeTxBytes = 0;
  for (const item of items) {
    rxWireBytes += item.rxWireBytes;
    txWireBytes += item.txWireBytes;
    rxDecodedBytes += item.rxDecodedBytes;
    txDecodedBytes += item.txDecodedBytes;
    upgradeRxBytes += item.upgradeRxBytes;
    upgradeTxBytes += item.upgradeTxBytes;
  }
  return {
    rxWireBytes,
    txWireBytes,
    totalWireBytes: rxWireBytes + txWireBytes,
    rxDecodedBytes,
    txDecodedBytes,
    totalDecodedBytes: rxDecodedBytes + txDecodedBytes,
    upgradeRxBytes,
    upgradeTxBytes,
  };
}

function summarizeMode(run: WireModeRun): WireModeSummary {
  const preWeighted = WIRE_SCOREBOARD_BUCKETS.map((bucket) => {
    const scenarios = run.scenarios.filter((scenario) => scenario.bucket === bucket.id);
    const raw = sumScenarioTotals(scenarios);
    const weighted = scaleTotals(raw, bucket.weight);
    return { bucket, scenarios, raw, weighted };
  });
  const composite = sumByteTotals(preWeighted.map((entry) => entry.weighted));
  const buckets: WireBucketSummary[] = preWeighted.map(({ bucket, scenarios, raw, weighted }) => ({
    id: bucket.id,
    label: bucket.label,
    weight: bucket.weight,
    raw,
    weighted,
    shareOfCompositePercent:
      composite.totalWireBytes === 0
        ? 0
        : Number(((weighted.totalWireBytes / composite.totalWireBytes) * 100).toFixed(1)),
    scenarios,
  }));
  return {
    mode: run.mode,
    perMessageDeflate: run.perMessageDeflate,
    httpCompression: run.httpCompression,
    buckets,
    composite,
  };
}

export function buildWireTransferScoreboard(runs: {
  readonly remote: WireModeRun;
  readonly desktopLocal: WireModeRun;
}): WireTransferScoreboard {
  return {
    schemaVersion: 1,
    modes: {
      remote: summarizeMode(runs.remote),
      "desktop-local": summarizeMode(runs.desktopLocal),
    },
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes >= 1_024 * 1_024) {
    return `${(bytes / 1_024 / 1_024).toFixed(2)} MiB`;
  }
  return `${(bytes / 1_024).toFixed(1)} KiB`;
}

function formatRatio(wireBytes: number, decodedBytes: number): string {
  if (decodedBytes <= 0) return "n/a";
  return `${((wireBytes / decodedBytes) * 100).toFixed(1)}%`;
}

export function formatWireScoreboardMarkdown(scoreboard: WireTransferScoreboard): string {
  const remote = scoreboard.modes.remote;
  const desktop = scoreboard.modes["desktop-local"];

  const lines = [
    "# T3 Code Bidirectional Wire Transfer Scoreboard",
    "",
    "Measures real loopback TCP RX (`socket.bytesRead`) and TX (`socket.bytesWritten`) plus decoded payload bytes across 6 weighted session buckets. WebSocket upgrade handshakes are tracked separately and excluded from post-upgrade totals.",
    "",
    "## Composite Session Totals (30-min weighted session)",
    "",
    "| Mode | Transport Compression | RX Wire | TX Wire | Total Wire (RX+TX) | Decoded (RX+TX) | Wire / Decoded | Upgrade (RX+TX) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Remote | WS deflate + HTTP gzip | ${formatBytes(remote.composite.rxWireBytes)} | ${formatBytes(remote.composite.txWireBytes)} | **${formatBytes(remote.composite.totalWireBytes)}** | ${formatBytes(remote.composite.totalDecodedBytes)} | ${formatRatio(remote.composite.totalWireBytes, remote.composite.totalDecodedBytes)} | ${formatBytes(remote.composite.upgradeRxBytes + remote.composite.upgradeTxBytes)} |`,
    `| Desktop-local | None (raw WS + HTTP) | ${formatBytes(desktop.composite.rxWireBytes)} | ${formatBytes(desktop.composite.txWireBytes)} | **${formatBytes(desktop.composite.totalWireBytes)}** | ${formatBytes(desktop.composite.totalDecodedBytes)} | ${formatRatio(desktop.composite.totalWireBytes, desktop.composite.totalDecodedBytes)} | ${formatBytes(desktop.composite.upgradeRxBytes + desktop.composite.upgradeTxBytes)} |`,
    "",
    "## Bucket Breakdown",
    "",
    "| Bucket | Weight | Remote RX | Remote TX | Remote Weighted | Remote Share | Desktop Weighted | Desktop Share | Decoded Weighted |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (let index = 0; index < remote.buckets.length; index++) {
    const remoteBucket = remote.buckets[index];
    const desktopBucket = desktop.buckets[index];
    if (remoteBucket === undefined || desktopBucket === undefined) continue;
    lines.push(
      `| ${remoteBucket.label} | ${remoteBucket.weight}x | ${formatBytes(remoteBucket.raw.rxWireBytes)} | ${formatBytes(remoteBucket.raw.txWireBytes)} | ${formatBytes(remoteBucket.weighted.totalWireBytes)} | ${remoteBucket.shareOfCompositePercent.toFixed(1)}% | ${formatBytes(desktopBucket.weighted.totalWireBytes)} | ${desktopBucket.shareOfCompositePercent.toFixed(1)}% | ${formatBytes(remoteBucket.weighted.totalDecodedBytes)} |`,
    );
  }

  lines.push(
    "",
    "## Scenario Detail",
    "",
    "| Bucket | Scenario | Transport | Remote RX | Remote TX | Remote Total | Desktop Total | Decoded RX | Decoded TX | Msgs (RX/TX) |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  const desktopScenariosById = new Map(
    desktop.buckets.flatMap((bucket) =>
      bucket.scenarios.map((scenario) => [scenario.id, scenario] as const),
    ),
  );

  for (const bucket of remote.buckets) {
    for (const remoteScenario of bucket.scenarios) {
      const desktopScenario = desktopScenariosById.get(remoteScenario.id);
      const desktopTotal =
        desktopScenario === undefined ? "n/a" : formatBytes(desktopScenario.totalWireBytes);
      lines.push(
        `| ${bucket.label} | ${remoteScenario.label} | ${remoteScenario.transport} | ${formatBytes(remoteScenario.rxWireBytes)} | ${formatBytes(remoteScenario.txWireBytes)} | ${formatBytes(remoteScenario.totalWireBytes)} | ${desktopTotal} | ${formatBytes(remoteScenario.rxDecodedBytes)} | ${formatBytes(remoteScenario.txDecodedBytes)} | ${remoteScenario.rxMessages}/${remoteScenario.txMessages} |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatWireScoreboardJson(scoreboard: WireTransferScoreboard): string {
  return `${JSON.stringify(scoreboard, null, 2)}\n`;
}

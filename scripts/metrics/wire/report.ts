import * as Schema from "effect/Schema";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const WireByteTotalsSchema = Schema.Struct({
  rxWireBytes: NonNegativeInt,
  txWireBytes: NonNegativeInt,
  totalWireBytes: NonNegativeInt,
  rxDecodedBytes: NonNegativeInt,
  txDecodedBytes: NonNegativeInt,
  totalDecodedBytes: NonNegativeInt,
});
export type WireByteTotals = typeof WireByteTotalsSchema.Type;

export const WireMetricCeilingSchema = Schema.Struct({
  totalWireBytes: NonNegativeInt,
  totalDecodedBytes: NonNegativeInt,
});

export const WireScenarioSchema = Schema.Struct({
  bucket: Schema.String,
  id: Schema.String,
  label: Schema.String,
  transport: Schema.Literals(["http-get", "http-post", "http-sse", "ws"]),
  rxWireBytes: NonNegativeInt,
  txWireBytes: NonNegativeInt,
  totalWireBytes: NonNegativeInt,
  rxDecodedBytes: NonNegativeInt,
  txDecodedBytes: NonNegativeInt,
  totalDecodedBytes: NonNegativeInt,
  rxMessages: NonNegativeInt,
  txMessages: NonNegativeInt,
  ceiling: WireMetricCeilingSchema,
});
export type WireScenario = typeof WireScenarioSchema.Type;

export const WireBucketSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  weight: NonNegativeInt,
  raw: WireByteTotalsSchema,
  weighted: WireByteTotalsSchema,
  scenarios: Schema.Array(WireScenarioSchema).check(Schema.isMinLength(1)),
});

export const WireModeSummarySchema = Schema.Struct({
  mode: Schema.Literals(["remote", "uncompressed"]),
  buckets: Schema.Array(WireBucketSchema).check(Schema.isMinLength(1)),
  composite: Schema.Struct({
    rxWireBytes: NonNegativeInt,
    txWireBytes: NonNegativeInt,
    totalWireBytes: NonNegativeInt,
    rxDecodedBytes: NonNegativeInt,
    txDecodedBytes: NonNegativeInt,
    totalDecodedBytes: NonNegativeInt,
    ceiling: WireMetricCeilingSchema,
  }),
});

export const WireTransferBenchmarkSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  modes: Schema.Struct({
    remote: WireModeSummarySchema,
    uncompressed: WireModeSummarySchema,
  }),
});
export type WireTransferBenchmark = typeof WireTransferBenchmarkSchema.Type;

export const ClientWireMetricSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  unit: Schema.Literals(["count", "bytes"]),
  observed: NonNegativeInt,
  ceiling: NonNegativeInt,
});
export type ClientWireMetric = typeof ClientWireMetricSchema.Type;

export const ClientWireBenchmarkSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  metrics: Schema.Array(ClientWireMetricSchema).check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (metrics) =>
        new Set(metrics.map((metric) => metric.id)).size === metrics.length ||
        "duplicate client wire metric ID",
    ),
  ),
});
export type ClientWireBenchmark = typeof ClientWireBenchmarkSchema.Type;

export const WireSnapshotSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  server: Schema.optional(WireTransferBenchmarkSchema),
  client: Schema.optional(ClientWireBenchmarkSchema),
});
export type WireSnapshot = typeof WireSnapshotSchema.Type;

const decodeServer = Schema.decodeUnknownOption(WireTransferBenchmarkSchema);
const decodeClient = Schema.decodeUnknownOption(ClientWireBenchmarkSchema);
const decodeCombined = Schema.decodeUnknownOption(WireSnapshotSchema);

const WIRE_TOTAL_KEYS = [
  "rxWireBytes",
  "txWireBytes",
  "totalWireBytes",
  "rxDecodedBytes",
  "txDecodedBytes",
  "totalDecodedBytes",
] as const;

function hasConsistentServerAggregates(server: WireTransferBenchmark): boolean {
  const modeScenarioIds: Record<(typeof MODES)[number], Set<string>> = {
    remote: new Set<string>(),
    uncompressed: new Set<string>(),
  };
  for (const mode of MODES) {
    const modeSummary = server.modes[mode];
    if (modeSummary.mode !== mode) return false;
    const seenBuckets = new Set<string>();
    const expectedComposite: Record<(typeof WIRE_TOTAL_KEYS)[number], number> = {
      rxWireBytes: 0,
      txWireBytes: 0,
      totalWireBytes: 0,
      rxDecodedBytes: 0,
      txDecodedBytes: 0,
      totalDecodedBytes: 0,
    };
    for (const bucket of modeSummary.buckets) {
      if (seenBuckets.has(bucket.id) || bucket.weight <= 0) return false;
      seenBuckets.add(bucket.id);
      const expectedRaw: Record<(typeof WIRE_TOTAL_KEYS)[number], number> = {
        rxWireBytes: 0,
        txWireBytes: 0,
        totalWireBytes: 0,
        rxDecodedBytes: 0,
        txDecodedBytes: 0,
        totalDecodedBytes: 0,
      };
      for (const scenario of bucket.scenarios) {
        if (scenario.bucket !== bucket.id || modeScenarioIds[mode].has(scenario.id)) return false;
        if (scenario.totalWireBytes !== scenario.rxWireBytes + scenario.txWireBytes) return false;
        if (scenario.totalDecodedBytes !== scenario.rxDecodedBytes + scenario.txDecodedBytes) {
          return false;
        }
        modeScenarioIds[mode].add(scenario.id);
        for (const key of WIRE_TOTAL_KEYS) {
          expectedRaw[key] += scenario[key];
        }
      }
      for (const key of WIRE_TOTAL_KEYS) {
        if (bucket.raw[key] !== expectedRaw[key]) return false;
        const expectedWeighted = expectedRaw[key] * bucket.weight;
        if (bucket.weighted[key] !== expectedWeighted) return false;
        expectedComposite[key] += expectedWeighted;
      }
    }
    for (const key of WIRE_TOTAL_KEYS) {
      if (modeSummary.composite[key] !== expectedComposite[key]) return false;
    }
  }
  if (modeScenarioIds.remote.size !== modeScenarioIds.uncompressed.size) return false;
  for (const id of modeScenarioIds.remote) {
    if (!modeScenarioIds.uncompressed.has(id)) return false;
  }
  return true;
}

export function normalizeWireSnapshot(raw: unknown): WireSnapshot | null {
  const asServer = decodeServer(raw);
  if (asServer._tag === "Some") {
    return hasConsistentServerAggregates(asServer.value)
      ? { schemaVersion: 1, server: asServer.value }
      : null;
  }
  const asClient = decodeClient(raw);
  if (asClient._tag === "Some") {
    return { schemaVersion: 1, client: asClient.value };
  }
  const asCombined = decodeCombined(raw);
  if (
    asCombined._tag === "Some" &&
    (asCombined.value.server !== undefined || asCombined.value.client !== undefined)
  ) {
    if (
      asCombined.value.server !== undefined &&
      !hasConsistentServerAggregates(asCombined.value.server)
    ) {
      return null;
    }
    return asCombined.value;
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes.toLocaleString("en-US")} B`;
  if (bytes >= 1_024 * 1_024) return `${(bytes / (1_024 * 1_024)).toFixed(2)} MiB`;
  return `${(bytes / 1_024).toFixed(1)} KiB`;
}

export function formatValue(value: number, unit: "count" | "bytes"): string {
  return unit === "bytes" ? formatBytes(value) : value.toLocaleString("en-US");
}

export function formatDelta(
  after: number,
  before: number | undefined,
  unit: "count" | "bytes",
): string {
  if (before === undefined) return "—";
  const delta = after - before;
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  const magnitude = formatValue(Math.abs(delta), unit);
  const pct = before === 0 ? "" : ` (${sign}${Math.abs((delta / before) * 100).toFixed(1)}%)`;
  return `${sign}${magnitude}${pct}`;
}

const MODES = ["remote", "uncompressed"] as const;

function modeLabel(mode: (typeof MODES)[number]): string {
  return mode === "remote" ? "Remote" : "Uncompressed";
}

function isRemoteNoise(beforeWire: number, afterWire: number, minBytes = 64): boolean {
  const delta = Math.abs(afterWire - beforeWire);
  return delta <= Math.max(minBytes, Math.round(beforeWire * 0.01));
}

export function formatWireSummary(snapshot: WireSnapshot): string {
  const sections: string[] = ["## Wire transfer benchmark summary"];

  if (snapshot.server) {
    const failingScenarios: Array<{
      readonly mode: (typeof MODES)[number];
      readonly scenario: WireScenario;
    }> = [];
    sections.push(
      "",
      "### Server wire transfer (RX + TX)",
      "",
      "| Mode | Composite wire (RX / TX) | Wire ceiling | Composite decoded | Decoded ceiling | Status |",
      "| --- | ---: | ---: | ---: | ---: | --- |",
    );
    for (const mode of MODES) {
      const modeSummary = snapshot.server.modes[mode];
      const comp = modeSummary.composite;
      const modeFailing = modeSummary.buckets.flatMap((bucket) =>
        bucket.scenarios.filter(
          (scenario) =>
            scenario.totalWireBytes > scenario.ceiling.totalWireBytes ||
            scenario.totalDecodedBytes > scenario.ceiling.totalDecodedBytes,
        ),
      );
      for (const scenario of modeFailing) {
        failingScenarios.push({ mode, scenario });
      }
      const ok =
        comp.totalWireBytes <= comp.ceiling.totalWireBytes &&
        comp.totalDecodedBytes <= comp.ceiling.totalDecodedBytes &&
        modeFailing.length === 0;
      sections.push(
        `| ${modeLabel(mode)} | ${formatBytes(comp.totalWireBytes)} (${formatBytes(comp.rxWireBytes)} / ${formatBytes(comp.txWireBytes)}) | ${formatBytes(comp.ceiling.totalWireBytes)} | ${formatBytes(comp.totalDecodedBytes)} | ${formatBytes(comp.ceiling.totalDecodedBytes)} | ${ok ? "PASS" : "FAIL"} |`,
      );
    }

    sections.push(
      "",
      "| Mode | Bucket | Weight | Weighted wire | Weighted RX / TX | Weighted decoded |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
    );
    for (const mode of MODES) {
      for (const bucket of snapshot.server.modes[mode].buckets) {
        sections.push(
          `| ${modeLabel(mode)} | ${bucket.label} | ${bucket.weight}x | ${formatBytes(bucket.weighted.totalWireBytes)} | ${formatBytes(bucket.weighted.rxWireBytes)} / ${formatBytes(bucket.weighted.txWireBytes)} | ${formatBytes(bucket.weighted.totalDecodedBytes)} |`,
        );
      }
    }

    if (failingScenarios.length > 0) {
      sections.push(
        "",
        "#### Failing scenarios",
        "",
        "| Mode | Scenario | Wire | Wire ceiling | Decoded | Decoded ceiling | Status |",
        "| --- | --- | ---: | ---: | ---: | ---: | --- |",
      );
      for (const { mode, scenario } of failingScenarios) {
        sections.push(
          `| ${modeLabel(mode)} | ${scenario.id} | ${formatBytes(scenario.totalWireBytes)} | ${formatBytes(scenario.ceiling.totalWireBytes)} | ${formatBytes(scenario.totalDecodedBytes)} | ${formatBytes(scenario.ceiling.totalDecodedBytes)} | FAIL |`,
        );
      }
    }
  }

  if (snapshot.client) {
    sections.push(
      "",
      "### Client wire efficiency",
      "",
      "| Metric | Observed | Ceiling | Status |",
      "| --- | ---: | ---: | --- |",
    );
    for (const metric of snapshot.client.metrics) {
      const ok = metric.observed <= metric.ceiling;
      sections.push(
        `| ${metric.label} | ${formatValue(metric.observed, metric.unit)} | ${formatValue(metric.ceiling, metric.unit)} | ${ok ? "PASS" : "FAIL"} |`,
      );
    }
  }

  return `${sections.join("\n")}\n`;
}

export interface WireComparisonResult {
  readonly markdown: string;
  readonly hasCeilingViolation: boolean;
  readonly hasRegression: boolean;
}

export function compareWireSnapshots(
  before: WireSnapshot,
  after: WireSnapshot,
  options: { readonly all?: boolean } = {},
): WireComparisonResult {
  const showAll = options.all === true;
  const lines: string[] = ["## Wire transfer comparison (before -> after)"];
  let hasCeilingViolation = false;
  let hasRegression = false;

  if (after.server) {
    lines.push(
      "",
      "### Server composite (RX + TX)",
      "",
      "| Mode | Metric | Before | After | Delta | Ceiling | Status |",
      "| --- | --- | ---: | ---: | ---: | ---: | --- |",
    );
    for (const mode of MODES) {
      const afterComp = after.server.modes[mode].composite;
      const beforeComp = before.server?.modes[mode].composite;
      const wirePass = afterComp.totalWireBytes <= afterComp.ceiling.totalWireBytes;
      const decodedPass = afterComp.totalDecodedBytes <= afterComp.ceiling.totalDecodedBytes;
      if (!wirePass || !decodedPass) hasCeilingViolation = true;
      const compositeNoiseFloor =
        after.server.modes[mode].buckets.reduce((sum, bucket) => sum + bucket.weight, 0) * 64;
      if (
        beforeComp &&
        ((mode === "uncompressed" && afterComp.totalWireBytes > beforeComp.totalWireBytes) ||
          (mode === "remote" &&
            afterComp.totalWireBytes > beforeComp.totalWireBytes &&
            !isRemoteNoise(
              beforeComp.totalWireBytes,
              afterComp.totalWireBytes,
              compositeNoiseFloor,
            )) ||
          afterComp.totalDecodedBytes > beforeComp.totalDecodedBytes)
      ) {
        hasRegression = true;
      }

      lines.push(
        `| ${modeLabel(mode)} | Composite wire (RX + TX) | ${beforeComp ? formatBytes(beforeComp.totalWireBytes) : "—"} | ${formatBytes(afterComp.totalWireBytes)} | ${formatDelta(afterComp.totalWireBytes, beforeComp?.totalWireBytes, "bytes")} | ${formatBytes(afterComp.ceiling.totalWireBytes)} | ${wirePass ? "PASS" : "FAIL"} |`,
      );
      lines.push(
        `| ${modeLabel(mode)} | Composite decoded | ${beforeComp ? formatBytes(beforeComp.totalDecodedBytes) : "—"} | ${formatBytes(afterComp.totalDecodedBytes)} | ${formatDelta(afterComp.totalDecodedBytes, beforeComp?.totalDecodedBytes, "bytes")} | ${formatBytes(afterComp.ceiling.totalDecodedBytes)} | ${decodedPass ? "PASS" : "FAIL"} |`,
      );
    }

    lines.push(
      "",
      "### Weighted session buckets",
      "",
      "| Mode | Bucket | Before wire | After wire | Delta | After RX / TX |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
    );
    for (const mode of MODES) {
      const beforeBuckets = new Map(
        (before.server?.modes[mode].buckets ?? []).map((b) => [b.id, b]),
      );
      const afterBucketIds = new Set<string>();
      for (const bucket of after.server.modes[mode].buckets) {
        afterBucketIds.add(bucket.id);
        const prev = beforeBuckets.get(bucket.id);
        if (
          prev !== undefined &&
          (bucket.weight !== prev.weight ||
            (mode === "uncompressed" &&
              bucket.weighted.totalWireBytes > prev.weighted.totalWireBytes) ||
            (mode === "remote" &&
              bucket.raw.totalWireBytes > prev.raw.totalWireBytes &&
              !isRemoteNoise(prev.raw.totalWireBytes, bucket.raw.totalWireBytes)) ||
            bucket.weighted.totalDecodedBytes > prev.weighted.totalDecodedBytes)
        ) {
          hasRegression = true;
        }
        lines.push(
          `| ${modeLabel(mode)} | ${bucket.label} (${bucket.weight}x) | ${prev ? formatBytes(prev.weighted.totalWireBytes) : "—"} | ${formatBytes(bucket.weighted.totalWireBytes)} | ${formatDelta(bucket.weighted.totalWireBytes, prev?.weighted.totalWireBytes, "bytes")} | ${formatBytes(bucket.weighted.rxWireBytes)} / ${formatBytes(bucket.weighted.txWireBytes)} |`,
        );
      }
      for (const prev of before.server?.modes[mode].buckets ?? []) {
        if (!afterBucketIds.has(prev.id)) {
          hasRegression = true;
          lines.push(
            `| ${modeLabel(mode)} | ${prev.label} (${prev.weight}x) | ${formatBytes(prev.weighted.totalWireBytes)} | MISSING | — | — |`,
          );
        }
      }
    }

    interface ScenarioDiffRow {
      readonly sortDelta: number;
      readonly line: string;
    }
    const scenarioRows: ScenarioDiffRow[] = [];
    for (const mode of MODES) {
      const beforeScenarios = new Map<string, WireScenario>(
        (before.server?.modes[mode].buckets ?? []).flatMap((b) =>
          b.scenarios.map((s) => [s.id, s] as const),
        ),
      );
      const afterScenarioIds = new Set<string>();
      for (const bucket of after.server.modes[mode].buckets) {
        for (const scenario of bucket.scenarios) {
          afterScenarioIds.add(scenario.id);
          const prev = beforeScenarios.get(scenario.id);
          const pass =
            scenario.totalWireBytes <= scenario.ceiling.totalWireBytes &&
            scenario.totalDecodedBytes <= scenario.ceiling.totalDecodedBytes;
          if (!pass) hasCeilingViolation = true;
          const wireChanged =
            prev !== undefined &&
            (mode === "uncompressed"
              ? scenario.totalWireBytes !== prev.totalWireBytes
              : !isRemoteNoise(prev.totalWireBytes, scenario.totalWireBytes));
          const decodedChanged =
            prev !== undefined && scenario.totalDecodedBytes !== prev.totalDecodedBytes;
          if (
            prev !== undefined &&
            ((wireChanged && scenario.totalWireBytes > prev.totalWireBytes) ||
              scenario.totalDecodedBytes > prev.totalDecodedBytes)
          ) {
            hasRegression = true;
          }
          if (showAll || prev === undefined || !pass || wireChanged || decodedChanged) {
            const sortDelta =
              prev === undefined
                ? scenario.totalWireBytes
                : Math.abs(scenario.totalWireBytes - prev.totalWireBytes) +
                  Math.abs(scenario.totalDecodedBytes - prev.totalDecodedBytes);
            scenarioRows.push({
              sortDelta,
              line: `| ${modeLabel(mode)} | ${scenario.id} | ${prev ? formatBytes(prev.totalWireBytes) : "—"} | ${formatBytes(scenario.totalWireBytes)} | ${formatDelta(scenario.totalWireBytes, prev?.totalWireBytes, "bytes")} | ${formatDelta(scenario.totalDecodedBytes, prev?.totalDecodedBytes, "bytes")} | ${pass ? "PASS" : "FAIL"} |`,
            });
          }
        }
      }
      for (const prev of beforeScenarios.values()) {
        if (!afterScenarioIds.has(prev.id)) {
          hasRegression = true;
          scenarioRows.push({
            sortDelta: Number.MAX_SAFE_INTEGER,
            line: `| ${modeLabel(mode)} | ${prev.id} | ${formatBytes(prev.totalWireBytes)} | MISSING | — | — | FAIL |`,
          });
        }
      }
    }

    lines.push("", `### ${showAll ? "All" : "Changed or failing"} scenarios`);
    if (scenarioRows.length === 0) {
      lines.push("", "No scenario changed beyond compression noise or exceeded a ceiling.");
    } else {
      scenarioRows.sort((left, right) => right.sortDelta - left.sortDelta);
      lines.push(
        "",
        "| Mode | Scenario | Before wire | After wire | Wire delta | Decoded delta | Status |",
        "| --- | --- | ---: | ---: | ---: | ---: | --- |",
        ...scenarioRows.map((row) => row.line),
      );
    }
  }

  if (after.client) {
    const beforeMetrics = new Map((before.client?.metrics ?? []).map((m) => [m.id, m]));
    lines.push(
      "",
      "### Client wire efficiency",
      "",
      "| Metric | Before | After | Delta | Ceiling | Status |",
      "| --- | ---: | ---: | ---: | ---: | --- |",
    );
    for (const metric of after.client.metrics) {
      const prev = beforeMetrics.get(metric.id);
      const prevObserved = prev?.unit === metric.unit ? prev.observed : undefined;
      const pass = metric.observed <= metric.ceiling;
      if (!pass) hasCeilingViolation = true;
      if (prevObserved !== undefined && metric.observed > prevObserved) {
        hasRegression = true;
      }
      lines.push(
        `| ${metric.label} | ${prevObserved === undefined ? "—" : formatValue(prevObserved, metric.unit)} | ${formatValue(metric.observed, metric.unit)} | ${formatDelta(metric.observed, prevObserved, metric.unit)} | ${formatValue(metric.ceiling, metric.unit)} | ${pass ? "PASS" : "FAIL"} |`,
      );
    }
    const afterIds = new Set(after.client.metrics.map((m) => m.id));
    for (const prev of before.client?.metrics ?? []) {
      if (!afterIds.has(prev.id)) {
        hasRegression = true;
        lines.push(
          `| ${prev.label} | ${formatValue(prev.observed, prev.unit)} | MISSING | — | ${formatValue(prev.ceiling, prev.unit)} | FAIL |`,
        );
      }
    }
  } else if (before.client) {
    hasRegression = true;
    lines.push("", "### Client wire efficiency", "", "Missing from candidate snapshot.");
  }

  if (!after.server && before.server) {
    hasRegression = true;
    lines.push("", "### Server composite (RX + TX)", "", "Missing from candidate snapshot.");
  }

  return {
    markdown: `${lines.join("\n")}\n`,
    hasCeilingViolation,
    hasRegression,
  };
}

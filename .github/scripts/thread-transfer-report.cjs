const fs = require("node:fs");
const path = require("node:path");

const ARTIFACT_NAME = "thread-transfer-results";
const RESULT_FILE = "thread-transfer-result.json";
const SCENARIOS_FILE = "thread-transfer-scenarios.json";
const WIRE_ARTIFACT_NAME = "wire-transfer-benchmark-results";
const WIRE_RESULT_FILE = "wire-transfer-benchmark.json";
const CLIENT_WIRE_ARTIFACT_NAME = "client-wire-benchmark-results";
const CLIENT_WIRE_RESULT_FILE = "client-wire-benchmark.json";
const COMMENT_MARKER = "<!-- t3-thread-transfer-report -->";
const PROVIDERS = ["codex", "claudeAgent"];
const WIRE_MODES = ["remote", "uncompressed"];
const MAX_COMMENT_CHARS = 60_000;
const WIRE_TRANSPORTS = ["http-get", "http-post", "http-sse", "ws"];
const WIRE_BYTE_TOTAL_KEYS = [
  "rxWireBytes",
  "txWireBytes",
  "totalWireBytes",
  "rxDecodedBytes",
  "txDecodedBytes",
  "totalDecodedBytes",
];
const WIRE_CEILING_KEYS = ["totalWireBytes", "totalDecodedBytes"];
const WIRE_SCENARIO_KEYS = [
  "bucket",
  "id",
  "label",
  "transport",
  ...WIRE_BYTE_TOTAL_KEYS,
  "rxMessages",
  "txMessages",
  "ceiling",
];
const WIRE_BUCKET_KEYS = ["id", "label", "weight", "raw", "weighted", "scenarios"];
const CLIENT_WIRE_METRIC_KEYS = ["id", "label", "unit", "observed", "ceiling"];
// Canonical required server scenario and client metric IDs so partial artifacts cannot omit coverage.
const REQUIRED_WIRE_SCENARIO_IDS = [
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
  "resume-idle-thread",
  "resume-short-turn",
  "terminal-burst-and-reattach",
  "vcs-status-stream",
  "review-diff-preview",
  "projects-list-entries",
  "pr-diff-http",
  "sse-event-stream",
  "telemetry-history-poll",
];
const REQUIRED_CLIENT_WIRE_METRIC_IDS = [
  "lifecycle-subscriptions-on-connect",
  "diff-patch-refetches-on-unchanged-preview",
  "command-unbounded-projection-prefetches",
  "ws-client-acks-per-50-chunks",
  "ws-client-ack-payload-bytes-per-50-chunks",
  "thread-visit-dispatches-per-60s-stream",
  "pr-unrelated-refresh-refetches",
];
const OBSERVED_KEYS = [
  "totalWireBytes",
  "threadSnapshotWireBytes",
  "threadSnapshotDecodedBytes",
  "measuredTurnWebSocketWireBytes",
  "measuredTurnWebSocketDecodedBytes",
  "measuredTurnWebSocketMessages",
];
const CEILING_KEYS = [
  "totalWireBytes",
  "threadSnapshotWireBytes",
  "measuredTurnWebSocketWireBytes",
  "measuredTurnWebSocketDecodedBytes",
  "measuredTurnWebSocketMessages",
];
const SCENARIO_KEYS = [
  "id",
  "historyTurns",
  "historyCommandToolsPerTurn",
  "historyMcpResultBytes",
  "measuredCommandTools",
  "measuredMcpResultBytes",
];

const SCENARIO_ROW_KEYS = ["phase", "metric", "unit", "observed", "ceiling"];
// These labels come from the PR and reach a comment the bot posts: no markup, links or mentions.
// GitHub still links plain text such as `GH-26`, so they are rendered as code spans.
const SCENARIO_LABEL = /^[A-Za-z0-9][A-Za-z0-9 ,-]{0,79}$/;
const IDENTIFIER_LABEL = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SCENARIO_ROWS = 100;
const MAX_WIRE_BUCKETS = 20;
const MAX_WIRE_SCENARIOS_PER_BUCKET = 50;
const MAX_CLIENT_WIRE_METRICS = 50;

function resultShaMarker(sha) {
  return `<!-- t3-thread-transfer-result-sha:${sha} -->`;
}

function resultCoverageMarker(sha, coverage) {
  return `<!-- t3-thread-transfer-coverage:${sha}:${coverage.thread ? 1 : 0}${coverage.wire ? 1 : 0}${coverage.client ? 1 : 0} -->`;
}

function parseCoverageFromBody(body, sha) {
  if (!body) return null;
  const escapedSha = sha.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `<!-- t3-thread-transfer-coverage:${escapedSha}:([01])([01])([01]) -->`,
  ).exec(body);
  if (match) {
    return { thread: match[1] === "1", wire: match[2] === "1", client: match[3] === "1" };
  }
  // Legacy comments with only resultShaMarker always came from thread-transfer-results.
  if (body.includes(resultShaMarker(sha))) {
    return { thread: true, wire: false, client: false };
  }
  return null;
}

function countCoverageSuites(coverage) {
  return Number(coverage.thread) + Number(coverage.wire) + Number(coverage.client);
}

function dropsCoverageSuite(incoming, existing) {
  return (
    (existing.thread && !incoming.thread) ||
    (existing.wire && !incoming.wire) ||
    (existing.client && !incoming.client)
  );
}

function shouldPreserveExistingSameShaCoverage(incoming, existing, incomingConclusion) {
  const incomingCount = countCoverageSuites(incoming);
  const existingCount = countCoverageSuites(existing);
  if (incomingCount < existingCount) return true;
  return dropsCoverageSuite(incoming, existing) && incomingConclusion !== "success";
}

function assertObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function assertExactKeys(value, expected, label) {
  assertObject(value, label);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${label} has unexpected fields`);
  }
}

function assertMetric(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) {
    throw new Error(`${label} must be a non-negative safe integer below 1,000,000,000`);
  }
}

function validateResult(value) {
  assertExactKeys(value, ["schemaVersion", "scenario", "providers"], "result");
  if (value.schemaVersion !== 1) {
    throw new Error("result.schemaVersion must be 1");
  }

  assertExactKeys(value.scenario, SCENARIO_KEYS, "result.scenario");
  if (!["thread-transfer-v1", "thread-transfer-v2"].includes(value.scenario.id)) {
    throw new Error("result.scenario.id is not supported");
  }
  for (const key of SCENARIO_KEYS.slice(1)) {
    assertMetric(value.scenario[key], `result.scenario.${key}`);
  }

  assertExactKeys(value.providers, PROVIDERS, "result.providers");
  for (const provider of PROVIDERS) {
    const entry = value.providers[provider];
    assertExactKeys(entry, ["observed", "ceiling"], `result.providers.${provider}`);
    assertExactKeys(entry.observed, OBSERVED_KEYS, `result.providers.${provider}.observed`);
    assertExactKeys(entry.ceiling, CEILING_KEYS, `result.providers.${provider}.ceiling`);
    for (const key of OBSERVED_KEYS) {
      assertMetric(entry.observed[key], `result.providers.${provider}.observed.${key}`);
    }
    for (const key of CEILING_KEYS) {
      assertMetric(entry.ceiling[key], `result.providers.${provider}.ceiling.${key}`);
    }
  }

  return value;
}

function validateScenarios(value) {
  assertExactKeys(value, ["schemaVersion", "providers"], "scenarios");
  if (value.schemaVersion !== 1) {
    throw new Error("scenarios.schemaVersion must be 1");
  }
  assertExactKeys(value.providers, PROVIDERS, "scenarios.providers");
  for (const provider of PROVIDERS) {
    const rows = value.providers[provider];
    if (!Array.isArray(rows) || rows.length > MAX_SCENARIO_ROWS) {
      throw new Error(
        `scenarios.providers.${provider} must list at most ${MAX_SCENARIO_ROWS} rows`,
      );
    }
    const seen = new Set();
    for (const [index, row] of rows.entries()) {
      const label = `scenarios.providers.${provider}[${index}]`;
      assertExactKeys(row, SCENARIO_ROW_KEYS, label);
      for (const key of ["phase", "metric"]) {
        if (typeof row[key] !== "string" || !SCENARIO_LABEL.test(row[key])) {
          throw new Error(`${label}.${key} must be a short plain label`);
        }
      }
      if (row.unit !== "bytes" && row.unit !== "count") {
        throw new Error(`${label}.unit must be bytes or count`);
      }
      assertMetric(row.observed, `${label}.observed`);
      assertMetric(row.ceiling, `${label}.ceiling`);
      const key = scenarioKey(row);
      if (seen.has(key)) throw new Error(`${label} repeats an earlier row`);
      seen.add(key);
    }
  }
  return value;
}

function assertByteTotals(value, label) {
  assertExactKeys(value, WIRE_BYTE_TOTAL_KEYS, label);
  for (const key of WIRE_BYTE_TOTAL_KEYS) {
    assertMetric(value[key], `${label}.${key}`);
  }
}

function assertWireCeiling(value, label) {
  assertExactKeys(value, WIRE_CEILING_KEYS, label);
  for (const key of WIRE_CEILING_KEYS) {
    assertMetric(value[key], `${label}.${key}`);
  }
}

function validateWireBenchmark(value) {
  assertExactKeys(value, ["schemaVersion", "modes"], "wireBenchmark");
  if (value.schemaVersion !== 1) {
    throw new Error("wireBenchmark.schemaVersion must be 1");
  }
  assertExactKeys(value.modes, WIRE_MODES, "wireBenchmark.modes");
  const scenarioIdsByMode = new Map();
  for (const mode of WIRE_MODES) {
    const modeLabel = `wireBenchmark.modes.${mode}`;
    const summary = value.modes[mode];
    assertExactKeys(summary, ["mode", "buckets", "composite"], modeLabel);
    if (summary.mode !== mode) {
      throw new Error(`${modeLabel}.mode must equal ${mode}`);
    }
    assertExactKeys(
      summary.composite,
      [...WIRE_BYTE_TOTAL_KEYS, "ceiling"],
      `${modeLabel}.composite`,
    );
    for (const key of WIRE_BYTE_TOTAL_KEYS) {
      assertMetric(summary.composite[key], `${modeLabel}.composite.${key}`);
    }
    assertWireCeiling(summary.composite.ceiling, `${modeLabel}.composite.ceiling`);

    if (
      !Array.isArray(summary.buckets) ||
      summary.buckets.length === 0 ||
      summary.buckets.length > MAX_WIRE_BUCKETS
    ) {
      throw new Error(`${modeLabel}.buckets must list 1 to ${MAX_WIRE_BUCKETS} buckets`);
    }
    const seenBuckets = new Set();
    const seenScenarios = new Set();
    const expectedComposite = Object.fromEntries(WIRE_BYTE_TOTAL_KEYS.map((key) => [key, 0]));
    for (const [bucketIndex, bucket] of summary.buckets.entries()) {
      const bucketLabel = `${modeLabel}.buckets[${bucketIndex}]`;
      assertExactKeys(bucket, WIRE_BUCKET_KEYS, bucketLabel);
      if (typeof bucket.id !== "string" || !IDENTIFIER_LABEL.test(bucket.id)) {
        throw new Error(`${bucketLabel}.id must be a short lowercase identifier`);
      }
      if (seenBuckets.has(bucket.id)) {
        throw new Error(`${bucketLabel}.id repeats an earlier bucket`);
      }
      seenBuckets.add(bucket.id);
      if (typeof bucket.label !== "string" || !SCENARIO_LABEL.test(bucket.label)) {
        throw new Error(`${bucketLabel}.label must be a short plain label`);
      }
      if (!Number.isSafeInteger(bucket.weight) || bucket.weight <= 0 || bucket.weight > 1_000) {
        throw new Error(`${bucketLabel}.weight must be a positive safe integer up to 1,000`);
      }
      assertByteTotals(bucket.raw, `${bucketLabel}.raw`);
      assertByteTotals(bucket.weighted, `${bucketLabel}.weighted`);

      if (
        !Array.isArray(bucket.scenarios) ||
        bucket.scenarios.length === 0 ||
        bucket.scenarios.length > MAX_WIRE_SCENARIOS_PER_BUCKET
      ) {
        throw new Error(
          `${bucketLabel}.scenarios must list 1 to ${MAX_WIRE_SCENARIOS_PER_BUCKET} scenarios`,
        );
      }
      const expectedRaw = Object.fromEntries(WIRE_BYTE_TOTAL_KEYS.map((key) => [key, 0]));
      for (const [scenarioIndex, scenario] of bucket.scenarios.entries()) {
        const sLabel = `${bucketLabel}.scenarios[${scenarioIndex}]`;
        assertExactKeys(scenario, WIRE_SCENARIO_KEYS, sLabel);
        if (scenario.bucket !== bucket.id) {
          throw new Error(`${sLabel}.bucket must match parent bucket id`);
        }
        if (typeof scenario.id !== "string" || !IDENTIFIER_LABEL.test(scenario.id)) {
          throw new Error(`${sLabel}.id must be a short lowercase identifier`);
        }
        if (seenScenarios.has(scenario.id)) {
          throw new Error(`${sLabel}.id repeats an earlier scenario`);
        }
        seenScenarios.add(scenario.id);
        if (typeof scenario.label !== "string" || !SCENARIO_LABEL.test(scenario.label)) {
          throw new Error(`${sLabel}.label must be a short plain label`);
        }
        if (!WIRE_TRANSPORTS.includes(scenario.transport)) {
          throw new Error(`${sLabel}.transport is not supported`);
        }
        for (const key of WIRE_BYTE_TOTAL_KEYS) {
          assertMetric(scenario[key], `${sLabel}.${key}`);
          expectedRaw[key] += scenario[key];
        }
        if (scenario.totalWireBytes !== scenario.rxWireBytes + scenario.txWireBytes) {
          throw new Error(`${sLabel}.totalWireBytes must equal rxWireBytes + txWireBytes`);
        }
        if (scenario.totalDecodedBytes !== scenario.rxDecodedBytes + scenario.txDecodedBytes) {
          throw new Error(`${sLabel}.totalDecodedBytes must equal rxDecodedBytes + txDecodedBytes`);
        }
        assertMetric(scenario.rxMessages, `${sLabel}.rxMessages`);
        assertMetric(scenario.txMessages, `${sLabel}.txMessages`);
        assertWireCeiling(scenario.ceiling, `${sLabel}.ceiling`);
      }
      for (const key of WIRE_BYTE_TOTAL_KEYS) {
        if (bucket.raw[key] !== expectedRaw[key]) {
          throw new Error(`${bucketLabel}.raw.${key} does not match scenario sum`);
        }
        const expectedWeighted = expectedRaw[key] * bucket.weight;
        if (bucket.weighted[key] !== expectedWeighted) {
          throw new Error(`${bucketLabel}.weighted.${key} does not match raw * weight`);
        }
        expectedComposite[key] += expectedWeighted;
      }
    }
    for (const key of WIRE_BYTE_TOTAL_KEYS) {
      if (summary.composite[key] !== expectedComposite[key]) {
        throw new Error(`${modeLabel}.composite.${key} does not match weighted bucket sum`);
      }
    }
    const missingRequired = REQUIRED_WIRE_SCENARIO_IDS.filter((id) => !seenScenarios.has(id));
    if (missingRequired.length > 0) {
      throw new Error(
        `${modeLabel} is missing required scenario(s): ${missingRequired.join(", ")}`,
      );
    }
    scenarioIdsByMode.set(mode, seenScenarios);
  }
  const remoteIds = scenarioIdsByMode.get("remote");
  const uncompressedIds = scenarioIdsByMode.get("uncompressed");
  if (
    remoteIds.size !== uncompressedIds.size ||
    [...remoteIds].some((id) => !uncompressedIds.has(id))
  ) {
    throw new Error("wireBenchmark modes must contain identical scenario ids");
  }
  return value;
}

function validateClientWireBenchmark(value) {
  assertExactKeys(value, ["schemaVersion", "metrics"], "clientWireBenchmark");
  if (value.schemaVersion !== 1) {
    throw new Error("clientWireBenchmark.schemaVersion must be 1");
  }
  if (
    !Array.isArray(value.metrics) ||
    value.metrics.length === 0 ||
    value.metrics.length > MAX_CLIENT_WIRE_METRICS
  ) {
    throw new Error(
      `clientWireBenchmark.metrics must list 1 to ${MAX_CLIENT_WIRE_METRICS} metrics`,
    );
  }
  const seen = new Set();
  for (const [index, metric] of value.metrics.entries()) {
    const label = `clientWireBenchmark.metrics[${index}]`;
    assertExactKeys(metric, CLIENT_WIRE_METRIC_KEYS, label);
    if (typeof metric.id !== "string" || !IDENTIFIER_LABEL.test(metric.id)) {
      throw new Error(`${label}.id must be a short lowercase identifier`);
    }
    if (seen.has(metric.id)) {
      throw new Error(`${label}.id repeats an earlier metric`);
    }
    seen.add(metric.id);
    if (typeof metric.label !== "string" || !SCENARIO_LABEL.test(metric.label)) {
      throw new Error(`${label}.label must be a short plain label`);
    }
    if (metric.unit !== "bytes" && metric.unit !== "count") {
      throw new Error(`${label}.unit must be bytes or count`);
    }
    assertMetric(metric.observed, `${label}.observed`);
    assertMetric(metric.ceiling, `${label}.ceiling`);
  }
  const missingRequired = REQUIRED_CLIENT_WIRE_METRIC_IDS.filter((id) => !seen.has(id));
  if (missingRequired.length > 0) {
    throw new Error(
      `clientWireBenchmark.metrics is missing required client wire metric(s): ${missingRequired.join(", ")}`,
    );
  }
  return value;
}

function scenarioKey(row) {
  return `${row.phase}|${row.metric}`;
}

function readArtifactFile(directory, name, validate, maxBytes = 64 * 1_024) {
  if (!directory) return undefined;
  const file = path.join(directory, name);
  if (!fs.existsSync(file)) return undefined;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new Error(
      `${name} must be a regular file smaller than ${Math.round(maxBytes / 1024)} KiB`,
    );
  }
  return validate(JSON.parse(fs.readFileSync(file, "utf8")));
}

function readResult(directory) {
  return readArtifactFile(directory, RESULT_FILE, validateResult);
}

// Older runs upload only the result file, so a run without scenarios is still a valid run.
function readScenarios(directory) {
  return readArtifactFile(directory, SCENARIOS_FILE, validateScenarios);
}

function readWireBenchmark(directory) {
  return readArtifactFile(directory, WIRE_RESULT_FILE, validateWireBenchmark, 128 * 1_024);
}

function readClientWireBenchmark(directory) {
  return readArtifactFile(directory, CLIENT_WIRE_RESULT_FILE, validateClientWireBenchmark);
}

function formatBytes(bytes) {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes >= 1_024 * 1_024) return `${(bytes / 1_024 / 1_024).toFixed(2)} MiB`;
  return `${(bytes / 1_024).toFixed(1)} KiB`;
}

function formatValue(value, kind) {
  return kind === "bytes" ? formatBytes(value) : value.toLocaleString("en-US");
}

function formatImpact(current, baseline, kind) {
  if (baseline === undefined) return "—";
  const delta = current - baseline;
  const prefix = delta > 0 ? "+" : delta < 0 ? "−" : "";
  const magnitude = formatValue(Math.abs(delta), kind);
  const percent =
    baseline === 0 ? "" : ` (${prefix}${Math.abs((delta / baseline) * 100).toFixed(1)}%)`;
  return `${prefix}${magnitude}${percent}`;
}

function sameScenario(left, right) {
  return SCENARIO_KEYS.every((key) => left[key] === right[key]);
}

const METRICS = [
  { key: "totalWireBytes", label: "Total thread wire", kind: "bytes" },
  { key: "threadSnapshotWireBytes", label: "Thread snapshot wire", kind: "bytes" },
  {
    key: "measuredTurnWebSocketWireBytes",
    label: "Live turn WebSocket wire",
    kind: "bytes",
  },
  {
    key: "measuredTurnWebSocketDecodedBytes",
    label: "Live turn WebSocket decoded",
    kind: "bytes",
  },
  { key: "measuredTurnWebSocketMessages", label: "Live turn messages", kind: "messages" },
];

function providerLabel(provider) {
  return provider === "codex" ? "Codex" : "Claude";
}

/**
 * The scenario rows of a run against the same rows on `main`. Rows that fail or differ from
 * `main` are listed in the open; the full table is collapsed below them.
 */
function renderScenarios(current, baseline, ceilingChanges) {
  if (!current) return { lines: [], failed: false };
  const header = [
    "| Provider | Scenario | Metric | Main baseline | This PR | Impact | PR ceiling | |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | --- |",
  ];
  const all = [];
  const notable = [];
  let failed = false;
  let withoutBaseline = 0;

  for (const provider of PROVIDERS) {
    const baselineRows = new Map(
      (baseline?.providers[provider] ?? []).map((row) => [scenarioKey(row), row]),
    );
    for (const row of current.providers[provider]) {
      const before = baselineRows.get(scenarioKey(row));
      const beforeObserved = before?.unit === row.unit ? before.observed : undefined;
      const pass = row.observed <= row.ceiling;
      failed ||= !pass;
      if (beforeObserved === undefined) withoutBaseline += 1;
      const line = `| ${providerLabel(provider)} | \`${row.phase}\` | \`${row.metric}\` | ${beforeObserved === undefined ? "—" : formatValue(beforeObserved, row.unit)} | ${formatValue(row.observed, row.unit)} | ${formatImpact(row.observed, beforeObserved, row.unit)} | ${formatValue(row.ceiling, row.unit)} | ${pass ? "✅" : "❌"} |`;
      all.push(line);
      if (!pass || (beforeObserved !== undefined && beforeObserved !== row.observed)) {
        notable.push(line);
      }
      if (beforeObserved !== undefined && before.ceiling !== row.ceiling) {
        ceilingChanges.push(
          `- ${providerLabel(provider)} \`${row.phase}\` \`${row.metric}\`: ${formatValue(before.ceiling, row.unit)} → ${formatValue(row.ceiling, row.unit)}`,
        );
      }
    }
  }

  const compared = all.length - withoutBaseline;
  const summary = !baseline
    ? `No \`main\` baseline exists yet for these ${all.length} scenario measurements.`
    : [
        notable.length > 0
          ? `${notable.length} of ${all.length} scenario measurements changed or failed.`
          : `${compared === all.length ? "All " : ""}${compared} scenario measurements match \`main\`.`,
        ...(withoutBaseline > 0 ? [`${withoutBaseline} have no \`main\` baseline.`] : []),
      ].join(" ");
  return {
    failed,
    lines: [
      "### Other scenarios",
      "",
      summary,
      ...(notable.length > 0 ? ["", ...header, ...notable] : []),
      "",
      "<details>",
      `<summary>All ${all.length} scenario measurements</summary>`,
      "",
      ...header,
      ...all,
      "",
      "</details>",
      "",
    ],
  };
}

function wireModeLabel(mode) {
  return mode === "remote" ? "Remote" : "Uncompressed";
}

function isWireScenarioChangeNotable(mode, current, before) {
  if (!before) return false;
  if (current.totalDecodedBytes !== before.totalDecodedBytes) return true;
  const wireDelta = Math.abs(current.totalWireBytes - before.totalWireBytes);
  if (mode === "uncompressed") return wireDelta > 0;
  // Remote permessage-deflate / gzip fluctuates slightly across runs; surface real shifts only.
  return wireDelta > Math.max(64, Math.round(before.totalWireBytes * 0.01));
}

function renderWireBenchmark(current, baseline, ceilingChanges) {
  if (!current) return { lines: [], failed: false, ceilingFailed: false, missingCoverage: false };
  const compositeRows = [];
  const rxTxLines = [];
  const bucketRows = [];
  const allScenarios = [];
  const notableScenarios = [];
  let ceilingFailed = false;
  let missingCoverage = false;
  let withoutBaseline = 0;

  for (const mode of WIRE_MODES) {
    const modeCurrent = current.modes[mode];
    const modeBaseline = baseline?.modes[mode];
    const modeName = wireModeLabel(mode);
    const comp = modeCurrent.composite;
    const baseComp = modeBaseline?.composite;
    const wirePass = comp.totalWireBytes <= comp.ceiling.totalWireBytes;
    const decodedPass = comp.totalDecodedBytes <= comp.ceiling.totalDecodedBytes;
    ceilingFailed ||= !wirePass || !decodedPass;

    compositeRows.push(
      `| ${modeName} | Composite wire (RX + TX) | ${baseComp === undefined ? "—" : formatBytes(baseComp.totalWireBytes)} | ${formatBytes(comp.totalWireBytes)} | ${formatImpact(comp.totalWireBytes, baseComp?.totalWireBytes, "bytes")} | ${formatBytes(comp.ceiling.totalWireBytes)} | ${wirePass ? "✅" : "❌"} |`,
    );
    compositeRows.push(
      `| ${modeName} | Composite decoded | ${baseComp === undefined ? "—" : formatBytes(baseComp.totalDecodedBytes)} | ${formatBytes(comp.totalDecodedBytes)} | ${formatImpact(comp.totalDecodedBytes, baseComp?.totalDecodedBytes, "bytes")} | ${formatBytes(comp.ceiling.totalDecodedBytes)} | ${decodedPass ? "✅" : "❌"} |`,
    );
    rxTxLines.push(
      `${modeName} RX / TX: ${formatBytes(comp.rxWireBytes)} / ${formatBytes(comp.txWireBytes)}`,
    );

    if (baseComp && baseComp.ceiling.totalWireBytes !== comp.ceiling.totalWireBytes) {
      ceilingChanges.push(
        `- ${modeName} composite wire: ${formatBytes(baseComp.ceiling.totalWireBytes)} → ${formatBytes(comp.ceiling.totalWireBytes)}`,
      );
    }
    if (baseComp && baseComp.ceiling.totalDecodedBytes !== comp.ceiling.totalDecodedBytes) {
      ceilingChanges.push(
        `- ${modeName} composite decoded: ${formatBytes(baseComp.ceiling.totalDecodedBytes)} → ${formatBytes(comp.ceiling.totalDecodedBytes)}`,
      );
    }

    const baselineBuckets = new Map((modeBaseline?.buckets ?? []).map((b) => [b.id, b]));
    const baselineScenarios = new Map(
      (modeBaseline?.buckets ?? []).flatMap((b) => b.scenarios.map((s) => [s.id, s])),
    );

    const currentScenarioIds = new Set();
    for (const bucket of modeCurrent.buckets) {
      const beforeBucket = baselineBuckets.get(bucket.id);
      bucketRows.push(
        `| ${modeName} | \`${bucket.label}\` (${bucket.weight}x) | ${beforeBucket === undefined ? "—" : formatBytes(beforeBucket.weighted.totalWireBytes)} | ${formatBytes(bucket.weighted.totalWireBytes)} | ${formatImpact(bucket.weighted.totalWireBytes, beforeBucket?.weighted.totalWireBytes, "bytes")} | ${formatBytes(bucket.weighted.rxWireBytes)} / ${formatBytes(bucket.weighted.txWireBytes)} |`,
      );

      for (const scenario of bucket.scenarios) {
        currentScenarioIds.add(scenario.id);
        const before = baselineScenarios.get(scenario.id);
        const sWirePass = scenario.totalWireBytes <= scenario.ceiling.totalWireBytes;
        const sDecodedPass = scenario.totalDecodedBytes <= scenario.ceiling.totalDecodedBytes;
        const pass = sWirePass && sDecodedPass;
        ceilingFailed ||= !pass;
        if (before === undefined) withoutBaseline += 1;

        const statusCell = pass
          ? "✅"
          : !sWirePass && !sDecodedPass
            ? `❌ wire & decoded (>${formatBytes(scenario.ceiling.totalDecodedBytes)})`
            : !sWirePass
              ? "❌ wire"
              : `❌ decoded (>${formatBytes(scenario.ceiling.totalDecodedBytes)})`;
        const line = `| ${modeName} | \`${scenario.label}\` | ${before === undefined ? "—" : formatBytes(before.totalWireBytes)} | ${formatBytes(scenario.totalWireBytes)} (${formatBytes(scenario.rxWireBytes)}/${formatBytes(scenario.txWireBytes)}) | ${formatImpact(scenario.totalWireBytes, before?.totalWireBytes, "bytes")} | ${formatBytes(scenario.totalDecodedBytes)} | ${formatBytes(scenario.ceiling.totalWireBytes)} | ${statusCell} |`;
        allScenarios.push(line);
        if (!pass || isWireScenarioChangeNotable(mode, scenario, before)) {
          notableScenarios.push(line);
        }
        if (before && before.ceiling.totalWireBytes !== scenario.ceiling.totalWireBytes) {
          ceilingChanges.push(
            `- ${modeName} \`${scenario.id}\` wire: ${formatBytes(before.ceiling.totalWireBytes)} → ${formatBytes(scenario.ceiling.totalWireBytes)}`,
          );
        }
        if (before && before.ceiling.totalDecodedBytes !== scenario.ceiling.totalDecodedBytes) {
          ceilingChanges.push(
            `- ${modeName} \`${scenario.id}\` decoded: ${formatBytes(before.ceiling.totalDecodedBytes)} → ${formatBytes(scenario.ceiling.totalDecodedBytes)}`,
          );
        }
      }
    }
    for (const before of baselineScenarios.values()) {
      if (!currentScenarioIds.has(before.id)) {
        missingCoverage = true;
        const line = `| ${modeName} | \`${before.label}\` | ${formatBytes(before.totalWireBytes)} | MISSING | — | — | ${formatBytes(before.ceiling.totalWireBytes)} | ❌ missing |`;
        allScenarios.push(line);
        notableScenarios.push(line);
      }
    }
  }

  const scenarioHeader = [
    "| Mode | Scenario | Main wire | This PR (RX/TX) | Wire impact | Decoded | Wire ceiling | |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  const compared = allScenarios.length - withoutBaseline;
  const scenarioSummary = !baseline
    ? `No \`main\` baseline exists yet for these ${allScenarios.length} wire scenarios.`
    : [
        notableScenarios.length > 0
          ? `${notableScenarios.length} of ${allScenarios.length} wire scenarios changed or failed.`
          : `${compared === allScenarios.length ? "All " : ""}${compared} wire scenarios match \`main\`.`,
        ...(withoutBaseline > 0 ? [`${withoutBaseline} have no \`main\` baseline.`] : []),
      ].join(" ");

  return {
    failed: ceilingFailed || missingCoverage,
    ceilingFailed,
    missingCoverage,
    lines: [
      "### Wire transfer benchmark (RX + TX)",
      "",
      "| Mode | Metric | Main baseline | This PR | Impact | PR ceiling | |",
      "| --- | --- | ---: | ---: | ---: | ---: | --- |",
      ...compositeRows,
      "",
      `${rxTxLines.join(" · ")}`,
      "",
      scenarioSummary,
      ...(notableScenarios.length > 0 ? ["", ...scenarioHeader, ...notableScenarios] : []),
      "",
      "<details>",
      `<summary>Weighted session buckets and all ${allScenarios.length} wire scenarios</summary>`,
      "",
      "| Mode | Bucket | Main weighted wire | This PR weighted | Impact | RX / TX |",
      "| --- | --- | ---: | ---: | ---: | ---: |",
      ...bucketRows,
      "",
      ...scenarioHeader,
      ...allScenarios,
      "",
      "</details>",
      "",
    ],
  };
}

function renderClientWireBenchmark(current, baseline, ceilingChanges) {
  if (!current) return { lines: [], failed: false, ceilingFailed: false, missingCoverage: false };
  const baselineById = new Map((baseline?.metrics ?? []).map((metric) => [metric.id, metric]));
  const rows = [];
  let ceilingFailed = false;
  let missingCoverage = false;

  const currentMetricIds = new Set();
  for (const metric of current.metrics) {
    currentMetricIds.add(metric.id);
    const before = baselineById.get(metric.id);
    const beforeObserved = before?.unit === metric.unit ? before.observed : undefined;
    const pass = metric.observed <= metric.ceiling;
    ceilingFailed ||= !pass;
    rows.push(
      `| \`${metric.label}\` | ${beforeObserved === undefined ? "—" : formatValue(beforeObserved, metric.unit)} | ${formatValue(metric.observed, metric.unit)} | ${formatImpact(metric.observed, beforeObserved, metric.unit)} | ${formatValue(metric.ceiling, metric.unit)} | ${pass ? "✅" : "❌"} |`,
    );
    if (beforeObserved !== undefined && before.ceiling !== metric.ceiling) {
      ceilingChanges.push(
        `- Client \`${metric.id}\`: ${formatValue(before.ceiling, metric.unit)} → ${formatValue(metric.ceiling, metric.unit)}`,
      );
    }
  }
  for (const before of baseline?.metrics ?? []) {
    if (!currentMetricIds.has(before.id)) {
      missingCoverage = true;
      rows.push(
        `| \`${before.label}\` | ${formatValue(before.observed, before.unit)} | MISSING | — | ${formatValue(before.ceiling, before.unit)} | ❌ missing |`,
      );
    }
  }

  return {
    failed: ceilingFailed || missingCoverage,
    ceilingFailed,
    missingCoverage,
    lines: [
      "### Client wire efficiency",
      "",
      ...(!baseline
        ? ["No `main` baseline exists yet for client wire efficiency metrics.", ""]
        : []),
      "| Metric | Main baseline | This PR | Impact | PR ceiling | |",
      "| --- | ---: | ---: | ---: | ---: | --- |",
      ...rows,
      "",
    ],
  };
}

function formatRunLink(run) {
  return run ? `[\`${run.sha.slice(0, 7)}\`](${run.url})` : "unavailable";
}

function formatBaselineFooter(sections) {
  const present = sections.filter((section) => section.present);
  const runs = present.map((section) => section.baselineRun).filter(Boolean);
  const uniqueUrls = new Set(runs.map((run) => run.url));
  if (present.length <= 1 || (runs.length === present.length && uniqueUrls.size <= 1)) {
    return `Baseline: ${formatRunLink(runs[0])}`;
  }
  return present
    .map((section) => `${section.label} baseline: ${formatRunLink(section.baselineRun)}`)
    .join(" · ");
}

function clampCommentBody(body, currentRunUrl) {
  if (body.length <= MAX_COMMENT_CHARS) return body;
  const compacted = body.replace(
    /<details>\n<summary>([\s\S]*?)<\/summary>[\s\S]*?<\/details>/g,
    (_, summary) =>
      `<details>\n<summary>${summary}</summary>\n\n_Omitted to stay within GitHub's comment size limit — see the [CI run summary](${currentRunUrl})._\n\n</details>`,
  );
  if (compacted.length <= MAX_COMMENT_CHARS) return compacted;
  return `${compacted.slice(0, MAX_COMMENT_CHARS - 120)}\n\n_Truncated to stay within GitHub's comment size limit — see the [CI run summary](${currentRunUrl})._`;
}

function renderComment(input) {
  const current = input.current;
  const baseline = input.baseline;
  const comparable =
    current !== undefined &&
    baseline !== undefined &&
    sameScenario(current.scenario, baseline.scenario);
  const rows = [];
  const ceilingChanges = [];
  let threadFailed = false;

  if (current) {
    for (const provider of PROVIDERS) {
      for (const metric of METRICS) {
        const observed = current.providers[provider].observed[metric.key];
        const ceiling = current.providers[provider].ceiling[metric.key];
        const baselineObserved = comparable
          ? baseline.providers[provider].observed[metric.key]
          : undefined;
        const pass = observed <= ceiling;
        threadFailed ||= !pass;
        rows.push(
          `| ${providerLabel(provider)} | ${metric.label} | ${baselineObserved === undefined ? "—" : formatValue(baselineObserved, metric.kind)} | ${formatValue(observed, metric.kind)} | ${formatImpact(observed, baselineObserved, metric.kind)} | ${formatValue(ceiling, metric.kind)} | ${pass ? "✅" : "❌"} |`,
        );

        if (comparable && baseline.providers[provider].ceiling[metric.key] !== ceiling) {
          ceilingChanges.push(
            `- ${providerLabel(provider)} ${metric.label}: ${formatValue(baseline.providers[provider].ceiling[metric.key], metric.kind)} → ${formatValue(ceiling, metric.kind)}`,
          );
        }
      }
    }
  }

  const scenarios = renderScenarios(
    input.currentScenarios,
    input.baselineScenarios,
    ceilingChanges,
  );
  const wire = renderWireBenchmark(input.currentWire, input.baselineWire, ceilingChanges);
  const clientWire = renderClientWireBenchmark(
    input.currentClientWire,
    input.baselineClientWire,
    ceilingChanges,
  );
  threadFailed ||= scenarios.failed;
  const ceilingFailedSuites = [
    ...(threadFailed ? ["thread transfer"] : []),
    ...(wire.ceilingFailed ? ["wire transfer"] : []),
    ...(clientWire.ceilingFailed ? ["client wire efficiency"] : []),
  ];
  const missingCoverageSuites = [
    ...(wire.missingCoverage ? ["wire transfer"] : []),
    ...(clientWire.missingCoverage ? ["client wire efficiency"] : []),
  ];
  const failed = ceilingFailedSuites.length > 0 || missingCoverageSuites.length > 0;

  const coverage = {
    thread: Boolean(current),
    wire: Boolean(input.currentWire),
    client: Boolean(input.currentClientWire),
  };
  const partialCiFailure =
    input.currentRun.conclusion !== "success" &&
    (!coverage.thread || !coverage.wire || !coverage.client);

  const baselineSections = [
    { label: "Thread", present: coverage.thread, baselineRun: input.baselineRun },
    { label: "Wire", present: coverage.wire, baselineRun: input.baselineWireRun },
    { label: "Client wire", present: coverage.client, baselineRun: input.baselineClientWireRun },
  ];
  const baselineFooter = formatBaselineFooter(baselineSections);
  const currentLink = formatRunLink(input.currentRun);
  const notices = [];
  if (current) {
    if (!baseline) {
      notices.push(
        "> ℹ️ No successful `main` baseline artifact is available yet. This run establishes the initial measurement.",
      );
    } else if (!comparable) {
      notices.push(
        "> ⚠️ The thread fixture changed, so impact percentages are not directly comparable to the `main` baseline.",
      );
    }
  }
  const fallbackLabels = baselineSections
    .filter((section) => section.present && section.baselineRun && !section.baselineRun.matchesBase)
    .map((section) => section.label);
  if (fallbackLabels.length > 0) {
    const scope =
      fallbackLabels.length === baselineSections.filter((s) => s.present).length
        ? "Baseline uses"
        : `${fallbackLabels.join(" and ")} baseline uses`;
    notices.push(
      `> ℹ️ The exact PR base did not have a successful artifact. ${scope} the latest successful \`main\` measurement shown below.`,
    );
  }
  if (partialCiFailure) {
    const missing = [
      ...(!coverage.thread ? ["thread transfer"] : []),
      ...(!coverage.wire ? ["wire benchmark"] : []),
      ...(!coverage.client ? ["client wire efficiency"] : []),
    ];
    notices.push(
      `> ⚠️ **Partial CI result** (CI concluded with \`${input.currentRun.conclusion}\`): missing ${missing.join(", ")} measurements.`,
    );
  }
  if (ceilingChanges.length > 0) {
    notices.push(
      `> ⚠️ **This PR changes transfer ceilings:**\n>\n${ceilingChanges.map((line) => `> ${line}`).join("\n")}`,
    );
  }

  const formatSuiteList = (items) =>
    items.length <= 2
      ? items.join(" and ")
      : `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
  const heading = current ? "## Thread transfer impact" : "## Wire transfer impact";
  const failureParts = [
    ...(ceilingFailedSuites.length > 0
      ? [`one or more ${formatSuiteList(ceilingFailedSuites)} ceilings were exceeded`]
      : []),
    ...(missingCoverageSuites.length > 0
      ? [`baseline ${formatSuiteList(missingCoverageSuites)} measurements are missing`]
      : []),
  ];
  const statusLine = failed
    ? `❌ ${failureParts[0][0].toUpperCase()}${failureParts[0].slice(1)}${failureParts.length > 1 ? `, and ${failureParts[1]}` : ""}.`
    : partialCiFailure
      ? "⚠️ Measured suites are within their ceilings, but CI failed before every benchmark completed."
      : current
        ? "✅ Thread transfer remains within every enforced ceiling."
        : coverage.wire
          ? "✅ Wire transfer remains within every enforced ceiling."
          : "✅ Client wire efficiency remains within every enforced ceiling.";

  const body = [
    COMMENT_MARKER,
    resultShaMarker(input.currentRun.sha),
    resultCoverageMarker(input.currentRun.sha, coverage),
    heading,
    "",
    statusLine,
    ...(notices.length > 0 ? ["", ...notices] : []),
    "",
    ...(current
      ? [
          "| Provider | Metric | Main baseline | This PR | Impact | PR ceiling | |",
          "| --- | --- | ---: | ---: | ---: | ---: | --- |",
          ...rows,
          "",
        ]
      : []),
    ...scenarios.lines,
    ...wire.lines,
    ...clientWire.lines,
    `${baselineFooter} · PR result: ${currentLink} · Source CI: ${input.currentRun.conclusion}`,
    ...(current
      ? [
          "",
          "<details>",
          "<summary>Scenario and decoded snapshot size</summary>",
          "",
          `${current.scenario.historyTurns} historical turns, ${current.scenario.historyCommandToolsPerTurn} command tools per turn, ${formatBytes(current.scenario.historyMcpResultBytes)} retained MCP result per historical turn, and a ${formatBytes(current.scenario.measuredMcpResultBytes)} retained result in the measured turn.`,
          "",
          ...PROVIDERS.map(
            (provider) =>
              `- ${providerLabel(provider)} decoded thread snapshot: ${formatBytes(current.providers[provider].observed.threadSnapshotDecodedBytes)}`,
          ),
          "",
          "</details>",
        ]
      : []),
    "",
    "_Updated in place by a trusted workflow. PR artifacts are strictly validated and never executed._",
  ].join("\n");
  return clampCommentBody(body, input.currentRun.url);
}

async function artifactsForRun(github, owner, repo, runId) {
  return github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    owner,
    repo,
    run_id: runId,
    per_page: 100,
  });
}

function findArtifact(artifacts, name) {
  return artifacts.find((artifact) => artifact.name === name && !artifact.expired);
}

function findResultArtifact(artifacts) {
  return findArtifact(artifacts, ARTIFACT_NAME);
}

async function resolve({ github, context, core }) {
  const source = context.payload.workflow_run;
  const { owner, repo } = context.repo;
  if (source.event !== "pull_request") {
    core.setOutput("publish", "false");
    return;
  }

  let pullNumber = source.pull_requests?.[0]?.number;
  if (!pullNumber) {
    let associated;
    try {
      associated = await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit, {
        owner,
        repo,
        commit_sha: source.head_sha,
        per_page: 100,
      });
    } catch (error) {
      // A force-pushed or deleted PR head can disappear before this workflow runs.
      if (
        error.status === 422 &&
        error.response?.data?.message === `No commit found for SHA: ${source.head_sha}`
      ) {
        core.info(`Skipping CI result for unavailable commit ${source.head_sha}.`);
        core.setOutput("publish", "false");
        return;
      }
      throw error;
    }
    const matchingPulls = associated.filter(
      (pull) =>
        pull.state === "open" &&
        pull.head.sha === source.head_sha &&
        pull.head.ref === source.head_branch,
    );
    if (matchingPulls.length !== 1) {
      core.info(
        `Expected one open pull request for ${source.head_repository?.full_name ?? "unknown repository"}:${source.head_branch ?? "unknown branch"} at ${source.head_sha}; found ${matchingPulls.length}.`,
      );
      core.setOutput("publish", "false");
      return;
    }
    pullNumber = matchingPulls[0].number;
  }
  if (!pullNumber) {
    core.info("No open pull request is associated with the completed CI run.");
    core.setOutput("publish", "false");
    return;
  }

  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: pullNumber });
  if (pull.head.sha !== source.head_sha) {
    core.info(`Skipping stale CI result ${source.head_sha}; PR head is ${pull.head.sha}.`);
    core.setOutput("publish", "false");
    return;
  }

  const sourceArtifacts = await artifactsForRun(github, owner, repo, source.id);
  const sourceArtifact = findResultArtifact(sourceArtifacts);
  const sourceWireArtifact = findArtifact(sourceArtifacts, WIRE_ARTIFACT_NAME);
  const sourceClientWireArtifact = findArtifact(sourceArtifacts, CLIENT_WIRE_ARTIFACT_NAME);
  // Successful server/client runs require their artifacts; absence means CI skipped them.
  if (
    !sourceArtifact &&
    !sourceWireArtifact &&
    !sourceClientWireArtifact &&
    source.conclusion === "success"
  ) {
    core.info("CI skipped transfer benchmarks for this change; nothing to report.");
    core.setOutput("publish", "false");
    return;
  }
  // One page each for the exact base and the newest runs; paging through
  // every successful main run costs up to ten requests to keep 20.
  const listRuns = async (filters) => {
    const { data } = await github.rest.actions.listWorkflowRuns({
      owner,
      repo,
      workflow_id: source.workflow_id,
      branch: pull.base.ref,
      event: "push",
      status: "success",
      per_page: 20,
      ...filters,
    });
    return data.workflow_runs;
  };
  const [baseRuns, recentRuns] = await Promise.all([
    listRuns({ head_sha: pull.base.sha }),
    listRuns({}),
  ]);
  const orderedRuns = [
    ...baseRuns,
    ...recentRuns.filter((run) => run.head_sha !== pull.base.sha),
  ].slice(0, 20);

  let baselineRun;
  let baselineWireRun;
  let baselineClientWireRun;
  const needThreadBaseline = Boolean(sourceArtifact);
  const needWireBaseline = Boolean(sourceWireArtifact);
  const needClientWireBaseline = Boolean(sourceClientWireArtifact);

  if (needThreadBaseline || needWireBaseline || needClientWireBaseline) {
    for (const run of orderedRuns) {
      const artifacts = await artifactsForRun(github, owner, repo, run.id);
      if (needThreadBaseline && !baselineRun && findResultArtifact(artifacts)) {
        baselineRun = run;
      }
      if (needWireBaseline && !baselineWireRun && findArtifact(artifacts, WIRE_ARTIFACT_NAME)) {
        baselineWireRun = run;
      }
      if (
        needClientWireBaseline &&
        !baselineClientWireRun &&
        findArtifact(artifacts, CLIENT_WIRE_ARTIFACT_NAME)
      ) {
        baselineClientWireRun = run;
      }
      const done =
        (!needThreadBaseline || baselineRun) &&
        (!needWireBaseline || baselineWireRun) &&
        (!needClientWireBaseline || baselineClientWireRun);
      if (done) break;
    }
  }

  core.setOutput("publish", "true");
  core.setOutput("pull_number", String(pullNumber));
  core.setOutput("pr_artifact", sourceArtifact ? "true" : "false");
  core.setOutput("pr_wire_artifact", sourceWireArtifact ? "true" : "false");
  core.setOutput("pr_client_wire_artifact", sourceClientWireArtifact ? "true" : "false");
  core.setOutput("pr_run_id", String(source.id));
  core.setOutput("pr_sha", source.head_sha);
  core.setOutput("pr_conclusion", source.conclusion ?? "unknown");
  core.setOutput("baseline_artifact", baselineRun ? "true" : "false");
  core.setOutput("baseline_run_id", baselineRun ? String(baselineRun.id) : "");
  core.setOutput("baseline_sha", baselineRun?.head_sha ?? "");
  core.setOutput(
    "baseline_matches_base",
    baselineRun?.head_sha === pull.base.sha ? "true" : "false",
  );
  core.setOutput("baseline_wire_artifact", baselineWireRun ? "true" : "false");
  core.setOutput("baseline_wire_run_id", baselineWireRun ? String(baselineWireRun.id) : "");
  core.setOutput("baseline_wire_sha", baselineWireRun?.head_sha ?? "");
  core.setOutput(
    "baseline_wire_matches_base",
    baselineWireRun?.head_sha === pull.base.sha ? "true" : "false",
  );
  core.setOutput("baseline_client_wire_artifact", baselineClientWireRun ? "true" : "false");
  core.setOutput(
    "baseline_client_wire_run_id",
    baselineClientWireRun ? String(baselineClientWireRun.id) : "",
  );
  core.setOutput("baseline_client_wire_sha", baselineClientWireRun?.head_sha ?? "");
  core.setOutput(
    "baseline_client_wire_matches_base",
    baselineClientWireRun?.head_sha === pull.base.sha ? "true" : "false",
  );
}

async function upsertComment(github, context, pullNumber, body, options = {}) {
  const { owner, repo } = context.repo;
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: pullNumber,
    per_page: 100,
  });
  const existing = comments.find(
    (comment) =>
      comment.user?.login === "github-actions[bot]" && comment.body?.includes(COMMENT_MARKER),
  );
  if (
    options.preserveResultSha &&
    existing?.body?.includes(resultShaMarker(options.preserveResultSha))
  ) {
    return;
  }
  if (options.incomingCoverage && options.incomingSha && existing?.body) {
    const existingCoverage = parseCoverageFromBody(existing.body, options.incomingSha);
    if (
      existingCoverage &&
      shouldPreserveExistingSameShaCoverage(
        options.incomingCoverage,
        existingCoverage,
        options.incomingConclusion,
      )
    ) {
      return;
    }
  }
  if (existing) {
    await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: pullNumber, body });
  }
}

async function upsertCommentForCurrentHead(
  github,
  context,
  core,
  pullNumber,
  expectedSha,
  body,
  options,
) {
  const { owner, repo } = context.repo;
  const { data: pull } = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  if (pull.head.sha !== expectedSha) {
    core.info(`Skipping stale CI result ${expectedSha}; PR head is ${pull.head.sha}.`);
    return false;
  }

  await upsertComment(github, context, pullNumber, body, options);
  return true;
}

function buildBaselineRun(context, runId, sha, matchesBase) {
  if (!runId || !sha) return undefined;
  return {
    sha,
    matchesBase: matchesBase === "true",
    url: `https://github.com/${context.repo.owner}/${context.repo.repo}/actions/runs/${runId}`,
  };
}

async function publish({ github, context, core }) {
  const pullNumber = Number(process.env.PR_NUMBER);
  if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) {
    throw new Error("PR_NUMBER is invalid");
  }

  const current = readResult(process.env.PR_RESULT_DIR);
  const currentWire = readWireBenchmark(process.env.PR_WIRE_DIR);
  const currentClientWire = readClientWireBenchmark(process.env.PR_CLIENT_WIRE_DIR);
  const currentRun = {
    sha: process.env.PR_SHA,
    conclusion: process.env.PR_CONCLUSION,
    url: `https://github.com/${context.repo.owner}/${context.repo.repo}/actions/runs/${process.env.PR_RUN_ID}`,
  };
  if (!current && !currentWire && !currentClientWire) {
    await upsertCommentForCurrentHead(
      github,
      context,
      core,
      pullNumber,
      currentRun.sha,
      [
        COMMENT_MARKER,
        "## Thread transfer impact",
        "",
        `⚠️ The latest [CI run](${currentRun.url}) did not produce a thread transfer result for \`${currentRun.sha.slice(0, 7)}\`.`,
        "",
        "_This comment will update automatically after the next completed run._",
      ].join("\n"),
      { preserveResultSha: currentRun.sha },
    );
    return;
  }

  const baseline = readResult(process.env.BASELINE_RESULT_DIR);
  const baselineWire = readWireBenchmark(process.env.BASELINE_WIRE_DIR);
  const baselineClientWire = readClientWireBenchmark(process.env.BASELINE_CLIENT_WIRE_DIR);
  const baselineRun = baseline
    ? buildBaselineRun(
        context,
        process.env.BASELINE_RUN_ID,
        process.env.BASELINE_SHA,
        process.env.BASELINE_MATCHES_BASE,
      )
    : undefined;
  const baselineWireRun = baselineWire
    ? buildBaselineRun(
        context,
        process.env.BASELINE_WIRE_RUN_ID,
        process.env.BASELINE_WIRE_SHA,
        process.env.BASELINE_WIRE_MATCHES_BASE,
      )
    : undefined;
  const baselineClientWireRun = baselineClientWire
    ? buildBaselineRun(
        context,
        process.env.BASELINE_CLIENT_WIRE_RUN_ID,
        process.env.BASELINE_CLIENT_WIRE_SHA,
        process.env.BASELINE_CLIENT_WIRE_MATCHES_BASE,
      )
    : undefined;

  const body = renderComment({
    current,
    baseline,
    currentScenarios: readScenarios(process.env.PR_RESULT_DIR),
    baselineScenarios: readScenarios(process.env.BASELINE_RESULT_DIR),
    currentWire,
    baselineWire,
    currentClientWire,
    baselineClientWire,
    currentRun,
    baselineRun,
    baselineWireRun,
    baselineClientWireRun,
  });
  const published = await upsertCommentForCurrentHead(
    github,
    context,
    core,
    pullNumber,
    currentRun.sha,
    body,
    {
      incomingSha: currentRun.sha,
      incomingConclusion: currentRun.conclusion,
      incomingCoverage: {
        thread: Boolean(current),
        wire: Boolean(currentWire),
        client: Boolean(currentClientWire),
      },
    },
  );
  if (published) {
    core.info(`Updated thread transfer report on PR #${pullNumber}.`);
  }
}

module.exports = {
  publish,
  readClientWireBenchmark,
  readResult,
  readWireBenchmark,
  renderComment,
  resolve,
  upsertCommentForCurrentHead,
  validateClientWireBenchmark,
  validateResult,
  validateScenarios,
  validateWireBenchmark,
};

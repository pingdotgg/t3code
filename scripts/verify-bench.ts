// @effect-diagnostics nodeBuiltinImport:off globalConsole:off preferSchemaOverJson:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  PreviewAutomationHost,
  PreviewAutomationStatus,
  type PreviewAutomationResizeInput,
} from "@t3tools/contracts";
import { previewPdfAssetUrl, resolveAddressBarInput } from "@t3tools/shared/preview";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";
import { normalizeSearchQuery, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";
import { Schema } from "effect";

const HELP = `Usage:
  bun run verify:bench [--samples <n>] [--save <file>] [--compare <baseline.json>] [--json] [--no-write]

Runs deterministic micro-benchmarks for core preview, contract, and UI search hot paths
and records before/after timing numbers in milliseconds.`;

export interface BenchCase {
  readonly name: string;
  readonly iterations: number;
  readonly budgetMs: number;
  readonly run: () => void;
}

export interface BenchMetric {
  readonly iterations: number;
  readonly samples: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly meanMs: number;
  readonly opsPerSec: number;
  readonly budgetMs: number;
  readonly ok: boolean;
}

export interface BenchReport {
  readonly version: 1;
  readonly gitSha: string;
  readonly nodeVersion: string;
  readonly recordedAt: string;
  readonly totalMs: number;
  readonly benchmarks: Readonly<Record<string, BenchMetric>>;
}

const root = NodePath.resolve(import.meta.dirname, "..");

const decodeAutomationHost = Schema.decodeUnknownSync(PreviewAutomationHost);
const decodeAutomationStatus = Schema.decodeUnknownSync(PreviewAutomationStatus);

const ADDRESS_INPUTS = [
  "localhost:5173/threads/123",
  "127.0.0.1:3000/api/health",
  "my-box.tailnet.ts.net",
  "https://web.whatsapp.com/",
  "how to optimize browser cursor glide",
  "https://example.com/a b?q=1",
] as const;

const PDF_URLS = [
  "http://127.0.0.1:14537/api/assets/signed-token/guide.pdf?revision=2#page=4",
  "https://example.com/paper.pdf",
  "http://localhost:6497/api/assets/token/index.html",
  "https://host.tailnet.test/api/assets/token/spec.pdf",
] as const;

const VIEWPORT_INPUTS: ReadonlyArray<PreviewAutomationResizeInput> = [
  { mode: "fill" },
  { mode: "preset", preset: "iphone-14-pro-max", orientation: "portrait" },
  { mode: "preset", preset: "ipad-pro", orientation: "landscape" },
  { mode: "freeform", width: 1440, height: 900 },
];

const AUTOMATION_HOST_PAYLOAD = {
  clientId: "desktop-1",
  environmentId: "env-local",
  supportedOperations: ["status", "resize", "snapshot", "click"],
};

const AUTOMATION_STATUS_PAYLOAD = {
  available: true,
  visible: true,
  tabId: "preview-tab-1",
  url: "https://localhost:5173/dashboard",
  title: "T3 Code Preview",
  loading: false,
  viewportSetting: { _tag: "preset", presetId: "pixel-7", width: 412, height: 915 },
  viewport: { width: 412, height: 915 },
};

const SEARCH_CANDIDATES = Array.from(
  { length: 400 },
  (_, index) => `apps/web/src/components/preview/BrowserPanel${index % 20}Tab${index}.tsx`,
);

const DEFAULT_BENCH_CASES: ReadonlyArray<BenchCase> = [
  {
    name: "preview.addressBar",
    iterations: 200,
    budgetMs: 250,
    run: () => {
      for (const input of ADDRESS_INPUTS) {
        resolveAddressBarInput(input);
      }
      for (const url of PDF_URLS) {
        previewPdfAssetUrl(url, "https://host.tailnet.test");
      }
    },
  },
  {
    name: "preview.viewportResolve",
    iterations: 1_000,
    budgetMs: 150,
    run: () => {
      for (const input of VIEWPORT_INPUTS) {
        resolvePreviewViewport(input);
      }
    },
  },
  {
    name: "preview.automationDecode",
    iterations: 200,
    budgetMs: 250,
    run: () => {
      decodeAutomationHost(AUTOMATION_HOST_PAYLOAD);
      decodeAutomationStatus(AUTOMATION_STATUS_PAYLOAD);
    },
  },
  {
    name: "ui.searchRanking",
    iterations: 20,
    budgetMs: 250,
    run: () => {
      const query = normalizeSearchQuery("  brwpan12 ");
      for (const candidate of SEARCH_CANDIDATES) {
        scoreSubsequenceMatch(candidate.toLowerCase(), query);
      }
    },
  },
];

const round = (value: number, decimals = 3) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

export function summarizeSamples(
  samplesMs: ReadonlyArray<number>,
  iterations: number,
  budgetMs: number,
): BenchMetric {
  if (samplesMs.length === 0) {
    throw new Error("summarizeSamples requires at least one sample");
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianRaw =
    sorted.length % 2 === 1 ? sorted[mid]! : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  const p95Raw = sorted[p95Index]!;
  const meanRaw = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  const opsPerSec = medianRaw > 0 ? Math.round((iterations / medianRaw) * 1000) : 0;

  return {
    iterations,
    samples: sorted.length,
    medianMs: round(medianRaw),
    p95Ms: round(p95Raw),
    meanMs: round(meanRaw),
    opsPerSec,
    budgetMs,
    ok: medianRaw <= budgetMs,
  };
}

export function runBenchSuite(
  cases: ReadonlyArray<BenchCase> = DEFAULT_BENCH_CASES,
  options?: { readonly samples?: number; readonly warmup?: number },
): {
  readonly benchmarks: Record<string, BenchMetric>;
  readonly totalMs: number;
  readonly ok: boolean;
} {
  const sampleCount = options?.samples ?? 11;
  const warmupCount = options?.warmup ?? 2;
  const started = performance.now();
  const benchmarks: Record<string, BenchMetric> = {};

  for (const benchCase of cases) {
    for (let warmup = 0; warmup < warmupCount; warmup += 1) {
      for (let i = 0; i < Math.min(20, benchCase.iterations); i += 1) {
        benchCase.run();
      }
    }

    const samples: Array<number> = [];
    for (let sample = 0; sample < sampleCount; sample += 1) {
      const sampleStart = performance.now();
      for (let i = 0; i < benchCase.iterations; i += 1) {
        benchCase.run();
      }
      samples.push(performance.now() - sampleStart);
    }

    benchmarks[benchCase.name] = summarizeSamples(
      samples,
      benchCase.iterations,
      benchCase.budgetMs,
    );
  }

  const totalMs = round(performance.now() - started, 1);
  const ok = Object.values(benchmarks).every((metric) => metric.ok);
  return { benchmarks, totalMs, ok };
}

export function formatBenchComparison(before: BenchReport, after: BenchReport): string {
  const names = [
    ...new Set([...Object.keys(before.benchmarks), ...Object.keys(after.benchmarks)]),
  ].toSorted();
  const lines = [
    "| benchmark | before (median) | after (median) | delta |",
    "| :-- | --: | --: | --: |",
  ];

  for (const name of names) {
    const prev = before.benchmarks[name];
    const next = after.benchmarks[name];
    if (!prev || !next) {
      lines.push(
        `| ${name} | ${prev ? `${prev.medianMs.toFixed(3)} ms` : "n/a"} | ${next ? `${next.medianMs.toFixed(3)} ms` : "n/a"} | n/a |`,
      );
      continue;
    }
    const diff = next.medianMs - prev.medianMs;
    const pct = prev.medianMs > 0 ? (diff / prev.medianMs) * 100 : 0;
    const sign = diff > 0 ? "+" : "";
    lines.push(
      `| ${name} | ${prev.medianMs.toFixed(3)} ms | ${next.medianMs.toFixed(3)} ms | ${sign}${diff.toFixed(3)} ms (${sign}${pct.toFixed(1)}%) |`,
    );
  }

  return lines.join("\n");
}

function readGitSha(): string {
  const result = NodeChildProcess.spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : "unknown";
}

function formatTable(report: BenchReport): string {
  const lines = ["verify:bench results"];
  for (const [name, metric] of Object.entries(report.benchmarks)) {
    const status = metric.ok ? "pass" : "FAIL";
    lines.push(
      `  ${status}  ${name.padEnd(26)} median ${metric.medianMs.toFixed(3).padStart(7)}ms  p95 ${metric.p95Ms.toFixed(3).padStart(7)}ms  budget ${String(metric.budgetMs).padStart(3)}ms`,
    );
  }
  lines.push(`  total ${report.totalMs.toFixed(1)}ms  sha ${report.gitSha}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
    options: {
      samples: { type: "string", default: "11" },
      save: { type: "string" },
      compare: { type: "string" },
      json: { type: "boolean", default: false },
      "no-write": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  const samples = Number(values.samples);
  if (!Number.isSafeInteger(samples) || samples < 1) {
    console.error("verify:bench: --samples must be a positive integer");
    process.exit(1);
  }

  const suite = runBenchSuite(DEFAULT_BENCH_CASES, { samples });
  const report: BenchReport = {
    version: 1,
    gitSha: readGitSha(),
    nodeVersion: process.version,
    recordedAt: new Date().toISOString(),
    totalMs: suite.totalMs,
    benchmarks: suite.benchmarks,
  };

  if (values.save) {
    const outPath = NodePath.resolve(root, values.save);
    NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });
    NodeFS.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  } else if (!values["no-write"]) {
    const latestPath = NodePath.join(root, ".t3", "verify-bench-latest.json");
    try {
      NodeFS.mkdirSync(NodePath.dirname(latestPath), { recursive: true });
      NodeFS.writeFileSync(latestPath, `${JSON.stringify(report, null, 2)}\n`);
    } catch {
      // Best-effort snapshot write; do not fail verification if `.t3` is read-only.
    }
  }

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTable(report));
    if (values.compare) {
      const baselinePath = NodePath.resolve(root, values.compare);
      const baseline = JSON.parse(NodeFS.readFileSync(baselinePath, "utf8")) as BenchReport;
      console.log(`\n${formatBenchComparison(baseline, report)}`);
    }
  }

  if (!suite.ok) {
    process.exitCode = 1;
  }
}

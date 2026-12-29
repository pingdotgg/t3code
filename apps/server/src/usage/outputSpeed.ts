// oxlint-disable effecttsgo/node-builtin-import -- Invokes native Blood helper binary (`t3-output-speed`) and checks optional local OMP session directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  UsageOutputSpeed,
  UsageReadError,
  type UsageOutputSpeedInput,
  type UsageOutputSpeedPoint,
  type UsageOutputSpeedSeries,
} from "@t3tools/contracts/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ServerSettingsService from "../serverSettings.ts";

const DEFAULT_BUCKETS = 28;
const MIN_BUCKETS = 8;
const MAX_BUCKETS = 48;
const BLOOD_TIMEOUT_MS = 10_000;
const MIN_DURATION_MS = 250;
const MAX_DURATION_MS = 3_600_000;
const MAX_PLAUSIBLE_TPS = 2_000;

const decodeOutputSpeed = Schema.decodeUnknownEffect(Schema.fromJsonString(UsageOutputSpeed));

export interface OutputSpeedDeps {
  readonly sql: SqlClient.SqlClient;
  readonly serverSettings: {
    readonly getSettings: ServerSettingsService.ServerSettingsService["Service"]["getSettings"];
  };
  readonly binaryPath?: string | undefined;
  readonly ompSessionsDir?: string | null | undefined;
}

interface TurnSpeedRow {
  readonly turn_id: string;
  readonly started_at: string;
  readonly completed_at: string;
  readonly driver: string | null;
  readonly model: string | null;
  readonly output_tokens: number | null;
}

export function resolveOutputSpeedBinary(
  override?: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  homeDir: string = HostProcess.HomeDirectory.defaultValue(),
  env: NodeJS.ProcessEnv = HostProcess.Environment.defaultValue(),
): string {
  const configured = override?.trim() || env.T3_OUTPUT_SPEED_BIN?.trim();
  if (configured) return configured;
  const exe = platform === "win32" ? "t3-output-speed.exe" : "t3-output-speed";
  return NodePath.join(homeDir, ".local", "bin", exe);
}

function normalizeProvider(raw: string | null | undefined): string {
  const p = (raw ?? "").trim().toLowerCase();
  switch (p) {
    case "claudeagent":
    case "claude-agent":
    case "claude-code":
    case "anthropic":
    case "claude":
      return "claude";
    case "openai-codex":
    case "codex-cli":
    case "codex":
      return "codex";
    case "google-antigravity":
    case "antigravity-cli":
    case "antigravity":
      return "antigravity";
    case "cursor-cli":
    case "cursor":
      return "cursor";
    case "opencode":
      return "opencode";
    case "grok":
    case "grok-cli":
      return "grok";
    case "pi":
      return "pi";
    case "muse":
      return "muse";
    case "githubcopilot":
    case "github-copilot":
      return "githubCopilot";
    case "9router":
    case "ninerouter":
    case "vault-9router":
      return "9router";
    case "acpregistry":
    case "vault-omp":
    case "omp":
      return "omp";
    case "":
      return "unknown";
    default:
      return p;
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function sanitizeTsvCell(value: string): string {
  return value.replace(/[\t\r\n]+/g, " ").trim();
}

function buildTsvPayload(rows: ReadonlyArray<TurnSpeedRow>): {
  readonly tsv: string;
  readonly samples: ReadonlyArray<{
    readonly tsMs: number;
    readonly durationMs: number;
    readonly outputTokens: number;
    readonly provider: string;
    readonly model: string;
    readonly dedupeKey: string;
  }>;
} {
  const lines: string[] = [];
  const samples: Array<{
    readonly tsMs: number;
    readonly durationMs: number;
    readonly outputTokens: number;
    readonly provider: string;
    readonly model: string;
    readonly dedupeKey: string;
  }> = [];
  for (const row of rows) {
    const startMs = Date.parse(row.started_at);
    const endMs = Date.parse(row.completed_at);
    const out = typeof row.output_tokens === "number" ? Math.trunc(row.output_tokens) : 0;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || out <= 0) continue;
    const durationMs = endMs - startMs;
    if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) continue;
    const model = sanitizeTsvCell(row.model ?? "");
    const rawDriver = sanitizeTsvCell(row.driver ?? "unknown");
    const provider =
      model.toLowerCase().startsWith("9router/") || rawDriver.toLowerCase().includes("9router")
        ? "9router"
        : normalizeProvider(rawDriver);
    const key = sanitizeTsvCell(row.turn_id);
    lines.push(`${endMs}\t${durationMs}\t${out}\t${provider}\t${model}\t${key}`);
    samples.push({ tsMs: endMs, durationMs, outputTokens: out, provider, model, dedupeKey: key });
  }
  return { tsv: lines.join("\n"), samples };
}

function computeFallback(
  samples: ReturnType<typeof buildTsvPayload>["samples"],
  sinceMs: number,
  untilMs: number,
  prevSinceMs: number,
  bucketCount: number,
): UsageOutputSpeed {
  interface Acc {
    curOut: number;
    curDur: number;
    curN: number;
    prevOut: number;
    prevDur: number;
    prevN: number;
    buckets: Array<{ out: number; dur: number; n: number }>;
  }
  const makeAcc = (): Acc => ({
    curOut: 0,
    curDur: 0,
    curN: 0,
    prevOut: 0,
    prevDur: 0,
    prevN: 0,
    buckets: Array.from({ length: bucketCount }, () => ({ out: 0, dur: 0, n: 0 })),
  });
  const span = untilMs - sinceMs;
  const add = (acc: Acc, tsMs: number, dur: number, out: number) => {
    if (tsMs >= sinceMs && tsMs < untilMs) {
      acc.curOut += out;
      acc.curDur += dur;
      acc.curN += 1;
      const idx = Math.min(bucketCount - 1, Math.floor(((tsMs - sinceMs) * bucketCount) / span));
      const b = acc.buckets[idx]!;
      b.out += out;
      b.dur += dur;
      b.n += 1;
    } else if (tsMs >= prevSinceMs && tsMs < sinceMs) {
      acc.prevOut += out;
      acc.prevDur += dur;
      acc.prevN += 1;
    }
  };
  const all = makeAcc();
  const byProv = new Map<string, Acc>();
  const seen = new Set<string>();
  for (const s of samples) {
    const tps = s.outputTokens / (s.durationMs / 1000);
    if (tps <= 0 || tps > MAX_PLAUSIBLE_TPS) continue;
    if (s.tsMs < prevSinceMs || s.tsMs >= untilMs) continue;
    if (s.dedupeKey) {
      if (seen.has(s.dedupeKey)) continue;
      seen.add(s.dedupeKey);
    }
    add(all, s.tsMs, s.durationMs, s.outputTokens);
    let pa = byProv.get(s.provider);
    if (!pa) {
      pa = makeAcc();
      byProv.set(s.provider, pa);
    }
    add(pa, s.tsMs, s.durationMs, s.outputTokens);
  }
  const toSeries = (acc: Acc) => {
    const cur = acc.curOut > 0 && acc.curDur > 0 ? acc.curOut / (acc.curDur / 1000) : null;
    const prev = acc.prevOut > 0 && acc.prevDur > 0 ? acc.prevOut / (acc.prevDur / 1000) : null;
    const pct = cur !== null && prev !== null && prev > 0 ? ((cur - prev) / prev) * 100 : null;
    const points: UsageOutputSpeedPoint[] = [];
    for (let i = 0; i < bucketCount; i++) {
      const b = acc.buckets[i]!;
      if (b.n === 0 || b.dur <= 0 || b.out <= 0) continue;
      points.push({
        bucketIndex: i,
        startMs: sinceMs + Math.trunc((i * span) / bucketCount),
        endMs: sinceMs + Math.trunc(((i + 1) * span) / bucketCount),
        tokPerSec: round1(b.out / (b.dur / 1000)),
        outputTokens: b.out,
        durationMs: Math.round(b.dur),
        samples: b.n,
      });
    }
    return {
      tokPerSec: cur === null ? null : round1(cur),
      previousTokPerSec: prev === null ? null : round1(prev),
      percentChange: pct === null ? null : round1(pct),
      sampleCount: acc.curN,
      previousSampleCount: acc.prevN,
      totalOutputTokens: acc.curOut,
      totalDurationMs: Math.round(acc.curDur),
      points,
    };
  };
  const byProvider: UsageOutputSpeedSeries[] = [...byProv.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, acc]) => ({ provider, ...toSeries(acc) }));
  return {
    engine: "fallback",
    sinceMs,
    untilMs,
    prevSinceMs,
    bucketCount,
    ...toSeries(all),
    byProvider,
  };
}

function runBloodHelper(input: {
  readonly binary: string;
  readonly sinceMs: number;
  readonly untilMs: number;
  readonly prevSinceMs: number;
  readonly buckets: number;
  readonly ompDir: string | null;
  readonly tsv: string;
}): Effect.Effect<string | null> {
  return Effect.callback<string | null>((resume) => {
    if (!NodeFS.existsSync(input.binary)) {
      resume(Effect.succeed(null));
      return;
    }
    const args = [
      "--since-ms",
      String(input.sinceMs),
      "--until-ms",
      String(input.untilMs),
      "--prev-since-ms",
      String(input.prevSinceMs),
      "--buckets",
      String(input.buckets),
    ];
    if (input.ompDir !== null && NodeFS.existsSync(input.ompDir)) {
      args.push("--omp-dir", input.ompDir);
    }
    const child = NodeChildProcess.spawn(input.binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let settled = false;
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(null));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resume(Effect.succeed(Buffer.concat(chunks).toString("utf8").trim()));
      } else {
        resume(Effect.succeed(null));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input.tsv);
    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        child.kill();
      }
    });
  }).pipe(
    Effect.timeoutOption(Duration.millis(BLOOD_TIMEOUT_MS)),
    Effect.map(Option.getOrElse(() => null)),
  );
}

export const readUsageOutputSpeed = Effect.fn("outputSpeed.readUsageOutputSpeed")(function* (
  input: UsageOutputSpeedInput,
  deps: OutputSpeedDeps,
): Effect.fn.Return<UsageOutputSpeed, UsageReadError> {
  const sinceMs = Date.parse(input.sinceTime);
  const untilMs = Date.parse(input.untilTime);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs <= sinceMs) {
    return yield* new UsageReadError({
      reason: "invalidWindow",
      detail: "Output speed query requires valid sinceTime < untilTime instants.",
    });
  }
  const buckets = Math.max(MIN_BUCKETS, Math.min(MAX_BUCKETS, input.buckets ?? DEFAULT_BUCKETS));
  const prevSinceMs = sinceMs - (untilMs - sinceMs);
  const prevSinceIso = DateTime.formatIso(DateTime.makeUnsafe(Math.max(0, prevSinceMs)));
  const untilIso = DateTime.formatIso(DateTime.makeUnsafe(untilMs));

  const rows = yield* deps.sql<TurnSpeedRow>`
    SELECT
      provider_turn_id AS turn_id,
      started_at,
      completed_at,
      json_extract(payload_json, '$.nativeTurnRef.driver') AS driver,
      json_extract(payload_json, '$.model') AS model,
      json_extract(payload_json, '$.turnTokenUsage.outputTokens') AS output_tokens
    FROM orchestration_v2_projection_provider_turns
    WHERE completed_at IS NOT NULL
      AND started_at IS NOT NULL
      AND completed_at >= ${prevSinceIso}
      AND completed_at < ${untilIso}
      AND json_extract(payload_json, '$.turnTokenUsage.outputTokens') > 0
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Failed to read timed turns for output speed.",
          cause,
        }),
    ),
  );

  const settings = yield* deps.serverSettings.getSettings.pipe(Effect.option);
  const deniedDrivers = new Set<string>();
  if (settings._tag === "Some") {
    for (const instance of Object.values(settings.value.providerInstances)) {
      if (instance.usageAccess === "denied") {
        deniedDrivers.add(normalizeProvider(instance.driver));
      }
    }
  }
  const allowedRows = rows.filter((row) => !deniedDrivers.has(normalizeProvider(row.driver)));
  const { tsv, samples } = buildTsvPayload(allowedRows);

  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const ompDir =
    deps.ompSessionsDir !== undefined
      ? deps.ompSessionsDir
      : NodePath.join(homeDir, ".omp", "agent", "sessions");
  const binary = resolveOutputSpeedBinary(deps.binaryPath, platform, homeDir, env);
  const rawJson = yield* runBloodHelper({
    binary,
    sinceMs,
    untilMs,
    prevSinceMs,
    buckets,
    ompDir,
    tsv,
  });

  if (rawJson !== null && rawJson.length > 0) {
    const decoded = yield* decodeOutputSpeed(rawJson).pipe(Effect.option);
    if (decoded._tag === "Some") {
      return decoded.value;
    }
  }

  return computeFallback(samples, sinceMs, untilMs, prevSinceMs, buckets);
});

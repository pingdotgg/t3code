import {
  UsageReadError,
  UsageProviderKind,
  type UsageReportingKind,
} from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";
import { hashCacheDiscriminator } from "./usageTranscriptReader.ts";
import { totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const isNativeProvider = Schema.is(UsageProviderKind);

export type ImportSource = "omp" | "9router";
export interface ImportedUsage {
  source: ImportSource;
  upstream: string;
  record: UsageRecord<UsageReportingKind>;
}

export function canonicalUpstream(provider: string) {
  provider = provider.trim();
  switch (provider) {
    case "openai-codex":
      return "codex";
    case "anthropic":
    case "claudeAgent":
      return "claude";
    case "google-antigravity":
      return "antigravity";
    default:
      return !provider || isNativeProvider(provider) ? provider : hashCacheDiscriminator(provider);
  }
}

const routerUpstream = canonicalUpstream("9router");
const routedProviders = new Map([
  ["cmc", canonicalUpstream("commandcode")],
  ["openrouter", canonicalUpstream("openrouter")],
  ["cx", "codex"],
  ["cc", "claude"],
  ["ag", "antigravity"],
]);
const routerWindowMs = 2_000;

function routedOverlaps(rows: readonly ImportedUsage[], nativePi: ReadonlySet<string>) {
  const buckets = new Map<string, { omp: ImportedUsage[]; router: ImportedUsage[] }>();
  for (const row of rows) {
    const { source, record, upstream } = row;
    let provider: string | undefined = upstream;
    let model = record.model;
    if (source === "omp") {
      if (upstream !== routerUpstream) continue;
      const slash = model.indexOf("/");
      if (slash < 1) continue;
      provider = routedProviders.get(model.slice(0, slash));
      model = model.slice(slash + 1);
    }
    const { uncachedInputTokens, cachedInputTokens, cacheCreationTokens, outputTokens } =
      record.totals;
    if (!provider || !model.trim() || outputTokens <= 0) continue;
    const index = (input: number, read: number, write: number) => {
      if (input < 0 || input + cachedInputTokens + cacheCreationTokens <= 0) return;
      const key = JSON.stringify([provider, model, input, read, write, outputTokens]);
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = { omp: [], router: [] }));
      (source === "omp" ? bucket.omp : bucket.router).push(row);
    };
    index(uncachedInputTokens, cachedInputTokens, cacheCreationTokens);
    if (source === "omp") {
      // 9Router's addBufferToUsage adds 2,000 to returned input, not stored usage.
      index(uncachedInputTokens - 2_000, cachedInputTokens, cacheCreationTokens);
    } else if (provider === "claude" && (cachedInputTokens || cacheCreationTokens)) {
      // Claude clients can omit both cache counters while still reporting net input.
      index(uncachedInputTokens, 0, 0);
    }
  }

  const partners = new Map<ImportedUsage, ImportedUsage | null>();
  const byTime = (a: ImportedUsage, b: ImportedUsage) =>
    a.record.timestampMs - b.record.timestampMs;
  function findPartners(calls: ImportedUsage[], other: ImportedUsage[]) {
    let j = 0;
    for (const call of calls) {
      const at = call.record.timestampMs;
      while (j < other.length && other[j]!.record.timestampMs < at - routerWindowMs) j++;
      const candidate = other[j];
      if (!candidate || candidate.record.timestampMs > at + routerWindowMs) continue;
      const multiple =
        partners.has(call) || (other[j + 1]?.record.timestampMs ?? Infinity) <= at + routerWindowMs;
      partners.set(call, multiple ? null : candidate);
    }
  }
  for (const { omp, router } of buckets.values()) {
    if (!omp.length || !router.length) continue;
    omp.sort(byTime);
    router.sort(byTime);
    findPartners(omp, router);
    findPartners(router, omp);
  }
  const suppressed = new Set<ImportedUsage>();
  let ambiguous = 0;
  for (const [call, route] of partners) {
    if (call.source !== "omp") continue;
    if (!route || partners.get(route) !== call) {
      ambiguous++;
      continue;
    }
    const piKey = call.record.dedupeKey;
    suppressed.add(piKey && nativePi.has(piKey) ? route : call);
  }
  return { suppressed, ambiguous };
}

// One occurrence from each source may represent the same call. Keep the maximum
// multiplicity, never collapse repeats within one source.
export function makeReconciler() {
  const nativePi = new Set<string>();
  const ranks = new Map<string, Map<string, number>>();
  const candidates = new Map<string, Set<string>>();
  let ambiguous = 0;
  let matched = 0;
  function accept(record: UsageRecord<UsageReportingKind>, source: string, upstream: string) {
    const { timestampMs, model, totals: t } = record;
    const weak = timestampMs + ":" + totalTokens(t);
    const key = JSON.stringify([
      upstream,
      model,
      timestampMs,
      t.uncachedInputTokens,
      t.cachedInputTokens,
      t.cacheCreationTokens,
      t.outputTokens,
      t.reasoningTokens,
    ]);
    let counts = ranks.get(key);
    if (!counts) ranks.set(key, (counts = new Map()));
    const rank = (counts.get(source) ?? 0) + 1;
    const duplicate =
      !!upstream && !!model && totalTokens(t) > 0 && [...counts.values()].some((n) => n >= rank);
    counts.set(source, rank);
    let sources = candidates.get(weak);
    if (!sources) candidates.set(weak, (sources = new Set()));
    if (duplicate) matched++;
    else if ([...sources].some((other) => other !== source) && counts.size === 1) ambiguous++;
    sources.add(source);
    return !duplicate;
  }
  return {
    native(record: UsageRecord) {
      if (record.provider === "pi" && record.dedupeKey) {
        nativePi.add(hashCacheDiscriminator(record.dedupeKey));
        return;
      }
      accept(record, "native", record.provider);
    },
    imports(rows: readonly ImportedUsage[]) {
      const groups = new Map<string, UsageRecord<UsageReportingKind>[]>();
      const routed = routedOverlaps(rows, nativePi);
      ambiguous += routed.ambiguous;
      // Register Pi matches first so a corresponding router call cannot win by row order.
      for (const { source, upstream, record } of rows) {
        if (source === "omp" && record.dedupeKey && nativePi.has(record.dedupeKey)) {
          accept(record, source, upstream);
          matched++;
        }
      }
      for (const row of rows) {
        const { source, upstream, record } = row;
        if (routed.suppressed.has(row)) {
          matched++;
          continue;
        }
        if (source === "omp" && record.dedupeKey && nativePi.has(record.dedupeKey)) continue;
        if (!accept(record, source, upstream)) continue;
        const dir = "import:" + source + ":" + record.provider;
        let records = groups.get(dir);
        if (!records) groups.set(dir, (records = []));
        records.push(record);
      }
      return { groups, matched, ambiguous };
    },
  };
}

interface CachedImportRead {
  readonly readAtMs: number;
  readonly since: number;
  readonly until: number;
  readonly cutoff: number;
  readonly deniedKey: string;
  readonly rows: readonly ImportedUsage[];
}

const importReadCache = new WeakMap<SqlClient.SqlClient, CachedImportRead>();

export const trimExpiredUsageImports = Effect.fn("usage.trimExpiredImports")(function* (
  sql: SqlClient.SqlClient,
  cutoff: number,
  until: number,
): Effect.fn.Return<boolean, UsageReadError> {
  return yield* Effect.gen(function* () {
    const first = yield* NodeSqliteClient.readOnly(
      sql<{
        timestamp_ms: number;
      }>`SELECT timestamp_ms FROM usage_imports ORDER BY timestamp_ms LIMIT 1`,
    );
    if (!first.length || first[0]!.timestamp_ms >= until) {
      return false;
    }
    if (first[0]!.timestamp_ms < cutoff) {
      yield* sql`DELETE FROM usage_imports WHERE timestamp_ms < ${cutoff}`;
      importReadCache.delete(sql);
    }
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.fail(
        new UsageReadError({
          reason: "scanFailed",
          detail: "Imported usage could not be read.",
          cause,
        }),
      ),
    ),
  );
});

export const readUsageImports = Effect.fn("usage.readImports")(function* (
  sql: SqlClient.SqlClient | undefined,
  since: number,
  until: number,
  cutoff: number,
  denied: ReadonlySet<UsageProviderKind>,
  maxStaleMs?: number,
) {
  if (!sql) return [];
  const effectiveSince = Math.max(since, cutoff);
  const deniedKey = [...denied].sort().join(",");
  const nowMs = yield* Clock.currentTimeMillis;
  if (maxStaleMs !== undefined && maxStaleMs > 0) {
    const cached = importReadCache.get(sql);
    if (
      cached !== undefined &&
      nowMs - cached.readAtMs <= maxStaleMs &&
      cached.cutoff === cutoff &&
      cached.deniedKey === deniedKey &&
      cached.since <= effectiveSince &&
      cached.until >= until
    ) {
      if (cached.since === effectiveSince && cached.until === until) return cached.rows;
      return cached.rows.filter(
        (row) => row.record.timestampMs >= effectiveSince && row.record.timestampMs < until,
      );
    }
  }
  const shouldRead = yield* trimExpiredUsageImports(sql, cutoff, until);
  if (!shouldRead) {
    importReadCache.set(sql, {
      readAtMs: nowMs,
      since: effectiveSince,
      until,
      cutoff,
      deniedKey,
      rows: [],
    });
    return [];
  }
  return yield* Effect.gen(function* () {
    const rows = yield* NodeSqliteClient.readOnly(
      sql<{ source: ImportSource; upstream: string; record: string }>`
        SELECT source,upstream,record FROM usage_imports
        WHERE timestamp_ms >= ${effectiveSince} AND timestamp_ms < ${until}
        ORDER BY source DESC, source_id`,
    );
    const parsed = rows
      .filter((row) => !isNativeProvider(row.upstream) || !denied.has(row.upstream))
      .map((row) => ({
        ...row,
        record: JSON.parse(row.record) as UsageRecord<UsageReportingKind>,
      }));
    importReadCache.set(sql, {
      readAtMs: nowMs,
      since: effectiveSince,
      until,
      cutoff,
      deniedKey,
      rows: parsed,
    });
    return parsed;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.fail(
        new UsageReadError({
          reason: "scanFailed",
          detail: "Imported usage could not be read.",
          cause,
        }),
      ),
    ),
  );
});

export const purgeUsageImports = Effect.fn("usage.purgeImports")(function* (
  sql: SqlClient.SqlClient,
  providers: ReadonlySet<UsageProviderKind>,
) {
  importReadCache.delete(sql);
  for (const provider of providers) {
    yield* sql`DELETE FROM usage_imports WHERE upstream=${provider} OR source=${provider}`;
  }
  if (providers.size) yield* sql`DELETE FROM usage_import_scan WHERE source IN ('omp','9router')`;
});

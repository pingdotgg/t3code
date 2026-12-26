// oxlint-disable effecttsgo/node-builtin-import -- Offline CLI reads an external SQLite WAL and transcript files.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { UsageProviderKind, type UsageReportingKind } from "@t3tools/contracts/usage";
import { usageProviderForDriver } from "@t3tools/shared/usageFormat";
import { EMPTY_TOTALS, totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Schema from "effect/Schema";
import { OMP_AUX_PREFIX, ompUsageFormat } from "./ompUsageFormat.ts";
import {
  canonicalUpstream,
  makeReconciler,
  type ImportedUsage,
  type ImportSource,
} from "./usageImports.ts";
import { decodeScanCache, SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";
import {
  hashCacheDiscriminator as hash,
  listTranscriptFiles,
  readTranscriptRecords,
  type TranscriptParsePosition,
} from "./usageTranscriptReader.ts";
import { nativeFormatMap } from "./usageNativeFormats.ts";

const isNativeProvider = Schema.is(UsageProviderKind);

type Mode = "preview" | "apply" | "delete" | "preview-delete";
type Settings = Pick<ServerSettings, "providerInstances" | "usageHistoryRetentionDays">;
export type QuotaHook = (
  db: NodeSqlite.DatabaseSync,
  mode: Mode,
  options: { settings: Settings; nowMs: number },
) => unknown;
interface Options {
  source: ImportSource;
  mode: Mode;
  dbPath: string;
  stateDir: string;
  sourcePath: string;
  settings: Settings;
  nowMs: number;
}
interface Stored extends ImportedUsage {
  id: string;
  fingerprint: string;
}
interface Cursor {
  signature: string;
  position: string;
}

function signature(path: string) {
  const info = NodeFS.statSync(path, { bigint: true, throwIfNoEntry: false });
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : "";
}

function snapshot(db: NodeSqlite.DatabaseSync) {
  const digest = NodeCrypto.createHash("sha256");
  for (const query of [
    "SELECT source,source_id,fingerprint FROM usage_imports ORDER BY source,source_id",
    "SELECT source,file_key,signature FROM usage_import_scan ORDER BY source,file_key",
  ])
    for (const row of db.prepare(query).iterate()) digest.update(JSON.stringify(row));
  return digest.digest("hex");
}

function routerRows(
  path: string,
  add: (id: string, upstream: string, record: UsageRecord<UsageReportingKind>) => void,
  provider: UsageReportingKind,
) {
  // WAL appends and checkpoints preserve file identity. Replacement databases can
  // reuse every PK; a recycled ID within a generation has a new request time.
  const stat = NodeFS.statSync(path, { bigint: true });
  const generation = [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const hasTokens = db
      .prepare("PRAGMA table_info(usageHistory)")
      .all()
      .some((column) => column.name === "tokens");
    const query = db.prepare(
      `SELECT CAST(id AS TEXT) AS id,timestamp,provider,model,promptTokens,completionTokens,cost,
        ${hasTokens ? "json_extract(tokens,'$.cached_tokens')" : "NULL"} AS cacheRead,
        ${hasTokens ? "json_extract(tokens,'$.cache_creation_input_tokens')" : "NULL"} AS cacheWrite
        FROM usageHistory ORDER BY id`,
    );
    let rows = 0,
      tokens = 0;
    for (const row of query.iterate()) {
      const {
        id,
        timestamp,
        provider: upstream,
        model,
        promptTokens,
        completionTokens,
        cost,
      } = row;
      const timestampMs = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
      if (
        typeof id !== "string" ||
        !Number.isFinite(timestampMs) ||
        typeof model !== "string" ||
        !model.trim() ||
        typeof upstream !== "string" ||
        typeof promptTokens !== "number" ||
        typeof completionTokens !== "number" ||
        !Number.isSafeInteger(promptTokens) ||
        !Number.isSafeInteger(completionTokens) ||
        promptTokens < 0 ||
        completionTokens < 0
      )
        throw new Error("Invalid 9router usage row; import cancelled.");
      const cachedInputTokens = row.cacheRead ?? 0;
      const cacheCreationTokens = row.cacheWrite ?? 0;
      if (
        typeof cachedInputTokens !== "number" ||
        typeof cacheCreationTokens !== "number" ||
        !Number.isSafeInteger(cachedInputTokens) ||
        !Number.isSafeInteger(cacheCreationTokens) ||
        cachedInputTokens < 0 ||
        cacheCreationTokens < 0 ||
        cachedInputTokens + cacheCreationTokens > promptTokens
      )
        throw new Error("Invalid 9router cache counts; import cancelled.");
      rows++;
      tokens += promptTokens + completionTokens;
      add(hash(generation + ":" + id + ":" + timestampMs), canonicalUpstream(upstream), {
        provider,
        timestampMs,
        model,
        sessionId: "",
        totals: {
          ...EMPTY_TOTALS,
          uncachedInputTokens: promptTokens - cachedInputTokens - cacheCreationTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens: completionTokens,
        },
        reportedCostUsd:
          typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null,
        speed: "standard",
        dedupeKey: null,
      });
    }
    const sum = db
      .prepare(
        "SELECT count(*) n,coalesce(sum(promptTokens+completionTokens),0) tokens FROM usageHistory",
      )
      .get();
    if (sum?.n !== rows || sum.tokens !== tokens)
      throw new Error("9router usage total did not balance.");
    return { rows, tokens };
  } finally {
    db.close();
  }
}

function reconcile(stateDir: string, rows: Stored[]) {
  const match = makeReconciler();
  const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
  const seen = new Set<string>();
  if (NodeFS.existsSync(cachePath)) {
    const cache = decodeScanCache(
      JSON.parse(NodeFS.readFileSync(cachePath, "utf8")),
      nativeFormatMap,
    );
    for (const file of cache.values()) {
      for (const batch of [file.records, file.tailRecords])
        for (const record of batch) {
          if (record.dedupeKey !== null) {
            if (seen.has(record.dedupeKey)) continue;
            seen.add(record.dedupeKey);
          }
          match.native(record);
        }
    }
  }
  const { groups, matched, ambiguous } = match.imports(rows);
  let netImportedTokens = 0;
  for (const records of groups.values())
    for (const record of records) netImportedTokens += totalTokens(record.totals);
  return {
    nativeCacheAvailable: NodeFS.existsSync(cachePath),
    matched,
    ambiguous,
    netImportedTokens,
  };
}

export async function runUsageImport(options: Options, quotaHook?: QuotaHook) {
  const { source, mode, dbPath, sourcePath, stateDir, settings, nowMs } = options;
  const cutoff =
    settings.usageHistoryRetentionDays === "unlimited"
      ? 0
      : Math.max(0, nowMs - settings.usageHistoryRetentionDays * 86400000);
  const denied = new Set<string>();
  for (const instance of Object.values(settings.providerInstances)) {
    if (instance.usageAccess === "denied")
      denied.add(usageProviderForDriver(instance.driver) ?? instance.driver);
  }
  const preview = mode === "preview" || mode === "preview-delete";
  const remove = mode === "delete" || mode === "preview-delete";
  const db = new NodeSqlite.DatabaseSync(
    preview && !NodeFS.existsSync(dbPath) ? ":memory:" : dbPath,
    {
      readOnly: preview && NodeFS.existsSync(dbPath),
    },
  );
  try {
    db.exec(preview ? "PRAGMA query_only=ON; BEGIN" : "PRAGMA busy_timeout=5000; BEGIN");
    const installed = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='usage_imports'").get();
    if (!installed && !preview) throw new Error("Usage import migration required.");
    const initial = preview ? undefined : snapshot(db);
    const stored = new Map<string, Stored>();
    const legacyAux = new Map<string, Stored>();
    const others: Stored[] = [];
    const cursors = new Map<string, Cursor>();
    if (installed) {
      for (const row of db.prepare("SELECT * FROM usage_imports").iterate()) {
        const entry: Stored = {
          source: row.source as ImportSource,
          id: String(row.source_id),
          upstream: String(row.upstream),
          fingerprint: String(row.fingerprint),
          record: JSON.parse(String(row.record)),
        };
        if (entry.source === source) {
          if (
            !remove &&
            source === "omp" &&
            entry.record.dedupeKey === null &&
            !entry.id.startsWith(OMP_AUX_PREFIX) &&
            entry.record.timestampMs >= cutoff &&
            !denied.has(entry.upstream)
          )
            legacyAux.set(entry.id, entry);
          else stored.set(entry.id, entry);
        } else if (entry.record.timestampMs >= cutoff && !denied.has(entry.upstream))
          others.push(entry);
      }
      for (const row of db
        .prepare("SELECT * FROM usage_import_scan WHERE source=?")
        .iterate(source))
        cursors.set(String(row.file_key), {
          signature: String(row.signature),
          position: String(row.position),
        });
    }
    // Never hold the server's writer lock while scanning multi-GB session trees.
    if (!preview) db.exec("COMMIT");
    const changes = new Map<string, Stored>();
    const updates = new Map<string, Cursor>();
    const priceOnlyDuplicates = new Set<string>();
    let skipped = 0,
      scanned = 0,
      duplicates = 0,
      excluded = 0;
    let raw: { rows: number; tokens: number } | undefined;
    const provider = source;
    function add(id: string, upstream: string, record: UsageRecord<UsageReportingKind>) {
      if (record.timestampMs < cutoff || denied.has(upstream)) {
        excluded++;
        return;
      }
      if (isNativeProvider(upstream)) record = { ...record, provider: upstream };
      const fingerprint = hash(JSON.stringify([upstream, record]));
      if (source === "9router" && stored.get(id)?.fingerprint === fingerprint) return;
      const earlier = changes.get(id);
      if (earlier) {
        duplicates++;
        if (earlier.fingerprint === fingerprint) return;
        // Forks may omit pricing. Match native dedupe's maximum reported cost, never sum copies.
        const priorCost = earlier.record.reportedCostUsd;
        if (
          source !== "omp" ||
          hash(JSON.stringify([upstream, { ...record, reportedCostUsd: priorCost }])) !==
            earlier.fingerprint
        )
          throw new Error("Conflicting OMP session copies; import cancelled.");
        priceOnlyDuplicates.add(id);
        if ((record.reportedCostUsd ?? 0) <= (priorCost ?? 0)) return;
      }
      changes.set(id, { source, id, upstream, record, fingerprint });
    }
    if (!remove) {
      const policy = hash(
        JSON.stringify([settings.usageHistoryRetentionDays, [...denied].toSorted()]),
      );
      if (source === "9router") {
        const key = hash(sourcePath);
        const stamp = () =>
          "cache-v1:" + policy + signature(sourcePath) + "|" + signature(sourcePath + "-wal");
        const before = stamp();
        const prior = cursors.get(key);
        if (prior?.signature === before) {
          skipped++;
          raw = JSON.parse(prior.position);
        } else {
          scanned++;
          raw = routerRows(sourcePath, add, provider);
          if (before === stamp())
            updates.set(key, { signature: before, position: JSON.stringify(raw) });
        }
      } else {
        if (!NodeFS.statSync(sourcePath).isDirectory())
          throw new Error("OMP sessions directory missing.");
        const { files, failedPaths } = await listTranscriptFiles([sourcePath], 0);
        if (failedPaths) throw new Error("Could not enumerate OMP sessions.");
        // Upgrade legacy session-local keys only if the complete set can be recovered.
        const missing = new Set(legacyAux.keys());
        if (missing.size) cursors.clear();
        let resumed = false;
        async function scanFiles() {
          for (const file of files) {
            const key = hash(file.path);
            const before = policy + signature(file.path);
            const prior = cursors.get(key);
            if (prior?.signature === before) {
              skipped++;
              continue;
            }
            scanned++;
            const saved = prior?.signature.startsWith(policy)
              ? (JSON.parse(prior.position) as TranscriptParsePosition)
              : undefined;
            const result = await readTranscriptRecords(
              file.path,
              ompUsageFormat,
              saved && file.size > saved.resumeOffset ? saved : undefined,
            );
            if (!result || before !== policy + signature(file.path))
              throw new Error("OMP session unreadable or changed during scan; retry.");
            resumed ||= result.resumed;
            for (const batch of [result.records, result.tailRecords])
              for (const record of batch) {
                const [upstream, id, piKey, legacy] = JSON.parse(record.dedupeKey!) as [
                  string,
                  string,
                  string | null,
                  string | null,
                ];
                // Short entry IDs may be reused even within one session.
                const old = legacy ? legacyAux.get(legacy) : undefined;
                if (
                  old &&
                  old.upstream === upstream &&
                  old.record.timestampMs === record.timestampMs &&
                  old.record.model === record.model
                )
                  missing.delete(old.id);
                add(id, upstream, { ...record, provider, dedupeKey: piKey });
              }
            updates.set(key, { signature: before, position: JSON.stringify(result.position) });
          }
        }
        await scanFiles();
        if (missing.size) throw new Error("Incomplete legacy OMP source; import cancelled.");
        // Cursors don't identify which forks contributed a row. Verify corrections against
        // skipped copies and resumed prefixes before replacing a previously merged price.
        if (
          (skipped || resumed) &&
          changes.values().some(({ id, fingerprint }) => {
            const prior = stored.get(id);
            return prior && prior.fingerprint !== fingerprint;
          })
        ) {
          cursors.clear();
          changes.clear();
          updates.clear();
          priceOnlyDuplicates.clear();
          scanned = skipped = duplicates = excluded = 0;
          await scanFiles();
        }
      }
    }
    const removed = remove ? stored.size : legacyAux.size;
    if (remove) stored.clear();
    let inserted = 0;
    for (const entry of changes.values()) {
      const prior = stored.get(entry.id);
      if (prior?.fingerprint === entry.fingerprint) {
        changes.delete(entry.id);
        continue;
      }
      if (!prior) inserted++;
      stored.set(entry.id, entry);
    }
    const retained = [...stored.values()].filter(
      (entry) =>
        entry.record.timestampMs >= cutoff && !denied.has(entry.upstream) && !denied.has(source),
    );
    const reconciliation = reconcile(
      stateDir,
      source === "omp" ? [...retained, ...others] : [...others, ...retained],
    );
    if (!preview) {
      db.exec("BEGIN IMMEDIATE");
      if (snapshot(db) !== initial) throw new Error("Imported usage changed during scan; retry.");
      if (remove) {
        db.prepare("DELETE FROM usage_imports WHERE source=?").run(source);
        db.prepare("DELETE FROM usage_import_scan WHERE source=?").run(source);
      } else {
        if (legacyAux.size) {
          const retire = db.prepare("DELETE FROM usage_imports WHERE source='omp' AND source_id=?");
          for (const id of legacyAux.keys()) retire.run(id);
          db.prepare("DELETE FROM usage_import_scan WHERE source='omp'").run();
        }
        db.prepare("DELETE FROM usage_imports WHERE source=? AND timestamp_ms<?").run(
          source,
          cutoff,
        );
        for (const upstream of denied)
          db.prepare("DELETE FROM usage_imports WHERE source=? AND upstream=?").run(
            source,
            upstream,
          );
        const upsert = db.prepare(
          "INSERT INTO usage_imports(source,source_id,fingerprint,upstream,timestamp_ms,tokens,record) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source,source_id) DO UPDATE SET fingerprint=excluded.fingerprint,upstream=excluded.upstream,timestamp_ms=excluded.timestamp_ms,tokens=excluded.tokens,record=excluded.record",
        );
        for (const row of changes.values())
          upsert.run(
            source,
            row.id,
            row.fingerprint,
            row.upstream,
            row.record.timestampMs,
            totalTokens(row.record.totals),
            JSON.stringify(row.record),
          );
        const save = db.prepare(
          "INSERT OR REPLACE INTO usage_import_scan(source,file_key,signature,position) VALUES(?,?,?,?)",
        );
        for (const [key, value] of updates) save.run(source, key, value.signature, value.position);
      }
    }
    const quota = source === "omp" ? quotaHook?.(db, mode, { settings, nowMs }) : undefined;
    db.exec("COMMIT");
    return {
      source,
      mode,
      scanned,
      skipped,
      duplicates,
      priceOnlyDuplicates: priceOnlyDuplicates.size,
      excluded,
      inserted,
      corrected: changes.size - inserted,
      removed,
      raw,
      retainedRows: retained.length,
      retainedTokens: retained.reduce((sum, row) => sum + totalTokens(row.record.totals), 0),
      ...reconciliation,
      quota,
    };
  } finally {
    db.close();
  }
}

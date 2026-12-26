// oxlint-disable effecttsgo/node-builtin-import -- Exercises real SQLite WALs and transcript files.
import * as NodeFS from "node:fs";
import * as NodeAssert from "node:assert/strict";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EMPTY_TOTALS, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../persistence/Migrations/140_UsageImports.ts";
import { runUsageImport } from "./importUsage.ts";
import { hashCacheDiscriminator as hash } from "./usageTranscriptReader.ts";
import { piUsageFormat } from "@t3tools/provider-pi/server/usage";
import {
  canonicalUpstream,
  makeReconciler,
  purgeUsageImports,
  readUsageImports,
  type ImportedUsage,
} from "./usageImports.ts";

const timestamp = "2026-01-02T03:04:05.678Z";
const timestampMs = Date.parse(timestamp);
const record: UsageRecord = {
  timestampMs,
  provider: "codex",
  model: "gpt",
  totals: { ...EMPTY_TOTALS, uncachedInputTokens: 10, outputTokens: 2 },
  speed: "standard",
  reportedCostUsd: null,
  dedupeKey: null,
  sessionId: "",
};
it("retains occurrence ranks and surfaces uncertain overlaps without merging", () => {
  const matcher = makeReconciler();
  matcher.native(record);
  matcher.native(record);
  const omp = { source: "omp", upstream: "codex", record } as const;
  const router = { ...omp, source: "9router" } as const;
  const result = matcher.imports([
    omp,
    omp,
    omp,
    router,
    router,
    { ...router, record: { ...record, model: "different" } },
  ]);
  assert.equal(result.matched, 4);
  assert.equal(result.ambiguous, 1);
  assert.equal([...result.groups.values()].flat().length, 2);
});

it("pairs only mutually unique routed calls, keeping router accounting unless Pi counted it", () => {
  const totals = { ...record.totals, cachedInputTokens: 30, cacheCreationTokens: 5 };
  const router: ImportedUsage = {
    source: "9router",
    upstream: canonicalUpstream("commandcode"),
    record: { ...record, model: "vendor/model", totals },
  };
  const omp: ImportedUsage = {
    source: "omp",
    upstream: canonicalUpstream("9router"),
    record: { ...record, timestampMs: timestampMs + 5, model: "cmc/vendor/model", totals },
  };
  const changed = (row: ImportedUsage, patch: Partial<ImportedUsage["record"]>) => ({
    ...row,
    record: { ...row.record, ...patch },
  });
  const buffered = changed(omp, { totals: { ...totals, uncachedInputTokens: 2010 } });
  const retained = (...rows: ImportedUsage[]) =>
    [...makeReconciler().imports(rows).groups.values()].flat();
  assert.deepEqual(retained(omp, router), [router.record]);
  assert.deepEqual(retained(router, buffered), [router.record]);
  assert.deepEqual(retained(buffered), [buffered.record]);
  assert.deepEqual(retained(changed(omp, { timestampMs: timestampMs - 2000 }), router), [
    router.record,
  ]);
  for (const unrelated of [
    { ...omp, upstream: canonicalUpstream("openrouter") },
    changed(omp, { model: "cx/vendor/model" }),
    changed(omp, { timestampMs: timestampMs + 2001 }),
    changed(omp, { totals: { ...totals, uncachedInputTokens: 2060 } }),
    changed(omp, { totals: { ...totals, outputTokens: 3 } }),
    changed(omp, { totals: { ...totals, cachedInputTokens: 35, cacheCreationTokens: 0 } }),
  ])
    assert.lengthOf(retained(router, unrelated), 2);
  assert.lengthOf(retained(omp, buffered, router), 3);
  assert.lengthOf(retained(router, omp, router), 3);
  const claude = { ...router, upstream: "claude" };
  const omitted = changed(omp, { model: "cc/vendor/model", totals: record.totals });
  assert.deepEqual(retained(omitted, claude), [claude.record]);
  assert.lengthOf(retained(omitted, claude, changed(omp, { model: "cc/vendor/model" })), 3);
  const matcher = makeReconciler();
  matcher.native({ ...record, provider: "pi", dedupeKey: "synthetic-pi-key" });
  const result = matcher.imports([
    router,
    changed(omp, { dedupeKey: canonicalUpstream("synthetic-pi-key") }),
  ]);
  assert.equal(result.groups.size, 0);
  assert.equal(result.matched, 2);
});

it.effect("counts forked auxiliary events once without confusing them with Pi messages", () =>
  Effect.gen(function* () {
    const root = NodePath.resolve("tmp");
    NodeFS.mkdirSync(root, { recursive: true });
    const stateDir = NodeFS.mkdtempSync(NodePath.join(root, "usage-"));
    const dbPath = NodePath.join(stateDir, "state.sqlite");
    const options = {
      dbPath,
      stateDir,
      sourcePath: stateDir,
      source: "omp",
      mode: "apply",
      nowMs: timestampMs,
      settings: { providerInstances: {}, usageHistoryRetentionDays: "unlimited" },
    } as const;
    const event = { provider: "9router", model: "cc/assistant", usage: { input: 10, output: 2 } };
    const aux = { type: "model_usage", timestamp, id: "a", ...event };
    const write = (file: string, session: string, ...rows: unknown[]) =>
      NodeFS.writeFileSync(
        NodePath.join(stateDir, file + ".jsonl"),
        [{ type: "session", id: session }, ...rows].map((row) => JSON.stringify(row)).join("\n") +
          "\n",
      );
    try {
      yield* migration.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      write(
        "parent",
        "parent",
        aux,
        { type: "message", timestamp, id: aux.id, message: { role: "assistant", ...event } },
        { ...aux, id: "b" },
        { ...aux, timestamp: "2026-01-02T03:04:05.679Z" },
        { ...aux, model: "cc/other" },
      );
      write("fork", "fork", aux);
      const initial = yield* Effect.promise(() => runUsageImport(options));
      assert.equal(initial.retainedRows, 5);
      assert.equal(initial.duplicates, 1);
      assert.equal(initial.retainedTokens, 60);
      assert.equal((yield* Effect.promise(() => runUsageImport(options))).scanned, 0);
      write("fork", "fork", { ...aux, usage: { input: 11, output: 2 } });
      yield* Effect.promise(() => NodeAssert.rejects(runUsageImport(options), /Conflicting OMP/));
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        const key = hash(JSON.stringify(["pi", "a", timestamp, "9router/cc/assistant"]));
        const piKey = db.prepare(
          "SELECT json_extract(record, '$.dedupeKey') AS k FROM usage_imports WHERE source_id=?",
        );
        assert.equal(piKey.get(key)?.k, key);
        assert.equal(piKey.get("model_usage:" + key)?.k, null);
        const legacy = hash(hash("fork") + ":a");
        db.prepare("UPDATE usage_imports SET source_id=? WHERE source='omp' AND source_id=?").run(
          legacy,
          "model_usage:" + key,
        );
        write("fork", "unexpected", aux);
        yield* Effect.promise(() => NodeAssert.rejects(runUsageImport(options), /legacy OMP/));
        for (const reused of [
          { ...aux, timestamp: "2026-01-02T03:04:05.679Z" },
          { ...aux, model: "cc/other" },
          { ...aux, provider: "anthropic" },
        ]) {
          write("fork", "fork", reused);
          yield* Effect.promise(() => NodeAssert.rejects(runUsageImport(options), /legacy OMP/));
          assert.equal(piKey.get(legacy)?.k, null);
        }
        write("fork", "fork", aux);
        const preview = yield* Effect.promise(() =>
          runUsageImport({ ...options, mode: "preview" }),
        );
        assert.equal(preview.retainedRows, 5);
        assert.equal(preview.removed, 1);
        assert.equal(piKey.get(legacy)?.k, null);
        yield* Effect.promise(() =>
          NodeAssert.rejects(
            runUsageImport(options, () => {
              throw new Error("quota failure");
            }),
          ),
        );
        assert.equal(piKey.get(legacy)?.k, null);
        const upgraded = yield* Effect.promise(() => runUsageImport(options));
        assert.equal(upgraded.scanned, 2);
        assert.equal(upgraded.retainedTokens, 60);
        assert.isUndefined(piKey.get(legacy));
        assert.equal((yield* Effect.promise(() => runUsageImport(options))).scanned, 0);
      } finally {
        db.close();
      }
    } finally {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "imports WAL and title-prefixed transcripts atomically, rescans corrections and reverses by owner",
  () =>
    Effect.gen(function* () {
      const root = NodePath.resolve("tmp");
      NodeFS.mkdirSync(root, { recursive: true });
      const stateDir = NodeFS.mkdtempSync(NodePath.join(root, "usage-"));
      const dbPath = NodePath.join(stateDir, "state.sqlite");
      const sourcePath = NodePath.join(stateDir, "router.sqlite");
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        usageHistoryRetentionDays: "unlimited" as const,
        providerInstances: {},
      };
      const router = {
        dbPath,
        stateDir,
        sourcePath,
        settings,
        nowMs: timestampMs,
        source: "9router",
        mode: "apply",
      } as const;
      const omp = { ...router, source: "omp", sourcePath: stateDir } as const;
      const writer = new NodeSqlite.DatabaseSync(sourcePath);
      const layer = NodeSqliteClient.layer({ filename: dbPath });
      try {
        writer.exec(
          "PRAGMA journal_mode=WAL;CREATE TABLE usageHistory(id INTEGER PRIMARY KEY,timestamp TEXT, provider TEXT,model TEXT,promptTokens INTEGER,completionTokens INTEGER,cost REAL)",
        );
        const insert = writer.prepare("INSERT INTO usageHistory VALUES(?,?,?,?,?,?,?)");
        for (const id of [1, 2]) insert.run(id, timestamp, "codex", "gpt", 10, 2, 0);
        assert.equal(
          (yield* Effect.promise(() => runUsageImport({ ...router, mode: "preview" }))).inserted,
          2,
        );
        assert.isFalse(NodeFS.existsSync(dbPath));
        yield* migration.pipe(Effect.provide(layer));
        const initial = yield* Effect.promise(() => runUsageImport(router));
        assert.deepEqual(initial.raw, { rows: 2, tokens: 24 });
        assert.equal(initial.retainedTokens, 24);
        const again = yield* Effect.promise(() => runUsageImport(router));
        assert.equal(again.inserted, 0);
        assert.equal(again.scanned, 0);
        const event = { provider: "openai-codex", model: "gpt", usage: { input: 10, output: 2 } };
        const body =
          [
            { type: "title" },
            { type: "session", id: "session" },
            { type: "message", timestamp, id: "one", message: { role: "assistant", ...event } },
            { type: "model_usage", timestamp, id: "two", ...event },
            { type: "message", timestamp, id: "task", message: { role: "toolResult", ...event } },
          ]
            .map((row) => JSON.stringify(row))
            .join("\n") + "\n";
        const file = NodePath.join(stateDir, "a.jsonl");
        NodeFS.writeFileSync(file, body);
        NodeFS.writeFileSync(NodePath.join(stateDir, "b.jsonl"), body);
        yield* Effect.promise(() =>
          NodeAssert.rejects(
            runUsageImport(omp, () => {
              throw new Error("quota failure");
            }),
          ),
        );
        assert.equal(
          (yield* Effect.promise(() => runUsageImport({ ...omp, mode: "preview" }))).inserted,
          2,
        );
        const applied = yield* Effect.promise(() =>
          runUsageImport(omp, (_db, mode, args) => {
            assert.equal(mode, "apply");
            assert.equal(args.settings, settings);
            return { added: 1 };
          }),
        );
        assert.equal(applied.inserted, 2);
        assert.equal(applied.matched, 2);
        const pi = piUsageFormat.parseLine(body.split("\n")[2]!, { sessionId: "session" })[0]!;
        const imported = yield* Effect.gen(function* () {
          return yield* readUsageImports(
            yield* SqlClient.SqlClient,
            0,
            timestampMs + 1,
            0,
            new Set(),
          );
        }).pipe(Effect.provide(layer));
        for (const rows of [imported, imported.toReversed()]) {
          const matcher = makeReconciler();
          matcher.native(pi);
          const { groups } = matcher.imports(rows);
          assert.equal([...groups.values()].flat().length, 1);
        }
        assert.equal(applied.netImportedTokens, 24);
        assert.equal((yield* Effect.promise(() => runUsageImport(omp))).scanned, 0);
        const copy = NodePath.join(stateDir, "b.jsonl");
        const correctedBody = body.replace('"input":10', '"input":11');
        NodeFS.writeFileSync(copy, correctedBody);
        yield* Effect.promise(() =>
          NodeAssert.rejects(runUsageImport({ ...omp, mode: "preview" }), /Conflicting OMP/),
        );
        NodeFS.writeFileSync(file, "\n" + body);
        yield* Effect.promise(() =>
          NodeAssert.rejects(runUsageImport({ ...omp, mode: "preview" }), /Conflicting OMP/),
        );
        NodeFS.writeFileSync(file, correctedBody);
        const correction = yield* Effect.promise(() => runUsageImport(omp));
        assert.equal(correction.corrected, 1);
        assert.equal(correction.duplicates, 2);
        assert.equal(correction.retainedTokens, 25);
        const priced = (cost: number) =>
          correctedBody.replace('"input":11', `"input":11,"cost":{"total":${cost}}`);
        NodeFS.writeFileSync(copy, priced(2));
        const enriched = yield* Effect.promise(() => runUsageImport(omp));
        assert.equal(enriched.priceOnlyDuplicates, 1);
        assert.equal(enriched.corrected, 1);
        assert.equal(enriched.retainedTokens, 25);
        NodeFS.writeFileSync(file, priced(2));
        NodeFS.writeFileSync(copy, priced(1));
        const reversedPrices = yield* Effect.promise(() => runUsageImport(omp));
        assert.equal(reversedPrices.priceOnlyDuplicates, 1);
        assert.equal(reversedPrices.corrected, 0);
        NodeFS.writeFileSync(file, priced(1));
        assert.equal((yield* Effect.promise(() => runUsageImport(omp))).corrected, 1);
        NodeFS.appendFileSync(
          file,
          JSON.stringify({ type: "model_usage", timestamp, id: "three", ...event }) + "\n",
        );
        assert.equal((yield* Effect.promise(() => runUsageImport(omp))).inserted, 1);
        writer.exec("UPDATE usageHistory SET promptTokens=20 WHERE id=1");
        const corrected = yield* Effect.promise(() => runUsageImport(router));
        assert.equal(corrected.corrected, 1);
        assert.equal(corrected.retainedTokens, 34);
        writer.exec(
          "UPDATE usageHistory SET timestamp='2026-01-02T03:05:00.000Z',provider='private-custom-alias' WHERE id=1",
        );
        const recycled = yield* Effect.promise(() => runUsageImport(router));
        assert.equal(recycled.inserted, 1);
        assert.equal(recycled.corrected, 0);
        const replacement = NodePath.join(stateDir, "replacement.sqlite");
        const second = new NodeSqlite.DatabaseSync(replacement);
        try {
          second.exec(
            "CREATE TABLE usageHistory(id INTEGER PRIMARY KEY,timestamp TEXT,provider TEXT,model TEXT,promptTokens INTEGER,completionTokens INTEGER,cost REAL)",
          );
          second
            .prepare("INSERT INTO usageHistory VALUES (1,?,'codex','gpt',10,2,0)")
            .run(timestamp);
        } finally {
          second.close();
        }
        assert.equal(
          (yield* Effect.promise(() => runUsageImport({ ...router, sourcePath: replacement })))
            .inserted,
          1,
        );
        const target = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          assert.equal(
            target
              .prepare(
                "SELECT COUNT(*) n FROM usage_imports WHERE upstream='private-custom-alias' OR record LIKE '%private-custom-alias%'",
              )
              .get()?.n,
            0,
          );
        } finally {
          target.close();
        }
        assert.equal(
          (yield* Effect.promise(() => runUsageImport({ ...router, mode: "preview-delete" })))
            .removed,
          4,
        );
        assert.equal(
          (yield* Effect.promise(() => runUsageImport({ ...router, mode: "delete" }))).removed,
          4,
        );
        assert.equal((yield* Effect.promise(() => runUsageImport(omp))).retainedRows, 3);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.equal((yield* readUsageImports(sql, 0, timestampMs + 1, 0, new Set())).length, 3);
          yield* purgeUsageImports(sql, new Set(["codex"]));
          assert.equal((yield* readUsageImports(sql, 0, timestampMs + 1, 0, new Set())).length, 0);
        }).pipe(Effect.provide(layer));
        assert.equal((yield* Effect.promise(() => runUsageImport(omp))).inserted, 3);
        writer.exec(
          "ALTER TABLE usageHistory ADD COLUMN tokens TEXT; DELETE FROM usageHistory WHERE id IN (1,2)",
        );
        writer
          .prepare(
            "INSERT INTO usageHistory VALUES(3,?,'commandcode','vendor/model',35826,625,0,?)",
          )
          .run(timestamp, JSON.stringify({ cached_tokens: 32640, cache_creation_input_tokens: 0 }));
        NodeFS.appendFileSync(
          file,
          JSON.stringify({
            type: "model_usage",
            id: "routed",
            timestamp: "2026-01-02T03:04:05.683Z",
            provider: "9router",
            model: "cmc/vendor/model",
            usage: { input: 5186, cacheRead: 32640, output: 625 },
          }) + "\n",
        );
        const beforeRoute = yield* Effect.promise(() => runUsageImport(omp));
        const combined = yield* Effect.promise(() => runUsageImport(router));
        assert.equal(combined.matched, 1);
        assert.equal(combined.retainedTokens, 36451);
        assert.equal(combined.netImportedTokens, beforeRoute.netImportedTokens - 2000);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const range = (start: number, end: number) =>
            readUsageImports(sql, timestampMs + start, timestampMs + end, 0, new Set(["codex"]));
          assert.equal(makeReconciler().imports(yield* range(0, 6)).matched, 1);
          assert.equal(makeReconciler().imports(yield* range(0, 5)).matched, 0);
          assert.equal(makeReconciler().imports(yield* range(1, 6)).matched, 0);
        }).pipe(Effect.provide(layer));
        const reversed = yield* Effect.promise(() => runUsageImport({ ...router, mode: "delete" }));
        assert.equal(reversed.netImportedTokens, beforeRoute.netImportedTokens);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.equal(
            (yield* readUsageImports(sql, 0, timestampMs + 2, timestampMs + 1, new Set())).length,
            0,
          );
        }).pipe(Effect.provide(layer));
      } finally {
        writer.close();
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }),
);

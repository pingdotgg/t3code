import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  LEGACY_ANTIGRAVITY_CACHE_FILE_NAME,
  antigravityCacheBase,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const countResolutions = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  let count = 0;
  const tracer = Tracer.make({
    span: (options) => {
      if (options.name === "readAntigravityUsage.resolveCandidates") count += 1;
      return new Tracer.NativeSpan(options);
    },
  });
  return effect.pipe(
    Effect.withTracer(tracer),
    Effect.map((result) => ({ result, resolutions: count })),
  );
};

const records = (result: Pick<Effect.Success<ReturnType<typeof readAntigravityUsage>>, "files">) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            4,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-4-neon-h"),
                ...protoBytes(4, [...protoNumber(2, 20), ...protoText(11, "response-h")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
          ["gemini-4-neon-h", "gemini-4-neon"],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
        "gemini-4-neon": { input_cost_per_token: 2e-6, output_cost_per_token: 12e-6 },
      });
      const priced = records(result).map((record) => priceUsage(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(5).fill("modelPriced"),
      );
      for (const [index, expected] of [7.5e-6, 8.25e-6, 6e-6, 75e-6, 40e-6].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rebuilds version 2 caches to price Gemini -b variants and their unnamed model id at the base rate",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        yield* seedDatabase(path.join(dir, "neon-b.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            for (const [idx, name] of ["gemini-4-neon", "gemini-4-neon-b"].entries()) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                new Uint8Array(
                  protoBytes(1, [
                    ...protoText(19, name),
                    ...protoNumber(3, 1532),
                    ...protoBytes(4, [...protoNumber(2, 10), ...protoText(11, `named-${idx}`)]),
                  ]),
                ),
              ]);
            }
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              5,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, 1532),
                  ...protoNumber(2, 10),
                  ...protoText(11, "unnamed"),
                ]),
              ),
            ]);
          }),
        );
        const fs = yield* FileSystem.FileSystem;
        const state = (yield* ProviderHost.ProviderHost).paths.stateDir;
        const legacy = path.join(state, LEGACY_ANTIGRAVITY_CACHE_FILE_NAME);
        const base = path.join(state, ANTIGRAVITY_CACHE_FILE_NAME);
        const cache = makeAntigravityUsageCache();
        yield* readAntigravityUsage(dir, 0, cache);
        const { strings, databases } = JSON.parse(
          [...encodeAntigravityUsageCache(cache.databases, "legacy")].join(""),
        );
        const file = yield* fs.realPath(path.join(dir, "neon-b.db"));
        databases[file].m = [[1532, null]];
        const obsolete = { version: 2, strings, databases };
        assert.strictEqual(decodeAntigravityUsageCache(obsolete).databases.size, 0);
        yield* fs.writeFileString(legacy, JSON.stringify(obsolete));

        const rebuilt = yield* Effect.gen(function* () {
          const first = yield* scanUsage(dir);
          assert.isFalse(yield* fs.exists(legacy));
          assert.deepStrictEqual(yield* scanUsage(dir), first);
          return first;
        }).pipe(Effect.provide(AntigravityUsage.layer));
        assert.deepStrictEqual(
          rebuilt.map((record) => record.rateModel ?? record.model),
          ["gemini-4-neon", "gemini-4-neon", "gemini-4-neon"],
        );
        yield* fs.remove(file);
        assert.deepStrictEqual(
          yield* scanUsage(dir).pipe(Effect.provide(AntigravityUsage.layer)),
          rebuilt,
        );
        yield* scanUsage(dir, Number.MAX_SAFE_INTEGER).pipe(Effect.provide(AntigravityUsage.layer));
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(base)).databases, {});
        assert.isFalse(yield* fs.exists(`${base}.changes`));
      }).pipe(Effect.provide(hostLayer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        // Integer 1 must stay rejected as non-blob rather than colliding with the oversized sentinel.
        yield* seedDatabase(path.join(dir, "non-blob.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, 1]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [
          path.join(dir, "broken.db"),
          path.join(dir, "non-blob.db"),
        ]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists and reloads the Antigravity usage cache and serves fromMemory reads without disk I/O",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp1 = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const stamp2 = [...protoNumber(1, 1780500000), ...protoNumber(2, 0)];
        const usage1 = [...protoNumber(1, 1026), ...protoNumber(2, 50), ...protoText(11, "r-1")];
        const usage2 = [...protoNumber(1, 1026), ...protoNumber(2, 80), ...protoText(11, "r-2")];
        yield* seedDatabase(path.join(dir, "cached-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, usage1),
                  ...protoText(19, "Claude Opus 4.6"),
                  ...protoBytes(9, protoBytes(4, stamp1)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usage2), ...protoBytes(8, stamp2)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "empty-session.db"), (db) => createTables(db));

        // Equal-quality cross-file dedupe across nested dir `a/nested.db` vs sibling `a-db.db`:
        // disk walk visits `a/nested.db` before `a-db.db`, and cache reload must assign the same owner.
        const nestedDir = path.join(dir, "a");
        yield* fs.makeDirectory(nestedDir);
        const sharedUsageNested = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        const sharedUsageSibling = [
          ...protoNumber(1, 246),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        yield* seedDatabase(path.join(nestedDir, "nested.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageNested), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "a-db.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageSibling), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );

        const firstCache = makeAntigravityUsageCache();
        const first = yield* readAntigravityUsage(dir, 0, firstCache);
        assert.isTrue(firstCache.dirty);
        assert.strictEqual(records(first).length, 3);
        const diskShared = records(first).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(diskShared?.sessionId, "nested");
        assert.strictEqual(diskShared?.model, "claude-opus-4-6");

        const reloadCache = (source: ReturnType<typeof makeAntigravityUsageCache>) => {
          const next = makeAntigravityUsageCache();
          for (const [canonical, entry] of decodeAntigravityUsageCache(
            JSON.parse([...encodeAntigravityUsageCache(source.databases, "base")].join("")),
          ).databases) {
            next.databases.set(canonical, entry);
          }
          return next;
        };

        const encodedPayload = JSON.parse(
          [...encodeAntigravityUsageCache(firstCache.databases, "base")].join(""),
        ) as {
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        const reloadedCache = reloadCache(firstCache);

        const { result: fromMemoryFull, resolutions: provisionalFirst } = yield* countResolutions(
          readAntigravityUsageFromCache([dir], 0, reloadedCache),
        );
        assert.strictEqual(provisionalFirst, 1);
        assert.strictEqual(reloadedCache.resolved, undefined);
        assert.strictEqual(reloadedCache.lastScannedAtMs, 0);
        const cachedShared = records(fromMemoryFull).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(cachedShared?.sessionId, diskShared?.sessionId);
        assert.strictEqual(cachedShared?.model, diskShared?.model);
        assert.deepStrictEqual(
          records(fromMemoryFull).map((record) => [
            record.dedupeKey,
            record.totals.uncachedInputTokens,
          ]),
          [
            ["antigravity:11:r-shared", 30],
            ["antigravity:11:r-2", 80],
            ["antigravity:11:r-1", 50],
          ],
        );

        // Negative token counts in persisted cache entries are rejected rather than reused.
        const corruptedKey = path.join(dir, "cached-session.db");
        const corruptedRow = [...(encodedPayload.databases[corruptedKey]?.c?.[0] ?? [])];
        corruptedRow[3] = -50;
        const corruptedDecoded = decodeAntigravityUsageCache({
          ...encodedPayload,
          databases: {
            ...encodedPayload.databases,
            [corruptedKey]: { ...encodedPayload.databases[corruptedKey], c: [corruptedRow] },
          },
        });
        assert.isFalse(corruptedDecoded.databases.has(corruptedKey));
        assert.strictEqual(corruptedDecoded.status, "damaged");

        const { result: fromMemoryWindowed, resolutions: provisionalSecond } =
          yield* countResolutions(
            readAntigravityUsageFromCache([dir], 1780400000000, reloadedCache),
          );
        assert.strictEqual(provisionalSecond, 0);
        assert.deepStrictEqual(
          records(fromMemoryWindowed).map((record) => record.dedupeKey),
          ["antigravity:11:r-2"],
        );

        // Provisional reads never publish a snapshot; the unchanged exact follow-up reuses their resolution.
        assert.strictEqual(reloadedCache.resolved, undefined);
        const { result: second, resolutions: exactFollowup } = yield* countResolutions(
          readAntigravityUsage(dir, 0, reloadedCache),
        );
        assert.strictEqual(exactFollowup, 0);
        assert.strictEqual(reloadedCache.provisional, undefined);
        assert.isFalse(reloadedCache.dirty);
        assert.deepStrictEqual(second.files, first.files);

        // Symlinked root alias reuses provisional records while reporting the alias root and paths.
        const aliasParent = yield* tempDir;
        const aliasDir = path.join(aliasParent, "alias-root");
        yield* fs.symlink(dir, aliasDir);
        const aliasCache = reloadCache(firstCache);
        yield* readAntigravityUsageFromCache([dir], 0, aliasCache);
        const { result: aliasExact, resolutions: aliasResolutions } = yield* countResolutions(
          readAntigravityUsage(aliasDir, 0, aliasCache),
        );
        assert.strictEqual(aliasResolutions, 0);
        assert.strictEqual(aliasCache.provisional, undefined);
        assert.deepStrictEqual(aliasExact.files, (yield* readAntigravityUsage(aliasDir, 0)).files);

        // Creating or removing an empty configured root updates cache.resolved.existingDirs on hit.
        const emptyRoot = path.join(dir, "extra-root");
        const missingExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...missingExtra.existingDirs], [dir]);
        yield* fs.makeDirectory(emptyRoot);
        const withExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...withExtra.existingDirs], [dir, emptyRoot]);
        assert.deepStrictEqual([...(reloadedCache.resolved?.existingDirs ?? [])], [dir, emptyRoot]);
        const cachedWithExtra = yield* readAntigravityUsageFromCache(
          [dir, emptyRoot],
          0,
          reloadedCache,
        );
        assert.deepStrictEqual([...cachedWithExtra.existingDirs], [dir, emptyRoot]);

        // Corrupting a previously cached database evicts its stale entry from cache.databases.
        yield* fs.writeFileString(path.join(dir, "cached-session.db"), "corrupted");
        const afterCorrupt = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.include(afterCorrupt.errors, path.join(dir, "cached-session.db"));
        assert.isFalse(reloadedCache.databases.has(path.join(dir, "cached-session.db")));

        // A database removed past retention between the provisional and exact reads forces a fresh resolution.
        const removedCache = reloadCache(reloadedCache);
        yield* readAntigravityUsageFromCache([dir, emptyRoot], 0, removedCache);
        yield* fs.remove(path.join(nestedDir, "nested.db"));
        const afterRemoval = yield* countResolutions(
          readAntigravityUsage(
            [dir, emptyRoot],
            1780400000000,
            removedCache,
            Number.MAX_SAFE_INTEGER,
          ),
        );
        assert.strictEqual(afterRemoval.resolutions, 1);
        assert.deepStrictEqual(
          afterRemoval.result.files,
          (yield* readAntigravityUsage([dir, emptyRoot], 1780400000000)).files,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "streams metadata in bounded turns with oversized blobs, nulls, reversed idx and mid-scan interruption",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const padding = protoBytes(2, Array(200 * 1024).fill(7));
        const usage = (key: string, tokens: number) =>
          protoBytes(4, [...protoNumber(2, tokens), ...protoText(11, key)]);
        const generation = (idx: number, key: string, large: boolean) =>
          new Uint8Array([...protoBytes(1, usage(key, 1000 + idx)), ...(large ? padding : [])]);
        const step = (idx: number, large: boolean) =>
          new Uint8Array([
            ...protoBytes(9, [...protoNumber(2, 10 + idx), ...protoText(11, `s-${idx}`)]),
            ...(large ? padding : []),
          ]);
        yield* seedDatabase(path.join(dir, "large.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("PRAGMA journal_mode=WAL");
            yield* createTables(db);
            // Reverse insertion order with two consecutive oversized blobs.
            for (const [position, idx] of Array.from(
              { length: 500 },
              (_, i) => 499 - i,
            ).entries()) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                generation(idx, `g-${idx}`, position === 40 || position === 41),
              ]);
            }
            for (let idx = 0; idx < 20; idx += 1) {
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                idx === 8 ? null : idx,
                idx >= 5 && idx <= 12 ? null : step(idx, idx === 15 || idx === 16),
              ]);
            }
            // Null steps still count toward the row limit even though they consume no blob bytes.
            yield* db.exec(`
              WITH RECURSIVE padding(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM padding WHERE i < 1800)
              INSERT INTO steps SELECT i+20, NULL FROM padding
            `);
          }),
        );
        // Interrupt mid-scan at the first yield and verify the scan stops cleanly without blocking subsequent reads.
        const yielded = yield* Deferred.make<void>();
        const interruptScheduler = new Scheduler.MixedScheduler("async", (task) => {
          Deferred.doneUnsafe(yielded, Effect.void);
          const timer = setImmediate(task);
          return () => clearImmediate(timer);
        });
        const fiber = yield* readAntigravityUsage(dir, 0).pipe(
          Effect.provideService(Scheduler.Scheduler, interruptScheduler),
          Effect.forkChild,
        );
        yield* Deferred.await(yielded);
        yield* Fiber.interrupt(fiber);
        assert.isTrue((yield* Fiber.await(fiber))._tag === "Failure");

        let turns = 0;
        const scheduler = new Scheduler.MixedScheduler("async", (task) => {
          turns += 1;
          const timer = setImmediate(task);
          return () => clearImmediate(timer);
        });
        const result = yield* readAntigravityUsage(dir, 0).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
        );
        assert.deepStrictEqual(result.errors, []);
        const steps = Array.from({ length: 20 }, (_, idx) => idx).filter(
          (idx) => idx < 5 || idx > 12,
        );
        const generations = Array.from({ length: 500 }, (_, idx) => `g-${idx}`);
        assert.deepStrictEqual(
          records(result).map((record) => record.dedupeKey),
          [
            ...steps.map((idx) => `antigravity:11:s-${idx}`),
            ...generations.map((key) => `antigravity:11:${key}`),
          ],
        );
        assert.strictEqual(records(result)[0]?.totals.uncachedInputTokens, 10);
        // Expect 24 yields. Removing either row cap loses seven, and yielding per row adds hundreds.
        assert.isAtLeast(turns, 22);
        assert.isBelow(turns, 32);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an empty WAL left by the reader's own read-only open keeps the cache valid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const file = path.join(dir, "wal-session.db");
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* db.exec("PRAGMA journal_mode=WAL");
          yield* createTables(db);
        }),
      );
      assert.isFalse(yield* fs.exists(`${file}-wal`));

      const cache = makeAntigravityUsageCache();
      yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual((yield* fs.stat(`${file}-wal`)).size, 0n);

      cache.dirty = false;
      yield* readAntigravityUsage(dir, 0, cache);
      assert.isFalse(cache.dirty);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a deleted database's cached usage in later reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const file = path.join(dir, "deleted-session.db");
      const stamp = protoNumber(1, 1780000000);
      const usage = [...protoNumber(2, 100), ...protoNumber(3, 40), ...protoText(11, "response-1")];
      const generation = protoBytes(1, [
        ...protoBytes(4, usage),
        ...protoText(19, "Gemini 3 Pro"),
        ...protoBytes(9, protoBytes(4, stamp)),
      ]);
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, new Uint8Array(generation)]);
        }),
      );

      const cache = makeAntigravityUsageCache();
      const before = records(yield* readAntigravityUsage(dir, 0, cache));
      assert.strictEqual(before.length, 1);

      yield* fs.remove(file);
      const after = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(after.errors, []);
      assert.deepStrictEqual(records(after), before);
      const reloaded = makeAntigravityUsageCache();
      for (const [canonical, entry] of decodeAntigravityUsageCache(
        JSON.parse([...encodeAntigravityUsageCache(cache.databases, "base")].join("")),
      ).databases) {
        reloaded.databases.set(canonical, entry);
      }
      assert.deepStrictEqual(
        records(yield* readAntigravityUsageFromCache([dir], 0, reloaded)),
        before,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const hostLayer = TestProviderHost.layer().pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const scanUsage = Effect.fn("test.scanUsage")(function* (
  dir: string,
  retentionCutoffMs = 0,
  fromMemory = false,
  expectedStatus: "ok" | "partial" = "ok",
) {
  const service = yield* AntigravityUsage.AntigravityUsage;
  const scans = yield* service.scan({
    instances: [
      {
        instanceId: ProviderInstanceId.make("antigravity"),
        config: undefined,
        environment: { ANTIGRAVITY_DATA_DIR: dir },
        configured: true,
      },
    ],
    unreadInstanceIds: [],
    windowStartMs: 0,
    retentionCutoffMs,
    fromMemory,
  });
  for (const scan of scans) assert.strictEqual(scan.status, expectedStatus);
  yield* service.awaitPersisted;
  return scans[0]!.files?.flatMap((file) => file.records) ?? [];
});

const persistenceFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.realPath(yield* tempDir);
  const state = (yield* ProviderHost.ProviderHost).paths.stateDir;
  const base = path.join(state, ANTIGRAVITY_CACHE_FILE_NAME);
  const legacy = path.join(state, LEGACY_ANTIGRAVITY_CACHE_FILE_NAME);
  const file = (name: string) => path.join(dir, `${name}.db`);
  const sessions = Array.from({ length: 11 }, (_, i) => `saved-${i}`);
  const databases = Object.fromEntries(
    sessions.map((name, i) => {
      const key = `antigravity:11:${name}`;
      return [
        file(name),
        {
          f: "10:20:20/-",
          m: [],
          c: [[1000 + i, 0, i + 1, 10, 0, 0, 0, 0, key, 246, 0, 2, [key]]],
        },
      ];
    }),
  );
  yield* fs.writeFileString(
    legacy,
    JSON.stringify({ version: 3, strings: ["", ...sessions], databases }),
  );
  const addStep = (name: string, key: string, idx = 0) =>
    seedDatabase(file(name), (db) =>
      Effect.gen(function* () {
        if (idx === 0) yield* createTables(db);
        const usage = [...protoNumber(1, 246), ...protoNumber(2, 50), ...protoText(11, key)];
        yield* db.run("INSERT INTO steps VALUES (?, ?)", [
          idx,
          new Uint8Array(protoBytes(9, usage)),
        ]);
      }),
    );
  yield* addStep("live", "first");
  const restart = (cutoff = 0, fromMemory = false) =>
    scanUsage(dir, cutoff, fromMemory).pipe(Effect.provide(AntigravityUsage.layer));
  const initial = yield* restart();
  assert.strictEqual(initial.length, 12);
  return { fs, dir, base, changes: `${base}.changes`, legacy, file, addStep, restart, initial };
});

it("compacts at a quarter of either candidate weight or database count", () => {
  const row = [1000, 0, 0, 10, 0, 0, 0, 0, null, 246, 0, 2, []];
  const large = { f: "10:20:20/-", m: [], c: [row, row] };
  const small = { f: "10:20:20/-", n: true };
  const { databases } = decodeAntigravityUsageCache({
    version: 3,
    strings: [""],
    databases: { a: large, b: large, c: small, d: small, e: small, f: small, g: small, h: small },
  });
  const base = antigravityCacheBase("base", databases);
  const changes = (...keys: string[]) => {
    const current = new Map(databases);
    for (const key of keys) current.set(key, { ...databases.get(key)!, fingerprint: "10:30:30/-" });
    return base.changes(current, false);
  };
  assert.isDefined(changes("c"));
  assert.isUndefined(changes("a"));
  assert.isUndefined(changes("c", "d"));
});

it.effect("compacts expired entries even when the legacy file stays damaged", () =>
  Effect.gen(function* () {
    const { fs, dir, base, changes, legacy, file } = yield* persistenceFixture;
    yield* fs.writeFileString(legacy, "{");
    yield* Effect.gen(function* () {
      yield* scanUsage(dir, 1001, false, "partial");
      assert.isTrue(yield* fs.exists(changes));
      yield* scanUsage(dir, 1003, false, "partial");
    }).pipe(Effect.provide(AntigravityUsage.layer));
    assert.isFalse(yield* fs.exists(changes));
    const { databases } = decodeAntigravityUsageCache(JSON.parse(yield* fs.readFileString(base)));
    assert.strictEqual(databases.size, 9);
    assert.isFalse(databases.has(file("saved-0")));
    assert.strictEqual(yield* fs.readFileString(legacy), "{");
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("migrates v3 history, persists cumulative updates and expirations, then compacts", () =>
  Effect.gen(function* () {
    const { fs, dir, base, changes, legacy, file, addStep, restart, initial } =
      yield* persistenceFixture;
    const snapshot = yield* fs.stat(base);
    assert.isFalse(yield* fs.exists(legacy));
    assert.deepStrictEqual(yield* restart(0, true), initial);
    assert.isFalse(yield* fs.exists(changes));

    yield* addStep("live", "saved-5", 1);
    yield* fs.utimes(file("live"), 100, 100);
    const updated = yield* restart();
    const shared = updated.find((record) => record.dedupeKey === "antigravity:11:saved-5");
    assert.strictEqual(shared?.sessionId, "live");
    assert.strictEqual(shared?.totals.uncachedInputTokens, 50);
    assert.isTrue((yield* fs.stat(changes)).size * 4n < snapshot.size);
    assert.deepStrictEqual(yield* restart(0, true), updated);

    const expired = yield* restart(1001);
    assert.strictEqual(expired.length, updated.length - 1);
    const delta = yield* fs.readFileString(changes);
    assert.deepStrictEqual(JSON.parse(delta.split("\n").at(-1)!).removed, [file("saved-0")]);
    const unchanged = yield* fs.stat(base);
    assert.deepStrictEqual(unchanged.ino, snapshot.ino);
    assert.strictEqual(unchanged.size, snapshot.size);
    assert.deepStrictEqual(yield* restart(0, true), expired);

    yield* fs.remove(file("live"));
    const compacted = yield* restart(1002);
    assert.deepStrictEqual(
      compacted,
      expired.filter((record) => record.sessionId !== "saved-1"),
    );
    assert.isFalse(yield* fs.exists(changes));
    const stale = JSON.stringify({
      baseId: JSON.parse(delta.split("\n")[0]!).baseId,
      removed: [file("live")],
    });
    yield* fs.writeFileString(changes, stale);
    assert.deepStrictEqual(yield* restart(0, true), compacted);

    const damaged = JSON.parse(yield* fs.readFileString(base));
    damaged.databases[file("bad")] = null;
    yield* fs.writeFileString(base, JSON.stringify(damaged));
    const repaired = yield* scanUsage(dir, 0, false, "partial").pipe(
      Effect.provide(AntigravityUsage.layer),
    );
    assert.isTrue(repaired.some((record) => record.sessionId === "live"));
    assert.deepStrictEqual(repaired, compacted);
    assert.deepStrictEqual(yield* restart(), compacted);
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("merges history saved during a downgrade without undoing newer changes or removals", () =>
  Effect.gen(function* () {
    const { fs, dir, base, changes, legacy, file, addStep, restart } = yield* persistenceFixture;
    const { databases: original } = decodeAntigravityUsageCache(
      JSON.parse(yield* fs.readFileString(base)),
    );
    yield* addStep("live", "second", 1);
    yield* fs.utimes(file("live"), 100, 100);
    yield* restart(1001);
    assert.isTrue(yield* fs.exists(changes));
    yield* fs.remove(file("live"));

    yield* addStep("downgraded", "unique");
    yield* addStep("saved-1", "newer-wal");
    const olderServer = makeAntigravityUsageCache();
    yield* readAntigravityUsage(dir, 0, olderServer);
    const entries = olderServer.databases;
    entries.set(file("live"), { ...original.get(file("live"))!, fingerprint: "10:30:30/-" });
    entries.set(file("saved-0"), original.get(file("saved-0"))!);
    entries.set(file("saved-1"), {
      ...entries.get(file("saved-1"))!,
      fingerprint: "10:10:10/5:40:40",
    });
    const { version, strings, databases } = JSON.parse(
      [...encodeAntigravityUsageCache(entries, "legacy")].join(""),
    );
    const downgraded = JSON.stringify({ version, strings, databases });
    yield* fs.writeFileString(legacy, downgraded);
    yield* fs.remove(file("downgraded"));
    yield* fs.remove(file("saved-1"));

    const merged = yield* restart();
    const keys = merged.map((record) => record.dedupeKey);
    assert.include(keys, "antigravity:11:unique");
    assert.include(keys, "antigravity:11:second");
    assert.include(keys, "antigravity:11:newer-wal");
    assert.notInclude(keys, "antigravity:11:saved-1");
    assert.notInclude(keys, "antigravity:11:saved-0");
    assert.isFalse(yield* fs.exists(legacy));
    assert.deepStrictEqual(yield* restart(), merged);

    // A crash after publishing the merge can leave the same v1 file behind.
    yield* fs.writeFileString(legacy, downgraded);
    assert.deepStrictEqual(yield* restart(), merged);
    assert.isFalse(yield* fs.exists(legacy));

    databases[file("bad")] = null;
    yield* fs.writeFileString(legacy, JSON.stringify({ version, strings, databases }));
    for (let i = 0; i < 2; i++) {
      assert.deepStrictEqual(
        yield* scanUsage(dir, 0, false, "partial").pipe(Effect.provide(AntigravityUsage.layer)),
        merged,
      );
    }
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("keeps newer WAL history saved during a downgrade after a removal", () =>
  Effect.gen(function* () {
    const { fs, dir, legacy, file, addStep, restart } = yield* persistenceFixture;
    yield* restart(1001);
    yield* addStep("saved-0", "after-removal");
    const olderServer = makeAntigravityUsageCache();
    yield* readAntigravityUsage(dir, 0, olderServer);
    const canonical = file("saved-0");
    const entry = { ...olderServer.databases.get(canonical)!, fingerprint: "10:10:10/5:40:40" };
    const { version, strings, databases } = JSON.parse(
      [...encodeAntigravityUsageCache([[canonical, entry]], "legacy")].join(""),
    );
    yield* fs.writeFileString(legacy, JSON.stringify({ version, strings, databases }));
    yield* fs.remove(canonical);

    const merged = yield* restart();
    assert.include(
      merged.map((record) => record.dedupeKey),
      "antigravity:11:after-removal",
    );
    assert.isFalse(yield* fs.exists(legacy));
    assert.deepStrictEqual(yield* restart(), merged);
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("keeps downgrade updates with equal mtimes and a newer ctime or larger size", () =>
  Effect.gen(function* () {
    const { fs, base, legacy, file, restart } = yield* persistenceFixture;
    const { version, strings, databases } = JSON.parse(yield* fs.readFileString(base));
    databases[file("saved-0")].f = "10:20:20/5:20:21";
    databases[file("saved-1")].f = "11:20:20/-";
    databases[file("saved-2")].f = "10:20:20/12:19:22";
    databases[file("saved-0")].c[0][3] = 50;
    databases[file("saved-1")].c[0][3] = 60;
    databases[file("saved-2")].c[0][3] = 70;
    yield* fs.writeFileString(legacy, JSON.stringify({ version, strings, databases }));

    const merged = yield* restart();
    const tokens = (id: string) =>
      merged.find((r) => r.sessionId === id)?.totals.uncachedInputTokens;
    assert.strictEqual(tokens("saved-0"), 50);
    assert.strictEqual(tokens("saved-1"), 60);
    assert.strictEqual(tokens("saved-2"), 10);
    assert.isFalse(yield* fs.exists(legacy));
    assert.deepStrictEqual(yield* restart(), merged);
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("recovers downgrade history when the base fingerprint is invalid", () =>
  Effect.gen(function* () {
    const { fs, dir, base, legacy, file, restart, initial } = yield* persistenceFixture;
    const snapshot = JSON.parse(yield* fs.readFileString(base));
    const canonical = file("saved-0");
    const { version, strings, databases } = snapshot;
    yield* fs.writeFileString(
      legacy,
      JSON.stringify({ version, strings, databases: { [canonical]: databases[canonical] } }),
    );
    databases[canonical].f = "bad";
    databases[canonical].c = [];
    yield* fs.writeFileString(base, JSON.stringify(snapshot));
    const recovered = yield* scanUsage(dir, 0, false, "partial").pipe(
      Effect.provide(AntigravityUsage.layer),
    );
    assert.deepStrictEqual(recovered, initial);
    assert.isFalse(yield* fs.exists(legacy));
    assert.deepStrictEqual(yield* restart(), initial);
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("recovers cache-only changes when the base is truncated", () =>
  Effect.gen(function* () {
    const { fs, dir, base, file, addStep, restart } = yield* persistenceFixture;
    yield* addStep("added", "new");
    const saved = yield* restart();
    yield* fs.remove(file("added"));
    yield* fs.writeFileString(base, '{"databases":{');

    const recovered = yield* scanUsage(dir, 0, false, "partial").pipe(
      Effect.provide(AntigravityUsage.layer),
    );
    assert.deepStrictEqual(
      recovered,
      saved.filter((record) => ["added", "live"].includes(record.sessionId)),
    );
    assert.deepStrictEqual(yield* restart(), recovered);
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("salvages valid legacy history without deleting a damaged snapshot", () =>
  Effect.gen(function* () {
    const { fs, dir, base, legacy, file, initial } = yield* persistenceFixture;
    const { version, strings, databases } = JSON.parse(yield* fs.readFileString(base));
    yield* fs.remove(base);
    databases[file("saved-0")] = null;
    strings[strings.indexOf("saved-1")] = null;
    const corrupted = JSON.stringify({ version, strings, databases });
    yield* fs.writeFileString(legacy, corrupted);
    const recovered = yield* scanUsage(dir, 0, false, "partial").pipe(
      Effect.provide(AntigravityUsage.layer),
    );
    assert.deepStrictEqual(
      recovered,
      initial.filter((record) => !["saved-0", "saved-1"].includes(record.sessionId)),
    );
    assert.strictEqual(yield* fs.readFileString(legacy), corrupted);

    yield* fs.writeFileString(legacy, "{");
    assert.deepStrictEqual(
      yield* scanUsage(dir, 0, false, "partial").pipe(Effect.provide(AntigravityUsage.layer)),
      recovered,
    );
    assert.strictEqual(yield* fs.readFileString(legacy), "{");
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("keeps recoverable cache-only changes and removals beside damaged records", () =>
  Effect.gen(function* () {
    const { fs, dir, base, changes, file, addStep, restart, initial } = yield* persistenceFixture;
    yield* addStep("added", "new");
    const saved = yield* restart(1001);
    yield* fs.remove(file("added"));
    const delta = yield* fs.readFileString(changes);
    const { baseId } = JSON.parse(yield* fs.readFileString(base));
    const broken = JSON.stringify({
      baseId,
      version: 3,
      strings: [],
      databases: { [file("bad")]: { f: "bad", c: [null], m: [] } },
    });
    yield* fs.writeFileString(changes, `${broken}\n{\n${delta}`);
    yield* Effect.gen(function* () {
      assert.deepStrictEqual(yield* scanUsage(dir, 0, true, "partial"), saved);
      assert.deepStrictEqual(yield* scanUsage(dir), saved);
    }).pipe(Effect.provide(AntigravityUsage.layer));
    assert.isFalse(yield* fs.exists(changes));
    const recovered = yield* restart(1002);
    assert.deepStrictEqual(
      recovered,
      saved.filter((record) => record.sessionId !== "saved-1"),
    );
    assert.deepStrictEqual(yield* restart(0, true), recovered);

    yield* fs.writeFileString(changes, "null");
    const after = yield* Effect.gen(function* () {
      const partial = yield* scanUsage(dir, 1003, false, "partial");
      assert.deepStrictEqual(yield* scanUsage(dir), partial);
      return partial;
    }).pipe(Effect.provide(AntigravityUsage.layer));
    assert.strictEqual(after.length, initial.length - 2);
    assert.isFalse(yield* fs.exists(changes));
    assert.deepStrictEqual(yield* restart(0, true), after);
  }).pipe(Effect.provide(hostLayer)),
);

it.effect("retries unreadable sidecar and legacy files before allowing writes", () =>
  Effect.gen(function* () {
    const { fs, dir, base, changes, legacy, file, addStep, restart } = yield* persistenceFixture;
    yield* addStep("added", "new");
    const saved = yield* restart();
    yield* fs.remove(file("added"));
    const snapshot = yield* fs.readFileString(base);
    yield* fs.rename(changes, `${changes}.saved`);
    yield* fs.makeDirectory(changes);
    yield* Effect.gen(function* () {
      yield* scanUsage(dir, 1002, false, "partial");
      assert.strictEqual(yield* fs.readFileString(base), snapshot);
      yield* fs.remove(changes, { recursive: true });
      yield* fs.rename(`${changes}.saved`, changes);
      yield* fs.makeDirectory(legacy);
      yield* scanUsage(dir, 1002, false, "partial");
      assert.isTrue(yield* fs.exists(legacy));
      yield* fs.remove(legacy, { recursive: true });
      assert.deepStrictEqual(yield* scanUsage(dir), saved);
    }).pipe(Effect.provide(AntigravityUsage.layer));
  }).pipe(Effect.provide(hostLayer)),
);

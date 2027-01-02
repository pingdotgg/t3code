import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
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

import { parseRateTable, priceUsageWithCacheSavings } from "../../usage/usagePricing.ts";

import {
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  loadAntigravityUsageCache,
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
      const priced = records(result).map((record) => priceUsageWithCacheSavings(table, record));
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
    "prices Antigravity Gemini -b variants and their unnamed model id at the base rate",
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
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        assert.deepStrictEqual(
          records(result).map((record) => record.rateModel ?? record.model),
          ["gemini-4-neon", "gemini-4-neon", "gemini-4-neon"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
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
            JSON.parse(encodeAntigravityUsageCache(source)),
          )) {
            next.databases.set(canonical, entry);
          }
          return next;
        };

        const encodedPayload = JSON.parse(encodeAntigravityUsageCache(firstCache)) as {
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
        assert.isFalse(corruptedDecoded.has(corruptedKey));

        // Version 2 caches hold model-id maps learned before gemini-*-b priced at its base model.
        const staleModels = {
          ...encodedPayload.databases[corruptedKey],
          m: [[1532, null]],
        };
        assert.strictEqual(
          decodeAntigravityUsageCache({
            ...encodedPayload,
            version: 2,
            databases: { ...encodedPayload.databases, [corruptedKey]: staleModels },
          }).size,
          0,
        );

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
      const dir = yield* fs.realPath(yield* tempDir);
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
        JSON.parse(encodeAntigravityUsageCache(cache)),
      )) {
        reloaded.databases.set(canonical, entry);
      }
      assert.deepStrictEqual(
        records(yield* readAntigravityUsageFromCache([dir], 0, reloaded)),
        before,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a deleted database's usage from an unfolded version 3 cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* tempDir);
      const file = path.join(dir, "deleted-session.db");
      const sharedKeys = ["antigravity:11:a", "antigravity:12:a", "antigravity:7:a"];
      const splitKeys = ["antigravity:11:b"];
      const load = (document: unknown) => {
        const cache = makeAntigravityUsageCache();
        for (const [canonical, entry] of decodeAntigravityUsageCache(document)) {
          cache.databases.set(canonical, entry);
        }
        return cache;
      };
      const cache = load({
        version: 3,
        strings: ["gemini-3-pro", "deleted-session", ""],
        databases: {
          [file]: {
            f: "deleted",
            m: [[9002, 0]],
            c: [
              [5000, 0, 1, 100, 0, 0, 40, 0, sharedKeys[0], 0, 4, 2, sharedKeys],
              [1000, 2, 1, 120, 0, 0, 30, 0, sharedKeys[0], 0, 0, 2, sharedKeys],
              // Only the second model id is known, so folding these rows would lose the model.
              [3000, 2, 1, 50, 0, 0, 0, 0, splitKeys[0], 9001, 0, 2, splitKeys],
              [3000, 2, 1, 50, 0, 0, 0, 0, splitKeys[0], 9002, 0, 2, splitKeys],
            ],
          },
        },
      });
      assert.strictEqual(cache.databases.get(file)?.data?.candidates.length, 3);

      const read = records(yield* readAntigravityUsageFromCache([dir], 0, cache));
      assert.deepStrictEqual(
        read.map(({ dedupeKey, model, timestampMs, totals }) => [
          dedupeKey,
          model,
          timestampMs,
          totals.uncachedInputTokens,
          totals.outputTokens,
        ]),
        [
          ["antigravity:11:a", "gemini-3-pro", 1000, 120, 40],
          ["antigravity:11:b", "gemini-3-pro", 3000, 50, 0],
        ],
      );

      const encoded = JSON.parse(encodeAntigravityUsageCache(cache));
      assert.strictEqual(encoded.version, 5);
      assert.deepStrictEqual(encoded.databases[file].c[0].at(-1), [7, "a"]);
      const reloaded = load(encoded);
      assert.deepStrictEqual(reloaded.databases, cache.databases);
      // Folded version 4 caches remain readable on upgrade without losing deleted databases.
      const reloadedV4 = load({ ...encoded, version: 4 });
      assert.deepStrictEqual(reloadedV4.databases, cache.databases);

      // A folded row reports its earlier time, but its later raw time still keeps the deleted
      // database, whose model names price the live one.
      yield* seedDatabase(path.join(dir, "live-session.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(9, [
                ...protoNumber(1, 9002),
                ...protoNumber(2, 10),
                ...protoText(11, "live"),
              ]),
            ),
          ]);
        }),
      );
      const liveModel = (cutoffMs: number) =>
        readAntigravityUsage(dir, 0, reloaded, cutoffMs).pipe(
          Effect.map(
            (result) =>
              records(result).find(({ dedupeKey }) => dedupeKey === "antigravity:11:live")?.model,
          ),
        );
      assert.strictEqual(yield* liveModel(4000), "gemini-3-pro");
      assert.strictEqual(yield* liveModel(6000), "antigravity-model-9002");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "counts transcript-only Antigravity subagent calls and rewound turns without double-counting surviving DB rows",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataRoot = yield* fs.realPath(yield* tempDir);
        const conversationsDir = path.join(dataRoot, "conversations");
        const brainDir = path.join(dataRoot, "brain");
        yield* fs.makeDirectory(conversationsDir, { recursive: true });

        const writeBrainLog = (sessionId: string, fileName: string, lines: readonly string[]) =>
          Effect.gen(function* () {
            const logsDir = path.join(brainDir, sessionId, ".system_generated", "logs");
            yield* fs.makeDirectory(logsDir, { recursive: true });
            yield* fs.writeFileString(path.join(logsDir, fileName), lines.join("\n") + "\n");
          });

        // 1. Transcript-only subagent: no .db, no transcript.jsonl, only transcript_full.jsonl.
        yield* writeBrainLog("subagent-only", "transcript_full.jsonl", [
          JSON.stringify({
            step_index: 0,
            source: "USER",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-11-04T10:00:00Z",
            content: "inspect files",
          }),
          // Missing created_at forces mtime fallback; a backup copy with a different mtime must still dedupe.
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            input_tokens: 1200,
            cache_read_tokens: 5000,
            output_tokens: 300,
          }),
          JSON.stringify({
            step_index: 2,
            source: "SYSTEM",
            type: "CHECKPOINT",
            status: "DONE",
            created_at: "2026-11-04T10:00:10Z",
            model: "gemini-4-neon-high",
            input_tokens: 400,
            cache_read_tokens: 0,
            output_tokens: 80,
          }),
          // Partial trailing line mid-write must be ignored cleanly.
          '{"step_index":3,"type":"PLANNER_RESPONSE","input_tokens":999',
        ]);

        // 2. Non-file primary transcript.jsonl (directory) must fall back to transcript_full.jsonl.
        yield* fs.makeDirectory(
          path.join(brainDir, "fallback-nonfile", ".system_generated", "logs", "transcript.jsonl"),
          { recursive: true },
        );
        yield* writeBrainLog("fallback-nonfile", "transcript_full.jsonl", [
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-04T10:01:00Z",
            model: "Gemini 4 Neon (High)",
            input_tokens: 250,
            cache_read_tokens: 100,
            output_tokens: 50,
          }),
        ]);

        // 3. Session with surviving .db row (preserving reasoning & cacheCreation) plus earlier rewound turn
        //    carrying the exact same (input, cache_read, output) signature.
        const survivingStamp = protoNumber(
          1,
          Math.floor(Date.parse("2026-11-04T10:05:00Z") / 1000),
        );
        const survivingUsage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 200),
          ...protoNumber(9, 15),
          ...protoText(11, "resp-surviving"),
        ];
        yield* seedDatabase(path.join(conversationsDir, "rewound-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, survivingUsage),
                  ...protoText(19, "Gemini 4 Neon"),
                  ...protoBytes(9, protoBytes(4, survivingStamp)),
                ]),
              ),
            ]);
          }),
        );
        yield* writeBrainLog("rewound-session", "transcript.jsonl", [
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-04T10:02:00Z",
            model: "gemini-4-neon",
            input_tokens: 100,
            cache_read_tokens: 200,
            output_tokens: 40,
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-04T10:05:00Z",
            model: "gemini-4-neon",
            input_tokens: 100,
            cache_read_tokens: 200,
            output_tokens: 40,
          }),
          // Distinct response_id with identical token counts must not be absorbed by resp-surviving.
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "0001-01-01T00:00:00Z",
            model: "gemini-4-neon",
            response_id: "resp-unflushed",
            input_tokens: 100,
            cache_read_tokens: 200,
            output_tokens: 40,
          }),
        ]);

        // 4. Forked child whose .db shares resp-surviving with rewound-session.db: its transcript must not double-count it.
        yield* seedDatabase(path.join(conversationsDir, "forked-child.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, survivingUsage),
                  ...protoText(19, "Gemini 4 Neon"),
                  ...protoBytes(9, protoBytes(4, survivingStamp)),
                ]),
              ),
            ]);
          }),
        );
        yield* writeBrainLog("forked-child", "transcript.jsonl", [
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-04T10:05:00Z",
            model: "gemini-4-neon",
            input_tokens: 100,
            cache_read_tokens: 200,
            output_tokens: 40,
          }),
        ]);

        // 4b. Keyless .db row matched by duplicate transcript response_id entries must be counted once.
        const keylessUsage = [...protoNumber(2, 88), ...protoNumber(3, 22)];
        yield* seedDatabase(path.join(conversationsDir, "keyless-db-dup.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, keylessUsage),
                  ...protoText(19, "Gemini 4 Neon"),
                  ...protoBytes(9, protoBytes(4, survivingStamp)),
                ]),
              ),
            ]);
          }),
        );
        yield* writeBrainLog("keyless-db-dup", "transcript.jsonl", [
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-04T10:05:00Z",
            model: "gemini-4-neon",
            response_id: "resp-dup-keyless",
            input_tokens: 88,
            cache_read_tokens: 0,
            output_tokens: 22,
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-04T10:05:01Z",
            model: "gemini-4-neon",
            response_id: "resp-dup-keyless",
            input_tokens: 88,
            cache_read_tokens: 0,
            output_tokens: 22,
          }),
        ]);

        // 4c. Equal-signature calls where only the earlier one is in .db must match by time/model, not reverse order.
        const earlierUsage = [...protoNumber(2, 77), ...protoNumber(3, 19)];
        yield* seedDatabase(path.join(conversationsDir, "time-model-match.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, earlierUsage),
                  ...protoText(19, "Gemini 4 Neon"),
                  ...protoBytes(9, protoBytes(4, survivingStamp)),
                ]),
              ),
            ]);
          }),
        );
        yield* writeBrainLog("time-model-match", "transcript.jsonl", [
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-04T10:05:02Z",
            model: "gemini-4-neon",
            input_tokens: 77,
            cache_read_tokens: 0,
            output_tokens: 19,
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-05T10:05:00Z",
            model: "claude-sonnet-4-6",
            input_tokens: 77,
            cache_read_tokens: 0,
            output_tokens: 19,
          }),
        ]);

        // 5. Backup copy of the same data root must deduplicate both .db and transcript-only calls.
        const backupRoot = yield* fs.realPath(yield* tempDir);
        const backupConversationsDir = path.join(backupRoot, "conversations");
        const backupSubagentLogs = path.join(
          backupRoot,
          "brain",
          "subagent-only",
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(backupConversationsDir, { recursive: true });
        yield* fs.makeDirectory(backupSubagentLogs, { recursive: true });
        yield* fs.copyFile(
          path.join(conversationsDir, "rewound-session.db"),
          path.join(backupConversationsDir, "rewound-session.db"),
        );
        const origSubagentLog = path.join(
          brainDir,
          "subagent-only",
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        );
        const backupSubagentLog = path.join(backupSubagentLogs, "transcript_full.jsonl");
        yield* fs.copyFile(origSubagentLog, backupSubagentLog);
        const origMtimeSec = Date.parse("2026-11-04T10:00:05Z") / 1000;
        const backupMtimeSec = Date.parse("2026-11-05T00:00:00Z") / 1000;
        yield* fs.utimes(origSubagentLog, origMtimeSec, origMtimeSec);
        yield* fs.utimes(backupSubagentLog, backupMtimeSec, backupMtimeSec);

        const result = yield* readAntigravityUsage([conversationsDir, backupConversationsDir], 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        // Expected: 1 surviving DB + 2 unmatched rewound/unflushed + 1 keyless DB + 2 time-model-match + 2 subagent-only + 1 fallback-nonfile = 9.
        assert.strictEqual(read.length, 9);
        assert.strictEqual(
          read.filter((record) => record.sessionId === "keyless-db-dup").length,
          1,
        );
        const timeModel = read
          .filter((record) => record.sessionId === "time-model-match")
          .toSorted((a, b) => a.timestampMs - b.timestampMs);
        assert.strictEqual(timeModel.length, 2);
        assert.strictEqual(timeModel[0]?.model, "gemini-4-neon");
        assert.strictEqual(timeModel[0]?.timestampMs, Date.parse("2026-11-04T10:05:00Z"));
        assert.strictEqual(timeModel[1]?.model, "claude-sonnet-4-6");
        assert.strictEqual(timeModel[1]?.timestampMs, Date.parse("2026-11-05T10:05:00Z"));

        const surviving = read.find(
          (record) => record.dedupeKey === "antigravity:11:resp-surviving",
        );
        assert.deepStrictEqual(surviving?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 200,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 15,
        });

        const rewound = read.find(
          (record) =>
            record.sessionId === "rewound-session" &&
            record.timestampMs === Date.parse("2026-11-04T10:02:00Z"),
        );
        assert.isDefined(rewound);
        assert.strictEqual(rewound?.totals.uncachedInputTokens, 100);

        // Go's zero time ("0001-01-01T00:00:00Z") must fall back to the file mtime (> 0).
        const unflushed = read.find(
          (record) => record.dedupeKey === "antigravity:11:resp-unflushed",
        );
        assert.isDefined(unflushed);
        assert.isAbove(unflushed?.timestampMs ?? 0, 0);

        const subagent = read.filter((record) => record.sessionId === "subagent-only");
        assert.strictEqual(subagent.length, 2);
        assert.strictEqual(subagent[0]?.model, "antigravity-unknown");
        assert.strictEqual(subagent[0]?.totals.cachedInputTokens, 5000);
        assert.strictEqual(subagent[1]?.model, "gemini-4-neon-high");
        assert.strictEqual(subagent[1]?.rateModel, "gemini-4-neon");

        const fallback = read.find((record) => record.sessionId === "fallback-nonfile");
        assert.strictEqual(fallback?.model, "gemini-4-neon-high");
        assert.strictEqual(fallback?.totals.uncachedInputTokens, 250);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serves symlinked brain transcripts from warm cache, retains deleted ones, handles oversized lines, and reads data roots without conversations/",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataRoot = yield* fs.realPath(yield* tempDir);
        const externalBrain = yield* fs.realPath(yield* tempDir);
        const conversationsDir = path.join(dataRoot, "conversations");
        yield* fs.makeDirectory(conversationsDir, { recursive: true });
        yield* fs.symlink(externalBrain, path.join(dataRoot, "brain"));

        const childLogs = path.join(externalBrain, "child-sym", ".system_generated", "logs");
        yield* fs.makeDirectory(childLogs, { recursive: true });
        const transcriptFile = path.join(childLogs, "transcript_full.jsonl");
        // Put >1 MiB of unselected content before the token fields with a CRLF line ending.
        const oversizedLine = JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "x".repeat(1_100_000),
          created_at: "2026-11-05T12:00:00Z",
          model: "gemini-4-neon-high",
          response_id: "resp-subagent-1",
          input_tokens: 700,
          cache_read_tokens: 1500,
          output_tokens: 120,
        });
        yield* fs.writeFileString(transcriptFile, `${oversizedLine}\r\n`);

        const firstCache = makeAntigravityUsageCache();
        const cold = yield* readAntigravityUsage(conversationsDir, 0, firstCache);
        assert.deepStrictEqual(cold.errors, []);
        assert.strictEqual(records(cold).length, 1);
        assert.strictEqual(records(cold)[0]?.dedupeKey, "antigravity:11:resp-subagent-1");
        assert.strictEqual(records(cold)[0]?.totals.uncachedInputTokens, 700);

        // Warm restart from persisted JSON must find transcripts cached under the canonical symlink target.
        const reloaded = makeAntigravityUsageCache();
        loadAntigravityUsageCache(reloaded, JSON.parse(encodeAntigravityUsageCache(firstCache)));
        const { result: fromMemory, resolutions: warmResolutions } = yield* countResolutions(
          readAntigravityUsageFromCache([conversationsDir], 0, reloaded),
        );
        assert.strictEqual(warmResolutions, 1);
        assert.strictEqual(records(fromMemory).length, 1);
        assert.strictEqual(records(fromMemory)[0]?.totals.cachedInputTokens, 1500);

        // Exact follow-up reuses the provisional resolution with zero re-resolutions.
        const { result: followup, resolutions: followupResolutions } = yield* countResolutions(
          readAntigravityUsage(conversationsDir, 0, reloaded),
        );
        assert.strictEqual(followupResolutions, 0);
        assert.deepStrictEqual(records(followup), records(cold));

        // When primary transcript.jsonl appears, the cached transcript_full.jsonl fallback is evicted.
        const primaryTranscriptFile = path.join(childLogs, "transcript.jsonl");
        yield* fs.writeFileString(
          primaryTranscriptFile,
          `${JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-05T12:00:00Z",
            model: "gemini-4-neon-high",
            input_tokens: 700,
            cache_read_tokens: 1500,
            output_tokens: 120,
          })}\n`,
        );
        const afterSwap = yield* readAntigravityUsage(conversationsDir, 0, reloaded);
        assert.deepStrictEqual(afterSwap.errors, []);
        assert.strictEqual(records(afterSwap).length, 1);
        assert.isFalse(reloaded.databases.has(transcriptFile));
        assert.isTrue(reloaded.databases.has(primaryTranscriptFile));

        // Deleting the active transcript keeps its usage within retention.
        yield* fs.remove(primaryTranscriptFile);
        yield* fs.remove(transcriptFile);
        const afterDelete = yield* readAntigravityUsage(conversationsDir, 0, reloaded);
        assert.deepStrictEqual(afterDelete.errors, []);
        assert.deepStrictEqual(records(afterDelete), records(afterSwap));

        // A data root without a conversations/ directory still counts brain transcripts once,
        // and preserves stored fallback timestamps when a timestamp-less transcript grows.
        const brainOnlyRoot = yield* fs.realPath(yield* tempDir);
        const brainOnlyLogs = path.join(
          brainOnlyRoot,
          "brain",
          "only-brain",
          ".system_generated",
          "logs",
        );
        const brainOnlyTranscript = path.join(brainOnlyLogs, "transcript.jsonl");
        const day1Ms = Date.parse("2026-11-04T13:00:00Z");
        const day2Ms = Date.parse("2026-11-05T13:00:00Z");
        yield* fs.makeDirectory(brainOnlyLogs, { recursive: true });
        const day1Call = JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon",
          input_tokens: 333,
          cache_read_tokens: 0,
          output_tokens: 44,
        });
        yield* fs.writeFileString(brainOnlyTranscript, `${day1Call}\n`);
        yield* fs.utimes(brainOnlyTranscript, day1Ms / 1000, day1Ms / 1000);
        const brainOnlyCache = makeAntigravityUsageCache();
        const brainOnlyCold = yield* readAntigravityUsage(brainOnlyRoot, 0, brainOnlyCache);
        assert.strictEqual(records(brainOnlyCold).length, 1);
        assert.strictEqual(records(brainOnlyCold)[0]?.totals.uncachedInputTokens, 333);
        assert.strictEqual(records(brainOnlyCold)[0]?.timestampMs, day1Ms);

        const brainOnlyReloaded = makeAntigravityUsageCache();
        loadAntigravityUsageCache(
          brainOnlyReloaded,
          JSON.parse(encodeAntigravityUsageCache(brainOnlyCache)),
        );
        const brainOnlyWarm = yield* readAntigravityUsageFromCache(
          [brainOnlyRoot],
          0,
          brainOnlyReloaded,
        );
        assert.strictEqual(records(brainOnlyWarm).length, 1);
        assert.strictEqual(records(brainOnlyWarm)[0]?.timestampMs, day1Ms);

        // Appending USER_INPUT on a later day must not move the earlier timestamp-less call's day.
        yield* fs.writeFileString(
          brainOnlyTranscript,
          `${day1Call}\n${JSON.stringify({ step_index: 2, source: "USER", type: "USER_INPUT", status: "DONE", content: "follow-up" })}\n`,
        );
        yield* fs.utimes(brainOnlyTranscript, day2Ms / 1000, day2Ms / 1000);
        const brainOnlyGrown = yield* readAntigravityUsage(brainOnlyRoot, 0, brainOnlyReloaded);
        assert.strictEqual(records(brainOnlyGrown).length, 1);
        assert.strictEqual(records(brainOnlyGrown)[0]?.timestampMs, day1Ms);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { totalTokens } from "@t3tools/provider-core/server/usage";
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

  it.effect(
    "deduplicates keyless step, generation and mirrored retry copies while keeping distinct retries and repeated turns",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const genStamp1 = protoNumber(1, 1780000000);
        const stepStamp1 = protoNumber(1, 1780000005);
        const genStamp2 = protoNumber(1, 1780000010);
        const stepStamp2 = protoNumber(1, 1780000015);
        const stepOnlyStamp = protoNumber(1, 1780000020);
        const primaryUsage = [
          ...protoNumber(2, 2349),
          ...protoNumber(3, 211),
          ...protoNumber(5, 171965),
          ...protoNumber(9, 40),
        ];
        const distinctRetry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 120),
          ...protoNumber(3, 15),
        ];
        const stepOnlyUsage = [
          ...protoNumber(2, 2634),
          ...protoNumber(3, 1866),
          ...protoNumber(5, 259421),
        ];
        yield* seedDatabase(path.join(dir, "keyless-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            // Earlier step-only call sharing primaryUsage totals must not steal Turn 1's generation pairing.
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, primaryUsage),
                ...protoBytes(8, protoNumber(1, 1779999000)),
                ...protoBytes(24, protoText(12, "Gemini 3.8 Flash High")),
              ]),
            ]);
            // Turn 1: keyless generation (idx 0) with mirrored retry + distinct retry, paired with step (idx 1) at a later timestamp.
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, primaryUsage),
                  ...protoBytes(17, protoBytes(2, primaryUsage)),
                  ...protoBytes(17, protoBytes(2, distinctRetry)),
                  ...protoText(19, "gemini-3.8-flash-n"),
                  ...protoBytes(9, protoBytes(4, genStamp1)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              1,
              new Uint8Array([
                ...protoBytes(9, primaryUsage),
                ...protoBytes(8, stepStamp1),
                ...protoBytes(24, protoText(12, "Gemini 3.8 Flash High")),
              ]),
            ]);
            // Turn 2: a genuinely repeated turn with identical tokens must still count once.
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, primaryUsage),
                  ...protoBytes(17, protoBytes(2, primaryUsage)),
                  ...protoText(19, "gemini-3.8-flash-n"),
                  ...protoBytes(9, protoBytes(4, genStamp2)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              3,
              new Uint8Array([
                ...protoBytes(9, primaryUsage),
                ...protoBytes(8, stepStamp2),
                ...protoBytes(24, protoText(12, "Gemini 3.8 Flash High")),
              ]),
            ]);
            // Step-only compaction call with mirrored step retry (field 28) and no gen_metadata row.
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              5,
              new Uint8Array([
                ...protoBytes(9, stepOnlyUsage),
                ...protoBytes(28, protoBytes(2, stepOnlyUsage)),
                ...protoBytes(8, stepOnlyStamp),
                ...protoBytes(24, protoText(12, "Gemini 3.8 Flash High")),
              ]),
            ]);
            // Late unmatched generation-only call (+1h) makes step.length === generation.length === 3
            // without being a match for the early step-only call.
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              2,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, primaryUsage),
                  ...protoText(19, "gemini-3.8-flash-n"),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780003600))),
                ]),
              ),
            ]);
          }),
        );

        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        // 1 early step-only call + 2 primary turns + 1 distinct failed retry + 1 step-only call + 1 late gen-only call = 6 records.
        assert.strictEqual(read.length, 6);
        assert.strictEqual(
          read.reduce((sum, record) => sum + totalTokens(record.totals), 0),
          4 * (2349 + 171965 + 211) + (120 + 15) + (2634 + 259421 + 1866),
        );
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          120,
        );
        // Each paired generation adopts its closer following step; far-apart unmatched entries stay separate.
        const primaryRecords = read.filter((record) => record.totals.uncachedInputTokens === 2349);
        assert.deepStrictEqual(
          primaryRecords.map((record) => record.timestampMs),
          [1779999000000, 1780000000000, 1780000010000, 1780003600000],
        );

        // Conflicting model IDs (1016 vs 1026) with identical totals are never treated as mirrors,
        // and boundary-window timing (0s/599s gens vs 600s/601s steps) achieves maximum matching (2 records, not 3).
        const conflictPrimary = [
          ...protoNumber(1, 1016),
          ...protoNumber(2, 120),
          ...protoNumber(3, 15),
        ];
        const conflictRetry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 120),
          ...protoNumber(3, 15),
        ];
        const windowUsage = [...protoNumber(2, 500), ...protoNumber(3, 50)];
        const augUsage = [...protoNumber(2, 610), ...protoNumber(3, 61)];
        const dir2 = yield* tempDir;
        yield* seedDatabase(path.join(dir2, "model-and-window.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, conflictPrimary),
                  ...protoBytes(17, protoBytes(2, conflictRetry)),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780100000))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, windowUsage),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780200000))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              2,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, windowUsage),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780200599))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, windowUsage),
                ...protoBytes(8, protoNumber(1, 1780200600)),
              ]),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              1,
              new Uint8Array([
                ...protoBytes(9, windowUsage),
                ...protoBytes(8, protoNumber(1, 1780200601)),
              ]),
            ]);
            // Keyless primary mirrored by a keyed retry must not also drop a second distinct keyless retry.
            const keyedRetryUsage = [
              ...protoNumber(2, 333),
              ...protoNumber(3, 44),
              ...protoText(11, "req-keyed-mirror"),
            ];
            const keylessSameUsage = [...protoNumber(2, 333), ...protoNumber(3, 44)];
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              3,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, keylessSameUsage),
                  ...protoBytes(17, protoBytes(2, keyedRetryUsage)),
                  ...protoBytes(17, protoBytes(2, keylessSameUsage)),
                  ...protoText(19, "gemini-3.8-flash-n"),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780250000))),
                ]),
              ),
            ]);
            // Asymmetric lead/lag augmenting-path case: gens at 0s and 6s with steps at -1s and 1s
            // must pair (G0, S-1) and (G6, S1) => 2 records, not 3.
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              4,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, augUsage),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780260000))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              5,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, augUsage),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780260006))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              2,
              new Uint8Array([
                ...protoBytes(9, augUsage),
                ...protoBytes(8, protoNumber(1, 1780259999)),
              ]),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              3,
              new Uint8Array([
                ...protoBytes(9, augUsage),
                ...protoBytes(8, protoNumber(1, 1780260001)),
              ]),
            ]);
          }),
        );
        const edgeRecords = records(yield* readAntigravityUsage(dir2, 0));
        assert.deepStrictEqual(
          edgeRecords
            .filter((record) => record.totals.uncachedInputTokens === 610)
            .map((record) => record.timestampMs)
            .sort((a, b) => a - b),
          [1780259999000, 1780260001000],
        );

        // Cross-snapshot stability across augmenting-path re-pairing:
        // Snapshot A has (G0@0s, S1@+1s); Snapshot B adds G6@6s and S-1@-1s so G0 re-pairs to S-1.
        // Reading both snapshots must still emit 2 records (not 3).
        const reassignA = yield* tempDir;
        const reassignB = yield* tempDir;
        yield* seedDatabase(path.join(reassignA, "reassign-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, augUsage),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780260000))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, augUsage),
                ...protoBytes(8, protoNumber(1, 1780260001)),
              ]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(reassignB, "reassign-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, augUsage),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780260000))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, augUsage),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780260006))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, augUsage),
                ...protoBytes(8, protoNumber(1, 1780259999)),
              ]),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              1,
              new Uint8Array([
                ...protoBytes(9, augUsage),
                ...protoBytes(8, protoNumber(1, 1780260001)),
              ]),
            ]);
          }),
        );
        assert.deepStrictEqual(
          records(yield* readAntigravityUsage([reassignA, reassignB], 0))
            .map((record) => record.timestampMs)
            .sort((a, b) => a - b),
          [1780259999000, 1780260001000],
        );
        assert.strictEqual(
          edgeRecords.filter((record) => record.totals.uncachedInputTokens === 333).length,
          2,
        );
        assert.deepStrictEqual(
          edgeRecords
            .filter((record) => record.totals.uncachedInputTokens === 120)
            .map((record) => record.model)
            .sort(),
          ["claude-opus-4-6", "gemini-3.1-pro"],
        );
        assert.deepStrictEqual(
          edgeRecords
            .filter((record) => record.totals.uncachedInputTokens === 500)
            .map((record) => record.timestampMs)
            .sort((a, b) => a - b),
          [1780200000000, 1780200599000],
        );

        // Cross-snapshot stability: adding a later call B with a smaller gap than A must not shift A's key
        // or hide B from a time window starting between A and B.
        const snapRootA = yield* tempDir;
        const snapRootB = yield* tempDir;
        const sharedUsage = [...protoNumber(2, 777), ...protoNumber(3, 33)];
        const seedCall = (
          db: Parameters<Parameters<typeof seedDatabase>[1]>[0],
          idx: number,
          genSec: number,
          genNanos: number,
          stepNanos: number,
        ) =>
          Effect.gen(function* () {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, sharedUsage),
                  ...protoBytes(
                    9,
                    protoBytes(4, [...protoNumber(1, genSec), ...protoNumber(2, genNanos)]),
                  ),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array([
                ...protoBytes(9, sharedUsage),
                ...protoBytes(8, [...protoNumber(1, genSec), ...protoNumber(2, stepNanos)]),
              ]),
            ]);
          });
        yield* seedDatabase(path.join(snapRootA, "shared-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* seedCall(db, 0, 1780300000, 0, 2_000_000);
          }),
        );
        yield* seedDatabase(path.join(snapRootB, "shared-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* seedCall(db, 0, 1780300000, 0, 2_000_000);
            yield* seedCall(db, 1, 1780303600, 0, 1_000_000);
          }),
        );
        const crossSnap = records(
          yield* readAntigravityUsage([snapRootA, snapRootB], 1780301800000),
        );
        assert.deepStrictEqual(
          crossSnap.map((record) => record.timestampMs),
          [1780303600000],
        );

        // Upgrading a v3 cache preserves retained keyed records for deleted DBs, drops old v3 keyless
        // fallback rows, and forces live DBs on disk to rebuild with v4 keyless pairing.
        const upgradeDir = yield* tempDir;
        const deletedDbPath = path.join(upgradeDir, "deleted-v3.db");
        const liveDbPath = path.join(upgradeDir, "live-v3.db");
        yield* seedDatabase(liveDbPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* seedCall(db, 0, 1780400000, 0, 2_000_000);
          }),
        );
        const v3Doc = {
          version: 3,
          strings: ["claude-opus-4-6", "deleted-v3", "live-v3"],
          databases: {
            [deletedDbPath]: {
              f: "100:100:100/-",
              m: [],
              c: [
                [
                  1780400000000,
                  0,
                  1,
                  50,
                  0,
                  0,
                  10,
                  0,
                  "antigravity:11:kept-keyed",
                  1026,
                  4,
                  2,
                  ["antigravity:11:kept-keyed"],
                ],
                [
                  1780400000000,
                  0,
                  1,
                  99,
                  0,
                  0,
                  9,
                  0,
                  "antigravity:deleted-v3:step:0:0",
                  1026,
                  4,
                  2,
                  [],
                ],
              ],
            },
            [liveDbPath]: {
              f: "stale-v3-fingerprint",
              m: [],
              c: [
                [
                  1780400000000,
                  0,
                  2,
                  777,
                  0,
                  0,
                  33,
                  0,
                  "antigravity:live-v3:step:0:0",
                  0,
                  0,
                  2,
                  [],
                ],
              ],
            },
          },
        };
        const migratedCache = makeAntigravityUsageCache();
        for (const [canonical, entry] of decodeAntigravityUsageCache(v3Doc)) {
          migratedCache.databases.set(canonical, entry);
        }
        // Keyed candidate survived with v3: prefix; keyless-only live DB was dropped to rebuild from disk.
        assert.strictEqual(
          migratedCache.databases.get(deletedDbPath)?.fingerprint,
          "v3:100:100:100/-",
        );
        assert.strictEqual(migratedCache.databases.get(deletedDbPath)?.data?.candidates.length, 1);
        assert.isFalse(migratedCache.databases.has(liveDbPath));
        const upgraded = records(yield* readAntigravityUsage(upgradeDir, 0, migratedCache));
        assert.deepStrictEqual(
          upgraded.map((record) => record.totals.uncachedInputTokens).sort((a, b) => a - b),
          [50, 777],
        );
        assert.isTrue(migratedCache.dirty);

        // If an unchanged migrated v3 live DB fails to rebuild transiently (SQLite lock), preserve its
        // migrated keyed usage and cache entry while still reporting the read error.
        const lockedDbPath = path.join(upgradeDir, "locked-v3.db");
        yield* seedDatabase(lockedDbPath, createTables);
        const fingerprintProbe = makeAntigravityUsageCache();
        yield* readAntigravityUsage(upgradeDir, 0, fingerprintProbe);
        const lockedFingerprint = fingerprintProbe.databases.get(lockedDbPath)!.fingerprint;
        const lockedCache = makeAntigravityUsageCache();
        for (const [canonical, entry] of decodeAntigravityUsageCache({
          version: 3,
          strings: ["claude-opus-4-6", "locked-v3"],
          databases: {
            [lockedDbPath]: {
              f: lockedFingerprint,
              m: [],
              c: [
                [
                  1780400000000,
                  0,
                  1,
                  88,
                  0,
                  0,
                  12,
                  0,
                  "antigravity:11:locked-keyed",
                  1026,
                  4,
                  2,
                  ["antigravity:11:locked-keyed"],
                ],
              ],
            },
          },
        })) {
          lockedCache.databases.set(canonical, entry);
        }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openDatabase(lockedDbPath);
            yield* db.exec("BEGIN EXCLUSIVE");
            yield* Effect.addFinalizer(() => db.exec("ROLLBACK").pipe(Effect.ignore));
            const lockedResult = yield* readAntigravityUsage(upgradeDir, 0, lockedCache);
            assert.include(lockedResult.errors, lockedDbPath);
            assert.isTrue(lockedCache.databases.has(lockedDbPath));
            assert.isDefined(
              records(lockedResult).find(
                (record) => record.dedupeKey === "antigravity:11:locked-keyed",
              ),
            );
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

const storageLayer = (file: boolean) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(file ? Sqlite.layerConfig : Sqlite.layerMemory),
    Layer.provideMerge(testConfig),
    Layer.provide(NodeServices.layer),
  );

it.effect.each([false, true])("returns freed pages online without losing data (file=%s)", (file) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(10485760))`;
    yield* sql`DROP TABLE discarded`;
    const initial = yield* freePages;
    assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(8)`, 8);
    const before = yield* freePages;
    assert.equal(initial - before, 8);
    assert.isAbove(before, 2048);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const reclaim = storage.reclaim.pipe(
      Effect.provideService(Clock.Clock, { ...(yield* Clock.Clock), sleep: () => Effect.yieldNow }),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
    );
    yield* reclaim;
    assert.equal(before - (yield* freePages), 1024);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), 1024);
    yield* reclaim;
    assert.equal(yield* freePages, 1024);
    assert.equal(spans[1]?.attributes.get("db.reclaimed_pages"), before - 2048);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(Effect.provide(storageLayer(file))),
);

const prepareChurn = Effect.fnUntraced(function* (bytes: number) {
  const sql = yield* SqlClient.SqlClient;
  const storage = yield* DatabaseStorage.DatabaseStorage;
  yield* storage.status.pipe(
    Stream.filter((value) => value !== null),
    Stream.runHead,
  );
  yield* sql`CREATE TABLE churn (body BLOB)`;
  yield* sql`INSERT INTO churn VALUES (zeroblob(${bytes}))`;
  yield* sql`DELETE FROM churn`;
  return sql;
});

it.effect.each([1024 + 32, 1024 - 32])(
  "keeps the reserve when inserts leave %i pages between scheduled batches",
  (remaining) =>
    Effect.gen(function* () {
      const sql = yield* prepareChurn(5 * 1024 * 1024);
      const free = yield* freePages;
      yield* TestClock.adjust("1 minute");
      const afterBatch = yield* freePages;
      assert.equal(afterBatch, free - 64);
      yield* sql`
        INSERT INTO churn SELECT zeroblob(${afterBatch - remaining} * page_size) FROM pragma_page_size
      `;
      assert.equal(yield* freePages, remaining);
      yield* TestClock.adjust("1 second");
      assert.equal(yield* freePages, Math.min(remaining, 1024));
    }).pipe(Effect.provide(storageLayer(false))),
);

it.effect("drains large backlogs every minute, then backs off and keeps a pass for reuse", () =>
  Effect.gen(function* () {
    const sql = yield* prepareChurn(10 * 1024 * 1024);
    const free = yield* freePages;
    assert.isAbove(free, 2048);
    yield* TestClock.adjust("61 seconds");
    assert.equal(yield* freePages, free - 1024);
    yield* TestClock.adjust("1 minute");
    assert.equal(yield* freePages, 1024);
    yield* TestClock.adjust("1 minute");
    yield* sql`INSERT INTO churn VALUES (zeroblob(6291456))`;
    yield* sql`DELETE FROM churn`;
    const next = yield* freePages;
    assert.isAbove(next, 1024);
    yield* TestClock.adjust("4 minutes");
    assert.equal(yield* freePages, next);
    yield* TestClock.adjust("1 minute");
    assert.equal(yield* freePages, 1024);
  }).pipe(Effect.provide(storageLayer(false))),
);

// NONE is a database from before automatic shrinking, which the repair converts.
const reclaimLayer = (
  restart: Effect.Effect<void> | null,
  autoVacuum: "NONE" | "FULL" | "INCREMENTAL" = "NONE",
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.succeed(DatabaseStorage.ServerRestart, restart)),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`PRAGMA auto_vacuum = ${autoVacuum}`);
          yield* sql`VACUUM`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerConfig)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
      const replied = yield* Deferred.make<void>();

      const server = Effect.gen(function* () {
        const request = Effect.flatMap(
          DatabaseStorage.DatabaseStorage,
          (storage) => storage.requestReclaim,
        );
        const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
        assert.equal(unsupervised._tag, "DatabaseReclaimError");
        for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
          const refused = yield* request.pipe(
            Effect.flip,
            Effect.provide(reclaimLayer(restart, autoVacuum)),
          );
          assert.include(refused.reason, "already shrinks");
        }
        yield* fs.writeFileString(failure, "an earlier failure");
        return yield* Effect.gen(function* () {
          const storage = yield* DatabaseStorage.DatabaseStorage;
          const shownFailure = storage.status.pipe(
            Stream.filter((status) => status !== null),
            Stream.runHead,
            Effect.map((status) => Option.getOrThrow(status)?.reclaimFailure),
          );
          assert.equal(yield* shownFailure, "an earlier failure");
          yield* storage.requestReclaim;
          assert.isUndefined(yield* shownFailure);
          yield* Deferred.succeed(replied, undefined);
          return yield* Effect.never;
        }).pipe(Effect.provide(reclaimLayer(restart)));
      });
      const run = yield* DatabaseMaintenance.withReclaimOnExit(config, server).pipe(
        Effect.forkChild,
      );
      yield* Effect.raceFirst(Deferred.await(replied), Fiber.join(run));
      assert.isFalse(yield* fs.exists(failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Fiber.join(run);
      assert.isTrue(yield* Deferred.isDone(restarted));
      const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
      assert.equal((yield* maintenance.inspect(config.dbPath)).autoVacuum, 2);
    }).pipe(
      Effect.provide(
        Layer.merge(testConfig, DatabaseMaintenance.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

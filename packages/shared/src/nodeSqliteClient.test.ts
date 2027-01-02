import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as SqliteClient from "./nodeSqliteClient.ts";

const startedWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const workerExits = vi.hoisted(() => new WeakMap<NodeWorkerThreads.Worker, Promise<void>>());
const workerTerminateCounts = vi.hoisted(() => new WeakMap<NodeWorkerThreads.Worker, number>());
const workerMaxInFlight = vi.hoisted(() => new WeakMap<NodeWorkerThreads.Worker, number>());
const workerInFlightListeners = vi.hoisted(
  () => new WeakMap<NodeWorkerThreads.Worker, Array<(count: number) => void>>(),
);
const silentWorkers = vi.hoisted(() => ({ on: false, readyOnTerminate: false }));
const failingWorkers = vi.hoisted(() => ({ message: undefined as string | undefined }));
const checkpointWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const checkpointWorkerOverrides = vi.hoisted(() => ({
  frames: undefined as number | undefined,
  maxAgeMs: undefined as number | undefined,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      // Worker timers run outside the test clock. Shorten the interval and await worker replies.
      const data = args[1]?.workerData;
      if (data?.frames !== undefined) {
        data.frames = checkpointWorkerOverrides.frames ?? data.frames;
        data.maxAgeMs = checkpointWorkerOverrides.maxAgeMs ?? 25;
      }
      super(
        ...((silentWorkers.on
          ? ["setInterval(() => {}, 1 << 30);", { eval: true }]
          : failingWorkers.message !== undefined
            ? [`throw new Error(${JSON.stringify(failingWorkers.message)});`, { eval: true }]
            : args) as ConstructorParameters<typeof actual.Worker>),
      );
      startedWorkers.push(this);
      workerExits.set(this, new Promise((resolve) => this.once("exit", () => resolve())));
      workerTerminateCounts.set(this, 0);
      workerMaxInFlight.set(this, 0);
      this.on("message", (reply: unknown) => {
        if (
          typeof reply === "object" &&
          reply !== null &&
          "id" in reply &&
          !("more" in reply && (reply as { more?: boolean }).more)
        ) {
          this.#inFlight = Math.max(0, this.#inFlight - 1);
        }
      });
      if (data?.frames !== undefined) checkpointWorkers.push(this);
    }
    #inFlight = 0;
    override postMessage(
      value: unknown,
      transferList?: Parameters<NodeWorkerThreads.Worker["postMessage"]>[1],
    ) {
      if (typeof value === "object" && value !== null && "id" in value) {
        this.#inFlight += 1;
        const prev = workerMaxInFlight.get(this) ?? 0;
        if (this.#inFlight > prev) workerMaxInFlight.set(this, this.#inFlight);
        const listeners = workerInFlightListeners.get(this);
        if (listeners !== undefined) {
          for (const listener of listeners.slice()) listener(this.#inFlight);
        }
      }
      return super.postMessage(value, transferList ?? []);
    }
    override terminate() {
      workerTerminateCounts.set(this, (workerTerminateCounts.get(this) ?? 0) + 1);
      // A "ready" already queued when termination starts reaches the parent before "exit".
      if (silentWorkers.readyOnTerminate) this.emit("message", { type: "ready" });
      return super.terminate();
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const withReaderClient = <A, E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      return yield* use(sql);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const countEntries = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ count: number }>`SELECT COUNT(*) AS count FROM entries`,
    (rows) => rows[0]?.count,
  );

const layer = it.layer(SqliteClient.layer({ filename: ":memory:" }));

layer("NodeSqliteClient", (it) => {
  it.effect("retries preparing a query after the missing schema becomes available", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const select = sql<{ name: string }>`SELECT name FROM created_after_prepare_failure`;
      const error = yield* select.pipe(Effect.flip);
      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");

      yield* sql`CREATE TABLE created_after_prepare_failure(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO created_after_prepare_failure VALUES ('recovered')`;
      assert.deepEqual(yield* select, [{ name: "recovered" }]);
      assert.deepEqual(yield* select.values, [["recovered"]]);
    }),
  );
});

const makeTempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-transaction-" });
  const filename = path.join(directory, "state.sqlite");
  const other = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
    (database) => Effect.sync(() => database.close()),
  );
  yield* Effect.sync(() => {
    other.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE counters(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO counters VALUES (1, 0);
    `);
  });
  return { filename, other };
});

it.effect.each([false, true])("batches worker results without losing rows (reader=%s)", (reader) =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const route = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        reader ? effect.pipe(SqliteClient.readOnly) : effect;
      yield* route(sql`SELECT 1`);
      const worker = startedWorkers
        .filter((candidate) => !checkpointWorkers.includes(candidate))
        .at(-1)!;
      const batches: Array<ReadonlyArray<unknown>> = [];
      const record = (reply: { rows?: ReadonlyArray<unknown> }) => {
        if (Array.isArray(reply.rows) && reply.rows.length > 0) batches.push(reply.rows);
      };
      worker.prependListener("message", record);
      yield* Effect.gen(function* () {
        const text = "x".repeat(16 * 1024);
        const query = sql<{ n: number; text: string }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 300
          ) SELECT n, ${text} AS text FROM sequence
        `;
        const rows = yield* reader ? route(query.values) : query;
        assert.equal(rows.length, 300);
        for (const [index, row] of rows.entries()) {
          assert.deepEqual(row, reader ? [index + 1, text] : { n: index + 1, text });
        }
        assert.isAbove(batches.length, 1);
        for (const batch of batches) {
          assert.isAtMost(batch.length, 16_384);
          assert.isAtMost(batch.length * text.length * 2, 8 * 1024 * 1024);
        }
        batches.length = 0;
        const narrow = sql<{ n: number }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 10000
          ) SELECT n FROM sequence
        `;
        const narrowRows = yield* reader ? route(narrow.values) : narrow;
        assert.equal(narrowRows.length, 10_000);
        assert.deepEqual(narrowRows.at(-1), reader ? [10_000] : { n: 10_000 });
        assert.equal(batches.length, 1);
        if (!reader) {
          const [first, empty, last] = yield* sql.batch([narrow, sql`SELECT 1 WHERE 0`, narrow]);
          assert.deepEqual(first, narrowRows);
          assert.deepEqual(empty, []);
          assert.deepEqual(last, narrowRows);
          const large = "x".repeat(70_000);
          const lengths = yield* sql.batch([
            sql`SELECT length(${large}) AS size`,
            sql`SELECT 1 WHERE 0`,
            sql`SELECT length(${large + "!"}) AS size`,
          ]);
          assert.deepEqual(lengths, [[{ size: 70_000 }], [], [{ size: 70_001 }]]);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => worker.off("message", record))));
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, writerWorker: true, readerWorker: true })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops an interrupted scan and skips a canceled read queued behind it", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const query = (limit: number) => sql`
        WITH RECURSIVE sequence(n) AS (
          SELECT 1 FROM entries WHERE name = 'first'
          UNION ALL SELECT n + 1 FROM sequence WHERE n < ${limit}
        ) SELECT n FROM sequence
      `;
      const reads = Effect.gen(function* () {
        const worker = startedWorkers.at(-1)!;
        const scan = yield* Effect.forkChild(query(65_536), { startImmediately: true });
        // SQLite raises integer overflow if it takes even the first step of this read.
        const queued = yield* Effect.forkChild(sql`SELECT abs(-9223372036854775808)`, {
          startImmediately: true,
        });
        const batches: Array<number | "error"> = [];
        const interrupt = (reply: { rows?: ReadonlyArray<unknown>; more?: boolean }) => {
          batches.push(reply.rows?.length ?? "error");
          if (reply.more) {
            scan.interruptUnsafe();
            queued.interruptUnsafe();
          }
        };
        // One transaction keeps all three reads on this worker. Cancel before the first acknowledgment.
        worker.prependListener("message", interrupt);
        const count = yield* countEntries(sql).pipe(
          Effect.ensuring(Effect.sync(() => worker.off("message", interrupt))),
        );
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(scan)));
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(queued)));
        assert.deepEqual(batches.slice(1), [0, 0, 1]);
        assert.equal(count, 1);
      });
      yield* sql.withTransaction(reads).pipe(SqliteClient.readOnly);
      yield* sql`INSERT INTO entries VALUES ('second')`;
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 2);
      assert.deepEqual(yield* query(2).pipe(SqliteClient.readOnly), [{ n: 1 }, { n: 2 }]);
    }),
  ),
);

it.effect("coalesces savepoints with queries and preserves nested rollback", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
      using messages = vi.spyOn(worker, "postMessage");
      yield* sql.withTransaction(
        Effect.forEach(Array.from({ length: 53 }), () => sql.withTransaction(Effect.void)),
      );
      assert.equal(messages.mock.calls.length, 0);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE counters SET value = 1 WHERE id = 1`;
          const failure = yield* sql
            .withTransaction(
              sql`UPDATE counters SET value = 2 WHERE id = 1`.pipe(
                Effect.andThen(Effect.fail("bad update")),
              ),
            )
            .pipe(Effect.flip);
          assert.equal(failure, "bad update");
          const sent = messages.mock.calls.length;
          assert.equal(
            yield* sql.withTransaction(Effect.fail("empty update")).pipe(Effect.flip),
            "empty update",
          );
          assert.equal(messages.mock.calls.length, sent);
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);
          assert.deepEqual(messages.mock.calls.at(-1)?.[0].savepoints, []);
          yield* sql.withTransaction(
            sql
              .withTransaction(
                sql`UPDATE counters SET value = 3 WHERE id = 1`.pipe(
                  Effect.andThen(Effect.fail("nested update")),
                ),
              )
              .pipe(Effect.flip),
          );
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);

          yield* sql.withTransaction(sql`UPDATE counters SET value = 4 WHERE id = 1`);
          yield* sql`UPDATE counters SET value = 5 WHERE id = 1`;
          const unsent = yield* sql
            .withTransaction(sql.unsafe("SELECT ?", [Symbol("uncloneable")]))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(unsent));
        }),
      );
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 5 }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("runs nothing outside a transaction whose BEGIN failed", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const update = sql`UPDATE counters SET value = value + 1 WHERE id = 1`;
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // The second write is already queued in the worker when BEGIN fails.
            yield* Effect.all([Effect.exit(update), Effect.exit(update)], {
              concurrency: "unbounded",
            });
            yield* Effect.sync(() => other.exec("COMMIT"));
            // The lock is free now, so without a transaction these would commit one by one.
            yield* Effect.exit(update);
            yield* Effect.exit(sql.withTransaction(update));
          }),
        )
        .pipe(Effect.flip);
      assert.equal(error.reason._tag, "LockTimeoutError");
      assert.deepEqual(yield* sql`SELECT value FROM counters`.values, [[0]]);
      yield* sql.withTransaction(update);
      assert.deepEqual(yield* sql`SELECT value FROM counters`.values, [[1]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("releases a reader's snapshot without waiting for its COMMIT", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const read = sql.withTransaction(sql`SELECT value FROM counters`).pipe(SqliteClient.readOnly);
      yield* read;
      const replies: Array<unknown> = [];
      startedWorkers.at(-1)!.prependListener("message", (reply) => replies.push(reply));
      yield* read;
      assert.equal(replies.length, 1);
      // TRUNCATE has to wait for every snapshot, so an open one reports busy here.
      const checkpoint = yield* Effect.sync(() => {
        other.exec("PRAGMA busy_timeout = 5000; UPDATE counters SET value = 1");
        return other.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      });
      assert.equal(checkpoint?.busy, 0);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reuses a worker query after an iterator constraint failure", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE unique_entries(name TEXT UNIQUE)`;
      const insert = (name: string) =>
        sql<{ name: string }>`INSERT INTO unique_entries VALUES (${name}) RETURNING name`;
      yield* insert("first");
      const error = yield* insert("first").pipe(Effect.flip);
      assert.equal(error.reason._tag, "UniqueViolation");
      assert.deepEqual(yield* insert("second"), [{ name: "second" }]);
      const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
      using messages = vi.spyOn(worker, "postMessage");
      const failed = yield* SqliteClient.withAtomicBatches(sql, (batch) =>
        batch([insert("third"), insert("first")]),
      ).pipe(Effect.flip);
      assert.equal(failed.reason._tag, "UniqueViolation");
      assert.equal(messages.mock.calls.length, 1);
      assert.deepEqual(
        yield* SqliteClient.withAtomicBatches(sql, (batch) =>
          batch([
            insert("rolled back"),
            sql`DELETE FROM unique_entries WHERE name = 'rolled back'`,
          ]),
        ),
        [[{ name: "rolled back" }], []],
      );
      assert.equal(messages.mock.calls.length, 2);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const rejected = yield* sql
            .withTransaction(sql.batch([insert("third"), insert("first")]))
            .pipe(Effect.flip);
          assert.equal(rejected.reason._tag, "UniqueViolation");
          const before = messages.mock.calls.length;
          const rows = yield* sql.batch([
            insert("third"),
            sql`UPDATE unique_entries SET name = 'fourth' WHERE name = 'third'`,
            sql`SELECT name FROM unique_entries ORDER BY rowid`,
          ]);
          assert.equal(messages.mock.calls.length - before, 1);
          assert.deepEqual(rows, [
            [{ name: "third" }],
            [],
            [{ name: "first" }, { name: "second" }, { name: "fourth" }],
          ]);
        }),
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Start before the writer opens so its startup reply shares the fake clock. Workers keep real timers.
const fakeCheckpointNotifications = Effect.acquireRelease(
  Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout"] })),
  () => Effect.sync(() => vi.useRealTimers()),
);

it.effect("notifies the checkpoint worker once per 50 ms window, including the trailing one", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* fakeCheckpointNotifications;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      using notifications = vi.spyOn(checkpointWorkers.at(-1)!, "postMessage");
      for (let write = 0; write < 20; write++) {
        yield* sql`UPDATE counters SET value = ${write} WHERE id = 1`;
      }
      // The first reply opened one window, and the other replies share its timer.
      assert.equal(notifications.mock.calls.length, 0);
      vi.advanceTimersByTime(49);
      assert.equal(notifications.mock.calls.length, 0);
      // A reply at 49 ms must not push the deadline out: a debounced timer would fire at 99 ms.
      yield* sql`UPDATE counters SET value = 20 WHERE id = 1`;
      vi.advanceTimersByTime(1);
      assert.equal(notifications.mock.calls.length, 1);
      yield* sql`UPDATE counters SET value = 21 WHERE id = 1`;
      vi.advanceTimersByTime(50);
      assert.equal(notifications.mock.calls.length, 2);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("commits on the worker writer after a returning write timed out on a lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const error = yield* sql`UPDATE counters SET value = 1 WHERE id = 1 RETURNING value`.pipe(
        Effect.flip,
      );
      assert.equal(error.reason._tag, "LockTimeoutError");
      yield* Effect.sync(() => other.exec("COMMIT"));

      yield* sql.withTransaction(sql`UPDATE counters SET value = 2 WHERE id = 1`);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[2]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps another connection from committing between a transaction's read and write", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly value: number }>`
            SELECT value FROM counters WHERE id = 1
          `;
          // Deferred BEGIN permits a competing commit, causing SQLITE_BUSY_SNAPSHOT that no timeout can resolve.
          yield* Effect.sync(() =>
            assert.throws(
              () => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"),
              /database is locked/,
            ),
          );
          yield* sql`UPDATE counters SET value = ${(row?.value ?? 0) + 10} WHERE id = 1`;
        }),
      );
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"));
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lets the event loop run while a write waits for another connection's lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      // A writer on the event loop sleeps in SQLite's busy handler here, so this commit
      // cannot run until that write has already timed out.
      yield* eventLoopTurn;
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = 10 WHERE id = 1; COMMIT"));
      yield* Fiber.join(write);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finishes a write already sent to the writer before its caller is interrupted", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      yield* eventLoopTurn;
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(write), {
        startImmediately: true,
      });
      yield* eventLoopTurn;
      // The write is waiting in the worker for the lock, so the interrupt has to wait too.
      assert.isUndefined(interrupted.pollUnsafe());
      yield* Effect.sync(() => other.exec("COMMIT"));
      yield* Fiber.join(interrupted);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[1]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets the writer commit while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const snapshotTaken = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        Deferred.await(snapshotTaken).pipe(
          Effect.andThen(sql`INSERT INTO entries VALUES ('second')`),
        ),
      );
      const counts = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const before = yield* countEntries(sql);
            yield* Deferred.succeed(snapshotTaken, undefined);
            // Holding the writer lock here would deadlock this join.
            yield* Fiber.join(writer);
            const after = yield* countEntries(sql);
            return { before, after };
          }),
        )
        .pipe(SqliteClient.readOnly);

      assert.deepEqual(counts, { before: 1, after: 1 });
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 2);
    }),
  ),
);

it.effect("serves another read while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const opened = yield* Deferred.make<void>();
      const other = yield* Effect.forkChild(
        Deferred.await(opened).pipe(Effect.andThen(countEntries(sql).pipe(SqliteClient.readOnly))),
      );
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Deferred.succeed(opened, undefined);
            // One shared reader would make this join wait on the transaction forever.
            assert.equal(yield* Fiber.join(other), 1);
          }),
        )
        .pipe(SqliteClient.readOnly);
    }),
  ),
);

it.effect("gives a queued read the first reader that frees up", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const holders = yield* Effect.forEach([0, 1, 2, 3], () =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const fiber = yield* sql
            .withTransaction(
              countEntries(sql).pipe(
                Effect.andThen(Deferred.succeed(held, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
            )
            .pipe(SqliteClient.readOnly, Effect.forkChild);
          yield* Deferred.await(held);
          return { fiber, release };
        }),
      );
      const cancelled = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(sql.withTransaction(countEntries(sql)))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      const cancelledRead = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(countEntries(sql))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelledRead);
      const queuedSpan = yield* Deferred.make<Tracer.Span>();
      const observeQueued: Statement.Transformer = (statement, _sql, _fiber, span) =>
        Deferred.succeed(queuedSpan, span).pipe(Effect.as(statement));
      const queued = yield* countEntries(sql).pipe(
        Effect.provideService(Statement.CurrentTransformer, observeQueued),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        SqliteClient.readOnly,
        (effect) => Effect.forkChild(effect, { startImmediately: true }),
      );
      // Masked read-only work keeps its cancellation pending and still runs once a reader frees up.
      let maskedRan = 0;
      const maskedRuns = yield* Effect.forEach(
        [
          Effect.scoped(
            Effect.flatMap(sql.reserve, (connection) =>
              connection.executeUnprepared("SELECT 1", [], undefined),
            ),
          ).pipe(Effect.asVoid),
          sql.withTransaction(countEntries(sql)).pipe(Effect.asVoid),
        ],
        (effect) =>
          effect.pipe(
            Effect.andThen(Effect.sync(() => maskedRan++)),
            Effect.uninterruptible,
            SqliteClient.readOnly,
            (masked) => Effect.forkChild(masked, { startImmediately: true }),
          ),
      );
      const interrupting = yield* Effect.forEach(maskedRuns, (fiber) =>
        Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(holders[1]!.release, undefined);
      yield* Fiber.join(holders[1]!.fiber);
      // Pinned to the first reader it saw, this read would wait for that reader's transaction.
      assert.equal(yield* Fiber.join(queued), 1);
      assert.equal((yield* Deferred.await(queuedSpan)).attributes.get("db.lock_wait_ms"), 1000);
      for (const { fiber, release } of [holders[0]!, holders[2]!, holders[3]!]) {
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
      }
      yield* Effect.forEach(interrupting, Fiber.join);
      assert.equal(maskedRan, 2);
    }),
  ),
);

// regression: #19226 read-only transactions run on the separate reader connection
it.effect("rejects a write in a read-only transaction", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(sql`INSERT INTO entries VALUES ('blocked')`)
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps read-only work inside a write transaction on the writer", () =>
  withReaderClient((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO entries VALUES ('uncommitted')`;
        const count = yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
        assert.equal(count, 2);
      }),
    ),
  ),
);

it.effect("writes again after the writer stops, with the caller's pragmas intact", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
      // Node turns foreign keys on by default, so only OFF shows that the setting was restored.
      yield* sql`PRAGMA foreign_keys(OFF)`;
      yield* sql.withTransaction(sql`PRAGMA foreign_keys = ON`);
      yield* sql
        .batch([sql`PRAGMA cache_size = -1234`, sql`SELECT * FROM missing`])
        .pipe(Effect.flip);
      yield* sql`CREATE TABLE after_stop(name TEXT NOT NULL)`;
      yield* Effect.promise(() => worker.terminate());

      yield* sql`INSERT INTO after_stop VALUES ('saved')`;
      assert.deepEqual(yield* sql`SELECT name FROM after_stop`, [{ name: "saved" }]);
      assert.deepEqual(yield* sql`PRAGMA foreign_keys`, [{ foreign_keys: 0 }]);
      assert.deepEqual(yield* sql`PRAGMA cache_size`, [{ cache_size: -1234 }]);

      // A transaction must not carry on outside itself on the replacement.
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO after_stop VALUES ('before the stop')`;
            yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
            yield* sql`INSERT INTO after_stop VALUES ('after the stop')`;
          }),
        )
        .pipe(Effect.flip);
      assert.include(String(error.reason.cause), "Database writer exited");
      yield* sql.withTransaction(sql`INSERT INTO after_stop VALUES ('next')`);
      assert.deepEqual(yield* sql`SELECT name FROM after_stop`, [
        { name: "saved" },
        { name: "next" },
      ]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("fails a read-only transaction whose reader stops, then starts a new reader", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const startedBefore = startedWorkers.length;
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
            return yield* countEntries(sql);
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "Database reader exited");
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 2);
    }),
  ),
);

const withLogLines = <A, E, R>(
  use: (lines: Queue.Queue<ReadonlyArray<unknown>>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const lines = yield* Queue.unbounded<ReadonlyArray<unknown>>();
    const logger = Logger.make(({ logLevel, message }) => {
      Queue.offerUnsafe(lines, [logLevel, ...(message as ReadonlyArray<unknown>)]);
    });
    return yield* use(lines).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  });

const readConnection = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const spans: Array<Tracer.Span> = [];
    const observe: Statement.Transformer = (statement, _sql, _fiber, span) =>
      Effect.sync(() => {
        spans.push(span);
        return statement;
      });
    const count = yield* countEntries(sql).pipe(
      SqliteClient.readOnly,
      Effect.provideService(Statement.CurrentTransformer, observe),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
    return { count, connection: spans.map((span) => span.attributes.get("db.connection")) };
  });

const withWorkers = <A, E, R>(
  mode: { readonly failWith?: string; readonly silent?: boolean },
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      failingWorkers.message = mode.failWith;
      silentWorkers.on = mode.silent ?? false;
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        failingWorkers.message = undefined;
        silentWorkers.on = false;
      }),
  );

const unavailableWarning = "SQLite reader worker unavailable; reads use the writer";

it.effect.each([
  {
    failure: "a crash",
    workers: { failWith: "reader start failed" },
    startup: Duration.zero,
    reason: "Database reader failed: reader start failed",
  },
  {
    failure: "a startup timeout",
    workers: { silent: true },
    startup: Duration.seconds(10),
    reason: "Database reader did not open the database within 10000 ms",
  },
])(
  "reads on the writer after $failure until a retry starts the reader again",
  ({ workers, startup, reason }) =>
    withLogLines((lines) =>
      withReaderClient((sql) =>
        Effect.gen(function* () {
          const failed = yield* withWorkers(
            workers,
            Effect.gen(function* () {
              const read = yield* Effect.forkChild(readConnection(sql), {
                startImmediately: true,
              });
              yield* TestClock.adjust(startup);
              return yield* Fiber.join(read);
            }),
          );
          assert.deepEqual(failed, { count: 1, connection: ["writer"] });
          const startedBefore = startedWorkers.length;
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["writer"] });
          assert.equal(startedWorkers.length, startedBefore);
          assert.deepEqual(yield* Queue.take(lines), ["Warn", unavailableWarning, { reason }]);

          yield* TestClock.adjust("1 second");
          assert.equal(startedWorkers.length, startedBefore + 1);
          assert.deepEqual(yield* Queue.take(lines), [
            "Info",
            "SQLite reader worker available again; reads use the reader workers",
          ]);
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["reader"] });
          assert.equal(Queue.sizeUnsafe(lines), 0);
        }),
      ),
    ),
);

it.effect("finishes masked database cleanup after its caller is interrupted", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE cleanup_writes(value INTEGER PRIMARY KEY)`;
    const entered = yield* Deferred.make<void>();
    const work = yield* Effect.forkChild(
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO cleanup_writes VALUES (1)`;
            yield* sql.withTransaction(sql`INSERT INTO cleanup_writes VALUES (2)`);
          }),
        ),
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(work);
    assert.deepEqual(yield* sql`SELECT value FROM cleanup_writes ORDER BY value`.values, [
      [1],
      [2],
    ]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that lets the worker's queued messages land, not a wait for time
const eventLoopTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

it.effect.each([
  { reservation: false, masked: false },
  { reservation: false, masked: true },
])(
  "preserves caller cancellation while waiting (reservation=$reservation, masked=$masked)",
  ({ reservation, masked }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE entries(value INTEGER)`;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(held);
      const entered = yield* Deferred.make<void>();
      const body = sql`INSERT INTO entries VALUES (1)`.pipe(
        Effect.andThen(Deferred.succeed(entered, undefined)),
      );
      const acquire = reservation
        ? Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* sql.reserve;
              yield* connection.executeUnprepared("INSERT INTO entries VALUES (1)", [], undefined);
              yield* Deferred.succeed(entered, undefined);
            }),
          )
        : sql.withTransaction(body);
      const waiter = yield* Effect.forkChild(masked ? Effect.uninterruptible(acquire) : acquire, {
        startImmediately: true,
      });
      const cancelled = yield* Effect.forkChild(Fiber.interrupt(waiter), {
        startImmediately: true,
      });
      yield* Effect.gen(function* () {
        yield* eventLoopTurn;
        assert.equal(cancelled.pollUnsafe() !== undefined, !masked);
        assert.isFalse(yield* Deferred.isDone(entered));
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(holder);
      yield* Fiber.join(cancelled);
      assert.equal(yield* Deferred.isDone(entered), masked);
      yield* sql.withTransaction(sql`INSERT INTO entries VALUES (2)`);
      assert.deepEqual(
        yield* sql`SELECT value FROM entries ORDER BY value`.values,
        masked ? [[1], [2]] : [[2]],
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("drains a small WAL after a reader releases frame zero without another write", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    other.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN; SELECT * FROM counters");
    yield* fakeCheckpointNotifications;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = checkpointWorkers.at(-1)!;
      const pinned = yield* Queue.unbounded<number>();
      const drained = yield* Queue.unbounded<number>();
      const onMessage = (message: { type: string; log: number; checkpointed: number }) => {
        if (message.type !== "checked" || message.log <= 0) return;
        Queue.offerUnsafe(message.checkpointed === 0 ? pinned : drained, message.checkpointed);
      };
      worker.on("message", onMessage);
      try {
        yield* sql`UPDATE counters SET value = 1`;
        // Release one writer notification. Only the worker's timer can produce the next reply.
        vi.advanceTimersByTime(50);
        yield* Queue.take(pinned);
        yield* Queue.take(pinned);
        other.exec("COMMIT");
        assert.equal(yield* Queue.take(drained), 1);
      } finally {
        worker.off("message", onMessage);
      }
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("checkpoints at the frame threshold without spinning after a pinned attempt", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    other.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    yield* fakeCheckpointNotifications;
    yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        checkpointWorkerOverrides.frames = 4;
        checkpointWorkerOverrides.maxAgeMs = 60_000;
      }),
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const worker = checkpointWorkers.at(-1)!;
          const checked = yield* Queue.unbounded<{
            readonly log: number;
            readonly checkpointed: number;
          }>();
          const onMessage = (message: { type: string; log: number; checkpointed: number }) => {
            if (message.type !== "checked") return;
            Queue.offerUnsafe(checked, { log: message.log, checkpointed: message.checkpointed });
          };
          worker.on("message", onMessage);
          try {
            for (const value of [1, 2, 3]) {
              yield* sql`UPDATE counters SET value = ${value}`;
              vi.advanceTimersByTime(50);
              assert.deepEqual(yield* Queue.take(checked), { log: value, checkpointed: 0 });
            }
            yield* sql`UPDATE counters SET value = 4`;
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 4, checkpointed: 4 });

            other.exec("BEGIN; SELECT * FROM counters");
            for (const value of [5, 6, 7, 8]) {
              yield* sql`UPDATE counters SET value = ${value}`;
            }
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 4, checkpointed: 0 });

            other.exec("COMMIT");
            for (const value of [9, 10, 11]) {
              yield* sql`UPDATE counters SET value = ${value}`;
            }
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 7, checkpointed: 0 });

            yield* sql`UPDATE counters SET value = 12`;
            vi.advanceTimersByTime(50);
            assert.deepEqual(yield* Queue.take(checked), { log: 8, checkpointed: 8 });
          } finally {
            worker.off("message", onMessage);
          }
        }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true }))),
      () =>
        Effect.sync(() => {
          checkpointWorkerOverrides.frames = undefined;
          checkpointWorkerOverrides.maxAgeMs = undefined;
        }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps writes moving while an outside reader pins the WAL, then trims the WAL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-pinned-wal-" });
    const filename = path.join(directory, "state.sqlite");
    // Stands in for `sqlite3 statev2.sqlite` or a backup script reading the database.
    const outside = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
      (db) =>
        Effect.sync(() => {
          if (db.isTransaction) db.exec("COMMIT");
          db.close();
        }),
    );
    outside.exec("PRAGMA journal_mode = WAL; CREATE TABLE blobs(data BLOB NOT NULL)");
    const walSize = fs.stat(`${filename}-wal`).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orDie,
    );
    const limit = 8 * 1024 * 1024;
    const payload = new Uint8Array(1024 * 1024).fill(7);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${limit}`);
      yield* sql`INSERT INTO blobs VALUES (${payload})`;
      outside.exec("BEGIN");
      outside.prepare("SELECT COUNT(*) FROM blobs").get();
      for (let write = 0; write < 24; write++) yield* sql`INSERT INTO blobs VALUES (${payload})`;
      assert.isAbove(yield* walSize, limit);
      outside.exec("COMMIT");
      const checkpointer = checkpointWorkers.at(-1)!;
      const caughtUp = Effect.callback<void>((resume) => {
        const onMessage = (message: { type?: unknown; log?: unknown; checkpointed?: unknown }) => {
          if (
            message?.type === "checked" &&
            typeof message.log === "number" &&
            message.log > 0 &&
            message.log === message.checkpointed
          ) {
            resume(Effect.void);
          }
        };
        checkpointer.on("message", onMessage);
        checkpointer.ref();
        return Effect.sync(() => {
          checkpointer.off("message", onMessage);
          checkpointer.unref();
        });
      });
      // The worker checkpoints the released frames; the next write restarts the WAL at the limit.
      yield* Effect.all([caughtUp, sql`DELETE FROM blobs WHERE rowid = 1`], { concurrency: 2 });
      yield* sql`DELETE FROM blobs WHERE rowid = 2`;
      assert.isAtMost(yield* walSize, limit);
      assert.deepEqual(yield* sql`SELECT COUNT(*) FROM blobs`.values, [[23]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("fails with the statement error when SQLite already rolled the transaction back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE blobs(value BLOB)`;
    yield* sql`PRAGMA max_page_count = 20`;
    // SQLITE_FULL makes SQLite end the transaction itself, so the cleanup ROLLBACK finds none.
    const exit = yield* sql
      .withTransaction(
        Effect.forEach(
          Array.from({ length: 100 }),
          () => sql`INSERT INTO blobs VALUES (randomblob(4000))`,
        ),
      )
      .pipe(Effect.exit);
    assert.isTrue(Exit.hasFails(exit), String(exit));
    assert.isFalse(Exit.hasDies(exit), String(exit));
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const busyEventLoop = (ms: number) =>
  Effect.sync(() => {
    // Block one event-loop turn deterministically without reading wall clock or burning CPU.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  });

it.effect(
  "pipelines standalone reads on a shared reader while keeping lazy startup and batch isolation",
  () =>
    withReaderClient((sql) =>
      Effect.gen(function* () {
        const beforeWorkers = startedWorkers.length;
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
        assert.equal(startedWorkers.length - beforeWorkers, 1);

        const holders = yield* Effect.forEach([0, 1, 2], () =>
          Effect.gen(function* () {
            const held = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const fiber = yield* sql
              .withTransaction(
                countEntries(sql).pipe(
                  Effect.andThen(Deferred.succeed(held, undefined)),
                  Effect.andThen(Deferred.await(release)),
                ),
              )
              .pipe(SqliteClient.readOnly, Effect.forkChild);
            yield* Deferred.await(held);
            return { fiber, release };
          }),
        );

        // 1 slow query + 15 queued SELECTs waiting >= 8 ms pipeline onto the 4th reader concurrently.
        const lead =
          yield* sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000) SELECT SUM(x) FROM cnt`.pipe(
            SqliteClient.readOnly,
            (effect) => Effect.forkChild(effect, { startImmediately: true }),
          );
        const queued = yield* Effect.forEach(
          Array.from({ length: 15 }, (_, index) => index),
          (index) =>
            Effect.map(
              sql<{ n: number }>`SELECT ${index} AS n, COUNT(*) AS count FROM entries`.pipe(
                SqliteClient.readOnly,
              ),
              (rows) => rows[0]?.n,
            ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true })),
        );
        yield* busyEventLoop(12);
        yield* Fiber.join(lead);
        const results = yield* Effect.forEach(queued, Fiber.join);
        assert.deepEqual(
          results,
          Array.from({ length: 15 }, (_, index) => index),
        );
        assert.equal(startedWorkers.length - beforeWorkers, 4);
        const fourthWorker = startedWorkers[beforeWorkers + 3]!;
        assert.isAtLeast(workerMaxInFlight.get(fourthWorker) ?? 0, 2);

        // Multi-statement sql.batch keeps exclusive ownership so temp tables never leak to sibling reads.
        const tempReads = yield* Effect.forEach(
          Array.from({ length: 12 }, (_, index) => index),
          (index) =>
            index % 2 === 0
              ? sql
                  .batch([
                    sql.unsafe("CREATE TEMP TABLE temp_probe(x INTEGER)"),
                    sql.unsafe("DROP TABLE temp_probe"),
                  ])
                  .pipe(SqliteClient.readOnly, Effect.as([] as ReadonlyArray<{ name: string }>))
              : sql<{
                  name: string;
                }>`SELECT name FROM sqlite_temp_master WHERE name = 'temp_probe'`.pipe(
                  SqliteClient.readOnly,
                ),
          { concurrency: "unbounded" },
        );
        assert.isTrue(tempReads.every((rows) => rows.length === 0));

        for (const { fiber, release } of holders) {
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(fiber);
        }
      }),
    ),
);

it.effect(
  "keeps strict FIFO when 4 transactions queue behind a 65th saturated standalone read",
  () =>
    withReaderClient((sql) =>
      Effect.gen(function* () {
        const beforeWorkers = startedWorkers.length;
        const gateQuery = sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 80000) SELECT SUM(x) FROM cnt`;
        const slowQuery = sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 5000) SELECT SUM(x) FROM cnt`;
        // Warm all 4 readers first.
        yield* Effect.forEach([0, 1, 2, 3], () => countEntries(sql).pipe(SqliteClient.readOnly), {
          concurrency: "unbounded",
        });
        // Hold all 4 readers briefly while 64 + 1 reads queue, then advance TestClock so the
        // event-loop lag probe triggers full 16-per-reader pipelined saturation (64 in flight).
        const gates = yield* Effect.forEach([0, 1, 2, 3], () =>
          gateQuery.pipe(SqliteClient.readOnly, (effect) =>
            Effect.forkChild(effect, { startImmediately: true }),
          ),
        );
        const saturated = yield* Effect.forEach(Array.from({ length: 64 }), () =>
          slowQuery.pipe(SqliteClient.readOnly, (effect) =>
            Effect.forkChild(effect, { startImmediately: true }),
          ),
        );
        const queuedRead = yield* countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
          Effect.forkChild(effect, { startImmediately: true }),
        );
        const txs = yield* Effect.forEach([0, 1, 2, 3], () =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                // If transactions bypassed queuedRead and grabbed all 4 slots, this join would deadlock.
                assert.equal(yield* Fiber.join(queuedRead), 1);
                return yield* countEntries(sql);
              }),
            )
            .pipe(SqliteClient.readOnly, (effect) =>
              Effect.forkChild(effect, { startImmediately: true }),
            ),
        );
        yield* busyEventLoop(12);
        yield* Effect.forEach(gates, Fiber.join);
        yield* Effect.forEach(saturated, Fiber.join);
        assert.deepEqual(yield* Effect.forEach(txs, Fiber.join), [1, 1, 1, 1]);
        const readerWorkers = startedWorkers.slice(beforeWorkers, beforeWorkers + 4);
        assert.isTrue(readerWorkers.some((worker) => (workerMaxInFlight.get(worker) ?? 0) >= 8));
      }),
    ),
);

it.effect("does not skip interrupted ROLLBACK statements on a reserved reader", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* sql.reserve.pipe(SqliteClient.readOnly);
          yield* connection.executeUnprepared(
            "CREATE TEMP TABLE rb_check(v INTEGER)",
            [],
            undefined,
          );
          yield* connection.executeUnprepared("BEGIN", [], undefined);
          yield* connection.executeUnprepared("INSERT INTO rb_check VALUES (1)", [], undefined);
          yield* connection.executeUnprepared("SAVEPOINT s", [], undefined);
          yield* connection.executeUnprepared("INSERT INTO rb_check VALUES (2)", [], undefined);
          const scan1 = yield* connection
            .execute(
              "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 70000) SELECT x FROM cnt",
              [],
              undefined,
            )
            .pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
          const rbSavepoint = yield* connection
            .executeUnprepared("ROLLBACK TO SAVEPOINT s", [], undefined)
            .pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
          yield* Fiber.interrupt(rbSavepoint);
          yield* Fiber.join(scan1);
          // Row 2 must be rolled back because ROLLBACK TO SAVEPOINT s was not skipped.
          const afterSavepoint = yield* connection.execute(
            "SELECT v FROM rb_check ORDER BY v",
            [],
            undefined,
          );
          assert.deepEqual(afterSavepoint, [{ v: 1 }]);

          const scan2 = yield* connection
            .execute(
              "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 70000) SELECT x FROM cnt",
              [],
              undefined,
            )
            .pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
          const rb = yield* connection
            .executeUnprepared("ROLLBACK;", [], undefined)
            .pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
          yield* Fiber.interrupt(rb);
          yield* Fiber.join(scan2);
          // Next BEGIN must succeed because ROLLBACK; was executed rather than skipped.
          yield* connection.executeUnprepared("BEGIN", [], undefined);
          yield* connection.executeUnprepared("COMMIT", [], undefined);
          yield* connection.executeUnprepared("DROP TABLE rb_check", [], undefined);
        }),
      );
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
    }),
  ),
);

it.effect(
  "hands a waiting transaction the first fast reader instead of pinning behind a slow read",
  () =>
    withReaderClient((sql) =>
      Effect.gen(function* () {
        // Warm all 4 readers.
        yield* Effect.forEach([0, 1, 2, 3], () => countEntries(sql).pipe(SqliteClient.readOnly), {
          concurrency: "unbounded",
        });
        const slowDone = yield* Deferred.make<boolean>();
        const slow =
          yield* sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 600000) SELECT SUM(x) FROM cnt`.pipe(
            SqliteClient.readOnly,
            Effect.andThen(Deferred.succeed(slowDone, true)),
            (effect) => Effect.forkChild(effect, { startImmediately: true }),
          );
        const fast = yield* Effect.forEach([0, 1, 2], () =>
          countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
            Effect.forkChild(effect, { startImmediately: true }),
          ),
        );
        const txFinishedWhileSlowRunning = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              assert.equal(yield* countEntries(sql), 1);
              return !(yield* Deferred.isDone(slowDone));
            }),
          )
          .pipe(SqliteClient.readOnly);
        assert.isTrue(txFinishedWhileSlowRunning);
        yield* Effect.forEach(fast, Fiber.join);
        yield* Fiber.join(slow);
      }),
    ),
);

it.effect(
  "terminates each failing reader worker at most once across concurrent cold-start reads",
  () =>
    withReaderClient((sql) =>
      Effect.gen(function* () {
        const beforeWorkers = startedWorkers.length;
        silentWorkers.on = true;
        try {
          const reads = yield* Effect.forEach(Array.from({ length: 8 }), () =>
            countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
              Effect.forkChild(effect, { startImmediately: true }),
            ),
          );
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Effect.forEach(reads, Fiber.join), [1, 1, 1, 1, 1, 1, 1, 1]);
          const newWorkers = startedWorkers.slice(beforeWorkers);
          assert.isAtLeast(newWorkers.length, 1);
          for (const worker of newWorkers) {
            assert.isAtMost(workerTerminateCounts.get(worker) ?? 0, 1);
          }
        } finally {
          silentWorkers.on = false;
        }
      }),
    ),
);

it.effect("keeps fast standalone reads off a slow reader and caps canceled worker backlog", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const beforeWorkers = startedWorkers.length;
      yield* Effect.forEach([0, 1, 2, 3], () => countEntries(sql).pipe(SqliteClient.readOnly), {
        concurrency: "unbounded",
      });
      // Contended idle case: 4 COUNTs fill the readers, then 1 slow SUM and 6 fast COUNTs queue.
      // Because the loop is not backed up, the slow SUM runs alone and all 6 fast COUNTs finish first.
      const leadCounts = yield* Effect.forEach([0, 1, 2, 3], () =>
        countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
          Effect.forkChild(effect, { startImmediately: true }),
        ),
      );
      const slowDone = yield* Deferred.make<boolean>();
      const slow =
        yield* sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 600000) SELECT SUM(x) FROM cnt`.pipe(
          SqliteClient.readOnly,
          Effect.andThen(Deferred.succeed(slowDone, true)),
          (effect) => Effect.forkChild(effect, { startImmediately: true }),
        );
      const trailingCounts = yield* Effect.forEach(Array.from({ length: 6 }), () =>
        countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
          Effect.forkChild(effect, { startImmediately: true }),
        ),
      );
      assert.deepEqual(yield* Effect.forEach(leadCounts, Fiber.join), [1, 1, 1, 1]);
      assert.deepEqual(yield* Effect.forEach(trailingCounts, Fiber.join), [1, 1, 1, 1, 1, 1]);
      assert.isFalse(yield* Deferred.isDone(slowDone));
      yield* Fiber.join(slow);

      // Force a full 16-request posted batch on the 4th reader (1 slow + 15 queued reads),
      // interrupt the 15 posted reads while the slow head is running, and immediately submit
      // another wave: slot capacity must stay held until the worker settles cancellations.
      const holders = yield* Effect.forEach([0, 1, 2], () =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const fiber = yield* sql
            .withTransaction(
              countEntries(sql).pipe(
                Effect.andThen(Deferred.succeed(held, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
            )
            .pipe(SqliteClient.readOnly, Effect.forkChild);
          yield* Deferred.await(held);
          return { fiber, release };
        }),
      );
      const gate =
        yield* sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000) SELECT SUM(x) FROM cnt`.pipe(
          SqliteClient.readOnly,
          (effect) => Effect.forkChild(effect, { startImmediately: true }),
        );
      const batchSlow =
        yield* sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 500000) SELECT SUM(x) FROM cnt`.pipe(
          SqliteClient.readOnly,
          (effect) => Effect.forkChild(effect, { startImmediately: true }),
        );
      const batchReads = yield* Effect.forEach(Array.from({ length: 15 }), () =>
        countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
          Effect.forkChild(effect, { startImmediately: true }),
        ),
      );
      yield* busyEventLoop(12);
      yield* Fiber.join(gate);
      // Wait deterministically until all 16 dispatched fibers have posted to the 4th worker.
      const fourthWorker = startedWorkers[beforeWorkers + 3]!;
      yield* Effect.callback<void>((resume) => {
        if ((workerMaxInFlight.get(fourthWorker) ?? 0) >= 16) {
          resume(Effect.void);
          return;
        }
        const list = workerInFlightListeners.get(fourthWorker) ?? [];
        const onCount = (count: number) => {
          if (count >= 16) {
            const index = list.indexOf(onCount);
            if (index !== -1) list.splice(index, 1);
            resume(Effect.void);
          }
        };
        list.push(onCount);
        workerInFlightListeners.set(fourthWorker, list);
        return Effect.sync(() => {
          const index = list.indexOf(onCount);
          if (index !== -1) list.splice(index, 1);
        });
      });
      yield* Fiber.interrupt(batchSlow);
      yield* Effect.forEach(batchReads, Fiber.interrupt, { concurrency: "unbounded" });
      const followUp = yield* Effect.forEach(Array.from({ length: 8 }), () =>
        countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
          Effect.forkChild(effect, { startImmediately: true }),
        ),
      );
      assert.deepEqual(yield* Effect.forEach(followUp, Fiber.join), [1, 1, 1, 1, 1, 1, 1, 1]);
      for (const worker of startedWorkers.slice(beforeWorkers)) {
        assert.isAtMost(workerMaxInFlight.get(worker) ?? 0, 16);
      }
      for (const { fiber, release } of holders) {
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
      }
    }),
  ),
);

it.effect(
  "releases slot on closed-scope reserve and retains exclusive borrow until worker settles",
  () =>
    withReaderClient((sql) =>
      Effect.gen(function* () {
        const beforeWorkers = startedWorkers.length;
        yield* Effect.forEach([0, 1, 2, 3], () => countEntries(sql).pipe(SqliteClient.readOnly), {
          concurrency: "unbounded",
        });
        // Reserve on an already-closed scope must not leak the reader slot.
        const closedScope = yield* Scope.make();
        yield* Scope.close(closedScope, Exit.void);
        for (let i = 0; i < 6; i += 1) {
          yield* sql.reserve.pipe(
            SqliteClient.readOnly,
            Effect.provideService(Scope.Scope, closedScope),
            Effect.asVoid,
          );
        }
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);

        // Hold 3 readers, run a slow exclusive borrow (WITH containing replace()), interrupt it while
        // 16 shared reads queue under load, and verify workerMaxInFlight never exceeds 16.
        const holders = yield* Effect.forEach([0, 1, 2], () =>
          Effect.gen(function* () {
            const held = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const fiber = yield* sql
              .withTransaction(
                countEntries(sql).pipe(
                  Effect.andThen(Deferred.succeed(held, undefined)),
                  Effect.andThen(Deferred.await(release)),
                ),
              )
              .pipe(SqliteClient.readOnly, Effect.forkChild);
            yield* Deferred.await(held);
            return { fiber, release };
          }),
        );
        const slowExclusive =
          yield* sql`WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 500000) SELECT replace(CAST(SUM(x) AS TEXT), '0', '0') FROM cnt`.pipe(
            SqliteClient.readOnly,
            (effect) => Effect.forkChild(effect, { startImmediately: true }),
          );
        const queuedShared = yield* Effect.forEach(Array.from({ length: 16 }), () =>
          countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
            Effect.forkChild(effect, { startImmediately: true }),
          ),
        );
        yield* busyEventLoop(12);
        yield* Fiber.interrupt(slowExclusive);
        assert.deepEqual(
          yield* Effect.forEach(queuedShared, Fiber.join),
          Array.from({ length: 16 }, () => 1),
        );
        // Closing a sql.reserve scope after interrupting an unanswered read must also keep the
        // worker unavailable until that request settles (never > 16 unanswered requests).
        const reservedScope = yield* Scope.make();
        const reservedConn = yield* sql.reserve.pipe(
          SqliteClient.readOnly,
          Effect.provideService(Scope.Scope, reservedScope),
        );
        const slowReserved = yield* reservedConn
          .execute(
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 500000) SELECT SUM(x) FROM cnt",
            [],
            undefined,
          )
          .pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
        const queuedAfterReserve = yield* Effect.forEach(Array.from({ length: 16 }), () =>
          countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
            Effect.forkChild(effect, { startImmediately: true }),
          ),
        );
        yield* busyEventLoop(12);
        yield* Fiber.interrupt(slowReserved);
        yield* Scope.close(reservedScope, Exit.void);
        assert.deepEqual(
          yield* Effect.forEach(queuedAfterReserve, Fiber.join),
          Array.from({ length: 16 }, () => 1),
        );

        for (const worker of startedWorkers.slice(beforeWorkers)) {
          assert.isAtMost(workerMaxInFlight.get(worker) ?? 0, 16);
        }
        for (const { fiber, release } of holders) {
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(fiber);
        }
      }),
    ),
);

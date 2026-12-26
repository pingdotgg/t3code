// oxlint-disable-next-line effecttsgo/node-builtin-import -- types the mock of the statfs call that this client makes.
import type * as NodeFSP from "node:fs/promises";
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
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as HostProcess from "./HostProcess.ts";
import * as SqliteClient from "./nodeSqliteClient.ts";

const startedWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const workerExits = vi.hoisted(() => new WeakMap<NodeWorkerThreads.Worker, Promise<void>>());
const silentWorkers = vi.hoisted(() => ({ on: false, readyOnTerminate: false }));
const failingWorkers = vi.hoisted(() => ({ message: undefined as string | undefined }));
const sentMessages = vi.hoisted(
  () => new WeakMap<NodeWorkerThreads.Worker, Array<{ readonly sql?: string }>>(),
);
const takenReplies = vi.hoisted(() => ({ onReply: (_reply: any) => {} }));
const checkpointWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const checkpointWorkerOverrides = vi.hoisted(() => ({
  frames: undefined as number | undefined,
  maxAgeMs: undefined as number | undefined,
}));

// The file system type of the next database, once the client has asked for it.
const nfs = vi.hoisted(() => ({ on: false, asked: Promise.withResolvers<void>() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return {
    ...actual,
    statfs: async (...args: Parameters<typeof actual.statfs>) => {
      if (!nfs.on) return actual.statfs(...args);
      nfs.asked.resolve();
      return { type: 0x6969 };
    },
  };
});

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
      sentMessages.set(this, []);
      workerExits.set(this, new Promise((resolve) => this.once("exit", () => resolve())));
      if (data?.frames !== undefined) checkpointWorkers.push(this);
    }
    override postMessage(...args: Parameters<NodeWorkerThreads.Worker["postMessage"]>) {
      sentMessages.get(this)!.push(args[0]);
      super.postMessage(...args);
    }
    override terminate() {
      // A "ready" already queued when termination starts reaches the parent before "exit".
      if (silentWorkers.readyOnTerminate) this.emit("message", { type: "ready" });
      return super.terminate();
    }
  }
  return {
    ...actual,
    Worker: RecordedWorker,
    // Replies come as events or are taken from the port; record both.
    MessageChannel: function () {
      const channel = new actual.MessageChannel();
      channel.port1.on("message", (reply) => takenReplies.onReply(reply));
      return channel;
    },
    receiveMessageOnPort: (port: NodeWorkerThreads.MessagePort) => {
      const received = actual.receiveMessageOnPort(port);
      if (received !== undefined) takenReplies.onReply(received.message);
      return received;
    },
  };
});

const { wait: realWait } = Atomics;
type Wait = (
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
) => ReturnType<typeof Atomics.wait>;
// Far enough ahead that a connection has its whole wait budget, however slowly it opened.
let laterClock = 1e9;

/**
 * Replaces the wait for the writer, and the clock its budget uses, until the scope closes. By
 * default a wait lasts as long as it takes, so a slow machine cannot change the writer's path.
 */
const mockWaits = (
  wait: Wait = (array, index, value) => realWait(array, index, value),
  clock = { now: (laterClock += 1e9) },
) =>
  Effect.acquireRelease(
    Effect.sync(() => [
      vi.spyOn(performance, "now").mockImplementation(() => clock.now),
      vi.spyOn(Atomics, "wait").mockImplementation(wait as typeof Atomics.wait),
    ]),
    (spies) =>
      Effect.sync(() => {
        for (const spy of spies) spy.mockRestore();
      }),
  );

/** The writer of the client opened last, with what was sent to it. */
const lastWriter = () => {
  const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
  return { worker, sent: sentMessages.get(worker)! };
};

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
      takenReplies.onReply = record;
      yield* Effect.gen(function* () {
        yield* mockWaits();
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
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            worker.off("message", record);
            takenReplies.onReply = () => {};
          }),
        ),
      );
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
      assert.equal(messages.mock.calls.length, 2);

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

it.effect(
  "reports a commit answered just before the writer stopped, then fails the next write",
  () =>
    Effect.gen(function* () {
      const { filename } = yield* makeTempDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { worker, sent } = lastWriter();
        yield* mockWaits((array, index, value) => {
          if (sent.at(-1)!.sql !== "COMMIT") return realWait(array, index, value);
          // The COMMIT's caller yields. Before its reply arrives as an event, this thread is busy
          // until the worker has answered everything, and then handles the worker's exit first.
          queueMicrotask(() => {
            const answers = 1 + sent.length;
            let answered = Atomics.load(array, index);
            while (answered < answers) {
              realWait(array, index, answered);
              answered = Atomics.load(array, index);
            }
            worker.emit("exit", 0);
          });
          return "timed-out";
        });
        yield* sql.withTransaction(sql`UPDATE counters SET value = 5 WHERE id = 1`);
        const error = yield* Effect.flip(sql`SELECT value FROM counters WHERE id = 1`);
        assert.include(String(error.reason.cause), "Database writer exited");
        // Nothing is sent to the stopped worker.
        assert.equal(sent.at(-1)!.sql, "COMMIT");
        yield* Effect.promise(() => worker.terminate());
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not resume one fiber of a transaction inside another", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sent } = lastWriter();
      const first = "UPDATE counters SET value = value + 1 WHERE id = 1";
      const second = "UPDATE counters SET value = value * 2 WHERE id = 1";
      const waitedOn: Array<string | undefined> = [];
      yield* mockWaits((array, index, value) => {
        const statement = sent.at(-1)!.sql;
        waitedOn.push(statement);
        return statement === first ? "timed-out" : realWait(array, index, value);
      });
      yield* sql.withTransaction(
        Effect.all([sql.unsafe(first), sql.unsafe(second)], { concurrency: "unbounded" }),
      );
      assert.include(waitedOn, first);
      // Sent while the first was pending, so waiting would take the first one's reply.
      assert.notInclude(waitedOn, second);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 2 }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("never waits for a read-only client, nor again where a thread may not block", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    let waits = 0;
    yield* mockWaits(() => {
      waits++;
      throw new TypeError("Atomics.wait cannot be called in this context");
    });
    const read = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`SELECT value FROM counters WHERE id = 1`,
    );
    const options = { filename, writerWorker: true };
    assert.deepEqual(
      yield* read.pipe(Effect.provide(SqliteClient.layer({ ...options, readonly: true }))),
      [{ value: 0 }],
    );
    assert.equal(waits, 0);
    assert.deepEqual(
      yield* read.pipe(Effect.andThen(read), Effect.provide(SqliteClient.layer(options))),
      [{ value: 0 }],
    );
    assert.equal(waits, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("never waits for the writer on NFS, where the reply needs this thread to flush", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.acquireRelease(
      Effect.sync(() => (nfs.on = true)),
      () => Effect.sync(() => (nfs.on = false)),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.promise(() => nfs.asked.promise);
      yield* eventLoopTurn;
      let waits = 0;
      yield* mockWaits((array, index, value) => {
        waits++;
        return realWait(array, index, value);
      });
      yield* sql.withTransaction(sql`UPDATE counters SET value = 5 WHERE id = 1`);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 5 }]);
      assert.equal(waits, 0);
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, writerWorker: true })),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("waits for the writer again soon after a long pause or a clock that steps back", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { sent } = lastWriter();
      const clock = { now: (laterClock += 1e9) };
      const waitedOn = new Set<string | undefined>();
      yield* mockWaits((array, index, value) => {
        const statement = sent.at(-1)!.sql;
        waitedOn.add(statement);
        if (statement === "SELECT 'paused'") clock.now += 3_600_000;
        return realWait(array, index, value);
      }, clock);
      yield* sql`SELECT 'paused'`;
      yield* sql`SELECT 'in debt'`;
      clock.now += 2_000;
      yield* sql`SELECT 'after the pause'`;
      clock.now -= 3_600_000;
      yield* sql`SELECT 'stepped back'`;
      clock.now += 2_000;
      yield* sql`SELECT 'after the step'`;
      assert.isTrue(waitedOn.has("SELECT 'paused'"));
      assert.isFalse(waitedOn.has("SELECT 'in debt'"));
      assert.isTrue(waitedOn.has("SELECT 'after the pause'"));
      assert.isTrue(waitedOn.has("SELECT 'after the step'"));
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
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

it.effect("finishes a write transaction within one event loop turn", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* mockWaits();
      let turns = 0;
      const nextTurn = setImmediate(() => turns++);
      // Every reply taken as an event would cost a turn, with the only writer held meanwhile.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ value: number }>`SELECT value FROM counters WHERE id = 1`;
          yield* sql`UPDATE counters SET value = ${rows[0]!.value + 1} WHERE id = 1`;
        }),
      );
      assert.equal(turns, 0);
      clearImmediate(nextTurn);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets the event loop run between the batches of a large result", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* mockWaits();
      let turns = 0;
      const nextTurn = setImmediate(() => turns++);
      const rows = yield* sql`
        WITH RECURSIVE sequence(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 40000
        ) SELECT n FROM sequence
      `;
      assert.equal(rows.length, 40_000);
      assert.equal(turns, 1);
      clearImmediate(nextTurn);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets the event loop run while a write waits for another connection's lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const { sent } = lastWriter();
      const clock = { now: (laterClock += 1e9) };
      const waits: Array<{ readonly sql: string | undefined; readonly timeout: number }> = [];
      yield* mockWaits((array, index, value, timeout = Infinity) => {
        waits.push({ sql: sent.at(-1)!.sql, timeout });
        const outcome = realWait(array, index, value, timeout);
        if (outcome === "timed-out") clock.now += timeout;
        return outcome;
      }, clock);
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      // A writer on the event loop sleeps in SQLite's busy handler here, so this commit
      // cannot run until that write has already timed out.
      yield* eventLoopTurn;
      assert.isUndefined(write.pollUnsafe());
      assert.isNotEmpty(waits);
      for (const { timeout } of waits) assert.isAtMost(timeout, 5);
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = 10 WHERE id = 1; COMMIT"));
      yield* Fiber.join(write);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
      // That wait used up the budget, so the next replies arrive as events until it refills.
      assert.isFalse(waits.some(({ sql }) => sql?.startsWith("SELECT value")));
      clock.now += 20;
      yield* sql`SELECT 'refilled'`;
      const refilled = waits.filter(({ sql }) => sql === "SELECT 'refilled'");
      assert.isNotEmpty(refilled);
      for (const { timeout } of refilled) assert.isAtMost(timeout, 1);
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

      assert.equal(error._tag, "SqlError");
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

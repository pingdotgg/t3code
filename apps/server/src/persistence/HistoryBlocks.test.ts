import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  HistoryBlockError,
  type HistoryBlockHandler,
  type HistoryGroup,
  type HistoryRow,
  MAX_HISTORY_BLOCK_BYTES,
  MAX_HISTORY_BLOCK_ROWS,
  historyRowBytes,
  makeHistoryBlockReader,
  prepareHistoryBlock,
  publishHistoryBlock,
  readHistoryBlock,
  restoreHistoryBlock,
} from "./HistoryBlocks.ts";
import { recoverHistoryDatabase, verifyHistoryBlocks } from "./HistoryRecovery.ts";
import historySchema from "./Migrations/138_HistoryBlocks.ts";

const group: HistoryGroup = { family: "items", threadId: "thread", runId: "run" };

const restore: HistoryBlockHandler = Effect.fnUntraced(function* (sql, block) {
  for (const row of block.rows) {
    yield* sql.unsafe("INSERT INTO ordinary VALUES (?, ?, ?, ?, ?)", row);
  }
});

const rows: readonly HistoryRow[] = [
  [1n, -9223372036854775808n, 2, new Uint8Array([0, 255]), ' { "x": 1, "x" : 2 }\n'],
  [2n, 9223372036854775807n, -0.125, new Uint8Array(), "\uFEFF🤝"],
  [3n, null, null, null, null],
];

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* historySchema;
  yield* sql`CREATE TABLE ordinary (id INTEGER PRIMARY KEY, i ANY, r ANY, b ANY, t ANY) STRICT`;
  const prepared = yield* prepareHistoryBlock(group, rows);
  const id = yield* sql.withTransaction(publishHistoryBlock(sql, prepared));
  return { sql, id };
});

const ordinary = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT * FROM ordinary ORDER BY id`.values.pipe(
    Effect.provideService(SqlClient.SafeIntegers, true),
  );
});

it.effect("reads a pre-existing v1 block independently of the current encoder", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* historySchema;
    yield* sql`
      INSERT INTO history_blocks VALUES (
        1, 'items', 't', NULL, 1, 'zstd', 1, 39, 44,
        x'08c67bf9b34f6997c3f6907e9764264b94938028c83051c5f05e0fb0de0d046c',
        x'28b52ffd20271d0100d805000100800200800306000000efbbbf610062040300000000ff000200608c011001'
      )
    `;
    assert.deepStrictEqual((yield* readHistoryBlock(sql, "items", 1)).rows, [
      [null, -9223372036854775808n, -0, "\uFEFFa\0b", new Uint8Array([0, 255, 0])],
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("round trips SQLite scalar types and rolls a late restore back with the caller", () =>
  Effect.gen(function* () {
    const { sql, id } = yield* setup.pipe(Effect.provideService(SqlClient.SafeIntegers, true));
    const read = makeHistoryBlockReader(sql);
    const attempt = sql.withTransaction(
      Effect.gen(function* () {
        assert.equal(
          (yield* Effect.orDie(Effect.flip(read("nodes", id))))._tag,
          "HistoryBlockError",
        );
        const [first, second] = yield* Effect.all([read("items", id), read("items", id)], {
          concurrency: 2,
        });
        assert.strictEqual(first, second);
        assert.deepStrictEqual(first.rows, rows);
        yield* restoreHistoryBlock(sql, "items", id, restore);
        assert.deepStrictEqual(yield* ordinary, rows);
        return yield* Effect.fail("late write failed");
      }),
    );
    assert.equal(yield* Effect.flip(attempt), "late write failed");
    assert.deepStrictEqual(yield* ordinary, []);
    assert.deepStrictEqual((yield* readHistoryBlock(sql, "items", id)).rows, rows);
    yield* sql.withTransaction(restoreHistoryBlock(sql, "items", id, restore));
    assert.deepStrictEqual(yield* ordinary, rows);
    assert.equal(
      (yield* Effect.flip(sql.withTransaction(read("items", id))))._tag,
      "HistoryBlockError",
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rejects oversized, damaged and unsupported blocks before restoring ordinary rows", () =>
  Effect.gen(function* () {
    const { sql, id } = yield* setup;
    const row = ["x".repeat(MAX_HISTORY_BLOCK_BYTES - historyRowBytes([""]))];
    assert.equal((yield* prepareHistoryBlock(group, [row])).rawBytes, MAX_HISTORY_BLOCK_BYTES);
    assert.equal((yield* Effect.flip(prepareHistoryBlock(group, [row, [null]]))).reason, "limit");
    const tooMany = Array.from({ length: MAX_HISTORY_BLOCK_ROWS + 1 }, () => [null]);
    assert.equal((yield* Effect.flip(prepareHistoryBlock(group, tooMany))).reason, "limit");
    const prepared = yield* prepareHistoryBlock(group, rows);
    assert.equal(
      (yield* Effect.flip(publishHistoryBlock(sql, prepared)))._tag,
      "HistoryBlockError",
    );
    yield* sql`CREATE TRIGGER damage AFTER INSERT ON history_blocks BEGIN
      UPDATE history_blocks SET checksum = zeroblob(32) WHERE block_id = new.block_id;
    END`;
    assert.equal(
      (yield* Effect.flip(sql.withTransaction(publishHistoryBlock(sql, prepared))))._tag,
      "HistoryBlockError",
    );
    assert.lengthOf(yield* sql`SELECT 1 FROM history_blocks`, 1);
    for (const damage of [
      sql`UPDATE history_blocks SET version = 2`,
      sql`UPDATE history_blocks SET version = 1, raw_bytes = 999999999`,
      sql`UPDATE history_blocks SET raw_bytes = ${prepared.rawBytes}, thread_id = 'other'`,
      sql`UPDATE history_blocks SET thread_id = 'thread', payload = substr(payload, 1, 4)`,
    ]) {
      yield* damage;
      const error = yield* Effect.flip(
        sql.withTransaction(restoreHistoryBlock(sql, "items", id, restore)),
      );
      assert.equal(error._tag, "HistoryBlockError");
    }
    assert.deepStrictEqual(yield* ordinary, []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "publishes a fresh verified database with newer WAL writes and preserves the original",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const filename = path.join(directory, "mixed.sqlite");
      const destination = path.join(directory, "recovered.sqlite");
      const newer = [4n, 0n, 1.5, null, "newer"];
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA locking_mode = EXCLUSIVE`;
        yield* sql`PRAGMA journal_mode = WAL`;
        const { id } = yield* setup;
        yield* sql.unsafe("INSERT INTO ordinary VALUES (?, ?, ?, ?, ?)", newer);
        const check: HistoryBlockHandler = (_sql, block) =>
          block.blockId === id
            ? Effect.void
            : Effect.fail(new HistoryBlockError({ reason: "identity" }));
        assert.equal(yield* verifyHistoryBlocks(sql, { items: check }), 1);
        const failure = yield* Effect.flip(
          recoverHistoryDatabase({ sql, destination, handlers: {} }),
        );
        assert.equal(failure._tag, "HistoryBlockError");
        assert.isFalse(yield* fs.exists(destination));
        assert.equal(
          yield* recoverHistoryDatabase({ sql, destination, handlers: { items: restore } }).pipe(
            Effect.provideService(SqlClient.SafeIntegers, true),
          ),
          1,
        );
        assert.deepStrictEqual(yield* ordinary, [newer]);
        assert.deepStrictEqual((yield* readHistoryBlock(sql, "items", id)).rows, rows);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, writerWorker: true })));
      const recovered = yield* ordinary.pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: destination, readonly: true })),
      );
      assert.deepStrictEqual(recovered, [...rows, newer]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

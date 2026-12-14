import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import {
  HistoryBlockError,
  type HistoryBlockHandler,
  type HistoryFamily,
  readHistoryBlock,
  restoreHistoryBlock,
} from "./HistoryBlocks.ts";
import { checkMigrations } from "./Migrations.ts";

type Handlers = Partial<Record<HistoryFamily, HistoryBlockHandler>>;

const checkIntegrity = Effect.fn("HistoryRecovery.checkIntegrity")(function* (
  sql: SqlClient.SqlClient,
) {
  const [result] = yield* sql<{ integrity_check: string }>`PRAGMA integrity_check(1)`;
  if (
    result?.integrity_check !== "ok" ||
    (yield* sql`SELECT 1 FROM pragma_foreign_key_check LIMIT 1`).length
  ) {
    return yield* new HistoryBlockError({ reason: "integrity" });
  }
});

// Both operations run offline under exclusive ownership. Keyset pages bound memory
// even when unpacking every block in a large database.
const processBlocks = Effect.fn("HistoryRecovery.processBlocks")(function* (
  sql: SqlClient.SqlClient,
  handlers: Handlers,
  mode: "verify" | "restore",
) {
  if ((yield* sql`SELECT 1 FROM history_blocks WHERE block_id < 1 LIMIT 1`).length) {
    return yield* new HistoryBlockError({ reason: "identity" });
  }
  let after = 0;
  let count = 0;
  while (true) {
    const page = yield* sql<{ block_id: number; family: HistoryFamily | null }>`
      SELECT block_id, CASE WHEN family IN ('nodes', 'items', 'order') THEN family END AS family
      FROM history_blocks WHERE block_id > ${after} ORDER BY block_id LIMIT 128
    `;
    if (!page.length) return count;
    for (const { block_id, family } of page) {
      const handler = family && handlers[family];
      if (!family || !handler) return yield* new HistoryBlockError({ reason: "format" });
      if (mode === "restore") {
        yield* sql.withTransaction(restoreHistoryBlock(sql, family, block_id, handler));
      } else {
        yield* handler(sql, yield* readHistoryBlock(sql, family, block_id));
      }
      after = block_id;
      count++;
    }
  }
});

export const verifyHistoryBlocks = Effect.fn("HistoryRecovery.verify")(function* (
  sql: SqlClient.SqlClient,
  handlers: Handlers,
) {
  yield* checkIntegrity(sql);
  return yield* processBlocks(sql, handlers, "verify");
});

const unpack = Effect.fn("HistoryRecovery.unpack")(function* (handlers: Handlers) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  const restored = yield* processBlocks(sql, handlers, "restore");
  yield* sql`DELETE FROM history_packing_progress`;
  yield* rebuildMessageSearch(sql);
  const [checkpoint] = yield* sql<{ busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
  if (checkpoint?.busy !== 0) return yield* new HistoryBlockError({ reason: "integrity" });
  return restored;
});

const verifyRestored = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* checkMigrations();
  yield* checkIntegrity(sql);
  if ((yield* sql`SELECT 1 FROM history_blocks LIMIT 1`).length) {
    return yield* new HistoryBlockError({ reason: "integrity" });
  }
});

/** The caller holds the server and SQLite exclusive locks through the eventual file switch. */
export const recoverHistoryDatabase = Effect.fn("HistoryRecovery.recover")(function* ({
  sql,
  destination,
  handlers,
}: {
  readonly sql: SqlClient.SqlClient;
  readonly destination: string;
  readonly handlers: Handlers;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [lock] = yield* sql<{ locking_mode: string }>`PRAGMA main.locking_mode`;
  if (lock?.locking_mode !== "exclusive")
    return yield* new HistoryBlockError({ reason: "transaction" });
  yield* checkMigrations().pipe(Effect.provideService(SqlClient.SqlClient, sql));
  yield* checkIntegrity(sql);
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(destination),
    prefix: ".history-",
  });
  const filename = path.join(directory, "recovered.sqlite");
  yield* fs.open(filename, { flag: "wx", mode: 0o600 }).pipe(Effect.scoped);
  // Copy the latest committed snapshot, including writes made after packing.
  yield* sql`VACUUM INTO ${filename}`;
  const restored = yield* unpack(handlers).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename })),
  );
  yield* verifyRestored.pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));

  // Publish only a verified main file. link fails atomically if the destination exists.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (yield* fs.exists(destination + suffix))
      return yield* new HistoryBlockError({ reason: "integrity" });
  }
  yield* fs.link(filename, destination);
  return restored;
}, Effect.scoped);

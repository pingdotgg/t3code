import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  canonicalMessageSearchTriggers,
  createMessageSearchTriggers,
  rebuildMessageSearch,
} from "../orchestration-v2/messageSearchIndex.ts";
import { ensureSealedWorkerThreadsSchema } from "./workerThreadPrune/sealedWorkerThreads.ts";

const normalizeTriggerSql = (source: string): string =>
  source
    .trim()
    .replace(/;+$/, "")
    .replace(/'(?:''|[^'])*'|\s+/g, (token) => (token.startsWith("'") ? token : " "));

export const syncChatMessageSearchTriggers = Effect.fn(
  "ForkSqliteStartup.syncMessageSearchTriggers",
)(function* (sql: SqlClient.SqlClient) {
  const index = yield* sql`
    SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
  `;
  if (index.length === 0) return;

  const expected = yield* canonicalMessageSearchTriggers(sql);
  const triggers = yield* sql<{ readonly name: string; readonly sql: string | null }>`
    SELECT name, sql FROM sqlite_schema
    WHERE type = 'trigger'
      AND name IN ${sql.in(expected.map((trigger) => trigger.name))}
  `;
  const byName = new Map(triggers.map((row) => [row.name, row.sql] as const));
  const needsSync = expected.some((trigger) => {
    const liveSql = byName.get(trigger.name);
    return (
      typeof liveSql !== "string" ||
      normalizeTriggerSql(liveSql) !== normalizeTriggerSql(trigger.sql)
    );
  });
  if (!needsSync) return;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_update`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete`;
      yield* createMessageSearchTriggers(sql);
      yield* rebuildMessageSearch(sql);
    }),
  );
});

const cleanupLegacyFyiIndex = Effect.fn("ForkSqliteStartup.cleanupLegacyFyiIndex")(function* (
  sql: SqlClient.SqlClient,
) {
  const index = yield* sql`
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND name = 'fork_fyi_turn_items_idx'
  `;
  if (index.length === 0) return;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items INDEXED BY fork_fyi_turn_items_idx
        SET status = 'cancelled',
            payload_json = json_set(payload_json, '$.status', 'cancelled')
        WHERE type = 'user_message'
          AND json_extract(payload_json, '$.fyi') = 1
          AND status = 'pending'
          AND run_id IS NULL
      `;
      yield* sql`DROP INDEX IF EXISTS fork_fyi_turn_items_idx`;
    }),
  );
});

export const runForkSqliteStartup = Effect.fn("ForkSqliteStartup.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS fork_display_mode_told;`;
  yield* sql`DROP TABLE IF EXISTS fork_thread_dashboard;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wakes;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wake_inflight;`;
  yield* cleanupLegacyFyiIndex(sql);
  yield* syncChatMessageSearchTriggers(sql);
  yield* ensureSealedWorkerThreadsSchema(sql);
});

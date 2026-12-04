import { CHAT_THREAD_TAG, SILENT_TRIGGER_MESSAGE_ID_PREFIX } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { createMessageSearchTriggers } from "../orchestration-v2/messageSearchIndex.ts";
import { chatIndexedMessageGuardSql } from "./chatMode/ChatFilter.ts";

const MESSAGE_SEARCH_TRIGGERS = [
  "orchestration_v2_message_search_insert",
  "orchestration_v2_message_search_update",
  "orchestration_v2_message_search_delete",
] as const;

export const syncChatMessageSearchTriggers = Effect.fn(
  "ForkSqliteStartup.syncMessageSearchTriggers",
)(function* (sql: SqlClient.SqlClient) {
  const index = yield* sql`
    SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
  `;
  if (index.length === 0) return;

  const triggers = yield* sql<{ readonly name: string; readonly sql: string | null }>`
    SELECT name, sql FROM sqlite_schema
    WHERE type = 'trigger'
      AND name IN ${sql.in(MESSAGE_SEARCH_TRIGGERS)}
  `;
  const byName = new Map(triggers.map((row) => [row.name, row.sql] as const));
  const insertSql = byName.get("orchestration_v2_message_search_insert");
  const updateSql = byName.get("orchestration_v2_message_search_update");
  const deleteSql = byName.get("orchestration_v2_message_search_delete");
  const needsSync =
    typeof insertSql !== "string" ||
    typeof updateSql !== "string" ||
    typeof deleteSql !== "string" ||
    !insertSql.includes(CHAT_THREAD_TAG) ||
    !updateSql.includes(CHAT_THREAD_TAG) ||
    !insertSql.includes(SILENT_TRIGGER_MESSAGE_ID_PREFIX) ||
    !updateSql.includes(SILENT_TRIGGER_MESSAGE_ID_PREFIX);
  if (!needsSync) return;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_update`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete`;
      yield* createMessageSearchTriggers(sql);
      yield* sql`
        DELETE FROM orchestration_v2_message_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE NOT (${chatIndexedMessageGuardSql(sql, "messages")})
        )
      `;
    }),
  );
});

export const runForkSqliteStartup = Effect.fn("ForkSqliteStartup.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS fork_display_mode_told;`;
  yield* sql`DROP TABLE IF EXISTS fork_thread_dashboard;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wakes;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wake_inflight;`;
  yield* syncChatMessageSearchTriggers(sql);
});

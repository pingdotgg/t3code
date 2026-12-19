import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import {
  createArchivedMessageCjkSearchTriggers,
  createArchivedMessageSearchTriggers,
  indexedArchivedMessageCondition,
  indexedMessageText,
} from "../../orchestration-v2/messageSearchIndex.ts";

// Dedicated FTS5 tables keep archived threads searchable without consuming active search candidate caps.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threadsTable = yield* sql`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
  `;
  if (threadsTable.length === 0) return;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_archived_threads_search
    ON orchestration_v2_projection_threads(project_id, archived_at DESC, thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NOT NULL
  `;

  const createdTrigram = yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS orchestration_v2_archived_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "Archived message search index unavailable; archived search will scan messages.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
  if (createdTrigram) {
    const searchTextColumn = yield* sql`
      SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
      WHERE name = 'search_text'
    `;
    const archivedText =
      searchTextColumn.length > 0
        ? sql.literal(
            "replace(replace(COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')), '’', ''''), '‘', '''')",
          )
        : indexedMessageText(sql, "messages.payload_json");
    yield* createArchivedMessageSearchTriggers(sql);
    yield* sql`
      INSERT INTO orchestration_v2_archived_message_search (orchestration_v2_archived_message_search)
      VALUES ('delete-all')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_archived_message_search (rowid, text)
      SELECT messages.rowid, ${archivedText}
      FROM orchestration_v2_projection_messages AS messages
      WHERE ${indexedArchivedMessageCondition(sql)}
        AND json_extract(messages.payload_json, '$.text') IS NOT NULL
    `;
  }

  const cjkColumn = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name = 'cjk_bigrams'
  `;
  if (cjkColumn.length === 0) return;

  const createdCjk = yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS orchestration_v2_archived_message_cjk_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "Archived CJK message search index unavailable; two-character archived searches will scan messages.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
  if (!createdCjk) return;
  yield* createArchivedMessageCjkSearchTriggers(sql);
  yield* sql`
    INSERT INTO orchestration_v2_archived_message_cjk_search (orchestration_v2_archived_message_cjk_search)
    VALUES ('delete-all')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_archived_message_cjk_search (rowid, text)
    SELECT messages.rowid, messages.cjk_bigrams
    FROM orchestration_v2_projection_messages AS messages
    WHERE messages.cjk_bigrams IS NOT NULL
      AND ${indexedArchivedMessageCondition(sql)}
  `;
});

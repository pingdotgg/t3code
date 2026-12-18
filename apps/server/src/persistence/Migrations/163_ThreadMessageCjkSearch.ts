import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import {
  cjkSearchPairs,
  createMessageCjkSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * Trigrams cannot find a two-character word, so those searches scanned only the newest
 * messages. Settled messages now store their adjacent CJK letter pairs, and an index over the
 * pairs finds such a word in any message. Messages without CJK text store and index nothing.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN cjk_bigrams TEXT`;

  // As in migration 69: only SQLITE_ERROR means FTS5 lacks these options, and search then scans.
  const created = yield* sql`
    CREATE VIRTUAL TABLE orchestration_v2_message_cjk_search USING fts5(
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
          "CJK message search index unavailable; two-character searches will scan messages.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
  if (!created) return;
  yield* createMessageCjkSearchTriggers(sql);

  const pageSize = 500;
  // Read in table order. A text cursor preserves all 64 bits of SQLite's rowid.
  let afterRowid: string | undefined;
  while (true) {
    // Only text longer in bytes than in characters can hold a CJK letter; the rest is
    // skipped without parsing its JSON. The update trigger indexes each row written.
    const rows = yield* sql<{
      readonly cursor: string;
      readonly message_id: string;
      readonly text: string;
    }>`
      SELECT CAST(rowid AS TEXT) AS cursor, message_id,
             COALESCE(search_text, json_extract(payload_json, '$.text')) AS text
      FROM orchestration_v2_projection_messages
      WHERE message_id > ''
        ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
        AND streaming = 0
        AND length(CAST(COALESCE(search_text, payload_json) AS BLOB))
          > length(COALESCE(search_text, payload_json))
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const pairs = cjkSearchPairs(row.text);
      if (pairs === null) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET cjk_bigrams = ${pairs}
        WHERE message_id = ${row.message_id}
      `;
    }
    if (rows.length < pageSize) break;
    afterRowid = rows.at(-1)!.cursor;
  }
});

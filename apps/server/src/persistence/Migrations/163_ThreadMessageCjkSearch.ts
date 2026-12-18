import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import {
  extractCjkBigrams,
  recreateMessageSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

/**
 * Sparse FTS5 bigram index for two-character CJK queries that trigrams cannot serve.
 * Non-CJK messages leave `cjk_bigrams` NULL and insert zero rows into the FTS5 table.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN cjk_bigrams TEXT`;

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
          "CJK message search index unavailable; 2-char CJK search will scan messages.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
  if (!created) return;

  yield* recreateMessageSearchTriggers(sql);

  // Skip pure-ASCII messages without parsing JSON.
  const pageSize = 500;
  let afterMessageId = "";
  while (true) {
    const rows = yield* sql<{ readonly message_id: string; readonly text: string }>`
      SELECT
        message_id,
        COALESCE(search_text, json_extract(payload_json, '$.text')) AS text
      FROM orchestration_v2_projection_messages
      WHERE message_id > ${afterMessageId}
        AND streaming = 0
        AND length(CAST(COALESCE(search_text, payload_json) AS BLOB)) > length(COALESCE(search_text, payload_json))
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY message_id
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const bigrams = extractCjkBigrams(row.text);
      if (bigrams === null) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET cjk_bigrams = ${bigrams}
        WHERE message_id = ${row.message_id}
      `;
    }
    if (rows.length < pageSize) break;
    afterMessageId = rows.at(-1)!.message_id;
  }
});

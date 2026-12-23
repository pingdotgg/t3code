import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { cjkSearchPairs, readableSearchText } from "../../orchestration-v2/messageSearchIndex.ts";

// Index rebuilds reuse search_text. Also revisit stored quotes: they can sit beside
// a literal code link even when the payload contains no escapes.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pageSize = 500;
  // Read in table order. A text cursor preserves all 64 bits of SQLite's rowid.
  let afterRowid: string | undefined;
  while (true) {
    const rows = yield* sql<{
      readonly cursor: string;
      readonly role: string;
      readonly text: string;
      readonly search_text: string | null;
    }>`
      SELECT CAST(rowid AS TEXT) AS cursor, role, json_extract(payload_json, '$.text') AS text, search_text
      FROM orchestration_v2_projection_messages
      WHERE streaming = 0
        ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
        AND (search_text IS NOT NULL OR payload_json LIKE '%\\\\%' OR payload_json LIKE '%&#9%')
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const searchText = readableSearchText(row.text, row.role);
      if (searchText === row.search_text) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET search_text = ${searchText}, cjk_bigrams = ${cjkSearchPairs(searchText ?? row.text)}
        WHERE rowid = ${row.cursor}
      `;
    }
    if (rows.length < pageSize) break;
    afterRowid = rows.at(-1)!.cursor;
  }
});

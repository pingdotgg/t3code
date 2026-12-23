import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { cjkSearchPairs, readableSearchText } from "../../orchestration-v2/messageSearchIndex.ts";

// Assistant HTML anchor tags are now stripped from search_text. Refresh settled
// assistant messages from the original payload so previously escaped tags stay literal.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pageSize = 500;
  // Read in table order. A text cursor preserves all 64 bits of SQLite's rowid.
  let afterRowid: string | undefined;
  while (true) {
    const rows = yield* sql<{
      readonly cursor: string;
      readonly text: string;
      readonly search_text: string | null;
    }>`
      SELECT CAST(rowid AS TEXT) AS cursor, json_extract(payload_json, '$.text') AS text, search_text
      FROM orchestration_v2_projection_messages
      WHERE streaming = 0
        AND role = 'assistant'
        ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
        AND (
          payload_json LIKE '%<a%'
          OR payload_json LIKE '%</a%'
          OR search_text LIKE '%<a%'
          OR search_text LIKE '%</a%'
        )
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const searchText = readableSearchText(row.text, "assistant");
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

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { readableSearchText } from "../../orchestration-v2/messageSearchIndex.ts";

// Link labels now read with every escape decoded, so messages stored before keep
// search_text (and their index entries) that hide names like `posts.$postId.tsx`.
// Only settled messages holding a link can read differently; the update trigger
// re-indexes each row whose search_text changes.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pageSize = 500;
  // Read payloads in table order. A text cursor preserves all 64 bits of SQLite's rowid.
  let afterRowid: string | undefined;
  while (true) {
    const rows = yield* sql<{
      readonly cursor: string;
      readonly message_id: string;
      readonly role: string;
      readonly text: string;
      readonly search_text: string | null;
    }>`
      SELECT CAST(rowid AS TEXT) AS cursor, message_id, role,
             json_extract(payload_json, '$.text') AS text, search_text
      FROM orchestration_v2_projection_messages
      WHERE message_id > ''
        ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
        AND streaming = 0
        AND payload_json LIKE '%](%'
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
        SET search_text = ${searchText}
        WHERE message_id = ${row.message_id}
      `;
    }
    if (rows.length < pageSize) break;
    afterRowid = rows.at(-1)!.cursor;
  }
});

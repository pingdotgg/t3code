import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { readableSearchText } from "../../orchestration-v2/messageSearchIndex.ts";

// Prose now reads with its Markdown escapes decoded, so messages stored before keep
// search_text (and their index entries) that hide names like `__init__.py`. Only settled
// messages holding a backslash (`\\` in the JSON) or `&#91;`/`&#93;` can read differently;
// the update trigger re-indexes each row whose search_text changes.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pageSize = 500;
  let afterRowid = 0;
  while (true) {
    // rowid order follows how the table and the index are stored; message_id order reads and
    // re-indexes pages at random, about twice as slow on a million messages.
    const rows = yield* sql<{
      readonly rowid: number;
      readonly text: string;
      readonly search_text: string | null;
    }>`
      SELECT rowid, json_extract(payload_json, '$.text') AS text, search_text
      FROM orchestration_v2_projection_messages
      WHERE rowid > ${afterRowid}
        AND streaming = 0
        AND (instr(payload_json, ${"\\\\"}) > 0 OR instr(payload_json, '&#9') > 0)
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const searchText = readableSearchText(row.text);
      if (searchText === row.search_text) continue;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET search_text = ${searchText}
        WHERE rowid = ${row.rowid}
      `;
    }
    if (rows.length < pageSize) break;
    afterRowid = rows.at(-1)!.rowid;
  }
});

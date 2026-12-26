import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { cjkSearchPairs, readableSearchText } from "../../orchestration-v2/messageSearchIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pageSize = 500;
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
        ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.text') = 'text'
        AND instr(json_extract(payload_json, '$.text'), '\`') > 0
        AND (
          instr(json_extract(payload_json, '$.text'), char(10)) > 0
          OR instr(json_extract(payload_json, '$.text'), char(13)) > 0
          OR instr(json_extract(payload_json, '$.text'), 't3-citation://v1/') > 0
        )
      ORDER BY rowid
      LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const searchText = readableSearchText(row.text);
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

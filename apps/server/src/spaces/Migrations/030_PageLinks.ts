import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

// Triggers keep the mention index in step with every block write (edit, move, copy, recovery), so it cannot drift.
const selectMentions = (row: string, from: string) =>
  `SELECT ${row}.block_id, json_extract(${row}.payload, t.path || '.target.pageId')
    FROM ${from}
    WHERE ${row}.deleted = 0 AND ${row}.payload LIKE '%_mention%' AND t.key = 'type'
      AND t.atom IN ('page_mention', 'block_mention')
      AND json_type(${row}.payload, t.path || '.target.pageId') = 'text'`;
const insertMentions = (row: string, from: string) =>
  `INSERT OR IGNORE INTO spaces_page_links(source_block_id, target_page_id) ${selectMentions(row, from)}`;

export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`CREATE TABLE spaces_page_links (
    source_block_id TEXT NOT NULL REFERENCES spaces_blocks(block_id) ON DELETE CASCADE,
    target_page_id TEXT NOT NULL,
    PRIMARY KEY (source_block_id, target_page_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX spaces_page_links_by_target ON spaces_page_links(target_page_id, source_block_id)`;
  yield* sql.unsafe(`CREATE TRIGGER spaces_page_links_insert AFTER INSERT ON spaces_blocks BEGIN
    ${insertMentions("NEW", "json_tree(NEW.payload) t")};
  END`);
  yield* sql.unsafe(`CREATE TRIGGER spaces_page_links_update AFTER UPDATE OF payload, deleted ON spaces_blocks BEGIN
    DELETE FROM spaces_page_links WHERE source_block_id = NEW.block_id;
    ${insertMentions("NEW", "json_tree(NEW.payload) t")};
  END`);
  yield* sql.unsafe(insertMentions("b", "spaces_blocks b, json_tree(b.payload) t"));
});

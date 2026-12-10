import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`CREATE INDEX IF NOT EXISTS spaces_pages_edited ON spaces_pages(updated_at, page_id) WHERE trash_batch_id IS NULL AND data_source_id IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS spaces_pages_space_edited ON spaces_pages(space_id, updated_at, page_id) WHERE trash_batch_id IS NULL AND data_source_id IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS spaces_pages_created ON spaces_pages(created_at, page_id) WHERE trash_batch_id IS NULL AND data_source_id IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS spaces_pages_space_created ON spaces_pages(space_id, created_at, page_id) WHERE trash_batch_id IS NULL AND data_source_id IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS spaces_pages_title ON spaces_pages(title COLLATE NOCASE, page_id) WHERE trash_batch_id IS NULL AND data_source_id IS NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS spaces_pages_space_title ON spaces_pages(space_id, title COLLATE NOCASE, page_id) WHERE trash_batch_id IS NULL AND data_source_id IS NULL`;
});

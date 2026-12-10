import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`CREATE TABLE spaces_page_sessions (
    page_id TEXT NOT NULL REFERENCES spaces_pages(page_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    reasons INTEGER NOT NULL,
    last_at_ms INTEGER NOT NULL,
    PRIMARY KEY (page_id, thread_id)
  )`;
  yield* sql`CREATE INDEX spaces_page_sessions_by_page ON spaces_page_sessions(page_id, last_at_ms DESC)`;
  yield* sql`CREATE INDEX spaces_page_sessions_by_thread ON spaces_page_sessions(thread_id, last_at_ms DESC)`;
});

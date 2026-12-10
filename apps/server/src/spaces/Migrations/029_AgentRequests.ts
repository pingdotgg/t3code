import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`CREATE TABLE spaces_agent_requests (
    request_id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES spaces_pages(page_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX spaces_agent_requests_by_time ON spaces_agent_requests(created_at_ms)`;
});

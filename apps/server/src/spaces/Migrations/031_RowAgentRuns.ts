import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`ALTER TABLE spaces_agent_requests ADD COLUMN data_source_id TEXT`;
  yield* sql`ALTER TABLE spaces_agent_requests ADD COLUMN property_id TEXT`;
  yield* sql`CREATE INDEX spaces_agent_requests_by_source ON spaces_agent_requests(data_source_id, created_at_ms) WHERE data_source_id IS NOT NULL`;
});

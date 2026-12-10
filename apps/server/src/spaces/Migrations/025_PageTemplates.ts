import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`ALTER TABLE spaces_pages ADD COLUMN template_at_ms INTEGER`;
  yield* sql`CREATE INDEX IF NOT EXISTS spaces_pages_templates ON spaces_pages(template_at_ms, page_id) WHERE template_at_ms IS NOT NULL`;
});

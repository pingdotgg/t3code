import * as Effect from "effect/Effect";
import * as SpacesSql from "../SpacesSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`ALTER TABLE spaces_revisions ADD COLUMN actor TEXT`;
  yield* sql`ALTER TABLE spaces_revisions ADD COLUMN block_ids TEXT`;
  yield* sql`ALTER TABLE spaces_revisions ADD COLUMN block_count INTEGER NOT NULL DEFAULT 0`;
});

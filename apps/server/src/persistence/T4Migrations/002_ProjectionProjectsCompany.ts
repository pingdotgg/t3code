import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_projects)
  `;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("is_company")) {
    yield* sql`
      ALTER TABLE projection_projects
      ADD COLUMN is_company INTEGER NOT NULL DEFAULT 0
    `;
  }
  if (!names.has("company_project_id")) {
    yield* sql`
      ALTER TABLE projection_projects
      ADD COLUMN company_project_id TEXT
    `;
  }
  if (!names.has("codebase_project_id")) {
    yield* sql`
      ALTER TABLE projection_projects
      ADD COLUMN codebase_project_id TEXT
    `;
  }
});

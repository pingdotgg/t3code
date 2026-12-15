import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE products_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      list_revision INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`INSERT INTO products_state (id) VALUES (1)`;

  // `name_key` is the name folded, so two Products can't share a name in any spelling.
  yield* sql`
    CREATE TABLE products (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      areas_json TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1
    )
  `;

  // `repository_key` is the repository in one spelling, so two Projects can't share one.
  yield* sql`
    CREATE TABLE projects (
      slug TEXT PRIMARY KEY,
      product_slug TEXT NOT NULL REFERENCES products (slug) ON DELETE CASCADE,
      name TEXT NOT NULL,
      repository TEXT NOT NULL,
      repository_key TEXT NOT NULL UNIQUE,
      branch TEXT NOT NULL,
      setup TEXT NOT NULL,
      checks TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1
    )
  `;
  yield* sql`CREATE INDEX projects_product ON projects (product_slug)`;
});

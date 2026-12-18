import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_feature_state (
      namespace TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 0,
      minimum_reader_version INTEGER NOT NULL DEFAULT 0,
      value_json TEXT,
      CHECK (schema_version >= 0 AND minimum_reader_version >= 0),
      CHECK (minimum_reader_version <= schema_version),
      CHECK ((schema_version = 0 AND value_json IS NULL) OR (schema_version > 0 AND value_json IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE TABLE plugin_feature_state_migrations (
      namespace TEXT NOT NULL REFERENCES plugin_feature_state(namespace),
      migration_id TEXT NOT NULL,
      checksum TEXT NOT NULL,
      from_version INTEGER NOT NULL,
      to_version INTEGER NOT NULL,
      release_id TEXT NOT NULL,
      PRIMARY KEY (namespace, to_version),
      UNIQUE (namespace, migration_id)
    )
  `;
  yield* sql`
    CREATE TABLE plugin_feature_state_adoptions (
      source_id TEXT PRIMARY KEY,
      source_checksum TEXT NOT NULL,
      namespace TEXT NOT NULL REFERENCES plugin_feature_state(namespace),
      plugin_id TEXT NOT NULL,
      release_id TEXT NOT NULL,
      UNIQUE (namespace)
    )
  `;
});

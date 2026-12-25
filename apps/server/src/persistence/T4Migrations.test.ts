import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const companyColumns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('projection_projects')
    WHERE name IN ('is_company', 'company_project_id', 'codebase_project_id')
    ORDER BY name
  `;
  return rows.map((row) => row.name);
});

it.layer(NodeServices.layer)("T4 migrations at startup", (it) => {
  it.effect("adds T4's tables to a T3 database whose own history is already current", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-startup-migrations-" });
      const open = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        effect.pipe(
          Effect.provide(SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"))),
          Effect.scoped,
        );

      const created = yield* open(companyColumns);
      assert.deepEqual(created, ["codebase_project_id", "company_project_id", "is_company"]);

      // What stock T3 leaves behind: every upstream migration recorded, none of T4's.
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE t4_sql_migrations`;
          for (const table of [
            "muse_messages",
            "muse_threads",
            "muse_meta",
            "muse_bridge_token",
            "t4_artifact_shares",
            "t4_artifact_versions",
            "t4_artifacts",
          ]) {
            yield* sql`DROP TABLE ${sql(table)}`;
          }
          for (const column of created) {
            yield* sql`ALTER TABLE projection_projects DROP COLUMN ${sql(column)}`;
          }
          const [head] = yield* sql<{ readonly id: number }>`
            SELECT MAX(migration_id) AS id FROM effect_sql_migrations
          `;
          assert.equal(head?.id, migrationManifest.at(-1)?.[0]);
        }),
      );

      assert.deepEqual(yield* open(companyColumns), created);
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.lengthOf(yield* sql`SELECT 1 FROM t4_sql_migrations`, 4);
          assert.lengthOf(yield* sql`SELECT id FROM muse_threads`, 0);
          assert.lengthOf(yield* sql`SELECT id FROM t4_artifacts`, 0);
          assert.lengthOf(yield* sql`SELECT share_id FROM t4_artifact_shares`, 0);
        }),
      );
    }),
  );
});

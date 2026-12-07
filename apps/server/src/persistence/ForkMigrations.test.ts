import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { latestMigrationId } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

it.effect("creates board tables in their own migration table", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = (yield* sql<{
      readonly name: string;
    }>`SELECT name FROM sqlite_schema WHERE type = 'table'`).map((row) => row.name);
    for (const name of [
      "board_boards",
      "board_columns",
      "board_cards",
      "board_card_sessions",
      "fork_migrations",
    ]) {
      assert.include(tables, name);
    }

    const [upstream] = yield* sql<{
      readonly latest: number;
    }>`SELECT MAX(migration_id) AS latest FROM effect_sql_migrations`;
    assert.strictEqual(upstream?.latest, latestMigrationId);

    const fork = yield* sql<{ readonly migration_id: number }>`
      SELECT migration_id FROM fork_migrations
    `;
    assert.deepStrictEqual(
      fork.map((row) => row.migration_id),
      [1],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

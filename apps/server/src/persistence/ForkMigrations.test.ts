import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { isLegacyForkMigrationRow } from "./ForkMigrations.ts";
import { checkMigrations, runMigrations } from "./Migrations.ts";

// Fork builds before the ledger split recorded fork migration N as upstream id 133 + N.
const legacyForkRows = [
  [134, "Bots"],
  [135, "TeamRelayBots"],
  [152, "BotAccess"],
] as const;

describe("legacy fork migration rows", () => {
  it("recognizes fork rows only by their legacy id and name", () => {
    assert.isTrue(isLegacyForkMigrationRow({ id: 134, name: "Bots" }));
    assert.isTrue(isLegacyForkMigrationRow({ id: 152, name: "BotAccess" }));
    assert.isFalse(isLegacyForkMigrationRow({ id: 134, name: "RefreshLinkLabelSearchText" }));
    assert.isFalse(isLegacyForkMigrationRow({ id: 133, name: "Bots" }));
  });

  it.effect("lets a read-only check open a database an older fork build wrote", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      for (const [id, name] of legacyForkRows) {
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }

      // Before runMigrations adopts them, these rows must not read as upstream history.
      const { latest } = yield* checkMigrations();
      assert.strictEqual(latest, 133);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("still rejects an unknown migration that is not a fork row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (134, 'SomethingElse')`;

      const exit = yield* Effect.exit(checkMigrations());
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

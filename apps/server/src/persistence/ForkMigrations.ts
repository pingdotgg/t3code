import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./ForkMigrations/001_BoardTables.ts";

// A separate ledger keeps fork schema out of upstream's id sequence: the Migrator skips ids below the highest recorded.
export const runForkMigrations = Migrator.make({})({
  table: "fork_migrations",
  loader: Migrator.fromRecord({ "1_BoardTables": Migration0001 }),
});

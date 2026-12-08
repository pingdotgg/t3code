import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";

import Migration0001 from "./migrations/001_Initial.ts";

const migrationEntries = [[1, "Initial", Migration0001]] as const;

const loader = Migrator.fromRecord(
  Object.fromEntries(migrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration])),
);

const run = Migrator.make({});

export const runVanatorMigrations = Effect.fn("VanatorMigrations.run")(function* () {
  return yield* run({ loader });
});

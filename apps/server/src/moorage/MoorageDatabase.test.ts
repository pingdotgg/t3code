import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as MoorageDatabase from "./MoorageDatabase.ts";
import { layerPlatform } from "./artifacts/artifacts.testkit.ts";

const opened = <A, E>(
  use: (sql: MoorageDatabase.MoorageDatabase["Service"]["sql"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(MoorageDatabase.MoorageDatabase, ({ sql }) => use(sql)).pipe(
    Effect.provide(MoorageDatabase.layer, { local: true }),
  );

it.effect("refuses storage that a newer release changed", () =>
  Effect.gen(function* () {
    yield* opened(
      (sql) => sql`INSERT INTO moorage_migrations (migration_id, name) VALUES (99, 'Later')`,
    );
    const refused = yield* opened((sql) => sql`SELECT 1`).pipe(Effect.flip);
    assert.deepInclude(refused, { _tag: "MoorageDatabaseNewerError", found: 99 });
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("refuses storage whose step has another name under the same number", () =>
  Effect.gen(function* () {
    yield* opened(
      (sql) => sql`UPDATE moorage_migrations SET name = 'SnapFixed' WHERE migration_id = 2`,
    );
    const refused = yield* opened((sql) => sql`SELECT 1`).pipe(Effect.flip);
    assert.deepInclude(refused, {
      _tag: "MoorageDatabaseStepsDifferError",
      step: 2,
      recorded: "SnapFixed",
      expected: "ArtifactSites",
    });
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("takes storage left at step 4 on to step 5", () =>
  Effect.gen(function* () {
    yield* opened((sql) =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE artifacts DROP COLUMN fixed_at`;
        yield* sql`ALTER TABLE artifacts DROP COLUMN fixed_what`;
        yield* sql`DELETE FROM moorage_migrations WHERE migration_id = 5`;
      }),
    );
    const steps = yield* opened(
      (sql) =>
        sql<{ readonly step: string }>`
          SELECT migration_id || '_' || name AS step FROM moorage_migrations ORDER BY migration_id
        `,
    );
    assert.deepStrictEqual(
      steps.map(({ step }) => step),
      [
        "1_Artifacts",
        "2_ArtifactSites",
        "3_ArtifactVersionsCommentsShares",
        "4_ArtifactSeriesSpotWidth",
        "5_SnapFixed",
      ],
    );
    yield* opened((sql) => sql`SELECT fixed_at, fixed_what FROM artifacts`);
  }).pipe(Effect.provide(layerPlatform)),
);

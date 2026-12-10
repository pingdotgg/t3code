import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { exec } from "./service/Databases.testkit.ts";
import { boot, fixture } from "./service/Spaces.testkit.ts";

it.layer(NodeServices.layer)("Spaces migration 27", (it) => {
  it.effect(
    "a revision written without actor columns reads as unknown with no touched blocks",
    () =>
      fixture((dbPath) =>
        Effect.gen(function* () {
          const { page } = yield* boot();
          const rows = yield* exec(
            dbPath,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO spaces_revisions (page_id, to_revision, mutation_id, created_at_ms, expires_at_ms, payload, logical_bytes, asset_count)
              VALUES (${page.id}, 99, 'old', 0, 1, '{}', 1, 0)`;
              return yield* sql<{
                readonly actor: string | null;
                readonly block_ids: string | null;
                readonly block_count: number;
              }>`SELECT actor, block_ids, block_count FROM spaces_revisions WHERE to_revision = 99`;
            }),
          );
          assert.deepEqual(rows, [{ actor: null, block_ids: null, block_count: 0 }]);
        }),
      ),
  );
});

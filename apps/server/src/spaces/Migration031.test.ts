import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { exec } from "./service/Databases.testkit.ts";
import { boot, fixture } from "./service/Spaces.testkit.ts";
import Migration0031 from "./Migrations/031_RowAgentRuns.ts";
import * as SpacesSql from "./SpacesSql.ts";

it.layer(NodeServices.layer)("Spaces migration 31", (it) => {
  it.effect("keeps ask requests stored before it ran and indexes row runs by data source", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const { page } = yield* boot();
        const state = yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DROP INDEX spaces_agent_requests_by_source`;
            yield* sql`ALTER TABLE spaces_agent_requests DROP COLUMN data_source_id`;
            yield* sql`ALTER TABLE spaces_agent_requests DROP COLUMN property_id`;
            yield* sql`INSERT INTO spaces_agent_requests (request_id, page_id, project_id, thread_id, run_id, created_at_ms)
              VALUES ('old-ask', ${page.id}, 'p', 't', 'r', 5)`;
            yield* Migration0031.pipe(Effect.provideService(SpacesSql.SpacesSql, sql));
            const rows =
              yield* sql`SELECT request_id, data_source_id, property_id FROM spaces_agent_requests`;
            const indexes = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master
              WHERE type = 'index' AND name = 'spaces_agent_requests_by_source'`;
            return { rows, indexes };
          }),
        );
        assert.deepEqual(state.rows, [
          { request_id: "old-ask", data_source_id: null, property_id: null },
        ]);
        assert.equal(state.indexes.length, 1);
      }),
    ),
  );
});

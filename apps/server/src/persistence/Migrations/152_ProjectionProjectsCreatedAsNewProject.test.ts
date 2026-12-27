import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("152_ProjectionProjectsCreatedAsNewProject", (it) => {
  it.effect("backfills created_as_new_project for named-project creations only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 151 });
      for (const entry of [
        { id: "imported", commandId: "add-project:imported", payload: {} },
        { id: "named", commandId: "named-project:named", payload: {} },
        { id: "flagged", commandId: "custom:flagged", payload: { createdAsNewProject: true } },
      ]) {
        yield* sql`
          INSERT INTO projection_projects
            (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${entry.id}, 'repo', ${"/tmp/" + entry.id}, '[]', '2026-10-01', '2026-10-01')
        `;
        yield* sql`
          INSERT INTO orchestration_events
            (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
             command_id, actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${entry.id}, 'project', ${entry.id}, 1, 'project.created', '2026-10-01',
            ${entry.commandId}, 'client', ${JSON.stringify(entry.payload)}, '{}', 2)
        `;
      }
      yield* runMigrations();
      assert.deepStrictEqual(
        yield* sql`SELECT project_id, created_as_new_project FROM projection_projects ORDER BY project_id`,
        [
          { project_id: "flagged", created_as_new_project: 1 },
          { project_id: "imported", created_as_new_project: 0 },
          { project_id: "named", created_as_new_project: 1 },
        ],
      );
    }),
  );
});

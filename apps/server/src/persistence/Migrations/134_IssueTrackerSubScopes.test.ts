import { assert, it } from "@effect/vitest";
import { IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueTrackerBindings from "../IssueTrackerBindings.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("134_IssueTrackerSubScopes", (it) => {
  it.effect("keeps an existing team binding and saves and clears Linear project sub-scopes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* sql`
          INSERT INTO issue_tracker_bindings (project_id, tracker, account_id, scope, additional_scopes, updated_at)
          VALUES ('web', 'linear', NULL, 'ENG', '[]', '2026-12-06')
        `;
      yield* runMigrations();
      const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository.pipe(
        Effect.provide(IssueTrackerBindings.layer),
      );
      const projectId = ProjectId.make("web");
      const binding = { tracker: IssueTrackerKind.make("linear"), scope: "ENG" };
      const read = () => bindings.list(projectId).pipe(Effect.map((rows) => rows.get(projectId)));
      assert.deepStrictEqual(yield* read(), binding);
      const narrowed = { ...binding, subScopes: ["proj_web", "proj_api"] };
      yield* bindings.set({ projectId, binding: narrowed, updatedAt: "2026-12-06" });
      assert.deepStrictEqual(yield* read(), narrowed);
      yield* bindings.set({ projectId, binding, updatedAt: "2026-12-06" });
      assert.deepStrictEqual(yield* read(), binding);
      yield* sql`
          INSERT INTO issue_tracker_bindings (project_id, tracker, account_id, scope, additional_scopes, sub_scopes, updated_at)
          VALUES ('other', 'linear', NULL, 'OPS', '[]', 'invalid', '2026-12-06')
        `;
      assert.deepStrictEqual(yield* read(), binding);
      assert.strictEqual((yield* Effect.result(bindings.list()))._tag, "Failure");
    }),
  );
});

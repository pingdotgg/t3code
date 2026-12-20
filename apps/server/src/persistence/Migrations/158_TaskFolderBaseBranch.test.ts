import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("158_TaskFolderBaseBranch", (it) => {
  it.effect("keeps existing task folders, with no recorded base branch", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 157 });
      yield* sql`
        INSERT INTO task_folders
          (root, real_root, project_id, project_root, anchor, project_path, project_is_worktree, created_at)
        VALUES ('/tasks/a', '/tasks/a', 'project', '/repo', '/repo', '', 0, '2026-01-01T00:00:00Z')
      `;
      yield* runMigrations({ toMigrationInclusive: 158 });
      assert.deepStrictEqual(yield* sql`SELECT root, base_branch FROM task_folders`, [
        { root: "/tasks/a", base_branch: null },
      ]);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 158 }), []);
    }),
  );
});

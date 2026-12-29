import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const at = "2026-12-27T00:00:00.000Z";
const link = (repository: string, url: string) => ({ repository, number: 7, url });

const migrate = Effect.fnUntraced(function* (threads: Record<string, unknown>) {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 191 });
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
    VALUES ('event-log-run:before', 1, 5, ${at})
  `;
  for (const [id, payload] of Object.entries(threads)) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
        ${typeof payload === "string" ? payload : JSON.stringify(payload)})
    `;
  }
  yield* runMigrations({ toMigrationInclusive: 192 });
  const rows = yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
    SELECT thread_id, payload_json FROM orchestration_v2_projection_threads
  `;
  const runs = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_metadata
    WHERE projection_name = 'event-log-run:before'
  `;
  return {
    payloads: Object.fromEntries(rows.map((row) => [row.thread_id, row.payload_json])),
    keepsCursors: runs.length > 0,
  };
});

const mounted = "https://code.example.com/gitlab";

// regression: #20226. `gitlab/team/app` alone is the web name of `team/app` below `/gitlab`.
it.effect("keeps links synced under an SSH remote's name on the project GitLab answered for", () =>
  Effect.gen(function* () {
    const mergeRequest = (repository: string) =>
      link(repository, `${mounted}/gitlab/team/app/-/merge_requests/7`);
    const issue = (scope: string) => ({
      tracker: "gitlab",
      scope,
      url: `${mounted}/gitlab/team/app/-/issues/7`,
    });
    const others = [
      // The web name of `team/app`, and names that do not read as another project's.
      link("gitlab/team/app", `${mounted}/team/app/-/merge_requests/7`),
      link("team/app", `${mounted}/team/app/-/merge_requests/7`),
      link("team/sub/app", "https://gitlab.com/team/sub/app/-/merge_requests/7"),
    ];
    const saved = (name: string) => ({
      pullRequests: [...others, mergeRequest(name)],
      issues: [issue(name)],
      branchPullRequest: mergeRequest(name),
      linkedPullRequest: null,
    });
    const { payloads, keepsCursors } = yield* migrate({
      synced: saved("gitlab/team/app"),
      damaged: "/-/",
    });
    assert.deepStrictEqual(JSON.parse(payloads.synced!), saved("gitlab/gitlab/team/app"));
    assert.strictEqual(payloads.damaged, "/-/");
    assert.isFalse(keepsCursors);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("lets clients resume where no link was renamed", () =>
  Effect.gen(function* () {
    const { keepsCursors } = yield* migrate({
      other: { pullRequests: [link("team/app", `${mounted}/team/app/-/merge_requests/7`)] },
    });
    assert.isTrue(keepsCursors);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

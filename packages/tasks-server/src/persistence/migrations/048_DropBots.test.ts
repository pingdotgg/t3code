import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import { TaskAgentId } from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { runExperimentalFeatureMigrations } from "../../../../../apps/server/src/extensionApi.ts";
import { TaskRepository } from "../TaskRepository.ts";
import { TaskRepositoryLive } from "../TaskRepositoryLive.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "./index.ts";

it.effect("a bot becomes a worker in its project and other workers are untouched", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runExperimentalFeatureMigrations([
      {
        ...TASK_MIGRATION_CONTRIBUTION,
        migrations: TASK_MIGRATION_CONTRIBUTION.migrations.filter(
          (migration) => migration.version < 48,
        ),
      },
    ]);
    const at = "2026-12-01T00:00:00.000Z";
    const config = JSON.stringify({
      role: "Watcher",
      instructions: "Watch the repo.",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    });
    for (const [id, projectId] of [
      ["bot", null],
      ["global-worker", null],
      ["project-worker", "other"],
    ] as const) {
      yield* sql`INSERT INTO task_agents (
        id, project_id, name, enabled, start_statuses_json, start_tags_json, config_json,
        start_run_statuses_json, created_at, updated_at
      ) VALUES (${id}, ${projectId}, ${id}, 1, '[]', '["watch"]', ${config}, '[]', ${at}, ${at})`;
    }
    yield* sql`INSERT INTO bots (agent_id, thread_id, project_id, allowed_projects_json)
      VALUES ('bot', 'bot-chat:bot:1', 'cue', '[]')`;
    yield* runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]);

    const repository = yield* TaskRepository;
    const agent = Option.getOrThrow(
      yield* repository.getAgentById({ id: TaskAgentId.make("bot") }),
    );
    assert.strictEqual(agent.config.instructions, "Watch the repo.");
    assert.deepStrictEqual(agent.startTags, ["watch"]);
    assert.deepStrictEqual(yield* sql`SELECT id, project_id FROM task_agents ORDER BY id`, [
      { id: "bot", project_id: "cue" },
      { id: "global-worker", project_id: null },
      { id: "project-worker", project_id: "other" },
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bot%'`,
      [],
    );
  }).pipe(
    Effect.provide(
      TaskRepositoryLive.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  ),
);

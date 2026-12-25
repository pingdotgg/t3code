import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const now = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "167_DeletedThreadCleanupClaims",
  (it) => {
    it.effect("marks only the unfinished cleanup of threads whose purge is still queued", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 166 });
        const jobs = [
          ["deleted-done", "deleted", "preview.cleanup", "succeeded"],
          ["deleted-purge", "deleted", "thread-content.purge", "pending"],
          ["deleted-terminal", "deleted", "terminal.cleanup", "running"],
          ["deleted-turn", "deleted", "provider-turn.interrupt", "pending"],
          ["archived-terminal", "archived", "terminal.cleanup", "pending"],
          ["purged-purge", "purged", "thread-content.purge", "succeeded"],
          ["purged-terminal", "purged", "terminal.cleanup", "pending"],
        ] as const;
        for (const [id, threadId, type, status] of jobs) {
          yield* sql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            attempt_count, available_at, created_at, updated_at
          ) VALUES (
            ${id}, ${`command:${id}`}, ${threadId}, ${type}, '{}', ${status},
            0, ${now}, ${now}, ${now}
          )
        `;
        }

        yield* runMigrations({ toMigrationInclusive: 167 });

        const marked = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox
        WHERE deleted_thread_cleanup = 1 ORDER BY effect_id
      `;
        assert.deepEqual(
          marked.map((row) => row.effect_id),
          ["deleted-purge", "deleted-terminal"],
        );
      }),
    );
  },
);

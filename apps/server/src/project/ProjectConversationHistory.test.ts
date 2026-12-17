import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as History from "./ProjectConversationHistory.ts";

it.effect(
  "keeps shared transcripts scoped to living projects across connections and rejects stale writes after deletion",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES
 ('one','One','/one','[]','2026-01-01','2026-01-01'),
 ('two','Two','/two','[]','2026-01-01','2026-01-01')`;
      const first = yield* History.make;
      const key = { projectId: ProjectId.make("one") };
      const data = {
        roomId: "a".repeat(32),
        posts: [
          {
            name: "1",
            member: 2,
            deviceKey: "device",
            entry: { author: "A", prompt: "P", reply: "" },
          },
        ],
      };
      yield* first.save({ ...key, ...data });
      const second = yield* History.make;
      assert.deepStrictEqual(yield* second.load(key), data);
      const empty = { roomId: null, posts: [] };
      assert.deepStrictEqual(yield* second.load({ projectId: ProjectId.make("two") }), empty);
      yield* first.clear(key);
      assert.deepStrictEqual(yield* second.load(key), empty);
      yield* first.save({ ...key, ...data });
      yield* sql`UPDATE projection_projects SET deleted_at='2026-02-01' WHERE project_id='one'`;
      yield* Effect.flip(second.save({ ...key, ...data }));
      yield* Effect.flip(second.load(key));
      assert.deepStrictEqual(yield* sql`SELECT * FROM project_conversation_history`, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

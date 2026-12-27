import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { flush } from "./VaultWriter.ts";

it.effect(
  "resumes after a failed vault write and an interrupted receipt without duplicating notes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ocev-vault-" });
      const db = () => NodeSqliteClient.layer({ filename: path.join(dir, "state.sqlite") });
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES ('p','Existing','/work','[]','2026-02-01','2026-02-01')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('../t','p','Existing','codex','default','default','2026-02-01','2026-02-01','{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES ('old','../t','user',0,'1','1','{"text":"private"}')`;
        yield* sql`UPDATE workspace_profiles SET settings_json='{"obsidianEnabled":true}'`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES ('a','../t','user',0,'2','2','{"text":"hello"}'),
      ('b','../t','assistant',1,'3','3','{"text":"partial"}'),
      ('c','../t','tool',0,'4','4','{"text":"tool output"}')`;
        yield* sql`UPDATE orchestration_v2_projection_messages SET streaming=0,payload_json='{"text":"Bearer abc123"}' WHERE message_id='b'`;
        yield* flush(path.join(dir, "unavailable"));
        assert.deepEqual(
          (yield* sql<{
            attempts: number;
          }>`SELECT attempts FROM vault_outbox ORDER BY sequence`).map((r) => r.attempts),
          [1, 0],
        );
      }).pipe(Effect.provide(db()));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE vault_outbox SET next_try=0`;
        yield* flush(dir);
        yield* sql`UPDATE vault_outbox SET next_try=0 WHERE source_id='a'`;
        yield* flush(dir);
        yield* flush(dir);
        const profiles = path.join(dir, "Vault", "Profiles");
        const sessions = path.join(profiles, (yield* fs.readDirectory(profiles))[0]!, "Sessions");
        const note = path.join(sessions, (yield* fs.readDirectory(sessions))[0]!);
        const text = yield* fs.readFileString(note);
        assert.strictEqual(text.split("hello").length, 2);
        assert.include(text, "sensitive message omitted");
        assert.notMatch(text, /private|abc123|partial|tool output/);
        yield* fs.writeFileString(note, "my own edits");
        yield* sql`UPDATE vault_outbox SET next_try=0 WHERE source_id='b'`;
        yield* flush(dir);
        assert.strictEqual(yield* fs.readFileString(note), "my own edits");
        assert.strictEqual((yield* sql`SELECT 1 FROM vault_outbox WHERE next_try>0`).length, 1);
      }).pipe(Effect.provide(db()));
    }).pipe(Effect.provide(NodeServices.layer)),
);

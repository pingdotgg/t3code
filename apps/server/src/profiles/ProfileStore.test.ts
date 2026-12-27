import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { defaultProfileSettings } from "@t3tools/contracts/profiles";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProfileStore from "./ProfileStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const db = Layer.provideMerge(ProfileStore.layer, NodeSqliteClient.layer({ filename: ":memory:" }));

it.effect(
  "scopes identical Hermes session IDs by profile, limits each page and never returns hidden records",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* ProfileStore.ProfileStore;
      const sql = yield* SqlClient.SqlClient;
      const [, other] = yield* store.mutate({ action: "create", name: "Other" });
      assert.isDefined(other);
      const sessionId = "a".repeat(64);
      const request = { view: "messages", profileId: other.id, sessionId, offset: 0 } as const;
      for (const id of ["default", other.id]) {
        yield* sql`INSERT INTO hermes_archive(profile_id,kind,source_id,body)
        VALUES (${id},'session',${sessionId},'Session'), (${id},'mcp','docs',${id}), (${id},'soul','source','private')`;
        for (let n = 1; n <= 10; n++) {
          yield* sql`INSERT INTO hermes_archive(profile_id,kind,source_id,body,recorded_at)
          VALUES (${id},'user',${sessionId + "/" + n},${id + "-" + n},42)`;
        }
      }
      const first = yield* store.readArchive(request);
      assert.lengthOf(first.entries, 8);
      assert.isTrue(first.more);
      assert.isTrue(first.entries.every((e) => e.text.startsWith(other.id)));
      const last = yield* store.readArchive({ ...request, offset: 8 });
      assert.deepEqual(
        last.entries.map((e) => e.text),
        [other.id + "-9", other.id + "-10"],
      );
      assert.isFalse(last.more);
      const tools = yield* store.readArchive({ view: "tools", profileId: other.id, offset: 0 });
      assert.deepEqual(
        tools.entries.map((e) => e.text),
        [other.id],
      );
      yield* Effect.flip(store.readArchive({ ...request, sessionId: "%" }));
      yield* Effect.flip(store.readArchive({ ...request, offset: -1 }));
      yield* store.mutate({ action: "archive", id: other.id, archived: true });
      assert.deepEqual((yield* store.readArchive(request)).entries, []);
    }).pipe(Effect.provide(db)),
);

it.effect("preserves profile settings, order and archive state and rejects stale reorders", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const store = yield* ProfileStore.ProfileStore;
    const [, added] = yield* store.mutate({ action: "create", name: "IdBot" });
    assert.isDefined(added);
    const id = added.id;
    const settings = { ...defaultProfileSettings, compactAt: 32000 };
    yield* store.mutate({
      action: "update",
      id,
      name: "Bot",
      description: "Project",
      icon: "bot",
      color: "#123abc",
      settings,
    });
    const [, , copy] = yield* store.mutate({ action: "duplicate", id });
    assert.isDefined(copy);
    assert.notStrictEqual(copy.id, id);
    assert.deepEqual(copy.settings, settings);
    yield* store.mutate({ action: "archive", id, archived: true });
    const ids = [id, "default", copy.id];
    yield* store.mutate({ action: "reorder", ids });
    yield* Effect.flip(store.mutate({ action: "reorder", ids: [id, id, copy.id] }));
    const ordered = yield* store.list();
    assert.deepEqual(
      ordered.map((item) => item.id),
      ids,
    );
    assert.strictEqual(ordered[0]?.archived, true);
    yield* Effect.flip(store.mutate({ action: "delete", id: "default" }));
    const remaining = yield* store.mutate({ action: "delete", id });
    assert.deepEqual(
      remaining.map((item) => item.id),
      ["default", copy.id],
    );
  }).pipe(Effect.provide(db)),
);

it.effect(
  "assigns existing projects and conversations to Default without transferring active threads",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* runMigrations({ toMigrationInclusive: 190 });
      yield* sql`
      INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES ('p','Existing','/work','[]','2026-02-01','2026-02-01')
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('t','p','Existing','codex','default','default','2026-02-01','2026-02-01','{}')
    `;
      yield* runMigrations();
      const projects = yield* ProjectStore.make;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES ('r1','t',1,'claudeAgent','claudeAgent','completed','1','{"checkpointId":"previous"}'),
        ('r2','t',3,'codex','codex','queued','2','{"queueHeld":true,"text":"never replay this"}')`;
      const context = yield* projects.switchContext!("t", 2, "codex");
      assert.include(context, "previous");
      assert.include(context, '"held":1');
      assert.notInclude(context, "never replay this");
      assert.equal(yield* projects.switchContext!("t", 2, "claudeAgent"), "");
      assert.equal(yield* projects.switchContext!("missing", 2, "codex"), "");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id='t'`;
      const store = yield* ProfileStore.ProfileStore;
      const [original, added] = yield* store.mutate({ action: "create", name: "Personal" });
      assert.isDefined(added);
      assert.deepEqual(original?.projectIds, ["p"]);
      const id = added.id;
      yield* Effect.flip(store.mutate({ action: "bindProject", id, projectId: "p" }));
      const threads =
        yield* sql`SELECT profile_id FROM workspace_profile_threads WHERE thread_id = 't'`;
      assert.strictEqual(threads[0]?.profile_id, "default");
      yield* sql`
      INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES ('new','New','/new','[]','2026-02-02','2026-02-02')
    `;
      yield* store.mutate({ action: "bindProject", id, projectId: "new" });
      yield* Effect.flip(
        sql`UPDATE orchestration_v2_projection_threads SET project_id = 'new' WHERE thread_id = 't'`,
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM projection_projects WHERE project_id = 'new'`;
          yield* sql`
            INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
            VALUES ('new','Refreshed','/new','[]','2026-02-02','2026-02-03')
          `;
        }),
      );
      yield* sql`
        INSERT INTO scheduled_tasks (task_id,title,prompt,enabled,schedule_json,project_id,workspace_strategy_json,
          model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,updated_at,
          last_run_status,run_count)
        VALUES ('task','Scheduled','Prompt',0,'{}','new','{}','{}','default','default','user','user',
          '2026-02-03','2026-02-03','idle',0)
      `;
      yield* Effect.flip(store.mutate({ action: "bindProject", id: "default", projectId: "new" }));
      yield* Effect.flip(store.mutate({ action: "delete", id }));
      const after = yield* store.mutate({ action: "duplicate", id });
      assert.deepEqual(after[1]?.projectIds, ["new"]);
      assert.deepEqual(after[2]?.projectIds, []);
      assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
    }).pipe(Effect.provide(db)),
);

it.effect(
  "restores committed WAL data from a pre-profile snapshot and upgrades the restored copy",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-profiles-" });
      const filename = path.join(dir, "statev2.sqlite");
      const restored = path.join(dir, "restored.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* runMigrations({ toMigrationInclusive: 190 });
        yield* sql`PRAGMA wal_autocheckpoint = 0`;
        yield* sql`
        INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
        VALUES ('p','Original','/work','[]','2026-02-01','2026-02-01')
      `;
        yield* runMigrations();
        yield* sql`UPDATE projection_projects SET title = 'Changed' WHERE project_id = 'p'`;
        yield* runMigrations();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
      const backups = (yield* fs.readDirectory(dir)).filter((f) =>
        f.startsWith("statev2.sqlite.pre-profiles-"),
      );
      assert.lengthOf(backups, 1);
      const backup = backups[0];
      assert.isDefined(backup);
      yield* fs.copyFile(path.join(dir, backup), restored);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
        assert.deepEqual(yield* sql`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`, [
          { id: 190 },
        ]);
        assert.deepEqual(yield* sql`SELECT title FROM projection_projects`, [
          { title: "Original" },
        ]);
        yield* runMigrations();
        assert.deepEqual(yield* sql`SELECT project_id, profile_id FROM profile_projects`, [
          { project_id: "p", profile_id: "default" },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: restored })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

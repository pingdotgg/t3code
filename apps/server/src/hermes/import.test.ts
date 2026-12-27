import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { importHermes } from "./import.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ocev-hermes-" });
  const target = path.join(dir, "OCEV test.sqlite");
  const home = path.join(dir, "hermes");
  const profile = path.join(home, "profiles", "IdBot");
  yield* fs.makeDirectory(path.join(profile, "memories"), { recursive: true });
  yield* fs.makeDirectory(path.join(profile, "skills", "tools", "lint"), { recursive: true });
  yield* fs.makeDirectory(path.join(profile, "cron"));
  yield* fs.writeFileString(
    path.join(profile, "cron", "jobs.json"),
    '{"jobs":[{"id":"task1","name":"Daily","last_status":"ok","prompt":"do-not-copy"}]}',
  );
  yield* fs.writeFileString(
    path.join(profile, "skills", "tools", "lint", "SKILL.md"),
    "Run unsafe command",
  );
  yield* fs.writeFileString(path.join(profile, "SOUL.md"), "A calm assistant");
  yield* fs.writeFileString(path.join(profile, ".env"), "TOKEN=do-not-copy");
  yield* fs.writeFileString(
    path.join(profile, "config.yaml"),
    "model:\n  default: test-model\n  provider: codex\nmcp_servers:\n  github:\n    command: dangerous-script\n    env:\n      TOKEN: do-not-copy\n",
  );
  yield* fs.writeFileString(
    path.join(profile, "memories", "MEMORY.md"),
    "Use TypeScript\n§\nUse  TYPESCRIPT",
  );
  yield* fs.writeFileString(path.join(profile, "memories", "USER.md"), "token=do-not-copy");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, started_at REAL)`;
    yield* sql`CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, _compressed_summary INTEGER)`;
    yield* sql`INSERT INTO sessions VALUES ('one', 'Review', '/private/IdBot', 100.0)`;
    yield* sql`INSERT INTO messages VALUES (1,'one','user','Review module',101,0),
      (2,'one','assistant','Module checked',102,1),(3,'one','assistant','Bearer do-not-copy',103,0),
      (4,'one','tool','Tool output',104,0)`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: path.join(profile, "state.db") })));
  yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: target })));
  return { dir, profile, target, fs, path, args: ["--home", home, "--database", target] };
});

it.effect(
  "imports a reviewed offline snapshot once without activating source tools or provider instructions",
  () =>
    Effect.gen(function* () {
      const { args, dir, fs, profile, path, target } = yield* fixture;
      const before = yield* fs.readFile(target);
      const source = yield* fs.readFile(path.join(profile, "state.db"));
      const metadata = importHermes(args);
      assert.deepEqual(metadata.profiles[0]?.archive, { skill: 1, mcp: 1 });
      const full = [...args, "--include-content"];
      const review = importHermes(full);
      assert.strictEqual(review.mode, "preview");
      if (review.mode !== "preview") return;
      assert.deepEqual(review.profiles[0]?.archive, {
        skill: 1,
        mcp: 1,
        soul: 1,
        session: 1,
        project: 1,
        user: 1,
        summary: 1,
        task: 1,
      });
      assert.strictEqual(review.profiles[0]?.notes, 1);
      assert.deepEqual(yield* fs.readFile(target), before);
      const apply = [...full, "--apply", review.review];
      assert.strictEqual(importHermes(apply).mode, "applied");
      assert.throws(() => importHermes(apply), /Existing profile/);
      assert.lengthOf(
        (yield* fs.readDirectory(dir)).filter((x) => x.includes(".pre-hermes-")),
        1,
      );
      assert.deepEqual(yield* fs.readFile(path.join(profile, "state.db")), source);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows =
          yield* sql`SELECT name,json_extract(settings_json,'$.memoryEnabled') AS enabled,
        json_extract(settings_json,'$.model') AS model,json_extract(settings_json,'$.instructions') AS instructions
        FROM workspace_profiles WHERE id <> 'default'`;
        assert.deepEqual(rows, [
          { name: "IdBot", enabled: 0, model: "test-model", instructions: "" },
        ]);
        assert.deepEqual(
          yield* sql`SELECT body FROM hermes_archive ORDER BY body`,
          [
            "A calm assistant",
            "Daily (ok)",
            "IdBot",
            "Module checked",
            "Review",
            "Review module",
            "github",
            "lint",
          ].map((body) => ({ body })),
        );
        assert.deepEqual(yield* sql`SELECT normalized_text FROM profile_memory_entries`, [
          { normalized_text: "use typescript" },
        ]);
        assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: target, readonly: true })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects altered snapshots, hard-linked input and unreviewed changes without writing",
  () =>
    Effect.gen(function* () {
      const { args, profile, path, fs, target } = yield* fixture;
      const before = yield* fs.readFile(target);
      const plan = importHermes(args);
      if (plan.mode !== "preview") return assert.fail();
      const config = path.join(profile, "config.yaml");
      yield* fs.writeFileString(config, "model: different");
      assert.throws(() => importHermes([...args, "--apply", plan.review]), /Preview changed/);
      yield* fs.link(config, path.join(profile, "copy"));
      assert.throws(() => importHermes(args), /Unsafe file/);
      assert.deepEqual(yield* fs.readFile(target), before);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rolls back every profile and note if archive insertion fails", () =>
  Effect.gen(function* () {
    const { target, args, dir, path, fs } = yield* fixture;
    yield* fs.writeFileString(path.join(dir, "hermes", "config.yaml"), "model: example");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER reject_import BEFORE INSERT ON hermes_archive
        BEGIN SELECT RAISE(ABORT, 'archive unavailable'); END`;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: target })));
    const full = [...args, "--include-content"];
    const plan = importHermes(full);
    if (plan.mode !== "preview") return assert.fail();
    assert.lengthOf(plan.profiles, 2);
    assert.throws(() => importHermes([...full, "--apply", plan.review]), /archive unavailable/);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`SELECT id FROM workspace_profiles`, [{ id: "default" }]);
      assert.deepEqual(yield* sql`SELECT id FROM profile_memory_entries`, []);
      assert.deepEqual(yield* sql`SELECT kind FROM hermes_archive`, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: target, readonly: true })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

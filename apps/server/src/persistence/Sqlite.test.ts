import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import { finishEarlierRewrite, replaceDatabaseFile } from "./rewriteNoCopyOnWrite.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const makeRecordingSqliteClientLayer = () => {
  const opened: Array<NodeSqliteClient.SqliteClientConfig> = [];
  const layer = Layer.succeed(SqlitePersistence.SqliteClientLayer, (config) => {
    opened.push(config);
    return NodeSqliteClient.layer(config);
  });
  return { opened, layer };
};

it.effect(
  "starts each memory database at the migration head without the previous user's writes",
  () =>
    Effect.gen(function* () {
      const inFreshDatabase = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const head = yield* sql<{
          readonly id: number;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
        assert.equal(head[0]?.id, BUILD_MIGRATION_HEAD);
        const settings = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        assert.equal(settings[0]?.foreign_keys, 1);

        // A reused connection or an image captured at teardown would fail the next CREATE.
        yield* sql`CREATE TABLE private_to_this_scope (id INTEGER PRIMARY KEY)`;
        yield* sql`PRAGMA foreign_keys = OFF`;
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));

      yield* inFreshDatabase;
      yield* inFreshDatabase;
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("upgrades an existing database on a read-write worker connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-upgrade-" });
    const dbPath = path.join(tempDir, "state.sqlite");
    const recorded = makeRecordingSqliteClientLayer();

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_nodes_parent_idx',
            'orchestration_v2_projection_nodes_provider_turn_idx',
            'orchestration_v2_projection_turn_items_provider_turn_idx'
          )
        `,
        [],
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(
          Layer.provide(Layer.merge(NodeServices.layer, recorded.layer)),
        ),
      ),
    );
    expect(recorded.opened).toContainEqual(
      expect.objectContaining({
        filename: dbPath,
        readerWorker: true,
        writerWorker: true,
      }),
    );
    expect(
      recorded.opened.some(
        (config) => config.filename === dbPath && config.writerWorker === true && !config.readonly,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const recorded = makeRecordingSqliteClientLayer();
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig.pipe(Layer.provide(recorded.layer))),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      expect(recorded.opened).toContainEqual(
        expect.objectContaining({ filename: dbPath, readonly: true }),
      );
      expect(recorded.opened.some((config) => !config.readonly)).toBe(false);
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "replaces the database file without letting another connection write to the old one",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-replace-" });
      const dbPath = path.join(directory, "statev2.sqlite");
      const inode = Effect.map(fs.stat(dbPath), (info) => info.ino);
      const openIdle = Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 })),
        (database) => Effect.sync(() => database.close()),
      );

      const original = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE kept (body TEXT)`;
        yield* sql`INSERT INTO kept VALUES ('kept')`;
        yield* sql`CREATE TABLE filler AS SELECT randomblob(500000)`;
        const before = yield* inode;
        const refused = yield* Effect.flip(Effect.scoped(replaceDatabaseFile(dbPath)));
        assert.equal(refused._tag, "DatabaseRewriteError");
        assert.deepEqual(yield* inode, before);
        return before;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      // It holds no SQLite lock before its first query, so the replacement cannot see it.
      const idle = yield* openIdle;
      const serverScope = yield* Scope.make();
      yield* replaceDatabaseFile(dbPath).pipe(Scope.provide(serverScope));

      assert.notDeepEqual(yield* inode, original);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kept VALUES ('new')`;
        assert.throws(() => idle.exec("INSERT INTO kept VALUES ('lost')"), /locked/);
        // Without the lock, a checkpoint would move the new file's WAL into the old file.
        yield* Scope.close(serverScope, Exit.void);
        assert.throws(() => idle.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(), /malformed/);
        assert.deepEqual(yield* sql`SELECT body FROM kept`, [{ body: "kept" }, { body: "new" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "a start after an interrupted replacement goes on only with the old file locked",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-restart-" });
      const dbPath = path.join(directory, "statev2.sqlite");
      const oldPath = `${dbPath}.no-cow-old`;
      const open = () => new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 });
      const seed = open();
      seed.exec("CREATE TABLE kept (body TEXT); INSERT INTO kept VALUES ('kept')");
      seed.exec("CREATE TABLE filler AS SELECT randomblob(500000)");
      seed.close();

      // The state between the rename and the cut, with a reader from before the rename.
      const stale = open();
      yield* fs.copyFile(dbPath, `${dbPath}.no-cow`);
      yield* fs.link(dbPath, oldPath);
      yield* fs.rename(`${dbPath}.no-cow`, dbPath);
      stale.exec("BEGIN");
      stale.prepare("SELECT body FROM kept").all();

      const refused = yield* Effect.flip(Effect.scoped(finishEarlierRewrite(dbPath)));
      assert.equal(refused._tag, "UnfinishedRewriteError");
      assert.isTrue(yield* fs.exists(oldPath));

      stale.exec("COMMIT");
      const serverScope = yield* Scope.make();
      yield* finishEarlierRewrite(dbPath).pipe(Scope.provide(serverScope));
      const live = open();
      live.exec("PRAGMA journal_mode = WAL; INSERT INTO kept VALUES ('new')");
      assert.throws(() => stale.prepare("SELECT body FROM kept").all(), /locked/);
      yield* Scope.close(serverScope, Exit.void);
      // A read makes it open the new file's WAL, which it could then move into the old file.
      stale.prepare("SELECT body FROM kept").all();
      assert.throws(() => stale.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(), /malformed/);
      stale.close();
      live.close();
      const reopened = open();
      const rows = reopened.prepare("SELECT body FROM kept").all();
      reopened.close();
      assert.deepEqual(
        rows.map((row) => row.body),
        ["kept", "new"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

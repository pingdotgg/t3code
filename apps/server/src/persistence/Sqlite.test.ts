import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import {
  finishEarlierRewrite,
  refuseUnfinishedRewrite,
  replaceContents,
} from "./rewriteNoCopyOnWrite.ts";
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
        assert.equal(CliError.getUserMessage(opened.failure), opened.failure.message);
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
  "rewrites the database in place, and a later start finishes an interrupted rewrite",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-rewrite-" });
      const dbPath = path.join(directory, "statev2.sqlite");
      const copyPath = `${dbPath}.no-cow`;
      const open = Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 })),
        (database) => Effect.sync(() => database.close()),
      );
      const rows = Effect.scoped(
        Effect.map(open, (database) =>
          database
            .prepare("SELECT body FROM kept")
            .all()
            .map((row) => row.body),
        ),
      );
      yield* Effect.scoped(
        Effect.map(open, (database) => {
          database.exec("PRAGMA journal_mode = WAL; CREATE TABLE kept (body TEXT)");
          database.exec("INSERT INTO kept VALUES ('kept')");
          database.exec("CREATE TABLE filler AS SELECT randomblob(500000)");
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const refused = yield* Effect.scoped(
            Effect.gen(function* () {
              (yield* open).prepare("SELECT body FROM kept").all();
              return yield* Effect.flip(replaceContents(dbPath));
            }),
          );
          assert.equal(refused._tag, "DatabaseRewriteError");

          // It holds no SQLite lock before its first query, so the rewrite cannot see it.
          const earlier = yield* open;
          yield* replaceContents(dbPath);
          assert.isFalse(yield* fs.exists(copyPath));
          const server = yield* open;
          server.exec("PRAGMA journal_mode = WAL; INSERT INTO kept VALUES ('server')");
          // With a replaced file, this would move the server's WAL into the old one.
          earlier.prepare("SELECT body FROM kept").all();
          earlier.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
          earlier.exec("INSERT INTO kept VALUES ('earlier')");
        }),
      );
      assert.deepEqual(yield* rows, ["kept", "server", "earlier"]);

      yield* fs.copyFile(dbPath, copyPath);
      const complete = yield* fs.readFile(dbPath);
      for (const interruptedAt of [0, 8192, complete.length - 1]) {
        yield* fs.truncate(dbPath, interruptedAt);
        // A start that is killed while it finishes the rewrite leaves the journal of its lock.
        yield* fs.writeFile(`${dbPath}-journal`, new Uint8Array(512));
        const refused = yield* Effect.flip(refuseUnfinishedRewrite(dbPath));
        assert.equal(refused._tag, "UnfinishedRewriteError");
        yield* finishEarlierRewrite(dbPath);
        assert.isTrue(Buffer.from(yield* fs.readFile(dbPath)).equals(complete));
        assert.deepEqual(yield* rows, ["kept", "server", "earlier"]);
        yield* fs.copyFile(dbPath, copyPath);
      }

      // The emptied database was moved away. A WAL without its database can still have commits.
      yield* fs.remove(dbPath);
      assert.equal(
        (yield* Effect.flip(refuseUnfinishedRewrite(dbPath)))._tag,
        "UnfinishedRewriteError",
      );
      yield* fs.writeFile(`${dbPath}-wal`, new Uint8Array(32));
      assert.equal((yield* Effect.flip(finishEarlierRewrite(dbPath)))._tag, "MigrationError");
      assert.isFalse(yield* fs.exists(dbPath));
      yield* fs.remove(`${dbPath}-wal`);
      yield* finishEarlierRewrite(dbPath);
      assert.deepEqual(yield* rows, ["kept", "server", "earlier"]);
      yield* fs.copyFile(dbPath, copyPath);

      // Stopped after the fill, before the copy was removed.
      yield* finishEarlierRewrite(dbPath);
      assert.isFalse(yield* fs.exists(copyPath));

      // Stopped after the fill, and later inside a checkpoint that was growing the file.
      yield* fs.copyFile(dbPath, copyPath);
      const { size } = yield* fs.stat(dbPath);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const database = yield* open;
          database.exec("INSERT INTO kept VALUES ('later')");
          database.exec("CREATE TABLE growth AS SELECT randomblob(500000)");
          yield* fs.copyFile(`${dbPath}-wal`, `${dbPath}-saved`);
        }),
      );
      yield* fs.truncate(dbPath, Number(size));
      yield* fs.rename(`${dbPath}-saved`, `${dbPath}-wal`);
      yield* finishEarlierRewrite(dbPath);
      assert.deepEqual(yield* rows, ["kept", "server", "earlier", "later"]);

      // The same inside a commit outside WAL, which only the rollback journal can undo.
      yield* fs.copyFile(dbPath, copyPath);
      const journalPath = `${dbPath}-journal`;
      const committed = yield* Effect.scoped(
        Effect.gen(function* () {
          const database = yield* open;
          database.exec("PRAGMA journal_mode = DELETE; INSERT INTO kept VALUES ('rollback')");
          const before = yield* fs.stat(dbPath);
          database.exec("PRAGMA cache_size = 1; BEGIN; CREATE TABLE undone (body BLOB)");
          database.exec("INSERT INTO undone VALUES (randomblob(500000)), (randomblob(500000))");
          yield* fs.copyFile(journalPath, `${dbPath}-saved`);
          database.exec("COMMIT");
          return Number(before.size);
        }),
      );
      yield* fs.truncate(dbPath, committed);
      yield* fs.rename(`${dbPath}-saved`, journalPath);
      yield* finishEarlierRewrite(dbPath);
      assert.deepEqual(yield* rows, ["kept", "server", "earlier", "later", "rollback"]);

      // An older version started a new database in the emptied file. The copy has the user's data,
      // also once the new database is the larger one and after another start.
      yield* fs.rename(dbPath, copyPath);
      yield* Effect.scoped(
        Effect.map(open, (database) => {
          database.exec("CREATE TABLE kept (body TEXT); INSERT INTO kept VALUES ('new')");
          database.exec("CREATE TABLE filler AS SELECT randomblob(900000)");
        }),
      );
      yield* finishEarlierRewrite(dbPath);
      yield* finishEarlierRewrite(dbPath);
      yield* replaceContents(dbPath);
      assert.deepEqual(yield* rows, ["new"]);
      const [kept] = (yield* fs.readDirectory(directory)).filter((name) =>
        name.includes(".before-rewrite-"),
      );
      yield* fs.copyFile(path.join(directory, kept!), dbPath);
      assert.deepEqual(yield* rows, ["kept", "server", "earlier", "later", "rollback"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

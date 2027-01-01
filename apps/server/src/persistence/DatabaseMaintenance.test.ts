import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";

import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";

it.layer(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "DatabaseMaintenance",
  (it) => {
    it.effect("reports and deletes only the database from before 0.1.0", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-" });
        const dbPath = path.join(userdata, "statev2.sqlite");
        const legacy = path.join(userdata, "state.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY)`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);

        const openLegacy = NodeSqliteClient.layer({ filename: legacy });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE v1_data (value TEXT)`;
          yield* sql`INSERT INTO v1_data VALUES ('rollback')`;
          yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project', NULL)`;
          yield* sql`INSERT INTO projection_threads VALUES ('legacy-thread', NULL), ('deleted-thread', '2026-10-01')`;
        }).pipe(Effect.provide(openLegacy));
        assert.isAbove((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes ?? 0, 0);

        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 1,
          threads: 1,
        });
        const missing = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
        assert.equal(missing._tag, "LegacyDatabaseHasUnmigratedRecordsError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO projection_projects VALUES ('legacy-project')`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('legacy-thread')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.deepEqual((yield* maintenance.inspect(dbPath)).legacyOnlyRecords, {
          projects: 0,
          threads: 0,
        });

        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM v1_data`;
          const failure = yield* Effect.flip(maintenance.removeLegacyDatabase(dbPath));
          assert.deepEqual(yield* sql`SELECT value FROM v1_data`, [{ value: "rollback" }]);
          return failure;
        }).pipe(Effect.provide(openLegacy));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.isTrue(yield* fs.exists(legacy));

        yield* Effect.flatMap(DatabaseMaintenance.DatabaseMaintenance, (service) =>
          service.removeLegacyDatabase(dbPath),
        ).pipe(
          Effect.provide(Layer.fresh(DatabaseMaintenance.layer)),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              Effect.gen(function* () {
                if (target === legacy) {
                  yield* Effect.gen(function* () {
                    const sql = yield* SqlClient.SqlClient;
                    yield* sql`PRAGMA busy_timeout = 0`;
                    yield* sql`BEGIN EXCLUSIVE`;
                    yield* sql`COMMIT`;
                  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacy })));
                  // Create sidecars after the probe closes so only Doctor can remove them.
                  yield* fs.writeFileString(`${legacy}-wal`, "leftover WAL");
                  yield* fs.writeFileString(`${legacy}-shm`, "leftover SHM");
                }
                yield* fs.remove(target, options);
              }),
          }),
        );
        assert.isFalse(yield* fs.exists(legacy));
        assert.isFalse(yield* fs.exists(`${legacy}-wal`));
        assert.isFalse(yield* fs.exists(`${legacy}-shm`));
        assert.isTrue(yield* fs.exists(dbPath));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);
      }),
    );

    it.effect("refuses startup and offline repair without checkpointing an incompatible WAL", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-incompatible-" });
        const dbPath = path.join(directory, "statev2.sqlite");
        const paths = {
          dbPath,
          serverRuntimeStatePath: path.join(directory, "server-runtime.json"),
        };
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const target = yield* maintenance.inspect(dbPath);

        // Restore a crash snapshot with the new migration committed only in the WAL.
        const main = yield* fs.readFile(dbPath);
        const wal = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
          return yield* fs.readFile(`${dbPath}-wal`);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        yield* fs.writeFile(dbPath, main);
        yield* fs.writeFile(`${dbPath}-wal`, wal);

        yield* fs.writeFileString(path.join(directory, "reclaim-requested"), "0");
        const startup = yield* DatabaseMaintenance.withReclaimOnExit(
          paths,
          Layer.launch(Sqlite.layerFromPath(dbPath)),
        ).pipe(Effect.flip);
        assert.equal(startup._tag, "MigrationError");
        assert.isFalse(yield* fs.exists(DatabaseMaintenance.reclaimFailurePath(path, dbPath)));

        const refused = yield* maintenance.compact(dbPath, target).pipe(Effect.flip);
        assert.equal(refused._tag, "MigrationError");
        assert.include(refused.message, "FutureLayout");
        assert.deepEqual(yield* fs.readFile(dbPath), main);
        assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
      }),
    );

    it.effect("runs a repair requested from Settings once and keeps its failure for Settings", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-requested-reclaim-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        const failure = DatabaseMaintenance.reclaimFailurePath(path, dbPath);
        const paths = {
          dbPath,
          serverRuntimeStatePath: path.join(path.dirname(dbPath), "server-runtime.json"),
        };
        const clock = yield* Clock.Clock;
        const restarted = yield* Deferred.make<void>();
        const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
        const shutdown = (
          file: FileSystem.File.Info,
          requestedAt: number,
          expectedAutoVacuum = 0,
        ) =>
          DatabaseMaintenance.withReclaimOnExit(
            paths,
            Effect.gen(function* () {
              const pending = yield* DatabaseMaintenance.ReclaimOnExit;
              if (!pending) return yield* Effect.die("Missing restart handler");
              yield* Deferred.succeed(pending, {
                file,
                autoVacuum: expectedAutoVacuum,
                requestedAt,
                restart,
              });
              return yield* Effect.never;
            }),
          ).pipe(Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }));
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const autoVacuum = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`,
        ).pipe(
          Effect.map((rows) => rows[0]?.auto_vacuum),
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const requestedAt = yield* Clock.currentTimeMillis;
        const weekAgo = requestedAt - Duration.toMillis(Duration.days(7));
        const original = yield* fs.stat(dbPath);
        // The launcher can stop this process while the final disk check is in flight.
        const directory = yield* fs.realPath(path.dirname(dbPath));
        const checking = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const interrupted = yield* shutdown(original, requestedAt).pipe(
          Effect.provideService(Layer.CurrentMemoMap, yield* Layer.makeMemoMap),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) =>
              target === directory
                ? Deferred.succeed(checking, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(fs.stat(target)),
                  )
                : fs.stat(target),
          }),
          Effect.forkChild,
        );
        yield* Effect.raceFirst(Deferred.await(checking), Fiber.join(interrupted));
        yield* Effect.sync(() => interrupted.interruptUnsafe());
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.await(interrupted);
        assert.isFalse(yield* Deferred.isDone(restarted));
        assert.equal(yield* autoVacuum, 0);

        yield* shutdown(original, weekAgo);
        assert.equal(yield* autoVacuum, 0);
        assert.equal(
          yield* fs.readFileString(failure),
          "The repair request expired. Request a new repair in Settings.",
        );

        const changed = "The database changed. Check storage and try again.";
        yield* fs.rename(dbPath, `${dbPath}.old`);
        yield* fs.copyFile(`${dbPath}.old`, dbPath);
        yield* shutdown(original, requestedAt);
        assert.equal(yield* autoVacuum, 0, "a request cannot transfer to a replacement file");
        assert.equal(yield* fs.readFileString(failure), changed);

        const file = yield* fs.stat(dbPath);
        yield* shutdown(file, requestedAt);
        assert.isFalse(yield* fs.exists(failure));
        assert.equal(yield* autoVacuum, 2);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

        // Same file, but someone already enabled incremental vacuum before shutdown.
        yield* shutdown(file, requestedAt);
        assert.equal(yield* fs.readFileString(failure), changed);

        // A request made for a database that already shrinks on its own still repairs it.
        yield* shutdown(file, requestedAt, 2);
        assert.isFalse(yield* fs.exists(failure));
        assert.equal(yield* autoVacuum, 2);
      }),
    );

    it.effect("compacts an existing database offline only once its server has stopped", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        // Opening the database migrates it.
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          // Offline repair does not migrate, so it must work on a database from before 159.
          yield* sql`DROP INDEX orchestration_v2_projection_threads_live_run_fork_idx`;
          yield* sql`DROP INDEX orchestration_v2_projection_threads_project_settled_idx`;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 159`;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
          yield* sql`CREATE TABLE discarded_data (value BLOB)`;
          yield* sql`INSERT INTO discarded_data VALUES (zeroblob(4194304))`;
          yield* sql`DROP TABLE discarded_data`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            )
            VALUES (
              'message-1', 'thread-1', NULL, NULL, 'user', 0,
              '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{"text":"needle"}'
            )
          `;
          // An index that drifted from its rows, as a renumbering VACUUM would leave it.
          yield* sql`
            INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
            VALUES ('delete-all')
          `;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          yield* sql`INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
          ) VALUES ('imported', '2026-10-17', '2026-10-17', '2026-10-17', 0)`;
          yield* sql`WITH RECURSIVE history(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 51
          ) INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
          ) SELECT 'legacy-' || n, 'thread', 'imported', '2026-10-17', 0, 'accepted', 'legacy' FROM history`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const sizeBefore = (yield* fs.stat(dbPath)).size;
        const target = yield* maintenance.inspect(dbPath);
        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM retained_data`;
          return yield* maintenance.compact(dbPath, target).pipe(Effect.flip);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.equal((yield* fs.stat(dbPath)).size, sizeBefore);

        const clock = yield* Clock.Clock;
        const pauses: number[] = [];
        let activeNanos = 0n;
        const steps: string[] = [];
        const result = yield* maintenance
          .compact(dbPath, target, (step) => Effect.sync(() => steps.push(step)))
          .pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              // Exceed the background budget whenever the compactor checks elapsed time.
              monotonicTimeNanos: Effect.sync(() => (activeNanos += 30_000_000n)),
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }),
          );
        assert.deepEqual(pauses, [], "offline doctor must not throttle compaction");
        assert.deepEqual(steps, ["prune-events", "vacuum", "rebuild-search", "checkpoint"]);
        assert.equal(result.deletedReceiptCount, 51);
        assert.isBelow(result.afterBytes, result.beforeBytes - 3 * 1024 * 1024);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
          assert.deepEqual(yield* sql`PRAGMA freelist_count`, [{ freelist_count: 0 }]);
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
          assert.deepEqual(
            yield* sql`
              SELECT messages.message_id AS "messageId"
              FROM orchestration_v2_message_search AS search
              INNER JOIN orchestration_v2_projection_messages AS messages
                ON messages.rowid = search.rowid
              WHERE orchestration_v2_message_search MATCH '"needle"'
            `,
            [{ messageId: "message-1" }],
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      }),
    );

    it.effect("compacts a database from a build before turn blob files", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-upstream-" });
        const dbPath = path.join(baseDir, "statev2.sqlite");
        const deletedMessages = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly message_id: string }>`
            SELECT message_id FROM orchestration_v2_projection_messages
          `;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          // A partial migration runs only upstream's migrations, which have no turn blobs.
          yield* runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, payload_json
            ) VALUES (
              'deleted', 'project', 'Deleted before blobs', 'codex', 'full-access', 'default',
              '2026-09-01', '2026-09-02', '2026-09-02', '{}'
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            ) VALUES (
              'message-deleted', 'deleted', NULL, NULL, 'user', 0,
              '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{"text":"gone"}'
            )
          `;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.lengthOf(yield* deletedMessages, 1);

        const target = yield* maintenance.inspect(dbPath);
        yield* maintenance.compact(dbPath, target);
        assert.deepEqual(yield* deletedMessages, []);
      }),
    );

    it.effect(
      "history cleanup works around an event missing from an index until it is repaired",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-damaged-index-" });
          const dbPath = path.join(directory, "statev2.sqlite");
          const open = NodeSqliteClient.layer({ filename: dbPath });
          yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
            WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 180)
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) SELECT 'event-' || n, 'thread', iif(n <= 120, 'thread-1', 'deleted-thread'), n,
              'turn-item.updated', '1960-01-01T00:00:00.000Z', 'server',
              CASE WHEN n IN (60, 150) THEN json_object('promptSequence', n - 1) ELSE '{}' END,
              '{}', 2 FROM history
          `;
            yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, payload_json
            ) VALUES (
              'deleted-thread', 'project-1', 'Old title', 'codex', 'full-access', 'default',
              '1960-01-01T00:00:00.000Z', '1960-01-01T00:00:00.000Z', '1960-01-01T00:00:00.000Z', '{}'
            )
          `;
            yield* sql`
            INSERT OR REPLACE INTO orchestration_v2_projection_metadata (
              projection_name, schema_version, last_sequence, updated_at
            ) VALUES
              ('thread-projections', 1, 120, '1960-01-01T00:00:00.000Z'),
              ('event-log-prune-mark', 1, 120, '1960-01-01T00:00:00.000Z')
          `;
          }).pipe(Effect.provide(open));

          // Rebuild one index without events 60 and 150, then restore its definition.
          yield* Effect.sync(() => {
            using raw = new NodeSqlite.DatabaseSync(dbPath, { defensive: false });
            const name = "idx_orch_events_stream_version";
            const definition = String(
              raw.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name)?.sql,
            );
            raw.exec(
              `DROP INDEX ${name}; ${definition} WHERE event_id NOT IN ('event-60', 'event-150')`,
            );
            raw.exec("PRAGMA writable_schema = ON");
            raw.prepare("UPDATE sqlite_master SET sql = ? WHERE name = ?").run(definition, name);
            raw.exec("PRAGMA writable_schema = RESET");
          });
          const readState = Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return {
              events: (yield* sql<{ readonly event_id: string }>`
              SELECT event_id FROM orchestration_events NOT INDEXED ORDER BY sequence
            `).map((row) => row.event_id),
              problems: (yield* sql<{
                readonly integrity_check: string;
              }>`PRAGMA integrity_check`).map((row) => row.integrity_check),
            };
          }).pipe(Effect.provide(open));
          const damaged = (yield* readState).problems;
          assert.lengthOf(damaged, 3);

          const pruned = yield* Effect.flatMap(
            ProjectionMaintenance.ProjectionMaintenanceV2,
            (projections) => projections.pruneEventStore(),
          ).pipe(Effect.provide(ProjectionMaintenance.layer.pipe(Layer.provide(open))));
          assert.equal(pruned.deletedEventCount, 117);
          assert.equal(pruned.purgedRowCount, 57);
          const afterCleanup = yield* readState;
          // A kept event also keeps the one it borrows its prompt from.
          assert.deepEqual(afterCleanup.events, [
            "event-59",
            "event-60",
            "event-120",
            "event-149",
            "event-150",
            "event-180",
          ]);
          // The refused deletes left both events in every other index.
          assert.lengthOf(afterCleanup.problems, 3);

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
            UPDATE orchestration_v2_projection_metadata SET updated_at = '1960-01-01T00:00:00.000Z'
            WHERE projection_name = 'event-log-prune-mark'
          `;
          }).pipe(Effect.provide(open));
          const repaired = yield* maintenance.compact(dbPath, yield* maintenance.inspect(dbPath));
          assert.equal(repaired.deletedEventCount, 2);
          assert.deepEqual(yield* readState, {
            events: ["event-120", "event-180"],
            problems: ["ok"],
          });
        }),
    );

    it.effect("checks free space where a symlinked database really lives", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-space-home-" });
        const data = yield* fs.makeTempDirectoryScoped({ prefix: "t3-space-data-" });
        yield* fs.writeFileString(path.join(data, "statev2.sqlite"), "");
        const linked = path.join(home, "statev2.sqlite");
        yield* fs.symlink(path.join(data, "statev2.sqlite"), linked);

        const shortfall = yield* DatabaseMaintenance.checkReclaimSpace(linked, 2 ** 52).pipe(
          Effect.flip,
        );
        assert.strictEqual(shortfall._tag, "DatabaseInsufficientSpaceError");
        assert.include(shortfall.message, yield* fs.realPath(data));
      }),
    );
  },
);

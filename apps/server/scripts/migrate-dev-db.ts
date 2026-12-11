#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag } from "effect/cli";

import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as TurnBlobStore from "../src/orchestration-v2/TurnBlobStore.ts";
import { rebuildMessageSearch } from "../src/orchestration-v2/messageSearchIndex.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

export class MigrateDevDbNotInWorktreeError extends Schema.TaggedError<MigrateDevDbNotInWorktreeError>()(
  "MigrateDevDbNotInWorktreeError",
  {},
) {
  override get message(): string {
    return "Not inside a linked git worktree. Pass --base-dir to target an isolated .t3 directory.";
  }
}

export class MigrateDevDbSharedHomeError extends Schema.TaggedError<MigrateDevDbSharedHomeError>()(
  "MigrateDevDbSharedHomeError",
  {},
) {
  override get message(): string {
    return "Refusing to rebuild the shared ~/.t3 database. Use an isolated --base-dir.";
  }
}

export class MigrateDevDbSourceMissingError extends Schema.TaggedError<MigrateDevDbSourceMissingError>()(
  "MigrateDevDbSourceMissingError",
  {
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Source database does not exist at '${this.sourcePath}'.`;
  }
}

export class MigrateDevDbSourceIsDestinationError extends Schema.TaggedError<MigrateDevDbSourceIsDestinationError>()(
  "MigrateDevDbSourceIsDestinationError",
  {
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Source database '${this.sourcePath}' resolves to a path this command rewrites. Pick a different --source or --base-dir.`;
  }
}

export class MigrateDevDbLegacySourceError extends Schema.TaggedError<MigrateDevDbLegacySourceError>()(
  "MigrateDevDbLegacySourceError",
  {
    sourcePath: Schema.String,
    legacyThreads: Schema.Number,
  },
) {
  override get message(): string {
    return `Source database '${this.sourcePath}' holds ${this.legacyThreads} legacy threads the server has not imported into V2 yet, which this command cannot carry over. Start a server once on a T3 home holding a copy of it so it imports them, then pass the userdata/statev2.sqlite that server leaves behind as --source.`;
  }
}

export class MigrateDevDbServerRunningError extends Schema.TaggedError<MigrateDevDbServerRunningError>()(
  "MigrateDevDbServerRunningError",
  {
    databasePath: Schema.String,
    pid: Schema.Number,
  },
) {
  override get message(): string {
    return `Dev database at '${this.databasePath}' is open by a running server (pid ${this.pid} per server-runtime.json). Stop that server first; if that pid is not actually a T3 server (stale descriptor, reused pid), delete the server-runtime.json next to the database and retry.`;
  }
}

export class MigrateDevDbDestinationBusyError extends Schema.TaggedError<MigrateDevDbDestinationBusyError>()(
  "MigrateDevDbDestinationBusyError",
  {
    databasePath: Schema.String,
    reason: Schema.Literals(["write-locked", "wal-held", "seed-running"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "seed-running") {
      return `Dev database at '${this.databasePath}' is busy: another seed is running. Try again after it finishes.`;
    }
    const detail =
      this.reason === "write-locked"
        ? "the database is write-locked"
        : "another connection is holding its WAL";
    return `Dev database at '${this.databasePath}' looks in use (${detail}). Stop the dev server first; if none is running, delete the -wal/-shm files next to it.`;
  }
}

export class MigrateDevDbPhaseError extends Schema.TaggedError<MigrateDevDbPhaseError>()(
  "MigrateDevDbPhaseError",
  {
    phase: Schema.Literals(["lock", "snapshot", "prune", "compact", "migrate", "blobs"]),
    databasePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `migrate-dev-db failed during ${this.phase} on '${this.databasePath}'.`;
  }
}

export interface RunMigrateDevDbInput {
  readonly baseDir?: string | undefined;
  readonly source?: string | undefined;
  readonly projects: number;
  readonly threadsPerProject: number;
}

export interface RunMigrateDevDbOptions {
  /** Test override for the directory writes must never target. */
  readonly sharedHome?: string | undefined;
}

interface KeptProject {
  readonly title: string;
  readonly threads: number;
}

const removeDatabaseFiles = Effect.fn("removeDatabaseFiles")(function* (databasePath: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const suffix of ["", "-wal", "-shm"]) {
    yield* fs.remove(`${databasePath}${suffix}`).pipe(Effect.orElseSucceed(() => undefined));
  }
});

const ServerRuntimeState = Schema.fromJsonString(Schema.Struct({ pid: Schema.Number }));
const decodeServerRuntimeState = Schema.decodeEffect(ServerRuntimeState);

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// The runtime PID catches idle servers; leftover -shm files can come from read-only connections.
const ensureNotInUse = Effect.fn("ensureDevDbNotInUse")(function* (databasePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const runtimeStatePath = path.join(path.dirname(databasePath), "server-runtime.json");
  const runtimeState = yield* fs
    .readFileString(runtimeStatePath)
    .pipe(Effect.flatMap(decodeServerRuntimeState), Effect.option);
  if (Option.isSome(runtimeState) && isProcessAlive(runtimeState.value.pid)) {
    return yield* new MigrateDevDbServerRunningError({
      databasePath,
      pid: runtimeState.value.pid,
    });
  }

  if (!(yield* fs.exists(databasePath))) {
    return;
  }
  const checkpoint = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 0").unprepared;
    yield* sql.unsafe("BEGIN IMMEDIATE").unprepared;
    yield* sql.unsafe("ROLLBACK").unprepared;
    return yield* sql.unsafe<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)").unprepared;
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: databasePath })),
    Effect.mapError(
      (cause) =>
        new MigrateDevDbDestinationBusyError({
          databasePath,
          reason: "write-locked",
          cause,
        }),
    ),
  );
  if (checkpoint[0] !== undefined && Number(checkpoint[0].busy) !== 0) {
    return yield* new MigrateDevDbDestinationBusyError({
      databasePath,
      reason: "wal-held",
    });
  }
});

// Every kind startup recovery resumes, so a copied family never starts work by itself. The record
// fails typecheck when a kind is added and not listed here.
const RECOVERY_KIND_SET = {
  "queued-runs": true,
  runtime: true,
  "restart-continuations": true,
  "subagent-results": true,
  "delegated-completions": true,
  "unread-steers": true,
} satisfies Record<ProjectionStore.ProjectionRecoveryKind, true>;
const RECOVERY_KINDS = Object.keys(
  RECOVERY_KIND_SET,
) as ReadonlyArray<ProjectionStore.ProjectionRecoveryKind>;

const CLEARED_TABLES: ReadonlyArray<string> = [
  "scheduled_tasks",
  "orchestration_v2_effect_outbox",
  "orchestration_v2_thread_launch_workflows",
  "orchestration_command_receipts",
  "provider_session_runtime",
  "auth_sessions",
  "auth_pairing_links",
  "peer_environment_links",
];

const PROVIDER_SESSIONS_TABLE = "orchestration_v2_projection_provider_sessions";
const FTS5_SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"];

// Settled threads stay: they are most of real history, and the UI shows them. A fork stays listed
// when its source is archived, so a family is visible while any listed member is (matching
// isListedThreadLineage: subagents, side chats and workflow steps are never listed).
const memberIsVisible = (sql: SqlClient.SqlClient) => sql`
  member.deleted_at IS NULL
  AND json_extract(member.payload_json, '$.deletedAt') IS NULL
  AND json_extract(member.payload_json, '$.archivedAt') IS NULL
  AND json_extract(member.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
  AND json_extract(member.payload_json, '$.lineage.sideChat') IS NOT 1
  AND json_extract(member.payload_json, '$.lineage.workflowStep') IS NOT 1`;

class StaleTurnBlobSnapshot extends Schema.TaggedError<StaleTurnBlobSnapshot>()(
  "StaleTurnBlobSnapshot",
  {},
) {}

const MAX_BLOB_SNAPSHOT_ATTEMPTS = 5;

const clearBlobStaging = (fs: FileSystem.FileSystem, blobStaging: string) =>
  fs.remove(blobStaging, { recursive: true }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.void,
    ),
    Effect.mapError(
      (cause) => new MigrateDevDbPhaseError({ phase: "blobs", databasePath: blobStaging, cause }),
    ),
  );

// One read transaction keeps the copy, and its legacy-thread guard, consistent with concurrent
// server writes. The server imports V1 threads at boot, and the copy keeps only threads with V2
// rows, so unimported ones would vanish silently (see LegacyV1ThreadImporter.pendingThreadCount).
const copySourceSlice = Effect.fn("copyDevDbSourceSlice")(function* (
  sourcePath: string,
  blobStaging: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceBlobs = path.join(path.dirname(sourcePath), "turn-blobs");
  yield* sql`ATTACH DATABASE ${`${NodeURL.pathToFileURL(sourcePath).href}?mode=ro`} AS src`;

  // A separate read-only handle observes external commits via PRAGMA data_version while the copy
  // transaction still holds its pinned WAL snapshot on src.
  yield* Effect.acquireUseRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true, timeout: 5_000 })),
    (probeDb) => {
      const readProbeVersion = Effect.sync(() => {
        const row = probeDb.prepare("PRAGMA data_version").get() as
          | { readonly data_version?: number }
          | undefined;
        return Number(row?.data_version ?? 0);
      });

      // A live server unlinks a body after the grace window once no row names it. We never write
      // into the live source directory; if a file disappears while the source database changed or
      // before a retry, we roll back before copying tables, clear staging, and retry fresh.
      const copyOnce = (probeBefore: number) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const schema = yield* sql<{ type: string; name: string; sql: string }>`
              SELECT type, name, sql FROM src.sqlite_master
              WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'`;
            const threadColumns = yield* sql<{ name: string; notnull: number }>`
              SELECT m.name, c."notnull" FROM src.sqlite_master m, pragma_table_info(m.name, 'src') c
              WHERE m.type = 'table' AND c.name = 'thread_id'`;
            const threadIdNullable = new Map(
              threadColumns.map((row) => [row.name, row.notnull === 0]),
            );
            // FTS5 makes its own shadow tables and contentless rows cannot be copied:
            // create the virtual table, skip its shadow tables and rows, and rebuild the
            // index once the messages and triggers are in.
            const virtualTables = schema
              .filter((entry) => entry.type === "table" && /^CREATE VIRTUAL TABLE/i.test(entry.sql))
              .map((entry) => entry.name);
            const isShadowTable = (name: string) =>
              virtualTables.some((virtual) =>
                FTS5_SHADOW_SUFFIXES.some((suffix) => name === `${virtual}${suffix}`),
              );
            const tables = schema.filter(
              (entry) => entry.type === "table" && !isShadowTable(entry.name),
            );
            const filtered = tables.some(
              (table) => table.name === "orchestration_v2_projection_threads",
            );
            // A row that points into a cleared table cannot be copied, so whatever references one is
            // cleared with it, however far down the chain a newer migration added it.
            const references = yield* sql<{ name: string; parent: string }>`
              SELECT m.name, f."table" AS parent FROM src.sqlite_master m, pragma_foreign_key_list(m.name, 'src') f
              WHERE m.type = 'table'`;
            const cleared = new Set(CLEARED_TABLES);
            for (let grew = true; grew;) {
              grew = false;
              for (const { name, parent } of references) {
                if (cleared.has(parent) && !cleared.has(name)) {
                  cleared.add(name);
                  grew = true;
                }
              }
            }

            if (tables.some((table) => table.name === "projection_threads")) {
              // The V2 tables, application_event_version, and the partial index arrive in
              // the same migration. Without the hint SQLite scans each thread's stream.
              const [pending] = filtered
                ? yield* sql<{ count: number }>`
                    SELECT COUNT(*) AS count FROM src.projection_threads AS thread
                    WHERE NOT EXISTS (
                      SELECT 1
                      FROM src.orchestration_events AS event INDEXED BY orchestration_events_v2_created_threads_idx
                      WHERE event.application_event_version = 2
                        AND event.aggregate_kind = 'thread'
                        AND event.stream_id = thread.thread_id
                        AND event.event_type = 'thread.created'
                    )`
                : yield* sql<{
                    count: number;
                  }>`SELECT COUNT(*) AS count FROM src.projection_threads`;
              const legacyThreads = Number(pending?.count ?? 0);
              if (legacyThreads > 0) {
                return yield* new MigrateDevDbLegacySourceError({ sourcePath, legacyThreads });
              }
            }

            for (const table of tables) yield* sql.unsafe(table.sql).unprepared;
            if (filtered) {
              yield* sql`CREATE TEMP TABLE copied_threads (thread_id TEXT PRIMARY KEY)`;
              yield* sql`INSERT OR IGNORE INTO copied_threads
                SELECT family.thread_id FROM src.orchestration_v2_projection_threads family
                JOIN src.orchestration_v2_projection_threads root ON root.thread_id =
                  COALESCE(json_extract(family.payload_json, '$.lineage.rootThreadId'), family.thread_id)
                WHERE root.thread_id IN (
                  SELECT COALESCE(json_extract(member.payload_json, '$.lineage.rootThreadId'), member.thread_id)
                  FROM src.orchestration_v2_projection_threads member
                  WHERE ${memberIsVisible(sql)})`;
            }
            if (tables.some((table) => table.name === "orchestration_v2_turn_item_blobs")) {
              const blobs = filtered
                ? yield* sql<{ readonly blob_key: string }>`
                    SELECT DISTINCT blob_key FROM src.orchestration_v2_turn_item_blobs
                    WHERE thread_id IN (SELECT thread_id FROM copied_threads)`
                : yield* sql<{ readonly blob_key: string }>`
                    SELECT DISTINCT blob_key FROM src.orchestration_v2_turn_item_blobs`;
              const missing = yield* TurnBlobStore.linkTurnBlobs(
                sourceBlobs,
                blobStaging,
                blobs.map((row) => row.blob_key),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new MigrateDevDbPhaseError({
                      phase: "blobs",
                      databasePath: blobStaging,
                      cause,
                    }),
                ),
              );
              if (missing.length > 0) {
                // If any commit landed on src since probeBefore, a live server may have replaced
                // and unlinked one of these files. If none landed and no file reappeared on disk,
                // every missing file was already absent before this snapshot opened.
                const probeAfter = yield* readProbeVersion;
                if (probeAfter !== probeBefore) {
                  return yield* new StaleTurnBlobSnapshot({});
                }
                for (const blobKey of missing) {
                  const sourceFile = path.join(sourceBlobs, blobKey.slice(0, 2), `${blobKey}.blob`);
                  if (yield* fs.exists(sourceFile)) {
                    return yield* new StaleTurnBlobSnapshot({});
                  }
                }
              }
            }
            for (const { name } of tables) {
              if (cleared.has(name) || virtualTables.includes(name)) continue;
              const nullable = threadIdNullable.get(name);
              const filter = !filtered
                ? ""
                : name === "orchestration_events"
                  ? // Two ranges let SQLite seek the (aggregate_kind, stream_id) index instead of scanning.
                    `WHERE (aggregate_kind = 'thread' AND stream_id IN (SELECT thread_id FROM copied_threads))
                      OR aggregate_kind < 'thread' OR aggregate_kind > 'thread'`
                  : nullable === undefined || name === PROVIDER_SESSIONS_TABLE
                    ? ""
                    : `WHERE thread_id IN (SELECT thread_id FROM copied_threads)${nullable ? " OR thread_id IS NULL" : ""}`;
              yield* sql.unsafe(`INSERT INTO main."${name}" SELECT * FROM src."${name}" ${filter}`)
                .unprepared;
            }
            yield* sql`DELETE FROM main.sqlite_sequence`;
            yield* sql`INSERT INTO main.sqlite_sequence SELECT name, seq FROM src.sqlite_sequence`;
            for (const entry of schema) {
              if (entry.type !== "table") yield* sql.unsafe(entry.sql).unprepared;
            }
            yield* rebuildMessageSearch(sql);
          }),
        );

      return Effect.gen(function* () {
        for (let attempt = 1; ; attempt++) {
          // Clear staging on every attempt so a retry never reuses an old hard link to a file
          // the source has since replaced or repaired by rename.
          yield* clearBlobStaging(fs, blobStaging);
          const probeBefore = yield* readProbeVersion;
          const stale = yield* copyOnce(probeBefore).pipe(
            Effect.as(false),
            Effect.catchTags({ StaleTurnBlobSnapshot: () => Effect.succeed(true) }),
          );
          if (!stale) return;
          if (attempt >= MAX_BLOB_SNAPSHOT_ATTEMPTS) {
            return yield* new MigrateDevDbPhaseError({
              phase: "blobs",
              databasePath: sourceBlobs,
              cause: new Error(
                `Turn blobs changed concurrently across ${MAX_BLOB_SNAPSHOT_ATTEMPTS} snapshot attempts.`,
              ),
            });
          }
        }
      });
    },
    (probeDb) => Effect.sync(() => probeDb.close()).pipe(Effect.ignore),
  ).pipe(Effect.ensuring(sql`DETACH DATABASE src`.pipe(Effect.ignore)));
});

/**
 * Threads a server started on this database would resume by itself: every startup recovery kind,
 * plus latest-run failures and recovery choices, which usage-limit recovery can resume.
 */
export const resumableThreadIds = Effect.fn("resumableDevDbThreadIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const recovery = yield* Effect.forEach(RECOVERY_KINDS, (kind) =>
    projections.getRecoveryThreadIds(kind),
  );
  const failedOrRecovering = yield* sql<{ thread_id: string }>`
    SELECT r.thread_id FROM orchestration_v2_projection_runs r
    WHERE r.status = 'failed' AND r.ordinal = (
      SELECT MAX(latest.ordinal) FROM orchestration_v2_projection_runs latest
      WHERE latest.thread_id = r.thread_id)
    UNION
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.limitRecovery') IS NOT NULL`;
  return [
    ...new Set<string>([...recovery.flat(), ...failedOrRecovering.map((row) => row.thread_id)]),
  ];
});

export class MigrateDevDbResumableWorkError extends Schema.TaggedError<MigrateDevDbResumableWorkError>()(
  "MigrateDevDbResumableWorkError",
  { databasePath: Schema.String, threads: Schema.Number },
) {
  override get message() {
    return `${this.databasePath} still holds ${this.threads} threads a server would resume.`;
  }
}

/**
 * Drops, in place, every thread family a server started on `databasePath` would resume, and fails
 * if any remain. A database seeded by an older checkout can miss a recovery kind added since.
 */
export const dropResumableFamilies = Effect.fn("dropResumableDevDbFamilies")(function* (
  databasePath: string,
  options: RunMigrateDevDbOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  // A symlink, `..` or another letter case can name the live database; compare where they lead.
  const resolve = (file: string) =>
    fs.realPath(file).pipe(
      Effect.catch(() =>
        fs
          .realPath(path.dirname(file))
          .pipe(Effect.map((dir) => path.join(dir, path.basename(file)))),
      ),
      Effect.orElseSucceed(() => path.resolve(file)),
    );
  const comparable = (resolved: string) =>
    platform === "linux" ? resolved : resolved.toLowerCase();
  // A hard link has its own path, so the file itself is compared too.
  const identity = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => Option.map(info.ino, (ino) => `${info.dev}:${ino}`)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  const sharedHome = path.resolve(options.sharedHome ?? path.join(NodeOS.homedir(), ".t3"));
  const liveDatabase = path.join(sharedHome, "userdata", "statev2.sqlite");
  const [target, live] = yield* Effect.all([resolve(databasePath), resolve(liveDatabase)]);
  const targetIdentity = yield* identity(target);
  const liveIdentities = yield* Effect.forEach(
    [liveDatabase, `${liveDatabase}-wal`, `${liveDatabase}-shm`],
    identity,
  );
  if (
    comparable(target) === comparable(live) ||
    (Option.isSome(targetIdentity) &&
      liveIdentities.some(
        (candidate) => Option.isSome(candidate) && candidate.value === targetIdentity.value,
      ))
  ) {
    return yield* new MigrateDevDbSharedHomeError();
  }
  // Beside the real file, where a running server keeps its runtime state.
  yield* ensureNotInUse(target);
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const resumable = yield* resumableThreadIds();
    if (resumable.length > 0) {
      yield* sql`CREATE TEMP TABLE resumable_families (thread_id TEXT PRIMARY KEY)`;
      yield* sql`INSERT OR IGNORE INTO resumable_families
        SELECT family.thread_id FROM orchestration_v2_projection_threads family
        WHERE COALESCE(json_extract(family.payload_json, '$.lineage.rootThreadId'), family.thread_id) IN (
          SELECT COALESCE(json_extract(payload_json, '$.lineage.rootThreadId'), thread_id)
          FROM orchestration_v2_projection_threads WHERE thread_id IN ${sql.in(resumable)})`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const { name } of yield* sql<{ name: string }>`
            SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c
            WHERE m.type = 'table' AND c.name = 'thread_id'
              AND m.name <> ${PROVIDER_SESSIONS_TABLE}`) {
            yield* sql`DELETE FROM ${sql(name)}
              WHERE thread_id IN (SELECT thread_id FROM resumable_families)`;
          }
          // A session a kept thread still binds stays, as pruning keeps it.
          yield* sql`DELETE FROM ${sql(PROVIDER_SESSIONS_TABLE)}
            WHERE thread_id IN (SELECT thread_id FROM resumable_families)
              AND provider_session_id NOT IN (
                SELECT provider_session_id FROM orchestration_v2_projection_provider_session_bindings
                WHERE thread_id NOT IN (SELECT thread_id FROM resumable_families)
              )`;
          yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
            WHERE source_thread_id IN (SELECT thread_id FROM resumable_families)
               OR target_thread_id IN (SELECT thread_id FROM resumable_families)`;
          yield* sql`DELETE FROM orchestration_events WHERE aggregate_kind = 'thread'
            AND stream_id IN (SELECT thread_id FROM resumable_families)`;
        }),
      );
    }
    const left = yield* resumableThreadIds();
    if (left.length > 0) {
      return yield* new MigrateDevDbResumableWorkError({ databasePath, threads: left.length });
    }
    return resumable.length;
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: target }))),
    ),
  );
});

const pruneSnapshot = Effect.fn("pruneDevDbSnapshot")(function* (input: RunMigrateDevDbInput) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TEMP TABLE live_threads (thread_id TEXT PRIMARY KEY)`;
  for (const threadId of yield* resumableThreadIds()) {
    yield* sql`INSERT INTO live_threads (thread_id) VALUES (${threadId})`;
  }

  // Clone or drop whole thread families to preserve fork and subagent lineage reads.
  yield* sql`CREATE TEMP TABLE thread_families AS
    SELECT thread_id, updated_at,
      COALESCE(json_extract(payload_json, '$.lineage.rootThreadId'), thread_id) AS root_id
    FROM orchestration_v2_projection_threads`;

  yield* sql`CREATE TEMP TABLE stopped_families AS
    SELECT f.root_id, root.project_id, MAX(f.updated_at) AS updated_at, COUNT(*) AS size
    FROM thread_families f
    JOIN orchestration_v2_projection_threads root ON root.thread_id = f.root_id
    WHERE f.root_id IN (
      SELECT visible.root_id FROM thread_families visible
      JOIN orchestration_v2_projection_threads member ON member.thread_id = visible.thread_id
      WHERE ${memberIsVisible(sql)})
    GROUP BY f.root_id, root.project_id
    HAVING SUM(f.thread_id IN (SELECT thread_id FROM live_threads)) = 0`;

  yield* sql`CREATE TEMP TABLE kept_projects AS
    SELECT p.project_id
    FROM projection_projects p
    LEFT JOIN (
      SELECT project_id, MAX(updated_at) AS last_stopped_at
      FROM stopped_families
      GROUP BY project_id
    ) q ON q.project_id = p.project_id
    WHERE p.deleted_at IS NULL
    ORDER BY (q.last_stopped_at IS NULL) ASC,
      COALESCE(q.last_stopped_at, p.updated_at) DESC
    LIMIT ${input.projects}`;

  yield* sql`CREATE TEMP TABLE kept_threads AS
    SELECT f.thread_id FROM thread_families f
    WHERE f.root_id IN (
      SELECT root_id FROM (
        SELECT
          sf.root_id,
          ROW_NUMBER() OVER (
            PARTITION BY sf.project_id
            ORDER BY sf.updated_at DESC
          ) AS recency_rank
        FROM stopped_families sf
        JOIN kept_projects kp ON kp.project_id = sf.project_id
        -- One orchestrator family can hold hundreds of subagents and most of
        -- the database, so a family larger than the limit is skipped.
        WHERE sf.size <= ${input.threadsPerProject}
      )
      WHERE recency_rank <= ${input.threadsPerProject}
    )`;

  const threadTables = yield* sql<{ name: string }>`
    SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c
    WHERE m.type = 'table' AND c.name = 'thread_id'
      AND m.name <> ${PROVIDER_SESSIONS_TABLE}`;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM projection_projects
        WHERE project_id NOT IN (SELECT project_id FROM kept_projects)`;
      yield* sql`DELETE FROM ${sql(PROVIDER_SESSIONS_TABLE)}
        WHERE COALESCE(thread_id, '') NOT IN (SELECT thread_id FROM kept_threads)
          AND provider_session_id NOT IN (
            SELECT provider_session_id FROM orchestration_v2_projection_provider_session_bindings
            WHERE thread_id IN (SELECT thread_id FROM kept_threads)
          )`;
      for (const { name } of threadTables) {
        yield* sql.unsafe(
          `DELETE FROM "${name}" WHERE thread_id NOT IN (SELECT thread_id FROM kept_threads)`,
        ).unprepared;
      }
      yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
        WHERE source_thread_id NOT IN (SELECT thread_id FROM kept_threads)
           OR target_thread_id NOT IN (SELECT thread_id FROM kept_threads)`;
      yield* sql`DELETE FROM orchestration_events
        WHERE (aggregate_kind = 'thread'
            AND stream_id NOT IN (SELECT thread_id FROM kept_threads))
           OR (aggregate_kind = 'project'
            AND stream_id NOT IN (SELECT project_id FROM kept_projects))`;
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.pullRequests', json((
          SELECT json_group_array(json_remove(link.value, '$.watch') ORDER BY link.key)
          FROM json_each(payload_json, '$.pullRequests') AS link)))
        WHERE EXISTS (
          SELECT 1 FROM json_each(payload_json, '$.pullRequests') AS link
          WHERE json_extract(link.value, '$.watch') IS NOT NULL)`;
      // Copied threads keep their real worktree paths, where a settle script would run.
      yield* sql`UPDATE projection_projects
        SET scripts_json = (
          SELECT json_group_array(json_remove(script.value, '$.runOnSettle') ORDER BY script.key)
          FROM json_each(scripts_json) AS script)
        WHERE EXISTS (
          SELECT 1 FROM json_each(scripts_json) AS script
          WHERE json_extract(script.value, '$.runOnSettle') IS NOT NULL)`;
      for (const table of CLEARED_TABLES) {
        yield* sql`DELETE FROM ${sql(table)}`;
      }
    }),
  );

  const keptProjects = yield* sql<{ title: string; threads: number }>`
    SELECT
      p.title,
      (SELECT COUNT(*) FROM orchestration_v2_projection_threads t
        WHERE t.project_id = p.project_id) AS threads
    FROM projection_projects p
    ORDER BY p.updated_at DESC`;
  const [events] = yield* sql<{ count: number }>`
    SELECT COUNT(*) AS count FROM orchestration_events`;

  return {
    projects: keptProjects as ReadonlyArray<KeptProject>,
    eventCount: events?.count ?? 0,
  };
});

// Peer links preview builds recorded 68-70 before main took those slots for other migrations.
// A snapshot with exactly that history drops the preview's schema so main's 68+ can run.
const PEER_LINKS_PREVIEW_HISTORY = [
  "68:PeerLinks",
  "69:PeerLinkFence",
  "70:WaitingLinkRequestIndex",
];

const forgetPeerLinksPreviewHistory = Effect.fn("forgetPeerLinksPreviewHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'`;
  if (tables.length === 0) return;
  const tail = yield* sql<{ migration_id: number; name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 68
    ORDER BY migration_id`;
  const history = tail.map((row) => `${row.migration_id}:${row.name}`);
  if (history.join() !== PEER_LINKS_PREVIEW_HISTORY.join()) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_waiting_link_idx`;
      yield* sql`DROP TABLE IF EXISTS peer_environment_links`;
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 68`;
    }),
  );
});

const SQLITE_BUSY = 5;

export const runMigrateDevDb = Effect.fn("runMigrateDevDb")(function* (
  input: RunMigrateDevDbInput,
  options: RunMigrateDevDbOptions = {},
) {
  // Negative SQLite LIMITs mean unlimited; validate direct callers as well as CLI flags.
  if (input.projects < 1 || input.threadsPerProject < 0) {
    return yield* Effect.die("projects must be >= 1 and threadsPerProject >= 0");
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const sharedHome = path.resolve(options.sharedHome ?? path.join(NodeOS.homedir(), ".t3"));
  const sourcePath = path.resolve(
    input.source ?? path.join(sharedHome, "userdata", "statev2.sqlite"),
  );

  const baseDir =
    input.baseDir !== undefined
      ? path.resolve(input.baseDir)
      : yield* resolveWorktreeT3Home(process.cwd());
  if (baseDir === undefined) {
    return yield* new MigrateDevDbNotInWorktreeError();
  }
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.sqlite");
  const snapshotPath = `${databasePath}.migrate-dev-db-tmp`;
  const blobStaging = path.join(stateDir, "turn-blobs.migrate-dev-db-tmp");
  const lockPath = path.join(stateDir, "migrate-dev-db-lock.sqlite");

  if (!(yield* fs.exists(sourcePath))) {
    return yield* new MigrateDevDbSourceMissingError({ sourcePath });
  }
  const [canonicalBaseDir, canonicalSharedHome] = yield* Effect.all([
    fs.realPath(baseDir).pipe(Effect.orElseSucceed(() => baseDir)),
    fs.realPath(sharedHome).pipe(Effect.orElseSucceed(() => sharedHome)),
  ]);
  if (canonicalBaseDir === canonicalSharedHome) {
    return yield* new MigrateDevDbSharedHomeError();
  }
  // The seed deletes or writes each of these paths; reject sources resolving to any of them.
  const canonicalSourcePath = yield* fs
    .realPath(sourcePath)
    .pipe(Effect.orElseSucceed(() => sourcePath));
  for (const destination of [databasePath, snapshotPath, lockPath]) {
    const canonicalDestination = yield* fs
      .realPath(destination)
      .pipe(Effect.orElseSucceed(() => destination));
    if (canonicalSourcePath === canonicalDestination) {
      return yield* new MigrateDevDbSourceIsDestinationError({ sourcePath });
    }
  }

  yield* fs.makeDirectory(stateDir, { recursive: true });
  // Held until the seed exits so a second seed cannot delete this one's snapshot or destination.
  const seedLock = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new NodeSqlite.DatabaseSync(lockPath, { timeout: 0 }),
      catch: (cause) => new MigrateDevDbPhaseError({ phase: "lock", databasePath, cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  );
  yield* Effect.try({
    try: () => seedLock.exec("BEGIN IMMEDIATE"),
    catch: (cause) =>
      cause instanceof Error && "errcode" in cause && cause.errcode === SQLITE_BUSY
        ? new MigrateDevDbDestinationBusyError({ databasePath, reason: "seed-running", cause })
        : new MigrateDevDbPhaseError({ phase: "lock", databasePath, cause }),
  });

  const wrapPhase =
    (phase: MigrateDevDbPhaseError["phase"], phaseDatabasePath: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new MigrateDevDbPhaseError({ phase, databasePath: phaseDatabasePath, cause }),
        ),
      );

  yield* removeDatabaseFiles(snapshotPath);
  yield* clearBlobStaging(fs, blobStaging);
  yield* Effect.addFinalizer(() => fs.remove(blobStaging, { recursive: true }).pipe(Effect.ignore));
  const { executedMigrations, pruned } = yield* Effect.gen(function* () {
    yield* Console.log(`Copying visible threads from ${sourcePath} (read-only)...`);
    yield* copySourceSlice(sourcePath, blobStaging).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: snapshotPath })),
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(
            new MigrateDevDbPhaseError({ phase: "snapshot", databasePath: sourcePath, cause }),
          ),
      }),
    );
    // Checkpoints the destination, so it runs after the copy's legacy guard.
    yield* ensureNotInUse(databasePath);

    // Migrate first so prune queries can use columns missing from older sources.
    yield* Console.log("Running migrations on the snapshot...");
    const executed = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
      yield* forgetPeerLinksPreviewHistory();
      return yield* runMigrations();
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: snapshotPath })),
      wrapPhase("migrate", snapshotPath),
    );

    yield* Console.log(
      `Pruning to ${input.projects} projects, ${input.threadsPerProject} stopped threads each...`,
    );
    const result = yield* pruneSnapshot(input).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: snapshotPath })),
        ),
      ),
      wrapPhase("prune", snapshotPath),
    );

    yield* Console.log(`Compacting into ${databasePath}...`);
    // A server may have started during pruning; re-check before replacing its database.
    yield* ensureNotInUse(databasePath);
    yield* removeDatabaseFiles(databasePath);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${databasePath}`;
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: snapshotPath })),
      wrapPhase("compact", databasePath),
    );
    return { executedMigrations: executed, pruned: result };
  }).pipe(Effect.ensuring(removeDatabaseFiles(snapshotPath)));
  yield* fs.chmod(databasePath, 0o600);

  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // VACUUM INTO loses WAL mode; restore the server boot setting.
    yield* sql.unsafe("PRAGMA journal_mode = WAL").unprepared;
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: databasePath })),
    wrapPhase("compact", databasePath),
  );

  // Large turn item bodies live in blob files beside each database, not in the rows copied.
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ blob_key: string }>`
      SELECT DISTINCT blob_key FROM orchestration_v2_turn_item_blobs`;
    const copied = yield* TurnBlobStore.copyTurnBlobs(
      blobStaging,
      path.join(stateDir, "turn-blobs"),
      rows.map((row) => row.blob_key),
    );
    yield* Console.log(`Copied ${copied} of ${rows.length} turn blob files.`);
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: databasePath })),
    wrapPhase("blobs", databasePath),
  );

  const size = (yield* fs.stat(databasePath)).size;
  return {
    databasePath,
    sizeBytes: Number(size),
    projects: pruned.projects,
    eventCount: pruned.eventCount,
    executedMigrations: executedMigrations.map(([id, name]) => `${id}_${name}`),
  };
}, Effect.scoped);

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(0)} KB`;

export const migrateDevDbCommand = Command.make(
  "migrate-dev-db",
  {
    projects: Flag.Int("projects").pipe(
      Flag.withDefault(5),
      Flag.withDescription("How many recently updated projects to keep."),
    ),
    threadsPerProject: Flag.Int("threads-per-project").pipe(
      Flag.withDefault(10),
      Flag.withDescription(
        "How many recent stopped threads, with their forks and subagents, to keep per project. A family with more threads than this is skipped.",
      ),
    ),
    baseDir: Flag.String("base-dir").pipe(
      Flag.optional,
      Flag.withDescription("Isolated .t3 directory. Defaults to the current worktree's .t3."),
    ),
    source: Flag.String("source").pipe(
      Flag.optional,
      Flag.withDescription("Source database. Defaults to ~/.t3/userdata/statev2.sqlite."),
    ),
    dropResumable: Flag.String("drop-resumable").pipe(
      Flag.optional,
      Flag.withDescription(
        "Only drop, in place, the thread families a server started on this database would resume, and fail if any remain. Copies only; never the live database.",
      ),
    ),
  },
  ({ projects, threadsPerProject, baseDir, source, dropResumable }) =>
    Effect.gen(function* () {
      if (Option.isSome(dropResumable)) {
        const dropped = yield* dropResumableFamilies(dropResumable.value);
        yield* Console.log(`Dropped ${dropped} resumable threads.`);
        return;
      }
      const result = yield* runMigrateDevDb({
        projects,
        threadsPerProject,
        baseDir: Option.getOrUndefined(baseDir),
        source: Option.getOrUndefined(source),
      });
      yield* Console.log("");
      yield* Console.log(
        `Dev database ready: ${result.databasePath} (${formatSize(result.sizeBytes)})`,
      );
      for (const project of result.projects) {
        yield* Console.log(`  ${project.title}: ${project.threads} threads`);
      }
      yield* Console.log(`  ${result.eventCount} orchestration events kept`);
      yield* Console.log(
        result.executedMigrations.length === 0
          ? "  Migrations: already current (no new migrations in this checkout)"
          : `  Migrations applied: ${result.executedMigrations.join(", ")}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Rebuild the worktree dev database from a pruned snapshot of the real ~/.t3 data, then run migrations.",
  ),
);

if (import.meta.main) {
  Command.run(migrateDevDbCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}

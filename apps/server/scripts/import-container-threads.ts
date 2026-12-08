#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeURL from "node:url";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Migrator from "effect/sql/Migrator";
import { Command, Flag } from "effect/cli";

import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { migrationManifest, runMigrations } from "../src/persistence/Migrations.ts";
import { managedWorktreesDirectories } from "../src/worktreesDirectory.ts";
import {
  type ContainerPathMapRule,
  ensureOutsideSharedHome,
  isUnder,
  loadContainerPathMap,
  mapStoredPath,
  resolveThroughSymlinks,
  rewriteContainerPath,
} from "./containerMigrationPaths.ts";
import {
  EVENTS_TABLE,
  IMPORTED_THREADS,
  type MigrationRow,
  PATH_FIELD_KEYS,
  PATH_FIELDS,
  type PathField,
  RUNS_TABLE,
  SCOPES_TABLE,
  SESSIONS_TABLE,
  THREADS_TABLE,
  attachmentThreadLookup,
  errorMessage,
  eventScope,
  fillImportSessions,
  hasNonEmptyWal,
  insertTempIds,
  latestOf,
  limitRecoveryThreadIds,
  loadImportThreads,
  nonEmptyWalMessage,
  pathFieldWhere,
  quote,
  readMigrationHistory,
  runProcess,
  tableExists,
  threadKeyedTables,
} from "./containerMigrationShared.ts";
import { compareText } from "./containerVolumeListing.ts";
import { formatMergedDatabase, writeMergedDatabase } from "./import-container-threads-apply.ts";
import {
  MigrateDevDbLegacySourceError,
  RECOVERY_KINDS,
  resumableThreadIds,
} from "./migrate-dev-db.ts";

export class ImportContainerThreadsInputError extends Schema.TaggedError<ImportContainerThreadsInputError>()(
  "ImportContainerThreadsInputError",
  {
    role: Schema.Literals(["snapshot", "mac", "plan-out", "out"]),
    path: Schema.String,
    reason: Schema.Literals(["missing", "output-exists", "wal-present"]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing":
        return `The ${this.role} input '${this.path}' does not exist.`;
      case "output-exists":
        return `Refusing ${this.role} '${this.path}': the file already exists and is never overwritten.`;
      case "wal-present":
        return nonEmptyWalMessage(this.path);
    }
  }
}

export class ImportContainerThreadsSchemaMismatchError extends Schema.TaggedError<ImportContainerThreadsSchemaMismatchError>()(
  "ImportContainerThreadsSchemaMismatchError",
  {
    role: Schema.Literals(["mac", "source"]),
    databasePath: Schema.String,
    recordedLatest: Schema.Number,
    buildLatest: Schema.Number,
    firstDifference: Schema.String,
  },
) {
  override get message(): string {
    const detail = `'${this.databasePath}' is at migration ${this.recordedLatest}, this checkout at ${this.buildLatest}; first difference: ${this.firstDifference}.`;
    if (this.role === "source") {
      return `The volume's database does not line up with the Mac's migrations (the volume's T3 is newer than the Mac's, or its history differs); update the Mac's T3 first. ${detail}`;
    }
    return this.recordedLatest < this.buildLatest
      ? `The Mac database is older than this checkout, and the merged file must open in the Mac's own T3. Update the Mac's T3 to a build at migration ${this.buildLatest}, start it once, and take a new Mac snapshot, or run from a checkout at the Mac's level. ${detail}`
      : `This checkout does not know the Mac database's migrations; run from a checkout at least as new as the Mac's T3 build. ${detail}`;
  }
}

export class ImportContainerThreadsUsageError extends Schema.TaggedError<ImportContainerThreadsUsageError>()(
  "ImportContainerThreadsUsageError",
  { reason: Schema.Literals(["apply-needs-out", "out-needs-apply"]) },
) {
  override get message(): string {
    return this.reason === "apply-needs-out"
      ? "--apply needs --out <file>: the merged database is written there, never over --mac."
      : "--out only applies together with --apply.";
  }
}

export class ImportContainerThreadsPlanBlockedError extends Schema.TaggedError<ImportContainerThreadsPlanBlockedError>()(
  "ImportContainerThreadsPlanBlockedError",
  { errors: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The import plan has ${this.errors.length} blocking problems:\n${this.errors.map((error) => `  - ${error}`).join("\n")}`;
  }
}

const DELEGATED_THREAD_PREFIX = "thread:delegated-task:";
const CONTAINER_PATH_PREFIXES = ["/home/vscode", "/home/node", "/workspaces", "/mnt/t3-state"];

const Problem = Schema.Struct({
  severity: Schema.Literals(["error", "warning", "info"]),
  code: Schema.String,
  message: Schema.String,
});
type Problem = typeof Problem.Type;

const PathEntry = Schema.Struct({
  table: Schema.String,
  key: Schema.String,
  field: Schema.String,
  value: Schema.String,
  rewritten: Schema.optional(Schema.String),
  rule: Schema.optional(Schema.String),
});

const UnmatchedPathEntry = Schema.Struct({
  table: Schema.String,
  key: Schema.String,
  field: Schema.String,
  value: Schema.String,
  severity: Schema.Literals(["error", "warning"]),
});

const WorktreeRegistration = Schema.Literals([
  "registered",
  "registered-prunable",
  "registered-under-container-path",
  "not-registered",
  "unknown",
]);

const FileFingerprint = Schema.Struct({
  path: Schema.String,
  sizeBytes: Schema.Number,
  mtimeMs: Schema.Number,
});

export const ContainerImportPlan = Schema.Struct({
  version: Schema.Literal(1),
  createdAt: Schema.String,
  label: Schema.String,
  inputs: Schema.Struct({
    snapshotDir: Schema.String,
    snapshotDatabase: Schema.Struct({
      path: Schema.String,
      sizeBytes: Schema.Number,
      mtimeMs: Schema.Number,
      walSizeBytes: Schema.Number,
    }),
    mac: FileFingerprint,
    pathMapFile: Schema.String,
    macSettings: Schema.NullOr(Schema.String),
    macAttachments: Schema.NullOr(Schema.String),
    sourceAttachments: Schema.String,
    volumeMount: Schema.String,
  }),
  pathMapRules: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  schema: Schema.Struct({
    buildLatest: Schema.Number,
    sourceRecordedLatest: Schema.Number,
    macRecordedLatest: Schema.Number,
    sourceMigratedForward: Schema.Boolean,
    sourceMigrationsApplied: Schema.Array(Schema.String),
  }),
  threads: Schema.Struct({
    importThreadIds: Schema.Array(Schema.String),
    families: Schema.Array(
      Schema.Struct({
        rootThreadId: Schema.String,
        sourceProjectId: Schema.String,
        threadIds: Schema.Array(Schema.String),
        archived: Schema.Boolean,
        subagents: Schema.Number,
        delegated: Schema.Number,
      }),
    ),
    skipped: Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        rootThreadId: Schema.String,
        reason: Schema.Literals(["root-deleted", "root-missing", "project-deleted"]),
      }),
    ),
  }),
  projects: Schema.Array(
    Schema.Struct({
      sourceProjectId: Schema.String,
      sourceWorkspaceRoot: Schema.String,
      macWorkspaceRoot: Schema.NullOr(Schema.String),
      action: Schema.Literals(["map-existing", "import", "merge-into-imported"]),
      macProjectId: Schema.String,
      softDeletedMacProjectIds: Schema.Array(Schema.String),
      macRootExists: Schema.Boolean,
      threadCount: Schema.Number,
    }),
  ),
  rewrites: Schema.Array(PathEntry),
  unmatched: Schema.Array(UnmatchedPathEntry),
  collisions: Schema.Array(
    Schema.Struct({
      table: Schema.String,
      kind: Schema.Literals(["thread-id", "shared-provider-session", "task-folder", "other"]),
      count: Schema.Number,
      sampleKeys: Schema.Array(Schema.String),
    }),
  ),
  providerInstances: Schema.Array(
    Schema.Struct({
      providerInstanceId: Schema.String,
      threads: Schema.Number,
      status: Schema.Literals(["configured", "default-instance", "missing", "unverified"]),
    }),
  ),
  providerCounts: Schema.Array(
    Schema.Struct({
      defaultProvider: Schema.String,
      providerInstanceId: Schema.NullOr(Schema.String),
      threads: Schema.Number,
    }),
  ),
  resumable: Schema.Struct({
    neutralizeOnApply: Schema.Array(
      Schema.Struct({ threadId: Schema.String, kind: Schema.String }),
    ),
    other: Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        reason: Schema.Literals(["failed-latest-run", "limit-recovery"]),
      }),
    ),
  }),
  worktrees: Schema.Array(
    Schema.Struct({
      sourcePath: Schema.String,
      macPath: Schema.String,
      rule: Schema.String,
      repo: Schema.NullOr(Schema.String),
      threads: Schema.Number,
      exists: Schema.Boolean,
      managed: Schema.NullOr(Schema.Boolean),
      registration: WorktreeRegistration,
    }),
  ),
  worktreeRecords: Schema.Array(
    Schema.Struct({
      repo: Schema.String,
      id: Schema.String,
      path: Schema.String,
      macPath: Schema.NullOr(Schema.String),
      locked: Schema.Boolean,
    }),
  ),
  volumeWorktrees: Schema.Array(
    Schema.Struct({
      stagedPath: Schema.String,
      sourcePath: Schema.String,
      macPath: Schema.NullOr(Schema.String),
      macExists: Schema.Boolean,
      threads: Schema.Number,
    }),
  ),
  attachments: Schema.Struct({
    checked: Schema.Boolean,
    files: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        threadId: Schema.String,
        sizeBytes: Schema.Number,
        macCollision: Schema.Boolean,
      }),
    ),
  }),
  problems: Schema.Array(Problem),
  ok: Schema.Boolean,
});
export type ContainerImportPlan = typeof ContainerImportPlan.Type;

const encodeContainerImportPlan = Schema.encodeEffect(fromJsonStringPretty(ContainerImportPlan));

const MacSettingsFile = Schema.fromJsonString(
  Schema.Struct({
    providerInstances: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    worktreesDirectory: Schema.optional(Schema.String),
    previousWorktreesDirectories: Schema.optional(Schema.Array(Schema.String)),
  }),
);
const decodeMacSettings = Schema.decodeEffect(MacSettingsFile);

export interface PreparedContainerSource {
  readonly databasePath: string;
  readonly sourceRecordedLatest: number;
  readonly macRecordedLatest: number;
  readonly buildLatest: number;
  readonly migratedForward: boolean;
  readonly migrationsApplied: ReadonlyArray<string>;
}

export interface PlanContainerImportInput {
  readonly snapshotDir: string;
  readonly macDatabase: string;
  readonly rules: ReadonlyArray<ContainerPathMapRule>;
  readonly pathMapFile: string;
  readonly macSettings?: string | undefined;
  readonly macAttachments?: string | undefined;
  readonly volumeMount: string;
}

// immutable=1 stops SQLite from touching the Mac input at all: a read-only open still creates a
// -shm beside a WAL database, and the planner must leave no file behind in the input folders.
export const immutableDatabaseUri = (file: string): string =>
  `${NodeURL.pathToFileURL(file).href}?mode=ro&immutable=1`;

const describeMigration = (row: MigrationRow | undefined): string =>
  row === undefined ? "(none)" : `${row.migration_id}_${row.name}`;

const firstHistoryDifference = (
  source: ReadonlyArray<MigrationRow>,
  mac: ReadonlyArray<MigrationRow>,
): string | undefined => {
  const length = Math.max(source.length, mac.length);
  for (let index = 0; index < length; index += 1) {
    const left = source[index];
    const right = mac[index];
    if (left?.migration_id !== right?.migration_id || left?.name !== right?.name) {
      return `volume ${describeMigration(left)} vs Mac ${describeMigration(right)}`;
    }
  }
  return undefined;
};

export const prepareContainerSource = Effect.fn("prepareContainerSource")(function* (input: {
  readonly snapshotDatabase: string;
  readonly macDatabase: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (yield* hasNonEmptyWal(input.macDatabase)) {
    return yield* new ImportContainerThreadsInputError({
      role: "mac",
      path: input.macDatabase,
      reason: "wal-present",
    });
  }

  // The staged file is only ever copied: opening it, even read-only, could leave a -shm behind and
  // migrating it would rewrite the volume's snapshot. The copy is ours, so it can be migrated.
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-threads-" });
  const databasePath = path.join(tempDir, "statev2.sqlite");
  yield* fs.copyFile(input.snapshotDatabase, databasePath);
  if (yield* fs.exists(`${input.snapshotDatabase}-wal`)) {
    yield* fs.copyFile(`${input.snapshotDatabase}-wal`, `${databasePath}-wal`);
  }

  const buildLatest = Math.max(...migrationManifest.map(([id]) => id));
  const manifestNames = new Map<number, string>(migrationManifest.map(([id, name]) => [id, name]));
  const mismatch = (
    role: "mac" | "source",
    recordedLatest: number,
    firstDifference: string,
    file: string,
  ) =>
    new ImportContainerThreadsSchemaMismatchError({
      role,
      databasePath: file,
      recordedLatest,
      buildLatest,
      firstDifference,
    });

  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ATTACH DATABASE ${immutableDatabaseUri(input.macDatabase)} AS mac`;
    const macHistory = yield* readMigrationHistory("mac");
    yield* sql`DETACH DATABASE mac`;

    const macLatest = latestOf(macHistory);
    const unknownToBuild = macHistory.find(
      (row) => manifestNames.get(row.migration_id) !== row.name,
    );
    if (unknownToBuild !== undefined) {
      return yield* mismatch(
        "mac",
        macLatest,
        `Mac ${describeMigration(unknownToBuild)} is not in this checkout's manifest`,
        input.macDatabase,
      );
    }

    const sourceHistory = yield* readMigrationHistory("main");
    const sourceLatest = latestOf(sourceHistory);
    if (sourceLatest > macLatest) {
      return yield* mismatch(
        "source",
        sourceLatest,
        `the volume is at migration ${sourceLatest}, the Mac at ${macLatest}`,
        input.snapshotDatabase,
      );
    }

    const migrationsApplied =
      sourceLatest < macLatest
        ? (yield* runMigrations({ toMigrationInclusive: macLatest }).pipe(
            Effect.catchTags({
              MigrationError: (error: Migrator.MigrationError) =>
                Effect.fail(
                  mismatch("source", sourceLatest, error.message, input.snapshotDatabase),
                ),
            }),
          )).map(([id, name]) => `${id}_${name}`)
        : [];

    const finalHistory = yield* readMigrationHistory("main");
    const difference = firstHistoryDifference(finalHistory, macHistory);
    if (difference !== undefined) {
      return yield* mismatch("source", latestOf(finalHistory), difference, input.snapshotDatabase);
    }
    return {
      databasePath,
      sourceRecordedLatest: sourceLatest,
      macRecordedLatest: macLatest,
      buildLatest,
      migratedForward: sourceLatest < macLatest,
      migrationsApplied,
    } satisfies PreparedContainerSource;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
});

export type SkippedFamilyReason = "root-deleted" | "root-missing" | "project-deleted";

/**
 * The one place that decides which thread families move: a family is imported when its root
 * exists, is not deleted, and sits in a live project. Archived roots are imported. Needs the
 * source attached as `src`.
 */
export const selectImportFamilies = Effect.fn("selectImportFamilies")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    thread_id: string;
    root_id: string;
    root_row: string | null;
    root_deleted: number | null;
    project_active: number | null;
  }>`
    SELECT family.thread_id AS thread_id,
      COALESCE(json_extract(family.payload_json, '$.lineage.rootThreadId'), family.thread_id) AS root_id,
      root.thread_id AS root_row,
      (root.deleted_at IS NOT NULL OR json_extract(root.payload_json, '$.deletedAt') IS NOT NULL) AS root_deleted,
      (project.project_id IS NOT NULL AND project.deleted_at IS NULL) AS project_active
    FROM src.orchestration_v2_projection_threads family
    LEFT JOIN src.orchestration_v2_projection_threads root
      ON root.thread_id = COALESCE(json_extract(family.payload_json, '$.lineage.rootThreadId'), family.thread_id)
    LEFT JOIN src.projection_projects project ON project.project_id = root.project_id
    ORDER BY family.thread_id`;
  const importThreadIds: Array<string> = [];
  const skipped: Array<{
    readonly threadId: string;
    readonly rootThreadId: string;
    readonly reason: SkippedFamilyReason;
  }> = [];
  for (const row of rows) {
    const reason: SkippedFamilyReason | undefined =
      row.root_row === null
        ? "root-missing"
        : Number(row.root_deleted) !== 0
          ? "root-deleted"
          : Number(row.project_active) === 0
            ? "project-deleted"
            : undefined;
    if (reason === undefined) importThreadIds.push(row.thread_id);
    else skipped.push({ threadId: row.thread_id, rootThreadId: row.root_id, reason });
  }
  return { importThreadIds, skipped };
});

/** V1 threads the server has not imported into V2 yet; the planner cannot carry those over. */
export const countLegacySourceThreads = Effect.fn("countLegacySourceThreads")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists("src", "projection_threads"))) return 0;
  // Without the hint SQLite scans each thread's whole event stream.
  const [pending] = (yield* tableExists("src", THREADS_TABLE))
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
    : yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM src.projection_threads`;
  return Number(pending?.count ?? 0);
});

interface WorktreeListEntry {
  readonly path: string;
  readonly prunable: boolean;
  readonly locked: boolean;
}

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  runProcess("git", ["-c", "core.quotePath=false", ...args], { cwd }).pipe(
    Effect.catch((cause) =>
      Effect.succeed({ stdout: "", stderr: errorMessage(cause), exitCode: -1 }),
    ),
  );

// Only ever `worktree list`: pruning or repairing is the user's call, after the switchover runbook.
const listWorktrees = Effect.fn("importContainerThreads.listWorktrees")(function* (root: string) {
  let result = yield* runGit(root, ["worktree", "list", "--porcelain", "-z"]);
  let output = result.stdout;
  if (result.exitCode !== 0) {
    result = yield* runGit(root, ["worktree", "list", "--porcelain"]);
    output = result.stdout.replaceAll("\n", "\0");
  }
  if (result.exitCode !== 0) return { ok: false as const, stderr: result.stderr };
  const hasFlag = (fields: ReadonlyArray<string>, flag: string) =>
    fields.some((field) => field === flag || field.startsWith(`${flag} `));
  const entries: Array<WorktreeListEntry> = [];
  for (const record of output.split("\0\0")) {
    const fields = record.split("\0").filter((field) => field !== "");
    const header = fields.find((field) => field.startsWith("worktree "));
    if (header === undefined) continue;
    entries.push({
      path: header.slice("worktree ".length),
      prunable: hasFlag(fields, "prunable"),
      locked: hasFlag(fields, "locked"),
    });
  }
  return { ok: true as const, entries };
});

export const unlockedPrunableRecordMessage = (record: {
  readonly id: string;
  readonly repo: string;
}) =>
  `unlocked prunable worktree record ${record.id} in ${record.repo}; lock it per the switchover runbook before migrating`;

export const findContainerWorktreeRecords = Effect.fn("findContainerWorktreeRecords")(function* (
  roots: ReadonlyArray<string>,
  rules: ReadonlyArray<ContainerPathMapRule>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const reversedRules = rules.map((rule) => ({ from: rule.to, to: rule.from }));
  const isContainerMade = (candidate: string) =>
    rewriteContainerPath(rules, candidate) !== undefined ||
    CONTAINER_PATH_PREFIXES.some((prefix) => isUnder(candidate, prefix));
  const records: Array<{
    repo: string;
    id: string;
    path: string;
    macPath: string | null;
    locked: boolean;
  }> = [];
  const listFailures: Array<{ root: string; stderr: string }> = [];
  const listings = new Map<string, ReadonlyArray<WorktreeListEntry>>();
  for (const root of roots) {
    const listing = yield* listWorktrees(root);
    if (!listing.ok) {
      listFailures.push({ root, stderr: listing.stderr });
      continue;
    }

    // The porcelain output has no record id, so the id comes from each record's gitdir file.
    // A container-made relative gitdir was written against the repo's container location, but git
    // on the Mac resolves it against the Mac repo, so its container path is worked out here.
    const containerRoot = rewriteContainerPath(reversedRules, root)?.rewritten;
    const recordByPath = new Map<string, { id: string; containerPath: string | undefined }>();
    const recordsDir = path.join(root, ".git", "worktrees");
    for (const id of yield* fs.readDirectory(recordsDir).pipe(Effect.orElseSucceed(() => []))) {
      const gitdir = (yield* fs
        .readFileString(path.join(recordsDir, id, "gitdir"))
        .pipe(Effect.orElseSucceed(() => ""))).trim();
      if (gitdir === "") continue;
      if (path.isAbsolute(gitdir)) {
        recordByPath.set(path.dirname(gitdir), { id, containerPath: undefined });
        continue;
      }
      const macResolved = path.dirname(path.resolve(recordsDir, id, gitdir));
      // A path that stays inside the repo means the same place on both sides.
      const escapesRepo = !isUnder(macResolved, root);
      const containerPath =
        escapesRepo && containerRoot !== undefined
          ? path.dirname(path.resolve(containerRoot, ".git", "worktrees", id, gitdir))
          : undefined;
      const record = { id, containerPath };
      recordByPath.set(macResolved, record);
      recordByPath.set(yield* resolveThroughSymlinks(macResolved), record);
    }
    const resolvedEntries = listing.entries.map((entry) => {
      const record = recordByPath.get(entry.path);
      // A live or Mac-made record keeps git's own path, so registration checks still match it.
      const containerPath = record?.containerPath;
      return {
        id: record?.id,
        entry:
          containerPath !== undefined && entry.prunable && isContainerMade(containerPath)
            ? { ...entry, path: containerPath }
            : entry,
      };
    });
    listings.set(
      root,
      resolvedEntries.map(({ entry }) => entry),
    );

    for (const { id, entry } of resolvedEntries.slice(1)) {
      if (!entry.prunable || !isContainerMade(entry.path)) continue;
      records.push({
        repo: root,
        id: id ?? path.basename(entry.path),
        path: entry.path,
        macPath: rewriteContainerPath(rules, entry.path)?.rewritten ?? null,
        locked: entry.locked,
      });
    }
  }
  return { records, listings, listFailures };
});

const listDirectories = Effect.fn("importContainerThreads.listDirectories")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  const directories: Array<string> = [];
  for (const name of [...names].sort()) {
    const info = yield* fs.stat(path.join(directory, name)).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "Directory") directories.push(name);
  }
  return directories;
});

const fingerprint = Effect.fn("importContainerThreads.fingerprint")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file);
  return {
    path: file,
    sizeBytes: Number(info.size),
    mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
  };
});

const incrementCount = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

interface PathRow {
  readonly row_key: string;
  readonly path_value: unknown;
}

const pathFieldLabel = (field: PathField): string => {
  const base =
    field.kind === "json"
      ? field.path
      : field.kind === "column"
        ? field.column
        : `${field.array === "$" ? field.column : field.array}[*].${field.field}`;
  return field.events === undefined ? base : `${field.events.label}:${base}`;
};

const plannerScope = (table: string): string => {
  switch (table) {
    case EVENTS_TABLE:
      return eventScope("t");
    case SESSIONS_TABLE:
      return "t.provider_session_id IN (SELECT provider_session_id FROM import_sessions)";
    case "task_folders":
    case "projection_projects":
      return "t.project_id IN (SELECT project_id FROM import_projects)";
    default:
      return `t.thread_id IN ${IMPORTED_THREADS}`;
  }
};

const readPathRows = Effect.fn("importContainerThreads.readPathRows")(function* (field: PathField) {
  const sql = yield* SqlClient.SqlClient;
  const key = `t.${quote(PATH_FIELD_KEYS[field.table] as string)}`;
  const from = `src.${quote(field.table)} t`;
  const where = pathFieldWhere(field, plannerScope(field.table));
  switch (field.kind) {
    case "json":
      return yield* sql.unsafe<PathRow>(
        `SELECT ${key} AS row_key, json_extract(t.payload_json, ?) AS path_value
         FROM ${from} WHERE ${where}`,
        [field.path],
      );
    case "column":
      return yield* sql.unsafe<PathRow>(
        `SELECT ${key} AS row_key, t.${quote(field.column)} AS path_value FROM ${from} WHERE ${where}`,
      );
    case "array":
      return yield* sql.unsafe<PathRow>(
        `SELECT ${key} AS row_key, json_extract(item.value, ?) AS path_value
         FROM ${from}, json_each(t.${quote(field.column)}, ?) item WHERE ${where}`,
        [`$.${field.field}`, field.array],
      );
  }
});

interface ThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly default_provider: string;
  readonly provider_instance_id: string | null;
  readonly archived: number;
  readonly worktree_path: string | null;
  readonly relationship: string | null;
  readonly root_id: string;
  readonly foreign_reference: number;
}

export const planContainerImport = Effect.fn("planContainerImport")(function* (
  input: PlanContainerImportInput,
  prepared: PreparedContainerSource,
  options: { readonly sharedHome?: string | undefined } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const rules = input.rules;
  const problems: Array<Problem> = [];
  const addProblem = (severity: Problem["severity"], code: string, message: string) => {
    problems.push({ severity, code, message });
  };

  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-threads-plan-" });
  const sourceDatabase = path.join(input.snapshotDir, "userdata", "statev2.sqlite");
  const sourceAttachmentsDir = path.join(input.snapshotDir, "userdata", "attachments");
  const volumeMount = input.volumeMount.replace(/\/+$/, "");

  const settingsResult =
    input.macSettings === undefined
      ? undefined
      : yield* fs.readFileString(input.macSettings).pipe(
          Effect.flatMap(decodeMacSettings),
          Effect.map((settings) => ({ ok: true as const, settings })),
          Effect.catch((cause) =>
            Effect.succeed({ ok: false as const, message: errorMessage(cause) }),
          ),
        );
  if (settingsResult?.ok === false) {
    addProblem(
      "error",
      "mac-settings-invalid",
      `Cannot read the Mac settings copy '${input.macSettings}': ${settingsResult.message}`,
    );
  }
  const settings = settingsResult?.ok === true ? settingsResult.settings : undefined;

  const sharedHome = options.sharedHome ?? path.join(home, ".t3");
  const managedRoots = managedWorktreesDirectories(
    {
      worktreesDirectory: settings?.worktreesDirectory ?? "",
      previousWorktreesDirectories: settings?.previousWorktreesDirectories ?? [],
    },
    path.join(sharedHome, "worktrees"),
    path,
    home,
  );

  const plannerLayer = NodeSqliteClient.layer({ filename: path.join(tempDir, "planner.sqlite") });

  const planned = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ATTACH DATABASE ${`${NodeURL.pathToFileURL(prepared.databasePath).href}?mode=ro`} AS src`;
    yield* sql`ATTACH DATABASE ${immutableDatabaseUri(input.macDatabase)} AS mac`;

    const legacyThreads = yield* countLegacySourceThreads();
    if (legacyThreads > 0) {
      return yield* new MigrateDevDbLegacySourceError({
        sourcePath: sourceDatabase,
        legacyThreads,
      });
    }
    const { importThreadIds, skipped } = yield* selectImportFamilies();

    yield* loadImportThreads(importThreadIds);
    yield* sql`CREATE TEMP TABLE import_projects (project_id TEXT PRIMARY KEY)`;
    yield* sql`CREATE TEMP TABLE copied_projects (project_id TEXT PRIMARY KEY)`;
    yield* sql`CREATE TEMP TABLE import_sessions (provider_session_id TEXT PRIMARY KEY)`;
    const inThreads = sql.literal(IMPORTED_THREADS);

    const threadRows = yield* sql<ThreadRow>`
      SELECT t.thread_id AS thread_id, t.project_id AS project_id, t.default_provider AS default_provider,
        t.provider_instance_id AS provider_instance_id,
        (t.archived_at IS NOT NULL OR json_extract(t.payload_json, '$.archivedAt') IS NOT NULL) AS archived,
        json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
        json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship,
        COALESCE(json_extract(t.payload_json, '$.lineage.rootThreadId'), t.thread_id) AS root_id,
        (json_extract(t.payload_json, '$.linkOrigin') IS NOT NULL
          OR json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL
          OR json_extract(t.payload_json, '$.workflowRun') IS NOT NULL) AS foreign_reference
      FROM src.${sql(THREADS_TABLE)} t
      WHERE t.thread_id IN ${inThreads}
      ORDER BY t.thread_id`;
    const threadById = new Map(threadRows.map((row) => [row.thread_id, row]));

    const familyMembers = new Map<string, Array<ThreadRow>>();
    for (const row of threadRows) {
      const members = familyMembers.get(row.root_id) ?? [];
      members.push(row);
      familyMembers.set(row.root_id, members);
    }
    const families = [...familyMembers.entries()]
      .sort(([left], [right]) => compareText(left, right))
      .map(([rootThreadId, members]) => {
        const root = threadById.get(rootThreadId) ?? members[0]!;
        return {
          rootThreadId,
          sourceProjectId: root.project_id,
          threadIds: members.map((member) => member.thread_id),
          archived: Number(root.archived) !== 0,
          subagents: members.filter((member) => member.relationship === "subagent").length,
          delegated: members.filter((member) =>
            member.thread_id.startsWith(DELEGATED_THREAD_PREFIX),
          ).length,
        };
      });

    const foreignReferences = threadRows.filter((row) => Number(row.foreign_reference) !== 0);
    if (foreignReferences.length > 0) {
      addProblem(
        "warning",
        "foreign-environment-reference",
        `${foreignReferences.length} imported threads reference another environment (linkOrigin, delegatedFrom or workflowRun), for example ${foreignReferences
          .slice(0, 3)
          .map((row) => row.thread_id)
          .join(", ")}.`,
      );
    }

    const providerCountMap = new Map<
      string,
      { defaultProvider: string; providerInstanceId: string | null; threads: number }
    >();
    for (const row of threadRows) {
      const key = `${row.default_provider}\u0000${row.provider_instance_id ?? ""}`;
      const entry = providerCountMap.get(key) ?? {
        defaultProvider: row.default_provider,
        providerInstanceId: row.provider_instance_id,
        threads: 0,
      };
      entry.threads += 1;
      providerCountMap.set(key, entry);
    }
    const providerCounts = [...providerCountMap.values()].sort((left, right) =>
      `${left.defaultProvider}/${left.providerInstanceId}`.localeCompare(
        `${right.defaultProvider}/${right.providerInstanceId}`,
      ),
    );

    const sourceProjectIds = [...new Set(threadRows.map((row) => row.project_id))].sort();
    yield* insertTempIds("import_projects", "project_id", sourceProjectIds);
    const sourceProjects = yield* sql<{
      project_id: string;
      workspace_root: string;
      created_at: string;
    }>`
      SELECT project_id, workspace_root, created_at FROM src.projection_projects
      WHERE project_id IN (SELECT project_id FROM import_projects)
      ORDER BY created_at, project_id`;
    for (const projectId of sourceProjectIds) {
      if (!sourceProjects.some((project) => project.project_id === projectId)) {
        addProblem(
          "error",
          "source-project-missing",
          `Imported threads reference project ${projectId}, which the volume does not hold.`,
        );
      }
    }
    const macProjects = yield* sql<{
      project_id: string;
      workspace_root: string;
      created_at: string;
      deleted_at: string | null;
    }>`
      SELECT project_id, workspace_root, created_at, deleted_at FROM mac.projection_projects
      ORDER BY created_at, project_id`;

    const threadCountByProject = new Map<string, number>();
    for (const row of threadRows) incrementCount(threadCountByProject, row.project_id);

    type ProjectAction = "map-existing" | "import" | "merge-into-imported";
    const importedByRoot = new Map<string, string>();
    const projectPlans = [];
    for (const project of sourceProjects) {
      const hit = mapStoredPath(rules, project.workspace_root);
      const macWorkspaceRoot = hit?.rewritten ?? null;
      const softDeleted = macProjects
        .filter((mac) => mac.deleted_at !== null && mac.workspace_root === macWorkspaceRoot)
        .map((mac) => mac.project_id);
      const existing = macProjects.find(
        (mac) => mac.deleted_at === null && mac.workspace_root === macWorkspaceRoot,
      );
      let action: ProjectAction;
      let macProjectId: string;
      if (macWorkspaceRoot === null) {
        action = "import";
        macProjectId = project.project_id;
      } else if (existing !== undefined) {
        action = "map-existing";
        macProjectId = existing.project_id;
      } else {
        const importedId = importedByRoot.get(macWorkspaceRoot);
        if (importedId === undefined) {
          importedByRoot.set(macWorkspaceRoot, project.project_id);
          action = "import";
          macProjectId = project.project_id;
        } else {
          action = "merge-into-imported";
          macProjectId = importedId;
        }
      }
      const macRootExists =
        macWorkspaceRoot === null
          ? false
          : yield* fs.exists(macWorkspaceRoot).pipe(Effect.orElseSucceed(() => false));
      if (macWorkspaceRoot !== null && !macRootExists) {
        addProblem(
          "warning",
          "mac-root-missing",
          `Project ${project.project_id} maps to '${macWorkspaceRoot}', which does not exist on this Mac.`,
        );
      }
      projectPlans.push({
        sourceProjectId: project.project_id,
        sourceWorkspaceRoot: project.workspace_root,
        macWorkspaceRoot,
        action,
        macProjectId,
        softDeletedMacProjectIds: softDeleted,
        macRootExists,
        threadCount: threadCountByProject.get(project.project_id) ?? 0,
      });
    }
    yield* insertTempIds(
      "copied_projects",
      "project_id",
      projectPlans
        .filter((project) => project.action === "import")
        .map((project) => project.sourceProjectId),
    );
    const projectById = new Map(projectPlans.map((project) => [project.sourceProjectId, project]));

    yield* fillImportSessions(inThreads);

    const rewrites: Array<typeof PathEntry.Type> = [];
    const unmatched: Array<typeof UnmatchedPathEntry.Type> = [];
    const scan = (field: PathField, rows: ReadonlyArray<PathRow>) => {
      const label = pathFieldLabel(field);
      const severity = field.structural ? "error" : "warning";
      for (const row of rows) {
        const value = row.path_value;
        if (typeof value !== "string" || !value.startsWith("/")) continue;
        const hit = mapStoredPath(rules, value);
        if (hit === undefined) {
          unmatched.push({ table: field.table, key: row.row_key, field: label, value, severity });
        } else if (hit.rewritten !== value) {
          rewrites.push({
            table: field.table,
            key: row.row_key,
            field: label,
            value,
            rewritten: hit.rewritten,
            rule: hit.rule.from,
          });
        }
      }
    };
    for (const field of PATH_FIELDS) {
      if (!(yield* tableExists("src", field.table))) continue;
      scan(field, yield* readPathRows(field));
    }

    const unmatchedGroups = new Map<
      string,
      { entry: typeof UnmatchedPathEntry.Type; count: number }
    >();
    for (const entry of unmatched) {
      const groupKey = `${entry.severity}\u0000${entry.table}\u0000${entry.field}\u0000${entry.value}`;
      const group = unmatchedGroups.get(groupKey);
      if (group === undefined) unmatchedGroups.set(groupKey, { entry, count: 1 });
      else group.count += 1;
    }
    for (const { entry, count } of unmatchedGroups.values()) {
      addProblem(
        entry.severity,
        "path-unmatched",
        `No path-map rule matches '${entry.value}' in ${entry.table} ${entry.field} (key ${entry.key}${count > 1 ? `, ${count} rows` : ""}).`,
      );
    }

    // The ref name is a hash of the scope id, so the id is never rewritten even when it embeds a path.
    const [scopeIds] = yield* sql<{ count: number; sample: string | null }>`
      SELECT COUNT(*) AS count, MIN(scope_id) AS sample FROM src.${sql(SCOPES_TABLE)}
      WHERE thread_id IN ${inThreads} AND scope_id LIKE '%:repository:/%'`;
    if (Number(scopeIds?.count ?? 0) > 0) {
      addProblem(
        "info",
        "scope-id-embeds-path",
        `${scopeIds?.count} repository checkpoint scope ids embed a container path (for example ${scopeIds?.sample}); the ids stay as they are.`,
      );
    }

    const collisions: Array<{
      table: string;
      kind: "thread-id" | "shared-provider-session" | "task-folder" | "other";
      count: number;
      sampleKeys: Array<string>;
    }> = [];
    const countCollisions = Effect.fn("importContainerThreads.countCollisions")(function* (
      table: string,
      kind: "thread-id" | "shared-provider-session" | "task-folder" | "other",
      keyColumns: ReadonlyArray<string>,
      scope: string,
    ) {
      const join = keyColumns
        .map((column) => `m.${quote(column)} = s.${quote(column)}`)
        .join(" AND ");
      const keyExpression = keyColumns.map((column) => `s.${quote(column)}`).join(" || '|' || ");
      const from = `FROM src.${quote(table)} s WHERE ${scope}
        AND EXISTS (SELECT 1 FROM mac.${quote(table)} m WHERE ${join})`;
      const [counted] = yield* sql.unsafe<{ count: number }>(`SELECT COUNT(*) AS count ${from}`);
      const count = Number(counted?.count ?? 0);
      if (count === 0) return;
      const samples = yield* sql.unsafe<{ sample: string }>(
        `SELECT ${keyExpression} AS sample ${from} LIMIT 5`,
      );
      collisions.push({ table, kind, count, sampleKeys: samples.map((row) => String(row.sample)) });
    });

    for (const name of yield* threadKeyedTables("src")) {
      const keyColumns = (yield* sql<{ name: string }>`
        SELECT name FROM pragma_table_info(${name}, 'src') WHERE pk > 0 ORDER BY pk`).map(
        (column) => column.name,
      );
      if (keyColumns.length === 0 || !(yield* tableExists("mac", name))) continue;
      yield* countCollisions(
        name,
        name === THREADS_TABLE
          ? "thread-id"
          : name === SESSIONS_TABLE
            ? "shared-provider-session"
            : "other",
        keyColumns,
        name === SESSIONS_TABLE
          ? "s.provider_session_id IN (SELECT provider_session_id FROM import_sessions)"
          : `s.thread_id IN ${IMPORTED_THREADS}`,
      );
    }
    yield* countCollisions(EVENTS_TABLE, "other", ["event_id"], eventScope("s"));
    yield* countCollisions(
      "projection_projects",
      "other",
      ["project_id"],
      "s.project_id IN (SELECT project_id FROM copied_projects)",
    );

    for (const folder of yield* sql<{ root: string }>`
      SELECT root FROM src.task_folders WHERE project_id IN (SELECT project_id FROM import_projects)
      ORDER BY root`) {
      const rewritten = mapStoredPath(rules, folder.root)?.rewritten;
      if (rewritten === undefined) continue;
      const [existing] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM mac.task_folders WHERE root = ${rewritten}`;
      if (Number(existing?.count ?? 0) === 0) continue;
      const known = collisions.find((collision) => collision.kind === "task-folder");
      if (known === undefined) {
        collisions.push({
          table: "task_folders",
          kind: "task-folder",
          count: 1,
          sampleKeys: [rewritten],
        });
      } else {
        known.count += 1;
        if (known.sampleKeys.length < 5) known.sampleKeys.push(rewritten);
      }
    }
    for (const collision of collisions) {
      const severity =
        collision.kind === "shared-provider-session" || collision.kind === "task-folder"
          ? "warning"
          : "error";
      const alreadyImported =
        collision.kind === "thread-id" && collision.count === importThreadIds.length;
      addProblem(
        severity,
        `collision-${collision.kind}`,
        alreadyImported
          ? `All ${collision.count} thread ids already exist in ${input.macDatabase}: this volume looks already imported into ${input.macDatabase}.`
          : `${collision.count} ${collision.table} rows already exist in ${input.macDatabase} (for example ${collision.sampleKeys.join(", ")}).`,
      );
    }

    const instanceThreads = yield* sql<{ provider_instance_id: string; thread_id: string }>`
      SELECT provider_instance_id, thread_id FROM src.${sql(THREADS_TABLE)}
      WHERE thread_id IN ${inThreads} AND provider_instance_id IS NOT NULL
      UNION
      SELECT provider_instance_id, thread_id FROM src.${sql(RUNS_TABLE)}
      WHERE thread_id IN ${inThreads} AND provider_instance_id IS NOT NULL`;
    const threadsByInstance = new Map<string, Set<string>>();
    for (const row of instanceThreads) {
      const threads = threadsByInstance.get(row.provider_instance_id) ?? new Set<string>();
      threads.add(row.thread_id);
      threadsByInstance.set(row.provider_instance_id, threads);
    }
    const configuredInstances = new Set(Object.keys(settings?.providerInstances ?? {}));
    const providerInstances = [...threadsByInstance.entries()]
      .sort(([left], [right]) => compareText(left, right))
      .map(([providerInstanceId, threads]) => {
        const isDefault = [...threads].some(
          (threadId) => threadById.get(threadId)?.default_provider === providerInstanceId,
        );
        const status =
          settings === undefined
            ? isDefault
              ? ("default-instance" as const)
              : ("unverified" as const)
            : configuredInstances.has(providerInstanceId)
              ? ("configured" as const)
              : isDefault
                ? ("default-instance" as const)
                : ("missing" as const);
        return { providerInstanceId, threads: threads.size, status };
      });
    for (const instance of providerInstances) {
      if (instance.status === "missing") {
        addProblem(
          "error",
          "provider-instance-missing",
          `Provider instance '${instance.providerInstanceId}' (${instance.threads} threads) is not configured on the Mac.`,
        );
      }
    }
    const unverifiedInstances = providerInstances.filter(
      (instance) => instance.status === "unverified",
    );
    if (unverifiedInstances.length > 0) {
      addProblem(
        "warning",
        "provider-instance-unverified",
        `No --mac-settings given, so ${unverifiedInstances.map((instance) => instance.providerInstanceId).join(", ")} could not be checked against the Mac's provider instances.`,
      );
    }

    return {
      importThreadIds,
      skipped,
      families,
      threadRows,
      projectPlans,
      projectById,
      rewrites,
      unmatched,
      collisions,
      providerInstances,
      providerCounts,
    };
  }).pipe(Effect.provide(plannerLayer));

  const importSet = new Set(planned.importThreadIds);

  const resumableLayer = ProjectionStore.layer.pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: prepared.databasePath, readonly: true })),
  );
  const resumable = yield* Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const neutralizeOnApply: Array<{ threadId: string; kind: string }> = [];
    for (const kind of RECOVERY_KINDS) {
      for (const threadId of yield* projections.getRecoveryThreadIds(kind)) {
        if (importSet.has(threadId))
          neutralizeOnApply.push({ threadId, kind: `startup-recovery:${kind}` });
      }
    }
    neutralizeOnApply.sort((left, right) =>
      `${left.threadId}/${left.kind}`.localeCompare(`${right.threadId}/${right.kind}`),
    );
    const neutralized = new Set(neutralizeOnApply.map((entry) => entry.threadId));
    const limitRecovery = new Set(yield* limitRecoveryThreadIds());
    const other = (yield* resumableThreadIds())
      .filter((threadId) => importSet.has(threadId) && !neutralized.has(threadId))
      .sort()
      .map((threadId) => ({
        threadId,
        reason: limitRecovery.has(threadId)
          ? ("limit-recovery" as const)
          : ("failed-latest-run" as const),
      }));
    return { neutralizeOnApply, other };
  }).pipe(Effect.provide(resumableLayer));
  const neutralizedThreads = new Set(resumable.neutralizeOnApply.map((entry) => entry.threadId));
  if (neutralizedThreads.size > 0) {
    addProblem(
      "info",
      "startup-recovery-neutralized",
      `${neutralizedThreads.size} startup-recovery threads will be neutralized on apply.`,
    );
  }
  if (resumable.other.length > 0) {
    addProblem(
      "warning",
      "resumable-other",
      `${resumable.other.length} imported threads have a failed latest run or a usage-limit recovery choice; a server may resume them.`,
    );
  }

  const rootsByWorktree = new Map<string, { threads: number; repo: string | null }>();
  for (const row of planned.threadRows) {
    const worktreePath = row.worktree_path;
    if (typeof worktreePath !== "string" || !worktreePath.startsWith("/")) continue;
    const entry = rootsByWorktree.get(worktreePath) ?? {
      threads: 0,
      repo: planned.projectById.get(row.project_id)?.macWorkspaceRoot ?? null,
    };
    entry.threads += 1;
    rootsByWorktree.set(worktreePath, entry);
  }

  const gitRoots = [
    ...new Set(
      planned.projectPlans.flatMap((project) =>
        project.macWorkspaceRoot !== null && project.macRootExists
          ? [project.macWorkspaceRoot]
          : [],
      ),
    ),
  ].sort();
  const found = yield* findContainerWorktreeRecords(gitRoots, rules);
  const { listings, listFailures } = found;
  for (const failure of listFailures) {
    addProblem(
      "warning",
      "worktree-registration-unknown",
      `git worktree list failed in '${failure.root}': ${failure.stderr}`,
    );
  }
  const worktreeRecords = found.records;
  const registrations = new Map<
    string,
    { direct: Map<string, WorktreeListEntry>; underContainerPath: Set<string> }
  >();
  for (const [repo, entries] of listings) {
    const direct = new Map<string, WorktreeListEntry>();
    const underContainerPath = new Set<string>();
    for (const entry of entries) {
      const real = yield* resolveThroughSymlinks(entry.path);
      if (!direct.has(real)) direct.set(real, entry);
      const rewritten = rewriteContainerPath(rules, entry.path)?.rewritten;
      if (rewritten !== undefined) underContainerPath.add(yield* resolveThroughSymlinks(rewritten));
    }
    registrations.set(repo, { direct, underContainerPath });
  }
  for (const record of worktreeRecords) {
    if (!record.locked) {
      addProblem(
        "error",
        "unlocked-prunable-worktree-record",
        unlockedPrunableRecordMessage(record),
      );
    }
  }

  const isManaged = (macPath: string) =>
    managedRoots.some((root) => {
      const relative = path.relative(root, macPath);
      if (path.isAbsolute(relative)) return false;
      const segments = relative.split(path.sep);
      return (
        segments.length === 2 && segments.every((segment) => segment !== "" && segment !== "..")
      );
    });

  const worktrees = [];
  for (const [sourcePath, info] of [...rootsByWorktree.entries()].sort(([left], [right]) =>
    compareText(left, right),
  )) {
    const hit = mapStoredPath(rules, sourcePath);
    if (hit === undefined) continue;
    const macPath = hit.rewritten;
    const exists = yield* fs.exists(macPath).pipe(Effect.orElseSucceed(() => false));
    const managed = settings === undefined ? null : isManaged(macPath);
    const registered = info.repo === null ? undefined : registrations.get(info.repo);
    let registration: typeof WorktreeRegistration.Type = "unknown";
    if (registered !== undefined) {
      const realMacPath = yield* resolveThroughSymlinks(macPath);
      const entry = registered.direct.get(realMacPath);
      registration =
        entry !== undefined
          ? entry.prunable
            ? "registered-prunable"
            : "registered"
          : registered.underContainerPath.has(realMacPath)
            ? "registered-under-container-path"
            : "not-registered";
    }
    if (!exists) {
      addProblem(
        "warning",
        "worktree-missing",
        `Worktree '${macPath}' (from '${sourcePath}', rule ${hit.rule.from} -> ${hit.rule.to}) does not exist on this Mac.`,
      );
    }
    if (managed === false && registration === "registered-prunable") {
      addProblem(
        "warning",
        "unmanaged-prunable-worktree",
        `Worktree '${macPath}' is outside the managed worktree folders and git marks it prunable.`,
      );
    }
    if (managed === false && !exists) {
      addProblem(
        "warning",
        "unmanaged-missing-worktree",
        `Worktree '${macPath}' is outside the managed worktree folders and missing, so T3 will not recreate it.`,
      );
    }
    worktrees.push({
      sourcePath,
      macPath,
      rule: hit.rule.from,
      repo: info.repo,
      threads: info.threads,
      exists,
      managed,
      registration,
    });
  }

  const volumeWorktrees = [];
  const stagedWorktreesDir = path.join(input.snapshotDir, "worktrees");
  for (const repo of yield* listDirectories(stagedWorktreesDir)) {
    for (const directory of yield* listDirectories(path.join(stagedWorktreesDir, repo))) {
      const sourcePath = `${volumeMount}/worktrees/${repo}/${directory}`;
      const macPath = rewriteContainerPath(rules, sourcePath)?.rewritten ?? null;
      if (macPath === null) {
        addProblem(
          "error",
          "volume-worktree-unmapped",
          `No path-map rule matches the volume worktree '${sourcePath}'.`,
        );
      }
      volumeWorktrees.push({
        stagedPath: path.join(stagedWorktreesDir, repo, directory),
        sourcePath,
        macPath,
        macExists:
          macPath === null
            ? false
            : yield* fs.exists(macPath).pipe(Effect.orElseSucceed(() => false)),
        threads: rootsByWorktree.get(sourcePath)?.threads ?? 0,
      });
    }
  }
  for (const sourcePath of [...rootsByWorktree.keys()].sort()) {
    if (!sourcePath.startsWith(`${volumeMount}/`)) continue;
    const staged = path.join(input.snapshotDir, sourcePath.slice(volumeMount.length + 1));
    if (!(yield* fs.exists(staged).pipe(Effect.orElseSucceed(() => false)))) {
      addProblem(
        "error",
        "worktree-not-staged",
        `Thread worktree '${sourcePath}' lives in the volume, but the snapshot has no copy at '${staged}'.`,
      );
    }
  }

  const attachmentsChecked = yield* fs
    .exists(sourceAttachmentsDir)
    .pipe(Effect.orElseSucceed(() => false));
  const attachmentFiles = [];
  if (!attachmentsChecked) {
    addProblem(
      "warning",
      "attachments-not-checked",
      `The snapshot has no attachments folder at '${sourceAttachmentsDir}', so attachments were not checked.`,
    );
  } else {
    const threadOfAttachment = attachmentThreadLookup(planned.importThreadIds);
    for (const name of [...(yield* fs.readDirectory(sourceAttachmentsDir))].sort()) {
      const threadId = threadOfAttachment(name);
      if (threadId === undefined) continue;
      // A symlink here would copy whatever Mac file it points at into the attachment store.
      const info = yield* fs.lstat(path.join(sourceAttachmentsDir, name));
      if (info.type === "SymbolicLink") {
        addProblem(
          "warning",
          "attachment-symlink",
          `Attachment '${name}' is a symlink, so it is not imported.`,
        );
      }
      if (info.type !== "File") continue;
      const macCollision =
        input.macAttachments === undefined
          ? false
          : yield* fs
              .exists(path.join(input.macAttachments, name))
              .pipe(Effect.orElseSucceed(() => false));
      if (macCollision) {
        addProblem(
          "error",
          "attachment-collision",
          `Attachment '${name}' already exists in '${input.macAttachments}'.`,
        );
      }
      attachmentFiles.push({ name, threadId, sizeBytes: Number(info.size), macCollision });
    }
  }

  const snapshotInfo = yield* fingerprint(sourceDatabase);
  const walInfo = yield* fs.stat(`${sourceDatabase}-wal`).pipe(Effect.option);
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const sortedProblems = [...problems].sort(
    (left, right) =>
      ["error", "warning", "info"].indexOf(left.severity) -
      ["error", "warning", "info"].indexOf(right.severity),
  );

  return {
    version: 1,
    createdAt,
    label: path.basename(input.snapshotDir),
    inputs: {
      snapshotDir: input.snapshotDir,
      snapshotDatabase: {
        ...snapshotInfo,
        walSizeBytes: Option.isSome(walInfo) ? Number(walInfo.value.size) : 0,
      },
      mac: yield* fingerprint(input.macDatabase),
      pathMapFile: input.pathMapFile,
      macSettings: input.macSettings ?? null,
      macAttachments: input.macAttachments ?? null,
      sourceAttachments: sourceAttachmentsDir,
      volumeMount,
    },
    pathMapRules: rules,
    schema: {
      buildLatest: prepared.buildLatest,
      sourceRecordedLatest: prepared.sourceRecordedLatest,
      macRecordedLatest: prepared.macRecordedLatest,
      sourceMigratedForward: prepared.migratedForward,
      sourceMigrationsApplied: prepared.migrationsApplied,
    },
    threads: {
      importThreadIds: planned.importThreadIds,
      families: planned.families,
      skipped: planned.skipped,
    },
    projects: planned.projectPlans,
    rewrites: planned.rewrites,
    unmatched: planned.unmatched,
    collisions: planned.collisions,
    providerInstances: planned.providerInstances,
    providerCounts: planned.providerCounts,
    resumable,
    worktrees,
    worktreeRecords,
    volumeWorktrees,
    attachments: { checked: attachmentsChecked, files: attachmentFiles },
    problems: sortedProblems,
    ok: !sortedProblems.some((problem) => problem.severity === "error"),
  } satisfies ContainerImportPlan;
});

const countBy = <T>(items: ReadonlyArray<T>, key: (item: T) => string) => {
  const counts = new Map<string, number>();
  for (const item of items) incrementCount(counts, key(item));
  return [...counts.entries()].sort(([left], [right]) => compareText(left, right));
};

export const formatContainerImportPlan = (plan: ContainerImportPlan, planOut?: string): string => {
  const lines: Array<string> = [];
  const section = (title: string) => lines.push("", `${title}`);
  const row = (text: string) => lines.push(`  ${text}`);

  lines.push(`Import plan for volume '${plan.label}'`);

  section("Inputs and schema");
  row(
    `snapshot: ${plan.inputs.snapshotDir} (database ${formatBytes(plan.inputs.snapshotDatabase.sizeBytes)}, wal ${plan.inputs.snapshotDatabase.walSizeBytes} bytes)`,
  );
  row(`mac database: ${plan.inputs.mac.path} (${formatBytes(plan.inputs.mac.sizeBytes)})`);
  row(`path map: ${plan.inputs.pathMapFile} (${plan.pathMapRules.length} rules)`);
  row(
    plan.schema.sourceMigratedForward
      ? `schema: migrated forward ${plan.schema.sourceRecordedLatest}→${plan.schema.macRecordedLatest} on a scratch copy (${plan.schema.sourceMigrationsApplied.length} migrations)`
      : `schema: same level as the Mac (${plan.schema.macRecordedLatest})`,
  );

  section("Threads");
  const subagents = plan.threads.families.reduce((sum, family) => sum + family.subagents, 0);
  const delegated = plan.threads.families.reduce((sum, family) => sum + family.delegated, 0);
  row(
    `${plan.threads.importThreadIds.length} threads in ${plan.threads.families.length} families to import (${plan.threads.families.filter((family) => family.archived).length} archived families, ${subagents} subagent children, ${delegated} delegated children)`,
  );
  const skippedByReason = countBy(plan.threads.skipped, (skipped) => skipped.reason);
  row(
    plan.threads.skipped.length === 0
      ? "0 threads skipped"
      : `${plan.threads.skipped.length} threads skipped (${skippedByReason.map(([reason, count]) => `${reason} ${count}`).join(", ")})`,
  );
  for (const entry of plan.providerCounts) {
    row(
      `${entry.defaultProvider} / ${entry.providerInstanceId ?? "no instance"}: ${entry.threads} threads`,
    );
  }

  section("Projects");
  for (const project of plan.projects) {
    row(
      `${project.sourceWorkspaceRoot} -> ${project.macWorkspaceRoot ?? "(no rule)"}: ${project.action} ${project.macProjectId} (${project.threadCount} threads${project.macRootExists ? "" : ", Mac folder missing"}${project.softDeletedMacProjectIds.length > 0 ? `, soft-deleted Mac projects stay deleted: ${project.softDeletedMacProjectIds.join(", ")}` : ""})`,
    );
  }

  section("Path rewrites");
  row(`${plan.rewrites.length} rewritten, ${plan.unmatched.length} unmatched`);
  for (const [field, count] of countBy(plan.rewrites, (entry) => `${entry.table} ${entry.field}`)) {
    row(`by field: ${field}: ${count}`);
  }
  for (const [rule, count] of countBy(plan.rewrites, (entry) => entry.rule ?? "")) {
    row(`by rule: ${rule}: ${count}`);
  }
  const unmatchedValues = countBy(
    plan.unmatched,
    (entry) => `${entry.severity} ${entry.table} ${entry.field} ${entry.value}`,
  );
  for (const [description, count] of unmatchedValues) row(`unmatched (${count}x): ${description}`);

  section("Collisions");
  if (plan.collisions.length === 0) row("none");
  for (const collision of plan.collisions) {
    row(
      `${collision.kind} in ${collision.table}: ${collision.count} (${collision.sampleKeys.join(", ")})`,
    );
  }

  section("Provider instances");
  if (plan.providerInstances.length === 0) row("none");
  for (const instance of plan.providerInstances) {
    row(`${instance.providerInstanceId}: ${instance.threads} threads, ${instance.status}`);
  }

  section("Resumable threads");
  const neutralized = new Set(plan.resumable.neutralizeOnApply.map((entry) => entry.threadId));
  const kinds = countBy(plan.resumable.neutralizeOnApply, (entry) =>
    entry.kind.replace("startup-recovery:", ""),
  );
  row(
    `${neutralized.size} startup-recovery threads${kinds.length > 0 ? ` (by kind: ${kinds.map(([kind, count]) => `${kind} ${count}`).join(", ")})` : ""} will be neutralized on apply`,
  );
  row(`${plan.resumable.other.length} failed-latest-run or limit-recovery threads`);

  section("Worktrees");
  if (plan.worktrees.length === 0) row("none");
  for (const worktree of plan.worktrees) {
    row(
      `${worktree.sourcePath} -> ${worktree.macPath}: ${worktree.threads} threads, ${worktree.exists ? "exists" : "missing"}, ${worktree.registration}, managed ${worktree.managed === null ? "unknown" : worktree.managed}`,
    );
  }
  for (const record of plan.worktreeRecords) {
    row(
      `container-made prunable record ${record.id} in ${record.repo}: ${record.locked ? "locked" : "UNLOCKED"} (${record.path} -> ${record.macPath ?? "(no rule)"})`,
    );
  }

  section("Volume-only worktrees");
  if (plan.volumeWorktrees.length === 0) row("none");
  for (const worktree of plan.volumeWorktrees) {
    row(
      `${worktree.sourcePath} -> ${worktree.macPath ?? "(no rule)"}: ${worktree.threads} threads, ${worktree.macExists ? "already on the Mac" : "to copy out"}`,
    );
  }

  section("Attachments");
  row(
    plan.attachments.checked
      ? `${plan.attachments.files.length} files to stage (${formatBytes(plan.attachments.files.reduce((sum, file) => sum + file.sizeBytes, 0))}), ${plan.attachments.files.filter((file) => file.macCollision).length} collide with the Mac`
      : "not checked: the snapshot has no attachments folder",
  );

  section("Problems");
  if (plan.problems.length === 0) row("none");
  for (const problem of plan.problems)
    row(`${problem.severity.toUpperCase()} [${problem.code}] ${problem.message}`);
  row(plan.ok ? "Result: ok" : "Result: blocked");

  lines.push(
    "",
    planOut === undefined
      ? "Dry run only; pass --plan-out to save the plan"
      : `Plan written to ${planOut}`,
  );
  return lines.join("\n");
};

export interface RunImportContainerThreadsInput {
  readonly snapshot: string;
  readonly mac: string;
  readonly pathMap: string;
  readonly macSettings?: string | undefined;
  readonly macAttachments?: string | undefined;
  readonly volumeMount: string;
  readonly planOut?: string | undefined;
  readonly apply?: boolean | undefined;
  readonly out?: string | undefined;
}

export interface RunImportContainerThreadsOptions {
  /** Test override for the directory outputs must never target. */
  readonly sharedHome?: string | undefined;
}

export const runImportContainerThreads = Effect.fn("runImportContainerThreads")(function* (
  input: RunImportContainerThreadsInput,
  options: RunImportContainerThreadsOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const snapshotDir = path.resolve(input.snapshot);
  const snapshotDatabase = path.join(snapshotDir, "userdata", "statev2.sqlite");
  const macDatabase = path.resolve(input.mac);
  const planOut = input.planOut === undefined ? undefined : path.resolve(input.planOut);

  if (input.apply === true && input.out === undefined) {
    return yield* new ImportContainerThreadsUsageError({ reason: "apply-needs-out" });
  }
  if (input.apply !== true && input.out !== undefined) {
    return yield* new ImportContainerThreadsUsageError({ reason: "out-needs-apply" });
  }

  for (const [role, file] of [
    ["snapshot", snapshotDatabase],
    ["mac", macDatabase],
  ] as const) {
    if (!(yield* fs.exists(file))) {
      return yield* new ImportContainerThreadsInputError({ role, path: file, reason: "missing" });
    }
  }
  yield* ensureOutsideSharedHome(snapshotDir, { role: "snapshot", sharedHome: options.sharedHome });
  yield* ensureOutsideSharedHome(macDatabase, { role: "mac", sharedHome: options.sharedHome });
  if (planOut !== undefined) {
    yield* ensureOutsideSharedHome(planOut, { role: "plan-out", sharedHome: options.sharedHome });
    if (yield* fs.exists(planOut)) {
      return yield* new ImportContainerThreadsInputError({
        role: "plan-out",
        path: planOut,
        reason: "output-exists",
      });
    }
  }

  const rules = yield* loadContainerPathMap(input.pathMap);
  const prepared = yield* prepareContainerSource({ snapshotDatabase, macDatabase });
  const plan = yield* planContainerImport(
    {
      snapshotDir,
      macDatabase,
      rules,
      pathMapFile: path.resolve(input.pathMap),
      macSettings: input.macSettings === undefined ? undefined : path.resolve(input.macSettings),
      macAttachments:
        input.macAttachments === undefined ? undefined : path.resolve(input.macAttachments),
      volumeMount: input.volumeMount,
    },
    prepared,
    options,
  );
  yield* Console.log(formatContainerImportPlan(plan, planOut));

  if (planOut !== undefined) {
    const text = yield* encodeContainerImportPlan(plan);
    yield* fs.writeFileString(planOut, text, { flag: "wx", mode: 0o600 });
    yield* fs.chmod(planOut, 0o600);
  }

  if (!plan.ok) {
    return yield* new ImportContainerThreadsPlanBlockedError({
      errors: plan.problems
        .filter((problem) => problem.severity === "error")
        .map((problem) => `[${problem.code}] ${problem.message}`),
    });
  }
  if (input.apply !== true || input.out === undefined) return { plan, prepared, merged: undefined };

  const merged = yield* writeMergedDatabase({ plan, prepared, out: input.out }, options);
  yield* Console.log(formatMergedDatabase(merged, plan));
  return { plan, prepared, merged };
}, Effect.scoped);

const importContainerThreadsCommand = Command.make(
  "import-container-threads",
  {
    snapshot: Flag.String("snapshot").pipe(
      Flag.withDescription(
        "Staged volume snapshot folder (userdata/statev2.sqlite, worktrees/, ...).",
      ),
    ),
    mac: Flag.String("mac").pipe(
      Flag.withDescription(
        "A snapshot copy of the Mac's statev2.sqlite, or the previous --apply output when chaining volumes.",
      ),
    ),
    pathMap: Flag.String("path-map").pipe(
      Flag.withDescription(
        'JSON file { "rules": [ { "from": "<container path>", "to": "<Mac path>" } ] }.',
      ),
    ),
    macSettings: Flag.String("mac-settings").pipe(
      Flag.optional,
      Flag.withDescription(
        "A copy of the Mac's settings.json, used to check provider instances and managed worktree folders.",
      ),
    ),
    macAttachments: Flag.String("mac-attachments").pipe(
      Flag.optional,
      Flag.withDescription("The Mac's attachments folder, listed only to find name collisions."),
    ),
    volumeMount: Flag.String("volume-mount").pipe(
      Flag.withDefault("/mnt/t3-state"),
      Flag.withDescription("Where the volume was mounted inside its container."),
    ),
    planOut: Flag.String("plan-out").pipe(
      Flag.optional,
      Flag.withDescription("Write the JSON plan here. Never overwrites an existing file."),
    ),
    apply: Flag.Boolean("apply").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Write the merged database to --out after planning. Without it nothing is written.",
      ),
    ),
    out: Flag.String("out").pipe(
      Flag.optional,
      Flag.withDescription(
        "With --apply: the new database file. Never overwrites; the volume's attachments are staged in <out>.attachments.",
      ),
    ),
  },
  ({ snapshot, mac, pathMap, macSettings, macAttachments, volumeMount, planOut, apply, out }) =>
    runImportContainerThreads({
      snapshot,
      mac,
      pathMap,
      macSettings: Option.getOrUndefined(macSettings),
      macAttachments: Option.getOrUndefined(macAttachments),
      volumeMount,
      planOut: Option.getOrUndefined(planOut),
      apply,
      out: Option.getOrUndefined(out),
    }).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    "Plan how one container volume's threads merge into the Mac's T3 database. Writes nothing unless --apply --out is given.",
  ),
);

if (import.meta.main) {
  Command.run(importContainerThreadsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}

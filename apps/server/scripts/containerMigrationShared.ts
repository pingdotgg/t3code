import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../src/attachmentStore.ts";

export const THREADS_TABLE = "orchestration_v2_projection_threads";
export const RUNS_TABLE = "orchestration_v2_projection_runs";
export const SCOPES_TABLE = "orchestration_v2_projection_checkpoint_scopes";
export const SESSIONS_TABLE = "orchestration_v2_projection_provider_sessions";
export const BINDINGS_TABLE = "orchestration_v2_projection_provider_session_bindings";
export const PROVIDER_THREADS_TABLE = "orchestration_v2_projection_provider_threads";
export const SUBAGENTS_TABLE = "orchestration_v2_projection_subagents";
const TURN_ITEMS_TABLE = "orchestration_v2_projection_turn_items";
const LAUNCH_WORKFLOWS_TABLE = "orchestration_v2_thread_launch_workflows";
export const EVENTS_TABLE = "orchestration_events";

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

export const runProcess = Effect.fn("containerMigration.runProcess")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string | undefined } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], options));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return {
        stdout: stdout.toString(),
        stderr: stderr.toString().trim(),
        exitCode: Number(exitCode),
      };
    }),
  );
});

export const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export const IMPORTED_THREADS = "(SELECT thread_id FROM temp.import_threads)";
export const COPIED_PROJECTS = "(SELECT project_id FROM temp.copied_projects)";

export const eventScope = (alias: string): string =>
  `((${alias}.aggregate_kind = 'thread' AND ${alias}.stream_id IN ${IMPORTED_THREADS})
    OR (${alias}.aggregate_kind = 'project' AND ${alias}.stream_id IN ${COPIED_PROJECTS}))`;

export const tableExists = Effect.fn("tableExists")(function* (schema: string, table: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql.unsafe<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`,
    [table],
  );
  return Number(row?.count ?? 0) > 0;
});

export const threadKeyedTables = Effect.fn("threadKeyedTables")(function* (schema: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ name: string }>`
    SELECT m.name AS name FROM ${sql(schema)}.sqlite_master m, pragma_table_info(m.name, ${schema}) c
    WHERE m.type = 'table' AND c.name = 'thread_id' AND m.sql NOT LIKE 'CREATE VIRTUAL%'
    ORDER BY m.name`;
  return rows.map((row) => row.name);
});

const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export const insertTempIds = Effect.fn("insertTempIds")(function* (
  table: string,
  column: string,
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(
    `INSERT OR IGNORE INTO temp.${quote(table)} (${quote(column)}) SELECT value FROM json_each(?)`,
    [yield* encodeIds(ids)],
  );
});

export const loadImportThreads = Effect.fn("loadImportThreads")(function* (
  importThreadIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TEMP TABLE IF NOT EXISTS import_threads (thread_id TEXT PRIMARY KEY)`;
  yield* insertTempIds("import_threads", "thread_id", importThreadIds);
});

export const fillImportSessions = Effect.fn("fillImportSessions")(function* (
  threads: Statement.Fragment,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT OR IGNORE INTO temp.import_sessions (provider_session_id)
    SELECT provider_session_id FROM src.${sql(SESSIONS_TABLE)} WHERE thread_id IN ${threads}
    UNION SELECT provider_session_id FROM src.${sql(BINDINGS_TABLE)} WHERE thread_id IN ${threads}
    UNION SELECT provider_session_id FROM src.${sql(PROVIDER_THREADS_TABLE)}
      WHERE thread_id IN ${threads} AND provider_session_id IS NOT NULL`;
});

export const limitRecoveryThreadIds = Effect.fn("limitRecoveryThreadIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ thread_id: string }>`
    SELECT thread_id FROM ${sql(THREADS_TABLE)}
    WHERE json_extract(payload_json, '$.limitRecovery') IS NOT NULL`;
  return rows.map((row) => row.thread_id);
});

export interface MigrationRow {
  readonly migration_id: number;
  readonly name: string;
}

export const readMigrationHistory = Effect.fn("readMigrationHistory")(function* (
  schema: "main" | "mac",
) {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists(schema, "effect_sql_migrations"))) {
    return [] as ReadonlyArray<MigrationRow>;
  }
  return yield* sql<MigrationRow>`
    SELECT migration_id, name FROM ${sql(schema)}.effect_sql_migrations ORDER BY migration_id`;
});

export const latestOf = (rows: ReadonlyArray<MigrationRow>) =>
  rows.reduce((latest, row) => Math.max(latest, Number(row.migration_id)), 0);

export const nonEmptyWalMessage = (database: string) =>
  `The database '${database}' has a non-empty -wal file beside it, which an immutable=1 read would ignore. Snapshot it with sqlite3 -readonly <db> ".backup <copy>", or pass a finished --apply output.`;

export const hasNonEmptyWal = Effect.fn("hasNonEmptyWal")(function* (database: string) {
  const fs = yield* FileSystem.FileSystem;
  const wal = yield* fs.stat(`${database}-wal`).pipe(Effect.option);
  return Option.isSome(wal) && Number(wal.value.size) > 0;
});

export const attachmentThreadLookup = (threadIds: ReadonlyArray<string>) => {
  const threadBySegment = new Map<string, string>();
  for (const threadId of threadIds) {
    const segment = toSafeThreadAttachmentSegment(threadId);
    if (segment !== null && !threadBySegment.has(segment)) threadBySegment.set(segment, threadId);
  }
  // Whole name up to the first dot, so a text sidecar (`<id>.xlsx.txt`) goes with its file.
  return (name: string): string | undefined => {
    const segment = parseThreadSegmentFromAttachmentId(name.split(".")[0] as string);
    return segment === null ? undefined : threadBySegment.get(segment);
  };
};

interface EventTypes {
  readonly label: string;
  readonly where: string;
}

const eventTypes = (label: string, where: string): EventTypes => ({ label, where });

const THREAD_SNAPSHOT_EVENTS = eventTypes(
  "thread.*",
  `event_type LIKE 'thread.%' AND event_type NOT IN ('thread.pull-request-link-updated', 'thread.visit-recorded')`,
);
const RUN_EVENTS = eventTypes("run.*", `event_type IN ('run.created', 'run.updated')`);
const SCOPE_EVENTS = eventTypes(
  "checkpoint-scope.created",
  `event_type = 'checkpoint-scope.created'`,
);
const SESSION_EVENTS = eventTypes(
  "provider-session.*",
  `event_type IN ('provider-session.attached', 'provider-session.updated')`,
);
const PROVIDER_THREAD_EVENTS = eventTypes(
  "provider-thread.updated",
  `event_type = 'provider-thread.updated'`,
);
const SUBAGENT_EVENTS = eventTypes("subagent.updated", `event_type = 'subagent.updated'`);
const TURN_ITEM_EVENTS = eventTypes("turn-item.updated", `event_type = 'turn-item.updated'`);
const PROJECT_EVENTS = eventTypes(
  "project.*",
  `event_type IN ('project.created', 'project.meta-updated') AND aggregate_kind = 'project'`,
);

interface PathFieldScope {
  readonly table: string;
  readonly where?: string;
  readonly events?: EventTypes;
}

/** `structural` paths must match a rule; others only warn and stay as written. */
export type PathField = PathFieldScope &
  (
    | { readonly kind: "json"; readonly path: string; readonly structural: boolean }
    | { readonly kind: "column"; readonly column: string; readonly structural: true }
    | {
        readonly kind: "array";
        readonly column: string;
        readonly array: string;
        readonly field: string;
        readonly structural: true;
      }
  );

export const PATH_FIELD_KEYS: Readonly<Record<string, string>> = {
  [THREADS_TABLE]: "thread_id",
  projection_threads: "thread_id",
  [RUNS_TABLE]: "run_id",
  [SCOPES_TABLE]: "scope_id",
  [SESSIONS_TABLE]: "provider_session_id",
  [PROVIDER_THREADS_TABLE]: "provider_thread_id",
  [LAUNCH_WORKFLOWS_TABLE]: "command_id",
  [SUBAGENTS_TABLE]: "subagent_id",
  [TURN_ITEMS_TABLE]: "turn_item_id",
  task_folders: "root",
  projection_projects: "project_id",
  [EVENTS_TABLE]: "event_id",
};

const json = (
  table: string,
  path: string,
  extra: {
    readonly where?: string;
    readonly events?: EventTypes;
    readonly structural?: boolean;
  } = {},
): PathField => ({
  table,
  kind: "json",
  path,
  structural: true,
  ...extra,
});
const column = (table: string, name: string): PathField => ({
  table,
  kind: "column",
  column: name,
  structural: true,
});
const array = (
  table: string,
  jsonColumn: string,
  arrayPath: string,
  field: string,
  events?: EventTypes,
): PathField => ({
  table,
  kind: "array",
  column: jsonColumn,
  array: arrayPath,
  field,
  structural: true,
  ...(events === undefined ? {} : { events }),
});

const SUBAGENT_HANDLES = [
  "$.workflow.runHandles.transcriptDir",
  "$.workflow.runHandles.scriptPath",
] as const;

/** Every path the import rewrites; the planner scans exactly these. */
export const PATH_FIELDS: ReadonlyArray<PathField> = [
  json(THREADS_TABLE, "$.worktreePath"),
  column("projection_threads", "worktree_path"),
  json(RUNS_TABLE, "$.workspacePreparation.worktreePath"),
  array(RUNS_TABLE, "payload_json", "$.workspacePreparation.repositories", "path"),
  json(SCOPES_TABLE, "$.cwd"),
  json(SCOPES_TABLE, "$.repositoryPath"),
  json(SESSIONS_TABLE, "$.cwd"),
  json(PROVIDER_THREADS_TABLE, "$.nativeMetadata.cursorStoreCwd"),
  column(LAUNCH_WORKFLOWS_TABLE, "worktree_path"),
  ...["root", "real_root", "project_root", "anchor", "project_path"].map((name) =>
    column("task_folders", name),
  ),
  array("task_folders", "repositories_json", "$", "repositoryPath"),
  array("task_folders", "repositories_json", "$", "worktreePath"),
  column("projection_projects", "workspace_root"),
  array("projection_projects", "tracked_folders_json", "$", "path"),
  json(EVENTS_TABLE, "$.worktreePath", { events: THREAD_SNAPSHOT_EVENTS }),
  json(EVENTS_TABLE, "$.workspacePreparation.worktreePath", { events: RUN_EVENTS }),
  array(EVENTS_TABLE, "payload_json", "$.workspacePreparation.repositories", "path", RUN_EVENTS),
  json(EVENTS_TABLE, "$.cwd", { events: SCOPE_EVENTS }),
  json(EVENTS_TABLE, "$.repositoryPath", { events: SCOPE_EVENTS }),
  json(EVENTS_TABLE, "$.cwd", { events: SESSION_EVENTS }),
  json(EVENTS_TABLE, "$.nativeMetadata.cursorStoreCwd", { events: PROVIDER_THREAD_EVENTS }),
  json(EVENTS_TABLE, "$.workspaceRoot", { events: PROJECT_EVENTS }),
  array(EVENTS_TABLE, "payload_json", "$.trackedFolders", "path", PROJECT_EVENTS),
  ...SUBAGENT_HANDLES.map((path) =>
    json(EVENTS_TABLE, path, { events: SUBAGENT_EVENTS, structural: false }),
  ),
  json(EVENTS_TABLE, "$.viewedImagePath", {
    events: TURN_ITEM_EVENTS,
    where: `json_extract(payload_json, '$.type') = 'dynamic_tool'`,
    structural: false,
  }),
  ...SUBAGENT_HANDLES.map((path) => json(SUBAGENTS_TABLE, path, { structural: false })),
  json(TURN_ITEMS_TABLE, "$.viewedImagePath", {
    where: "type = 'dynamic_tool'",
    structural: false,
  }),
];

export const pathFieldWhere = (field: PathField, scope: string): string =>
  [scope, field.events?.where, field.where].filter((clause) => clause !== undefined).join(" AND ");

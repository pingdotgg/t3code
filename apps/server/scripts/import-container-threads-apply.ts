import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeURL from "node:url";
import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import { rebuildMessageSearch } from "../src/orchestration-v2/messageSearchIndex.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import {
  type ContainerPathMapRule,
  ensureOutsideSharedHome,
  mapStoredPath,
} from "./containerMigrationPaths.ts";
import {
  BINDINGS_TABLE,
  COPIED_PROJECTS,
  EVENTS_TABLE,
  IMPORTED_THREADS,
  PATH_FIELD_KEYS,
  PATH_FIELDS,
  type PathField,
  PROVIDER_THREADS_TABLE,
  RUNS_TABLE,
  SESSIONS_TABLE,
  SUBAGENTS_TABLE,
  THREADS_TABLE,
  errorMessage,
  eventScope,
  fillImportSessions,
  hasNonEmptyWal,
  insertTempIds,
  limitRecoveryThreadIds,
  loadImportThreads,
  pathFieldWhere,
  quote,
  tableExists,
  threadKeyedTables,
} from "./containerMigrationShared.ts";
import {
  type ContainerImportPlan,
  ImportContainerThreadsInputError,
  ImportContainerThreadsSchemaMismatchError,
  type PreparedContainerSource,
  immutableDatabaseUri,
} from "./import-container-threads.ts";
import { RECOVERY_KINDS } from "./migrate-dev-db.ts";

export class ImportContainerThreadsCollisionError extends Schema.TaggedError<ImportContainerThreadsCollisionError>()(
  "ImportContainerThreadsCollisionError",
  { kind: Schema.Literals(["thread", "event"]), ids: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The output already holds ${this.kind} ids this plan would import (${this.ids.join(", ")}). The plan is stale, or the volume was already imported into --mac.`;
  }
}

export class ImportContainerThreadsPlanError extends Schema.TaggedError<ImportContainerThreadsPlanError>()(
  "ImportContainerThreadsPlanError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `The plan cannot be applied: ${this.reason}`;
  }
}

export class ImportContainerThreadsResumableError extends Schema.TaggedError<ImportContainerThreadsResumableError>()(
  "ImportContainerThreadsResumableError",
  { threadIds: Schema.Array(Schema.String), kinds: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `${this.threadIds.length} imported threads would still resume by themselves (${this.kinds.join(", ")}), for example ${this.threadIds.slice(0, 3).join(", ")}. This is a bug in the neutralize step.`;
  }
}

export class ImportContainerThreadsCheckError extends Schema.TaggedError<ImportContainerThreadsCheckError>()(
  "ImportContainerThreadsCheckError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ImportContainerThreadsPhaseError extends Schema.TaggedError<ImportContainerThreadsPhaseError>()(
  "ImportContainerThreadsPhaseError",
  {
    phase: Schema.Literals(["neutralize", "copy", "merge", "verify", "stage"]),
    databasePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `import-container-threads failed during ${this.phase} on '${this.databasePath}': ${errorMessage(this.cause)}`;
  }
}

const isInfrastructureError = (error: unknown) =>
  SqlError.isSqlError(error) || PlatformError.isPlatformError(error);

const inPhase =
  (phase: ImportContainerThreadsPhaseError["phase"], databasePath: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((cause): E | ImportContainerThreadsPhaseError =>
        isInfrastructureError(cause)
          ? new ImportContainerThreadsPhaseError({ phase, databasePath, cause })
          : cause,
      ),
    );

const tableFailure = (table: string) =>
  Effect.mapError(
    (cause: unknown) =>
      new ImportContainerThreadsCheckError({ reason: `table ${table}: ${errorMessage(cause)}` }),
  );

const IMPORTED_FRAGMENT = (sql: SqlClient.SqlClient) => sql.literal(IMPORTED_THREADS);

const encodeProjectMap = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

const TURN_ITEM_COUNTS_TABLE = "orchestration_v2_projection_turn_item_counts";
const THREAD_ITEM_COUNTS_TABLE = "orchestration_v2_projection_thread_item_counts";
const CONTEXT_TRANSFERS_TABLE = "orchestration_v2_projection_context_transfers";

// Rows these tables hold belong to the source server's live state or to per-environment config.
// The counts tables are filled by triggers when the rows they count arrive, so copying them would
// count everything twice.
const NOT_COPIED_TABLES: ReadonlyArray<string> = [
  TURN_ITEM_COUNTS_TABLE,
  THREAD_ITEM_COUNTS_TABLE,
  "orchestration_v2_events",
  "orchestration_v2_command_receipts",
  "orchestration_v2_effect_outbox",
  "provider_session_runtime",
  "pending_settle_scripts",
  "scheduled_tasks",
  "workflow_steps",
];

const chunksOf = <A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> => {
  const chunks: Array<ReadonlyArray<A>> = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
};

// Open delegated-completion cohorts of the parent runs that await these subagent children.
const openParentCohorts = Effect.fn("openParentCohorts")(function* (
  children: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows: Array<{ child_thread_id: string; thread_id: string; run_id: string }> = [];
  for (const chunk of chunksOf(children, 500)) {
    rows.push(
      ...(yield* sql<{ child_thread_id: string; thread_id: string; run_id: string }>`
        SELECT DISTINCT task.child_thread_id AS child_thread_id, task.thread_id AS thread_id,
          task.run_id AS run_id
        FROM ${sql(SUBAGENTS_TABLE)} AS task
        JOIN ${sql(RUNS_TABLE)} AS parent ON parent.run_id = task.run_id
        WHERE task.child_thread_id IN ${sql.in(chunk)}
          AND json_extract(task.payload_json, '$.origin') = 'app_owned'
          AND json_extract(parent.payload_json, '$.delegatedCompletion.disposition') = 'open'`),
    );
  }
  return rows;
});

const assertNever = (value: never): never => {
  throw new Error(`Unhandled recovery kind ${String(value)}`);
};

/**
 * Imported threads a server started on this database would still resume by itself. Needs the
 * ProjectionStore over the database, which is the scratch copy or the finished output.
 */
export const importedResumableThreadIds = Effect.fn("importedResumableThreadIds")(function* (
  importThreadIds: ReadonlyArray<string>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const importSet = new Set(importThreadIds);

  const kindsByThread = new Map<string, Set<string>>();
  const found = (kind: string, threadId: string) => {
    const kinds = kindsByThread.get(threadId) ?? new Set<string>();
    kinds.add(kind);
    kindsByThread.set(threadId, kinds);
  };

  for (const kind of RECOVERY_KINDS) {
    const candidates = (yield* projections.getRecoveryThreadIds(kind)).filter((threadId) =>
      importSet.has(threadId),
    );
    switch (kind) {
      case "queued-runs":
        // The kind lists held queues too, but a held queue never starts.
        for (const threadId of candidates) {
          if (yield* projections.canStartQueuedRun(threadId)) found(kind, threadId);
        }
        break;
      case "subagent-results":
        // Startup only records the child's result when the parent's cohort is no longer open.
        for (const row of yield* openParentCohorts(candidates)) found(kind, row.child_thread_id);
        break;
      case "runtime":
      case "restart-continuations":
      case "delegated-completions":
      case "unread-steers":
        for (const threadId of candidates) found(kind, threadId);
        break;
      default:
        assertNever(kind);
    }
  }
  for (const threadId of yield* limitRecoveryThreadIds()) {
    if (importSet.has(threadId)) found("limit-recovery", threadId);
  }

  return {
    threadIds: [...kindsByThread.keys()].sort(),
    kinds: [...new Set([...kindsByThread.values()].flatMap((kinds) => [...kinds]))].sort(),
  };
});

const stoppedCohort = (cohort: OrchestrationV2Run["delegatedCompletion"]) =>
  ({
    disposition: cohort?.disposition === "disposed" ? "disposed" : "stopped",
    nextGeneration: cohort?.nextGeneration ?? 1,
    delivery: null,
  }) as const;

const TERMINAL_RUN_STATUSES = new Set(["completed", "interrupted", "failed", "cancelled"]);
const CLOSED_DELIVERY_STATES = new Set(["acknowledged", "delivered", "disposed"]);

interface ThreadWork {
  steers: boolean;
  cohortRunIds: Set<string>;
  limitRecovery: boolean;
}

/**
 * Puts every imported thread that would resume on its own into the state T3's startup recovery
 * leaves an interrupted run in. Runs on the scratch copy; nothing is removed.
 */
const neutralizeResumableThreads = Effect.fn("neutralizeResumableThreads")(function* (
  importThreadIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  yield* loadImportThreads(importThreadIds);
  const importSet = new Set(importThreadIds);
  const importedIn = (kind: ProjectionStore.ProjectionRecoveryKind) =>
    projections
      .getRecoveryThreadIds(kind)
      .pipe(Effect.map((list) => list.filter((threadId) => importSet.has(threadId))));

  const runtimeThreads = yield* importedIn("runtime");
  // T3's own boot recovery: cancels live runs, expires pending requests, stops sessions, holds queues.
  yield* recovery.reconcile("startup");

  const work = new Map<string, ThreadWork>();
  const workOf = (threadId: string) => {
    const existing = work.get(threadId);
    if (existing !== undefined) return existing;
    const created: ThreadWork = { steers: false, cohortRunIds: new Set(), limitRecovery: false };
    work.set(threadId, created);
    return created;
  };

  for (const threadId of yield* importedIn("unread-steers")) workOf(threadId).steers = true;
  for (const row of yield* sql<{ thread_id: string; run_id: string }>`
    SELECT thread_id, run_id FROM ${sql(RUNS_TABLE)}
    WHERE thread_id IN ${IMPORTED_FRAGMENT(sql)}
      AND CASE WHEN json_valid(payload_json)
        THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
        ELSE 0 END`) {
    workOf(row.thread_id).cohortRunIds.add(row.run_id);
  }
  for (const row of yield* openParentCohorts(yield* importedIn("subagent-results"))) {
    workOf(row.thread_id).cohortRunIds.add(row.run_id);
  }
  for (const threadId of yield* limitRecoveryThreadIds()) {
    if (importSet.has(threadId)) workOf(threadId).limitRecovery = true;
  }

  let unreadSteers = 0;
  let delegatedCohortsStopped = 0;
  let limitRecoveryCleared = 0;
  for (const rawThreadId of [...work.keys()].sort()) {
    const threadId = ThreadId.make(rawThreadId);
    const threadWork = work.get(rawThreadId)!;
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`command:container-import:neutralize:${threadId}`);
    const allocateEventId = () => ids.allocate.event({ threadId, commandId });
    const events: Array<OrchestrationV2DomainEvent> = [];

    if (threadWork.steers) {
      const records = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
        turnItemStatuses: ["pending"],
      });
      const runIds = [
        ...new Set(records.turnItems.flatMap((item) => (item.runId ? [item.runId] : []))),
      ];
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], { runIds });
      const terminalRunIds = new Set(
        runs.filter((run) => TERMINAL_RUN_STATUSES.has(run.status)).map((run) => run.id),
      );
      // Mirrors ProviderRuntimeRecoveryService's rule for a prompt the provider never received.
      let cancelled = 0;
      for (const item of records.turnItems) {
        if (
          item.type !== "user_message" ||
          item.runId === null ||
          !terminalRunIds.has(item.runId) ||
          (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer")
        ) {
          continue;
        }
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId,
          runId: item.runId,
          occurredAt: now,
          payload: {
            ...item,
            status: "cancelled",
            completedAt: now,
            inputIntent: "queued_turn",
            updatedAt: now,
          },
        });
        cancelled += 1;
      }
      if (cancelled > 0) unreadSteers += 1;
    }

    if (threadWork.cohortRunIds.size > 0) {
      const records = yield* projections.getThreadRecords(threadId, ["runs", "subagents"], {
        runIds: [...threadWork.cohortRunIds].map((runId) => RunId.make(runId)),
      });
      let stopped = 0;
      for (const run of records.runs) {
        if (!threadWork.cohortRunIds.has(run.id)) continue;
        // Mirrors Orchestrator.disposeDelegatedCompletionCohort with disposition "stopped".
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, delegatedCompletion: stoppedCohort(run.delegatedCompletion) },
        });
        stopped += 1;
        for (const task of records.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.runId !== run.id ||
            CLOSED_DELIVERY_STATES.has(task.completionDelivery?.state ?? "")
          ) {
            continue;
          }
          events.push({
            id: yield* allocateEventId(),
            type: "subagent.updated",
            threadId,
            ...(task.runId === null ? {} : { runId: task.runId }),
            nodeId: task.id,
            driver: task.driver,
            providerInstanceId: task.providerInstanceId,
            occurredAt: now,
            payload: {
              ...task,
              completionDelivery: { state: "disposed", observedByRunId: null },
              updatedAt: now,
            },
          });
        }
      }
      if (stopped > 0) delegatedCohortsStopped += 1;
    }

    if (threadWork.limitRecovery) {
      const records = yield* projections.getThreadRecords(threadId, []);
      // Usage-limit recovery re-arms from this field and would resume the thread on the Mac.
      events.push({
        id: yield* allocateEventId(),
        type: "thread.metadata-updated",
        threadId,
        providerInstanceId: records.thread.providerInstanceId,
        occurredAt: now,
        payload: { ...records.thread, limitRecovery: null, updatedAt: now },
      });
      limitRecoveryCleared += 1;
    }

    if (events.length > 0) {
      yield* eventSink.commitCommand({
        commandId,
        threadId,
        commandType: "container-import.neutralize",
        acceptedAt: now,
        events,
        effects: [],
      });
    }
  }

  return {
    runtime: runtimeThreads.length,
    unreadSteers,
    delegatedCohortsStopped,
    limitRecoveryCleared,
  };
});

const neutralizeLayer = (databasePath: string) =>
  ProviderRuntimeRecovery.layer.pipe(
    Layer.provideMerge(
      EventSink.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            EventStore.layer,
            ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
            EffectOutbox.layer,
            IdAllocator.layer,
          ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: databasePath }))),
        ),
      ),
    ),
    Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
  );

const neutralizeScratchCopy = Effect.fn("neutralizeScratchCopy")(function* (
  importThreadIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const neutralized = yield* neutralizeResumableThreads(importThreadIds);
  const resumable = yield* importedResumableThreadIds(importThreadIds);
  if (resumable.threadIds.length > 0) {
    return yield* new ImportContainerThreadsResumableError({
      threadIds: resumable.threadIds,
      kinds: resumable.kinds,
    });
  }
  const [held] = yield* sql<{ count: number }>`
    SELECT COUNT(*) AS count FROM ${sql(RUNS_TABLE)}
    WHERE thread_id IN ${IMPORTED_FRAGMENT(sql)} AND status = 'queued'
      AND json_extract(payload_json, '$.queueHeld') = 1`;
  return { neutralized, heldQueuedRuns: Number(held?.count ?? 0) };
});

const copyMacDatabase = Effect.fn("copyMacDatabase")(function* (macPath: string, out: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ATTACH DATABASE ${immutableDatabaseUri(macPath)} AS mac`;
  yield* sql`VACUUM mac INTO ${out}`;
  yield* sql`DETACH DATABASE mac`;
});

// Tables are found at run time so a table a newer migration adds is copied without a code change.
const classifyThreadTables = Effect.fn("classifyThreadTables")(function* () {
  const names = (yield* threadKeyedTables("src")).filter((name) => name !== SESSIONS_TABLE);
  const copied = names.filter((name) => !NOT_COPIED_TABLES.includes(name));
  // The threads table goes first: the search triggers read the thread row.
  copied.sort((left, right) =>
    left === THREADS_TABLE ? -1 : right === THREADS_TABLE ? 1 : left < right ? -1 : 1,
  );
  return {
    copied,
    notCopied: names.filter((name) => NOT_COPIED_TABLES.includes(name)),
  };
});

const tableColumns = Effect.fn("tableColumns")(function* (schema: string, table: string) {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ name: string }>`
    SELECT name FROM pragma_table_info(${table}, ${schema}) ORDER BY cid`).map((row) => row.name);
});

interface PathValue {
  readonly value: string;
  readonly count: number;
}

const stagePathRewrites = Effect.fn("stagePathRewrites")(function* (
  rules: ReadonlyArray<ContainerPathMapRule>,
  label: string,
  structural: boolean,
  values: ReadonlyArray<PathValue>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM temp.path_rewrite`;
  let changed = 0;
  let unmatched = 0;
  for (const { value, count } of values) {
    if (!value.startsWith("/")) continue;
    const hit = mapStoredPath(rules, value);
    if (hit === undefined) {
      if (structural) {
        return yield* new ImportContainerThreadsPlanError({
          reason: `no path-map rule matches '${value}' in ${label}.`,
        });
      }
      unmatched += count;
      continue;
    }
    if (hit.rewritten === value) continue;
    yield* sql`INSERT OR IGNORE INTO temp.path_rewrite (old, new) VALUES (${value}, ${hit.rewritten})`;
    changed += 1;
  }
  return { changed, unmatched };
});

const rewriteColumn = Effect.fn("rewriteColumn")(function* (
  rules: ReadonlyArray<ContainerPathMapRule>,
  input: {
    readonly table: string;
    readonly column: string;
    readonly where: string;
    readonly structural: boolean;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const column = quote(input.column);
  const values = yield* sql.unsafe<{ value: string; count: number }>(
    `SELECT ${column} AS value, COUNT(*) AS count FROM ${input.table}
     WHERE ${input.where} AND ${column} LIKE '/%' GROUP BY ${column}`,
  );
  const counts = yield* stagePathRewrites(
    rules,
    `${input.table} ${input.column}`,
    input.structural,
    values.map((row) => ({ value: row.value, count: Number(row.count) })),
  );
  if (counts.changed === 0) return counts;
  yield* sql.unsafe(
    `UPDATE ${input.table}
     SET ${column} = (SELECT new FROM temp.path_rewrite WHERE old = ${column})
     WHERE ${input.where} AND ${column} IN (SELECT old FROM temp.path_rewrite)`,
  );
  return counts;
});

const rewriteJsonField = Effect.fn("rewriteJsonField")(function* (
  rules: ReadonlyArray<ContainerPathMapRule>,
  input: {
    readonly table: string;
    readonly path: string;
    readonly where: string;
    readonly structural: boolean;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const values = yield* sql.unsafe<{ value: string; count: number }>(
    `SELECT json_extract(payload_json, ?) AS value, COUNT(*) AS count FROM ${input.table}
     WHERE ${input.where} AND json_type(payload_json, ?) = 'text' GROUP BY value`,
    [input.path, input.path],
  );
  const counts = yield* stagePathRewrites(
    rules,
    `${input.table} ${input.path}`,
    input.structural,
    values.map((row) => ({ value: row.value, count: Number(row.count) })),
  );
  if (counts.changed === 0) return counts;
  yield* sql.unsafe(
    `UPDATE ${input.table}
     SET payload_json = json_set(payload_json, ?,
       (SELECT new FROM temp.path_rewrite WHERE old = json_extract(payload_json, ?)))
     WHERE ${input.where} AND json_type(payload_json, ?) = 'text'
       AND json_extract(payload_json, ?) IN (SELECT old FROM temp.path_rewrite)`,
    [input.path, input.path, input.path, input.path],
  );
  return counts;
});

// Array elements are few, so each row is read and its changed elements are set one path at a time.
const rewriteJsonArrayField = Effect.fn("rewriteJsonArrayField")(function* (
  rules: ReadonlyArray<ContainerPathMapRule>,
  input: {
    readonly table: string;
    readonly keyColumn: string;
    readonly jsonColumn: string;
    readonly arrayPath: string;
    readonly field: string;
    readonly where: string;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const key = quote(input.keyColumn);
  const column = quote(input.jsonColumn);
  const rows = yield* sql.unsafe<{ k: string | number; idx: number; value: string }>(
    `SELECT t.k AS k, e.key AS idx, json_extract(e.value, ?) AS value
     FROM (SELECT ${key} AS k, ${column} AS j FROM ${input.table}
           WHERE ${input.where} AND json_type(${column}, ?) = 'array') AS t,
          json_each(t.j, ?) AS e
     WHERE json_type(e.value, ?) = 'text'`,
    [`$.${input.field}`, input.arrayPath, input.arrayPath, `$.${input.field}`],
  );
  const updates = new Map<string | number, Array<[string, string]>>();
  for (const row of rows) {
    if (!row.value.startsWith("/")) continue;
    const hit = mapStoredPath(rules, row.value);
    if (hit === undefined) {
      return yield* new ImportContainerThreadsPlanError({
        reason: `no path-map rule matches '${row.value}' in ${input.table} ${input.arrayPath}[*].${input.field}.`,
      });
    }
    if (hit.rewritten === row.value) continue;
    const list = updates.get(row.k) ?? [];
    list.push([`${input.arrayPath}[${row.idx}].${input.field}`, hit.rewritten]);
    updates.set(row.k, list);
  }
  for (const [rowKey, entries] of updates) {
    yield* sql.unsafe(
      `UPDATE ${input.table}
       SET ${column} = json_set(${column}${entries.map(() => ", ?, ?").join("")})
       WHERE ${key} = ?`,
      [...entries.flat(), rowKey],
    );
  }
  return { changed: updates.size, unmatched: 0 };
});

const rewritePathField = (
  rules: ReadonlyArray<ContainerPathMapRule>,
  field: PathField,
  target: { readonly table: string; readonly where: string },
) => {
  const where = pathFieldWhere(field, target.where);
  switch (field.kind) {
    case "json":
      return rewriteJsonField(rules, {
        table: target.table,
        path: field.path,
        where,
        structural: field.structural,
      });
    case "column":
      return rewriteColumn(rules, {
        table: target.table,
        column: field.column,
        where,
        structural: field.structural,
      });
    case "array":
      return rewriteJsonArrayField(rules, {
        table: target.table,
        keyColumn: PATH_FIELD_KEYS[field.table] as string,
        jsonColumn: field.column,
        arrayPath: field.array,
        field: field.field,
        where,
      });
  }
};

const rewritePaths = Effect.fn("rewritePaths")(function* (
  rules: ReadonlyArray<ContainerPathMapRule>,
  targets: ReadonlyMap<string, { readonly table: string; readonly where: string }>,
) {
  let unmatched = 0;
  for (const field of PATH_FIELDS) {
    const target = targets.get(field.table);
    if (target === undefined) continue;
    unmatched += (yield* rewritePathField(rules, field, target)).unmatched;
  }
  return unmatched;
});

const requireProjects = Effect.fn("requireProjects")(function* (plan: ContainerImportPlan) {
  const sql = yield* SqlClient.SqlClient;
  const imported = new Set(
    plan.projects
      .filter((project) => project.action === "import")
      .map((project) => project.sourceProjectId),
  );
  for (const project of plan.projects) {
    if (project.action === "map-existing") {
      const [active] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM main.projection_projects
        WHERE project_id = ${project.macProjectId} AND deleted_at IS NULL`;
      if (Number(active?.count ?? 0) === 0) {
        return yield* new ImportContainerThreadsPlanError({
          reason: `project ${project.sourceProjectId} maps onto Mac project ${project.macProjectId}, which is missing or deleted in the output.`,
        });
      }
    } else if (project.action === "merge-into-imported" && !imported.has(project.macProjectId)) {
      return yield* new ImportContainerThreadsPlanError({
        reason: `project ${project.sourceProjectId} merges into ${project.macProjectId}, which this plan does not import.`,
      });
    }
  }
});

const insertWithColumns = Effect.fn("insertWithColumns")(function* (input: {
  readonly table: string;
  readonly from: string;
  readonly where: string;
  readonly expressions?: Readonly<Record<string, string>>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* tableColumns("main", input.table);
  const names = columns.map(quote).join(", ");
  const values = columns.map((name) => input.expressions?.[name] ?? quote(name)).join(", ");
  yield* sql.unsafe(
    `INSERT INTO main.${quote(input.table)} (${names}) SELECT ${values} FROM ${input.from} WHERE ${input.where}`,
  );
});

const mergeIntoOutput = Effect.fn("mergeIntoOutput")(function* (input: {
  readonly plan: ContainerImportPlan;
  readonly prepared: PreparedContainerSource;
}) {
  const { plan, prepared } = input;
  const sql = yield* SqlClient.SqlClient;
  const rules = plan.pathMapRules;

  yield* sql`ATTACH DATABASE ${`${NodeURL.pathToFileURL(prepared.databasePath).href}?mode=ro`} AS src`;
  yield* sql`CREATE TEMP TABLE copied_projects (project_id TEXT PRIMARY KEY)`;
  yield* sql`CREATE TEMP TABLE project_map (source_id TEXT PRIMARY KEY, mac_id TEXT NOT NULL)`;
  yield* sql`CREATE TEMP TABLE sequence_map (old_sequence INTEGER PRIMARY KEY, new_sequence INTEGER NOT NULL)`;
  yield* sql`CREATE TEMP TABLE path_rewrite (old TEXT PRIMARY KEY, new TEXT NOT NULL)`;
  yield* sql`CREATE TEMP TABLE import_sessions (provider_session_id TEXT PRIMARY KEY)`;
  yield* sql`CREATE TEMP TABLE inserted_sessions (provider_session_id TEXT PRIMARY KEY)`;
  yield* loadImportThreads(plan.threads.importThreadIds);

  const stats = yield* sql.withTransaction(
    Effect.gen(function* () {
      const projectMap = yield* encodeProjectMap(
        plan.projects.map((project) => [project.sourceProjectId, project.macProjectId] as const),
      );
      yield* sql`INSERT INTO temp.project_map (source_id, mac_id)
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${projectMap})`;
      yield* insertTempIds(
        "copied_projects",
        "project_id",
        plan.projects
          .filter((project) => project.action === "import")
          .map((project) => project.sourceProjectId),
      );
      let unmatchedSemiStructural = 0;

      const existingThreads = yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM main.${sql(THREADS_TABLE)}
        WHERE thread_id IN ${IMPORTED_FRAGMENT(sql)} ORDER BY thread_id LIMIT 20`;
      if (existingThreads.length > 0) {
        return yield* new ImportContainerThreadsCollisionError({
          kind: "thread",
          ids: existingThreads.map((row) => row.thread_id),
        });
      }
      const existingEvents = yield* sql.unsafe<{ event_id: string }>(
        `SELECT e.event_id AS event_id FROM src.${EVENTS_TABLE} e
         WHERE ${eventScope("e")}
           AND EXISTS (SELECT 1 FROM main.${EVENTS_TABLE} m WHERE m.event_id = e.event_id)
         ORDER BY e.event_id LIMIT 20`,
      );
      if (existingEvents.length > 0) {
        return yield* new ImportContainerThreadsCollisionError({
          kind: "event",
          ids: existingEvents.map((row) => row.event_id),
        });
      }

      yield* requireProjects(plan);

      // Projects: only "import" projects get a row; the others reuse an id the output already has.
      if (plan.projects.some((project) => project.action === "import")) {
        yield* sql.unsafe(
          `CREATE TEMP TABLE project_stage AS
           SELECT * FROM src.projection_projects WHERE project_id IN ${COPIED_PROJECTS}`,
        );
        unmatchedSemiStructural += yield* rewritePaths(
          rules,
          new Map([["projection_projects", { table: "temp.project_stage", where: "1" }]]),
        );
        yield* insertWithColumns({
          table: "projection_projects",
          from: "temp.project_stage",
          where: "1",
        });
      }

      const tables = yield* classifyThreadTables();
      for (const table of tables.copied) {
        yield* insertWithColumns({
          table,
          from: `src.${quote(table)}`,
          where: `thread_id IN ${IMPORTED_THREADS}`,
        }).pipe(tableFailure(table));
      }
      const notCopied: Record<string, number> = {};
      for (const table of tables.notCopied) {
        const [row] = yield* sql.unsafe<{ count: number }>(
          `SELECT COUNT(*) AS count FROM src.${quote(table)} WHERE thread_id IN ${IMPORTED_THREADS}`,
        );
        if (Number(row?.count ?? 0) > 0) notCopied[table] = Number(row?.count);
      }

      yield* fillImportSessions(IMPORTED_FRAGMENT(sql));
      const skippedSessions = (yield* sql<{ provider_session_id: string }>`
        SELECT provider_session_id FROM temp.import_sessions
        WHERE provider_session_id IN (SELECT provider_session_id FROM main.${sql(SESSIONS_TABLE)})
        ORDER BY provider_session_id`).map((row) => row.provider_session_id);
      yield* sql`INSERT INTO temp.inserted_sessions (provider_session_id)
        SELECT provider_session_id FROM src.${sql(SESSIONS_TABLE)}
        WHERE provider_session_id IN (SELECT provider_session_id FROM temp.import_sessions)
          AND provider_session_id NOT IN (SELECT provider_session_id FROM main.${sql(SESSIONS_TABLE)})`;
      const live = yield* sql<{ provider_session_id: string; status: string }>`
        SELECT provider_session_id, status FROM src.${sql(SESSIONS_TABLE)}
        WHERE provider_session_id IN (SELECT provider_session_id FROM temp.inserted_sessions)
          AND status NOT IN ('stopped', 'error') ORDER BY provider_session_id LIMIT 1`;
      if (live[0] !== undefined) {
        return yield* new ImportContainerThreadsPlanError({
          reason: `provider session ${live[0].provider_session_id} is still '${live[0].status}' after neutralizing.`,
        });
      }
      yield* insertWithColumns({
        table: SESSIONS_TABLE,
        from: `src.${quote(SESSIONS_TABLE)}`,
        where: "provider_session_id IN (SELECT provider_session_id FROM temp.inserted_sessions)",
        expressions: {
          thread_id: `CASE WHEN thread_id IN ${IMPORTED_THREADS} THEN thread_id ELSE NULL END`,
        },
      }).pipe(tableFailure(SESSIONS_TABLE));

      yield* insertWithColumns({
        table: CONTEXT_TRANSFERS_TABLE,
        from: `src.${quote(CONTEXT_TRANSFERS_TABLE)}`,
        where: `source_thread_id IN ${IMPORTED_THREADS} AND target_thread_id IN ${IMPORTED_THREADS}`,
      }).pipe(tableFailure(CONTEXT_TRANSFERS_TABLE));
      const [transfersLeft] = yield* sql.unsafe<{ count: number }>(
        `SELECT COUNT(*) AS count FROM src.${quote(CONTEXT_TRANSFERS_TABLE)}
         WHERE (source_thread_id IN ${IMPORTED_THREADS} OR target_thread_id IN ${IMPORTED_THREADS})
           AND NOT (source_thread_id IN ${IMPORTED_THREADS} AND target_thread_id IN ${IMPORTED_THREADS})`,
      );

      // Task folders: a folder the output already has for the mapped root stays as the Mac wrote it.
      let skippedTaskFolders = 0;
      if (yield* tableExists("src", "task_folders")) {
        yield* sql.unsafe(
          `CREATE TEMP TABLE task_folder_stage AS
           SELECT * FROM src.task_folders WHERE project_id IN (SELECT source_id FROM temp.project_map)`,
        );
        unmatchedSemiStructural += yield* rewritePaths(
          rules,
          new Map([["task_folders", { table: "temp.task_folder_stage", where: "1" }]]),
        );
        const [existing] = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM temp.task_folder_stage
          WHERE root IN (SELECT root FROM main.task_folders)`;
        skippedTaskFolders = Number(existing?.count ?? 0);
        yield* sql`DELETE FROM temp.task_folder_stage WHERE root IN (SELECT root FROM main.task_folders)`;
        yield* sql`UPDATE temp.task_folder_stage
          SET project_id = (SELECT mac_id FROM temp.project_map WHERE source_id = project_id)`;
        yield* insertWithColumns({
          table: "task_folders",
          from: "temp.task_folder_stage",
          where: "1",
        });
      }

      const [highest] = yield* sql<{ base: number }>`
        SELECT MAX(
          COALESCE((SELECT MAX(sequence) FROM main.orchestration_events), 0),
          COALESCE((SELECT seq FROM main.sqlite_sequence WHERE name = 'orchestration_events'), 0)
        ) AS base`;
      const base = Number(highest?.base ?? 0);
      yield* sql.unsafe(
        `INSERT INTO temp.sequence_map (old_sequence, new_sequence)
         SELECT e.sequence, ${base} + ROW_NUMBER() OVER (ORDER BY e.sequence)
         FROM src.${EVENTS_TABLE} e WHERE ${eventScope("e")}`,
      );
      const eventColumns = yield* tableColumns("main", EVENTS_TABLE);
      yield* sql
        .unsafe(
          `INSERT INTO main.${EVENTS_TABLE} (${eventColumns.map(quote).join(", ")})
         SELECT ${eventColumns.map((name) => (name === "sequence" ? "m.new_sequence" : `e.${quote(name)}`)).join(", ")}
         FROM src.${EVENTS_TABLE} e JOIN temp.sequence_map m ON m.old_sequence = e.sequence
         ORDER BY m.new_sequence`,
        )
        .pipe(tableFailure(EVENTS_TABLE));
      const [eventCount] = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM temp.sequence_map`;
      const importedEvents = Number(eventCount?.count ?? 0);

      // Later events borrow a prompt from an anchor event by its global sequence.
      const [unanchored] = yield* sql.unsafe<{ event_id: string }>(
        `SELECT event_id FROM main.${EVENTS_TABLE}
         WHERE sequence > ${base} AND event_type IN ('subagent.updated', 'turn-item.updated')
           AND json_type(payload_json, '$.promptSequence') = 'integer'
           AND json_extract(payload_json, '$.promptSequence') NOT IN (SELECT old_sequence FROM temp.sequence_map)
         LIMIT 1`,
      );
      if (unanchored !== undefined) {
        return yield* new ImportContainerThreadsPlanError({
          reason: `event ${unanchored.event_id} borrows its prompt from an event the source no longer holds.`,
        });
      }
      yield* sql.unsafe(
        `UPDATE main.${EVENTS_TABLE}
         SET payload_json = json_set(payload_json, '$.promptSequence',
           (SELECT new_sequence FROM temp.sequence_map
            WHERE old_sequence = json_extract(payload_json, '$.promptSequence')))
         WHERE sequence > ${base} AND event_type IN ('subagent.updated', 'turn-item.updated')
           AND json_type(payload_json, '$.promptSequence') = 'integer'`,
      );

      const remapped = "(SELECT source_id FROM temp.project_map WHERE source_id <> mac_id)";
      for (const table of tables.copied) {
        const columns = yield* tableColumns("main", table);
        if (!columns.includes("project_id")) continue;
        yield* sql.unsafe(
          `UPDATE main.${quote(table)}
           SET project_id = (SELECT mac_id FROM temp.project_map WHERE source_id = project_id)
           WHERE thread_id IN ${IMPORTED_THREADS} AND project_id IN ${remapped}`,
        );
        if (columns.includes("payload_json")) {
          yield* sql.unsafe(
            `UPDATE main.${quote(table)}
             SET payload_json = json_set(payload_json, '$.projectId',
               (SELECT mac_id FROM temp.project_map WHERE source_id = json_extract(payload_json, '$.projectId')))
             WHERE thread_id IN ${IMPORTED_THREADS} AND json_extract(payload_json, '$.projectId') IN ${remapped}`,
          );
        }
      }
      yield* sql.unsafe(
        `UPDATE main.${EVENTS_TABLE}
         SET payload_json = json_set(payload_json, '$.projectId',
           (SELECT mac_id FROM temp.project_map WHERE source_id = json_extract(payload_json, '$.projectId')))
         WHERE sequence > ${base} AND json_extract(payload_json, '$.projectId') IN ${remapped}`,
      );

      const inThreads = `thread_id IN ${IMPORTED_THREADS}`;
      unmatchedSemiStructural += yield* rewritePaths(
        rules,
        new Map([
          ...tables.copied.map(
            (table) => [table, { table: `main.${quote(table)}`, where: inThreads }] as const,
          ),
          [
            SESSIONS_TABLE,
            {
              table: `main.${quote(SESSIONS_TABLE)}`,
              where:
                "provider_session_id IN (SELECT provider_session_id FROM temp.inserted_sessions)",
            },
          ],
          [EVENTS_TABLE, { table: `main.${quote(EVENTS_TABLE)}`, where: `sequence > ${base}` }],
        ]),
      );

      // The 'thread-projections' mark is the last projected sequence; the copied events are projected.
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO main.orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('thread-projections', ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${base + importedEvents}, ${now})
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = MAX(last_sequence, excluded.last_sequence),
          updated_at = excluded.updated_at`;

      // The index is keyed by message rowid and the inserts above gave the messages new rowids.
      yield* rebuildMessageSearch(sql);

      return {
        sequenceBase: base,
        importedEvents,
        skippedSessions,
        skippedContextTransfers: Number(transfersLeft?.count ?? 0),
        skippedTaskFolders,
        notCopied,
        unmatchedSemiStructural,
      };
    }),
  );
  yield* sql`DETACH DATABASE src`;
  return stats;
});

const verifyMergedDatabase = Effect.fn("verifyMergedDatabase")(function* (input: {
  readonly plan: ContainerImportPlan;
  readonly prepared: PreparedContainerSource;
}) {
  const { plan, prepared } = input;
  const sql = yield* SqlClient.SqlClient;
  const importCount = plan.threads.importThreadIds.length;
  yield* sql`ATTACH DATABASE ${`${NodeURL.pathToFileURL(prepared.databasePath).href}?mode=ro`} AS src`;
  yield* loadImportThreads(plan.threads.importThreadIds);

  const integrity = yield* sql.unsafe<Record<string, string>>("PRAGMA integrity_check");
  const problems = integrity.map((row) => Object.values(row)[0]).filter((line) => line !== "ok");
  if (integrity.length !== 1 || problems.length > 0) {
    return yield* new ImportContainerThreadsCheckError({
      reason: `integrity_check failed: ${problems.slice(0, 3).join("; ")}`,
    });
  }
  const foreignKeys = yield* sql.unsafe<{ table: string }>("PRAGMA foreign_key_check");
  if (foreignKeys.length > 0) {
    return yield* new ImportContainerThreadsCheckError({
      reason: `foreign_key_check found ${foreignKeys.length} violations, first in ${foreignKeys[0]?.table}`,
    });
  }

  const [present] = yield* sql<{ count: number }>`
    SELECT COUNT(*) AS count FROM main.${sql(THREADS_TABLE)} WHERE thread_id IN ${IMPORTED_FRAGMENT(sql)}`;
  const [created] = yield* sql<{ count: number }>`
    SELECT COUNT(DISTINCT stream_id) AS count FROM main.orchestration_events
    WHERE aggregate_kind = 'thread' AND event_type = 'thread.created'
      AND stream_id IN ${IMPORTED_FRAGMENT(sql)}`;
  if (Number(present?.count ?? 0) !== importCount || Number(created?.count ?? 0) !== importCount) {
    return yield* new ImportContainerThreadsCheckError({
      reason: `expected ${importCount} imported threads with a thread.created event, found ${present?.count} threads and ${created?.count} created events`,
    });
  }

  const tables = yield* classifyThreadTables();
  const countRows = (schema: string, table: string, what: string) =>
    `SELECT thread_id, ${what} AS n FROM ${schema}.${quote(table)}
     WHERE thread_id IN ${IMPORTED_THREADS} GROUP BY thread_id`;
  const compare = Effect.fn("compareCounts")(function* (
    label: string,
    left: string,
    right: string,
  ) {
    for (const [from, without] of [
      [left, right],
      [right, left],
    ] as const) {
      const [diff] = yield* sql.unsafe<{ thread_id: string }>(
        `SELECT thread_id FROM (${from} EXCEPT ${without}) LIMIT 1`,
      );
      if (diff !== undefined) {
        return yield* new ImportContainerThreadsCheckError({
          reason: `${label} differs from the source for thread ${diff.thread_id}`,
        });
      }
    }
  });
  for (const table of [...tables.copied, TURN_ITEM_COUNTS_TABLE, THREAD_ITEM_COUNTS_TABLE]) {
    const counts = table === TURN_ITEM_COUNTS_TABLE || table === THREAD_ITEM_COUNTS_TABLE;
    const what = counts ? "SUM(item_count)" : "COUNT(*)";
    yield* compare(`table ${table}`, countRows("src", table, what), countRows("main", table, what));
  }
  const streamCounts = (schema: string) =>
    `SELECT stream_id AS thread_id, COUNT(*) AS n FROM ${schema}.${EVENTS_TABLE}
     WHERE aggregate_kind = 'thread' AND stream_id IN ${IMPORTED_THREADS} GROUP BY stream_id`;
  yield* compare("thread event stream", streamCounts("src"), streamCounts("main"));

  const [missingSession] = yield* sql<{ provider_session_id: string }>`
    SELECT provider_session_id FROM (
      SELECT provider_session_id FROM main.${sql(BINDINGS_TABLE)} WHERE thread_id IN ${IMPORTED_FRAGMENT(sql)}
      UNION
      SELECT provider_session_id FROM main.${sql(PROVIDER_THREADS_TABLE)}
      WHERE thread_id IN ${IMPORTED_FRAGMENT(sql)} AND provider_session_id IS NOT NULL
    ) WHERE provider_session_id NOT IN (SELECT provider_session_id FROM main.${sql(SESSIONS_TABLE)})
    LIMIT 1`;
  if (missingSession !== undefined) {
    return yield* new ImportContainerThreadsCheckError({
      reason: `provider session ${missingSession.provider_session_id} is referenced but missing`,
    });
  }
  yield* sql`DETACH DATABASE src`;
});

const resumableOnOutput = Effect.fn("resumableOnOutput")(function* (
  importThreadIds: ReadonlyArray<string>,
) {
  const resumable = yield* importedResumableThreadIds(importThreadIds);
  if (resumable.threadIds.length > 0) {
    return yield* new ImportContainerThreadsResumableError({
      threadIds: resumable.threadIds,
      kinds: resumable.kinds,
    });
  }
});

// WAL mode is what a T3 server boots a database in; truncating leaves no -wal for the next --mac.
const settleJournal = Effect.fn("settleJournal")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe("PRAGMA journal_mode = WAL").unprepared;
  yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").unprepared;
});

const removeOutputs = Effect.fn("removeOutputs")(function* (out: string, attachmentsDir: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const target of [out, `${out}-wal`, `${out}-shm`, attachmentsDir]) {
    yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore);
  }
});

const stageAttachments = Effect.fn("stageAttachments")(function* (
  plan: ContainerImportPlan,
  attachmentsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  for (const file of plan.attachments.files) {
    if (path.basename(file.name) !== file.name) {
      return yield* new ImportContainerThreadsCheckError({
        reason: `attachment name '${file.name}' is not a plain file name`,
      });
    }
    yield* fs.copyFile(
      path.join(plan.inputs.sourceAttachments, file.name),
      path.join(attachmentsDir, file.name),
    );
  }
  return plan.attachments.files.length;
});

export interface WriteMergedDatabaseInput {
  readonly plan: ContainerImportPlan;
  readonly prepared: PreparedContainerSource;
  readonly out: string;
}

export interface WriteMergedDatabaseOptions {
  /** Test override for the directory outputs must never target. */
  readonly sharedHome?: string | undefined;
}

/**
 * Writes a new database: a copy of the plan's --mac plus every planned thread family. Neutralizing
 * and merging read the run's scratch copy of the volume, so the inputs are never opened for writing.
 */
export const writeMergedDatabase = Effect.fn("writeMergedDatabase")(function* (
  input: WriteMergedDatabaseInput,
  options: WriteMergedDatabaseOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { plan, prepared } = input;
  const out = path.resolve(input.out);
  const attachmentsDir = `${out}.attachments`;
  const importThreadIds = plan.threads.importThreadIds;

  yield* ensureOutsideSharedHome(out, { role: "out", sharedHome: options.sharedHome });
  yield* ensureOutsideSharedHome(attachmentsDir, {
    role: "attachments-out",
    sharedHome: options.sharedHome,
  });
  for (const target of [out, `${out}-wal`, `${out}-shm`, attachmentsDir]) {
    if (yield* fs.exists(target)) {
      return yield* new ImportContainerThreadsInputError({
        role: "out",
        path: target,
        reason: "output-exists",
      });
    }
  }
  if (prepared.macRecordedLatest !== prepared.buildLatest) {
    return yield* new ImportContainerThreadsSchemaMismatchError({
      role: "mac",
      databasePath: plan.inputs.mac.path,
      recordedLatest: prepared.macRecordedLatest,
      buildLatest: prepared.buildLatest,
      firstDifference: `the Mac database is at migration ${prepared.macRecordedLatest}, this checkout at ${prepared.buildLatest}`,
    });
  }

  const { neutralized, heldQueuedRuns } = yield* neutralizeScratchCopy(importThreadIds).pipe(
    Effect.provide(neutralizeLayer(prepared.databasePath)),
    inPhase("neutralize", prepared.databasePath),
  );

  return yield* Effect.gen(function* () {
    yield* copyMacDatabase(plan.inputs.mac.path, out).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
      inPhase("copy", out),
    );
    yield* fs.chmod(out, 0o600);

    const stats = yield* mergeIntoOutput({ plan, prepared }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: out })),
      inPhase("merge", out),
    );
    yield* verifyMergedDatabase({ plan, prepared }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: out })),
      inPhase("verify", out),
    );
    yield* resumableOnOutput(importThreadIds).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: out })),
        ),
      ),
      inPhase("verify", out),
    );
    yield* settleJournal().pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: out })),
      inPhase("verify", out),
    );
    yield* fs.chmod(out, 0o600);
    if (yield* hasNonEmptyWal(out)) {
      return yield* new ImportContainerThreadsCheckError({
        reason: `a non-empty -wal is left beside ${out}`,
      });
    }

    const stagedAttachments = plan.attachments.checked
      ? yield* stageAttachments(plan, attachmentsDir).pipe(inPhase("stage", attachmentsDir))
      : 0;

    return {
      ...stats,
      databasePath: out,
      attachmentsDir: plan.attachments.checked ? attachmentsDir : null,
      importedThreads: importThreadIds.length,
      importedProjects: plan.projects.filter((project) => project.action === "import").length,
      neutralized,
      heldQueuedRuns,
      failedLatestRunThreads: plan.resumable.other.filter(
        (entry) => entry.reason === "failed-latest-run",
      ).length,
      stagedAttachments,
    };
  }).pipe(Effect.onError(() => removeOutputs(out, attachmentsDir)));
});

export const formatMergedDatabase = (
  result: Effect.Success<ReturnType<typeof writeMergedDatabase>>,
  plan: ContainerImportPlan,
): string => {
  const notCopied = Object.entries(result.notCopied);
  const lines = [
    "",
    `Merged database written: ${result.databasePath}`,
    `  ${result.importedThreads} of ${plan.threads.importThreadIds.length} planned threads imported`,
    `  ${result.importedProjects} projects imported, ${result.importedEvents} events appended after sequence ${result.sequenceBase}`,
    `  Neutralized: ${result.neutralized.runtime} running or live threads, ${result.neutralized.unreadSteers} unread steers, ${result.neutralized.delegatedCohortsStopped} delegated completions, ${result.neutralized.limitRecoveryCleared} usage-limit recoveries; ${result.heldQueuedRuns} queued runs held`,
    `  ${result.failedLatestRunThreads} threads have a failed latest run; usage-limit recovery re-arms only inside its own window`,
    `  Skipped: ${result.skippedSessions.length} shared provider sessions (the Mac's stay), ${result.skippedContextTransfers} context transfers, ${result.skippedTaskFolders} task folders`,
    `  ${result.unmatchedSemiStructural} subagent or image paths matched no path-map rule and stay as written`,
    notCopied.length === 0
      ? "  Not copied: nothing"
      : `  Not copied: ${notCopied.map(([table, count]) => `${table} ${count}`).join(", ")}`,
    result.attachmentsDir === null
      ? "  Attachments: not checked, none staged"
      : `  ${result.stagedAttachments} attachment files staged in ${result.attachmentsDir}`,
    "",
    "Next volume: pass this file as --mac",
    "Terminal scrollback is not migrated",
  ];
  return lines.join("\n");
};

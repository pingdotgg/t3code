import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  isLiveSubagentShell,
  type GoalWatchdogEventKind,
  type GoalWatchdogStatus,
  type GoalWatchdogThreadState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type {
  GoalWatchdogChildSnapshot,
  GoalWatchdogMonitorSnapshot,
  GoalWatchdogRecord,
  GoalWatchdogRunSnapshot,
} from "./GoalWatchdogLogic.ts";

const MAX_AUDIT_EVENTS_PER_THREAD = 50;

export class GoalWatchdogStoreError extends Schema.TaggedError<GoalWatchdogStoreError>()(
  "GoalWatchdogStoreError",
  {
    operation: Schema.String,
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Goal watchdog store ${this.operation} failed.`;
  }
}

interface GoalWatchdogRow {
  readonly thread_id: string;
  readonly enabled: number;
  readonly status: string;
  readonly continuation_count: number;
  readonly consecutive_stalls: number;
  readonly last_progress_fingerprint: string | null;
  readonly last_stall_reason: string | null;
  readonly enabled_at: string | null;
  readonly last_checked_at: string | null;
  readonly last_woken_at: string | null;
  readonly last_observed_run_id: string | null;
  readonly idle_since: string | null;
  readonly updated_at: string;
}

export interface GoalWatchdogAuditEvent {
  readonly id: number;
  readonly threadId: ThreadId;
  readonly kind: GoalWatchdogEventKind;
  readonly reason: string | null;
  readonly continuationCount: number;
  readonly consecutiveStalls: number;
  readonly createdAt: string;
}

interface GoalWatchdogEventRow {
  readonly id: number;
  readonly thread_id: string;
  readonly kind: string;
  readonly reason: string | null;
  readonly continuation_count: number;
  readonly consecutive_stalls: number;
  readonly created_at: string;
}

function formatProgressFingerprint(input: {
  readonly gitHead: string | null;
  readonly checkpointCount: number;
  readonly toolItemCount: number;
  readonly childRunCount: number;
  readonly childCount: number;
  readonly childSignature: string;
}): string {
  return JSON.stringify(input);
}

function rowToRecord(row: GoalWatchdogRow): GoalWatchdogRecord {
  const status = (
    row.status === "active" ||
    row.status === "completed" ||
    row.status === "cancelled" ||
    row.status === "stalled"
      ? row.status
      : "cancelled"
  ) as GoalWatchdogStatus;
  return {
    threadId: ThreadId.make(row.thread_id),
    enabled: row.enabled === 1,
    status,
    continuationCount: Math.max(0, row.continuation_count),
    consecutiveStalls: Math.max(0, row.consecutive_stalls),
    lastProgressFingerprint: row.last_progress_fingerprint,
    lastStallReason: row.last_stall_reason,
    enabledAt: row.enabled_at,
    lastCheckedAt: row.last_checked_at,
    lastWokenAt: row.last_woken_at,
    lastObservedRunId: row.last_observed_run_id,
    idleSince: row.idle_since,
    updatedAt: row.updated_at,
  };
}

export function recordToThreadState(record: GoalWatchdogRecord): GoalWatchdogThreadState {
  return {
    threadId: record.threadId,
    enabled: record.enabled,
    status: record.status,
    continuationCount: NonNegativeInt.make(record.continuationCount),
    consecutiveStalls: NonNegativeInt.make(record.consecutiveStalls),
    lastStallReason: record.lastStallReason,
    enabledAt: record.enabledAt === null ? null : IsoDateTime.make(record.enabledAt),
    lastCheckedAt: record.lastCheckedAt === null ? null : IsoDateTime.make(record.lastCheckedAt),
    lastWokenAt: record.lastWokenAt === null ? null : IsoDateTime.make(record.lastWokenAt),
    idleSince: record.idleSince === null ? null : IsoDateTime.make(record.idleSince),
    updatedAt: IsoDateTime.make(record.updatedAt),
  };
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readStringField(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function hasActivePullRequestWatch(threadPayload: Record<string, unknown>): boolean {
  const links = threadPayload.pullRequests;
  if (!Array.isArray(links)) return false;
  return links.some(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      "watch" in entry &&
      (entry as { readonly watch?: unknown }).watch != null,
  );
}

function resolveGitHead(
  spawnerOpt: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
  cwd: string | null,
): Effect.Effect<string | null> {
  if (!cwd || Option.isNone(spawnerOpt)) return Effect.succeed(null);
  const spawner = spawnerOpt.value;
  return spawner.string(ChildProcess.make("git", ["rev-parse", "HEAD"], { cwd })).pipe(
    Effect.timeout(Duration.seconds(2)),
    Effect.map((stdout) => {
      const trimmed = stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    }),
    Effect.orElseSucceed(() => null),
  );
}

export class GoalWatchdogStore extends Context.Service<
  GoalWatchdogStore,
  {
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<GoalWatchdogRecord | null, GoalWatchdogStoreError>;
    readonly listActive: () => Effect.Effect<
      ReadonlyArray<GoalWatchdogRecord>,
      GoalWatchdogStoreError
    >;
    readonly listAll: () => Effect.Effect<
      ReadonlyArray<GoalWatchdogRecord>,
      GoalWatchdogStoreError
    >;
    readonly setEnabled: (input: {
      readonly threadId: ThreadId;
      readonly enabled: boolean;
      readonly nowIso: string;
    }) => Effect.Effect<GoalWatchdogRecord, GoalWatchdogStoreError>;
    readonly recordWake: (input: {
      readonly threadId: ThreadId;
      readonly nextConsecutiveStalls: number;
      readonly nextFingerprint: string;
      readonly stallReason: string | null;
      readonly observedRunId: string | null;
      readonly nowIso: string;
    }) => Effect.Effect<GoalWatchdogRecord | null, GoalWatchdogStoreError>;
    readonly recordStop: (input: {
      readonly threadId: ThreadId;
      readonly status: "completed" | "cancelled";
      readonly reason: string;
      readonly nowIso: string;
    }) => Effect.Effect<GoalWatchdogRecord | null, GoalWatchdogStoreError>;
    readonly recordBackoff: (input: {
      readonly threadId: ThreadId;
      readonly consecutiveStalls: number;
      readonly reason: string;
      readonly nowIso: string;
    }) => Effect.Effect<GoalWatchdogRecord | null, GoalWatchdogStoreError>;
    readonly updateIdleState: (input: {
      readonly threadId: ThreadId;
      readonly idleSince: string | null;
      readonly nowIso: string;
    }) => Effect.Effect<void, GoalWatchdogStoreError>;
    readonly appendEvent: (input: {
      readonly threadId: ThreadId;
      readonly kind: GoalWatchdogEventKind;
      readonly reason: string | null;
      readonly continuationCount: number;
      readonly consecutiveStalls: number;
      readonly nowIso: string;
    }) => Effect.Effect<void, GoalWatchdogStoreError>;
    readonly listEvents: (
      threadId: ThreadId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<GoalWatchdogAuditEvent>, GoalWatchdogStoreError>;
    readonly readMonitorSnapshot: (input: {
      readonly threadId: ThreadId;
      readonly enabledAt: string | null;
    }) => Effect.Effect<GoalWatchdogMonitorSnapshot, GoalWatchdogStoreError>;
  }
>()("t3/goalWatchdog/GoalWatchdogStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);

  yield* sql`
    CREATE TABLE IF NOT EXISTS goal_watchdog_threads (
      thread_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'cancelled',
      continuation_count INTEGER NOT NULL DEFAULT 0,
      consecutive_stalls INTEGER NOT NULL DEFAULT 0,
      last_progress_fingerprint TEXT,
      last_stall_reason TEXT,
      enabled_at TEXT,
      last_checked_at TEXT,
      last_woken_at TEXT,
      last_observed_run_id TEXT,
      idle_since TEXT,
      updated_at TEXT NOT NULL
    )
  `.pipe(Effect.mapError((cause) => new GoalWatchdogStoreError({ operation: "init", cause })));

  yield* sql`
    CREATE INDEX IF NOT EXISTS goal_watchdog_threads_active_idx
    ON goal_watchdog_threads(enabled, status)
  `.pipe(
    Effect.mapError((cause) => new GoalWatchdogStoreError({ operation: "init_index", cause })),
  );

  yield* sql`
    CREATE TABLE IF NOT EXISTS goal_watchdog_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT,
      continuation_count INTEGER NOT NULL DEFAULT 0,
      consecutive_stalls INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `.pipe(
    Effect.mapError((cause) => new GoalWatchdogStoreError({ operation: "init_events", cause })),
  );

  yield* sql`
    CREATE INDEX IF NOT EXISTS goal_watchdog_events_thread_idx
    ON goal_watchdog_events(thread_id, id DESC)
  `.pipe(
    Effect.mapError(
      (cause) => new GoalWatchdogStoreError({ operation: "init_events_index", cause }),
    ),
  );

  const get: GoalWatchdogStore["Service"]["get"] = Effect.fn("GoalWatchdogStore.get")(
    function* (threadId) {
      const rows = yield* sql<GoalWatchdogRow>`
      SELECT * FROM goal_watchdog_threads WHERE thread_id = ${threadId} LIMIT 1
    `.pipe(
        Effect.mapError(
          (cause) => new GoalWatchdogStoreError({ operation: "get", threadId, cause }),
        ),
      );
      const row = rows[0];
      return row ? rowToRecord(row) : null;
    },
  );

  const listActive: GoalWatchdogStore["Service"]["listActive"] = Effect.fn(
    "GoalWatchdogStore.listActive",
  )(function* () {
    const rows = yield* sql<GoalWatchdogRow>`
      SELECT * FROM goal_watchdog_threads WHERE enabled = 1 AND status = 'active'
    `.pipe(
      Effect.mapError((cause) => new GoalWatchdogStoreError({ operation: "listActive", cause })),
    );
    return rows.map(rowToRecord);
  });

  const listAll: GoalWatchdogStore["Service"]["listAll"] = Effect.fn("GoalWatchdogStore.listAll")(
    function* () {
      const rows = yield* sql<GoalWatchdogRow>`
        SELECT * FROM goal_watchdog_threads ORDER BY updated_at DESC
      `.pipe(
        Effect.mapError((cause) => new GoalWatchdogStoreError({ operation: "listAll", cause })),
      );
      return rows.map(rowToRecord);
    },
  );

  const setEnabled: GoalWatchdogStore["Service"]["setEnabled"] = Effect.fn(
    "GoalWatchdogStore.setEnabled",
  )(function* (input) {
    if (input.enabled) {
      yield* sql`
        INSERT INTO goal_watchdog_threads (
          thread_id,
          enabled,
          status,
          continuation_count,
          consecutive_stalls,
          last_progress_fingerprint,
          last_stall_reason,
          enabled_at,
          last_checked_at,
          last_woken_at,
          last_observed_run_id,
          idle_since,
          updated_at
        ) VALUES (
          ${input.threadId},
          1,
          'active',
          0,
          0,
          NULL,
          NULL,
          ${input.nowIso},
          NULL,
          NULL,
          NULL,
          NULL,
          ${input.nowIso}
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          enabled = 1,
          status = 'active',
          consecutive_stalls = 0,
          last_progress_fingerprint = NULL,
          last_stall_reason = NULL,
          enabled_at = ${input.nowIso},
          last_observed_run_id = NULL,
          idle_since = NULL,
          updated_at = ${input.nowIso}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new GoalWatchdogStoreError({
              operation: "setEnabled",
              threadId: input.threadId,
              cause,
            }),
        ),
      );
    } else {
      yield* sql`
        INSERT INTO goal_watchdog_threads (
          thread_id,
          enabled,
          status,
          continuation_count,
          consecutive_stalls,
          last_progress_fingerprint,
          last_stall_reason,
          enabled_at,
          last_checked_at,
          last_woken_at,
          last_observed_run_id,
          idle_since,
          updated_at
        ) VALUES (
          ${input.threadId},
          0,
          'cancelled',
          0,
          0,
          NULL,
          'Cancelled by user.',
          NULL,
          NULL,
          NULL,
          NULL,
          NULL,
          ${input.nowIso}
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          enabled = 0,
          status = 'cancelled',
          last_stall_reason = 'Cancelled by user.',
          idle_since = NULL,
          updated_at = ${input.nowIso}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new GoalWatchdogStoreError({
              operation: "setEnabled",
              threadId: input.threadId,
              cause,
            }),
        ),
      );
    }

    const updated = yield* get(input.threadId);
    if (!updated) {
      return yield* new GoalWatchdogStoreError({
        operation: "setEnabled_readback",
        threadId: input.threadId,
        cause: new Error("Missing row after upsert"),
      });
    }
    return updated;
  });

  const recordWake: GoalWatchdogStore["Service"]["recordWake"] = Effect.fn(
    "GoalWatchdogStore.recordWake",
  )(function* (input) {
    yield* sql`
      UPDATE goal_watchdog_threads
      SET
        continuation_count = continuation_count + 1,
        consecutive_stalls = ${input.nextConsecutiveStalls},
        last_progress_fingerprint = ${input.nextFingerprint},
        last_stall_reason = ${input.stallReason},
        last_checked_at = ${input.nowIso},
        last_woken_at = ${input.nowIso},
        last_observed_run_id = ${input.observedRunId},
        idle_since = NULL,
        updated_at = ${input.nowIso}
      WHERE thread_id = ${input.threadId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new GoalWatchdogStoreError({
            operation: "recordWake",
            threadId: input.threadId,
            cause,
          }),
      ),
    );
    return yield* get(input.threadId);
  });

  const recordStop: GoalWatchdogStore["Service"]["recordStop"] = Effect.fn(
    "GoalWatchdogStore.recordStop",
  )(function* (input) {
    yield* sql`
      UPDATE goal_watchdog_threads
      SET
        enabled = 0,
        status = ${input.status},
        last_stall_reason = ${input.reason},
        last_checked_at = ${input.nowIso},
        idle_since = NULL,
        updated_at = ${input.nowIso}
      WHERE thread_id = ${input.threadId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new GoalWatchdogStoreError({
            operation: "recordStop",
            threadId: input.threadId,
            cause,
          }),
      ),
    );
    return yield* get(input.threadId);
  });

  const recordBackoff: GoalWatchdogStore["Service"]["recordBackoff"] = Effect.fn(
    "GoalWatchdogStore.recordBackoff",
  )(function* (input) {
    yield* sql`
      UPDATE goal_watchdog_threads
      SET
        enabled = 0,
        status = 'stalled',
        consecutive_stalls = ${input.consecutiveStalls},
        last_stall_reason = ${input.reason},
        last_checked_at = ${input.nowIso},
        idle_since = NULL,
        updated_at = ${input.nowIso}
      WHERE thread_id = ${input.threadId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new GoalWatchdogStoreError({
            operation: "recordBackoff",
            threadId: input.threadId,
            cause,
          }),
      ),
    );
    return yield* get(input.threadId);
  });

  const updateIdleState: GoalWatchdogStore["Service"]["updateIdleState"] = Effect.fn(
    "GoalWatchdogStore.updateIdleState",
  )(function* (input) {
    yield* sql`
      UPDATE goal_watchdog_threads
      SET
        idle_since = ${input.idleSince},
        last_checked_at = ${input.nowIso}
      WHERE thread_id = ${input.threadId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new GoalWatchdogStoreError({
            operation: "updateIdleState",
            threadId: input.threadId,
            cause,
          }),
      ),
    );
  });

  const appendEvent: GoalWatchdogStore["Service"]["appendEvent"] = Effect.fn(
    "GoalWatchdogStore.appendEvent",
  )(function* (input) {
    yield* sql`
      INSERT INTO goal_watchdog_events (
        thread_id, kind, reason, continuation_count, consecutive_stalls, created_at
      ) VALUES (
        ${input.threadId},
        ${input.kind},
        ${input.reason},
        ${input.continuationCount},
        ${input.consecutiveStalls},
        ${input.nowIso}
      )
    `.pipe(
      Effect.mapError(
        (cause) =>
          new GoalWatchdogStoreError({
            operation: "appendEvent",
            threadId: input.threadId,
            cause,
          }),
      ),
    );
    yield* sql`
      DELETE FROM goal_watchdog_events
      WHERE thread_id = ${input.threadId}
        AND id NOT IN (
          SELECT id FROM goal_watchdog_events
          WHERE thread_id = ${input.threadId}
          ORDER BY id DESC
          LIMIT ${MAX_AUDIT_EVENTS_PER_THREAD}
        )
    `.pipe(
      Effect.mapError(
        (cause) =>
          new GoalWatchdogStoreError({
            operation: "pruneEvents",
            threadId: input.threadId,
            cause,
          }),
      ),
    );
  });

  const listEvents: GoalWatchdogStore["Service"]["listEvents"] = Effect.fn(
    "GoalWatchdogStore.listEvents",
  )(function* (threadId, limit = 20) {
    const rows = yield* sql<GoalWatchdogEventRow>`
      SELECT id, thread_id, kind, reason, continuation_count, consecutive_stalls, created_at
      FROM goal_watchdog_events
      WHERE thread_id = ${threadId}
      ORDER BY id DESC
      LIMIT ${limit}
    `.pipe(
      Effect.mapError(
        (cause) => new GoalWatchdogStoreError({ operation: "listEvents", threadId, cause }),
      ),
    );
    return rows.map((row) => ({
      id: row.id,
      threadId: ThreadId.make(row.thread_id),
      kind: row.kind as GoalWatchdogEventKind,
      reason: row.reason,
      continuationCount: row.continuation_count,
      consecutiveStalls: row.consecutive_stalls,
      createdAt: row.created_at,
    }));
  });

  const readMonitorSnapshot: GoalWatchdogStore["Service"]["readMonitorSnapshot"] = Effect.fn(
    "GoalWatchdogStore.readMonitorSnapshot",
  )(function* (input) {
    const { threadId, enabledAt } = input;

    const parentShell = yield* projections
      .getThreadShell(threadId)
      .pipe(
        Effect.mapError(
          (cause) => new GoalWatchdogStoreError({ operation: "readThreadShell", threadId, cause }),
        ),
      );

    const threadRows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly archived_at: string | null;
      readonly deleted_at: string | null;
      readonly payload_json: string;
    }>`
      SELECT thread_id, project_id, archived_at, deleted_at, payload_json
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new GoalWatchdogStoreError({ operation: "readThread", threadId, cause }),
      ),
    );

    const threadRow = threadRows[0];
    if (!threadRow && !parentShell) {
      return {
        threadExists: false,
        archivedOrDeleted: true,
        settled: false,
        parentLive: false,
        parentHasActiveProviderGoal: false,
        parentHasActivePullRequestWatch: false,
        parentUsageLimited: false,
        latestRun: null,
        assistantMessagesSinceEnabled: [],
        children: [],
        progressFingerprint: "missing",
      };
    }

    const threadPayload = parseJsonObject(threadRow?.payload_json ?? null);
    const archivedOrDeleted =
      (parentShell?.archivedAt ?? threadRow?.archived_at ?? null) !== null ||
      (parentShell?.deletedAt ?? threadRow?.deleted_at ?? null) !== null;
    const settled =
      (parentShell?.settledOverride ?? threadPayload.settledOverride ?? null) === "settled";
    const worktreePath =
      parentShell?.worktreePath ?? readStringField(threadPayload, "worktreePath");
    const parentLive = parentShell !== null ? isLiveSubagentShell(parentShell) : false;
    const parentHasActiveProviderGoal = parentShell?.goal?.status === "active";
    const parentHasActivePullRequestWatch = hasActivePullRequestWatch(threadPayload);
    const parentUsageLimited =
      (parentShell?.lastErrorClass ?? readStringField(threadPayload, "lastErrorClass")) ===
      "usage_limit";

    const runRows = yield* sql<{
      readonly run_id: string;
      readonly status: string;
      readonly requested_at: string;
      readonly completed_at: string | null;
      readonly payload_json: string;
    }>`
      SELECT run_id, status, requested_at, completed_at, payload_json
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
      ORDER BY ordinal DESC
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new GoalWatchdogStoreError({ operation: "readLatestRun", threadId, cause }),
      ),
    );

    let latestRun: GoalWatchdogRunSnapshot | null = null;
    if (runRows[0]) {
      const runPayload = parseJsonObject(runRows[0].payload_json);
      const errorRows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
          AND run_id = ${runRows[0].run_id}
          AND type = 'error'
        ORDER BY ordinal DESC
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) => new GoalWatchdogStoreError({ operation: "readRunError", threadId, cause }),
        ),
      );
      const errorPayload = parseJsonObject(errorRows[0]?.payload_json ?? null);
      latestRun = {
        id: runRows[0].run_id,
        status: runRows[0].status,
        requestedAt: runRows[0].requested_at,
        startedAt: readStringField(runPayload, "startedAt"),
        completedAt: runRows[0].completed_at,
        errorClass:
          readStringField(errorPayload, "errorClass") ??
          readStringField(threadPayload, "lastErrorClass"),
        errorMessage:
          readStringField(errorPayload, "message") ?? readStringField(errorPayload, "text"),
      };
    }

    const messageRows = enabledAt
      ? yield* sql<{
          readonly message_id: string;
          readonly created_at: string;
          readonly payload_json: string;
        }>`
          SELECT message_id, created_at, payload_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId}
            AND role = 'assistant'
            AND created_at >= ${enabledAt}
          ORDER BY created_at DESC, message_id DESC
          LIMIT 10
        `.pipe(
          Effect.mapError(
            (cause) => new GoalWatchdogStoreError({ operation: "readMessages", threadId, cause }),
          ),
        )
      : yield* sql<{
          readonly message_id: string;
          readonly created_at: string;
          readonly payload_json: string;
        }>`
          SELECT message_id, created_at, payload_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId}
            AND role = 'assistant'
          ORDER BY created_at DESC, message_id DESC
          LIMIT 5
        `.pipe(
          Effect.mapError(
            (cause) => new GoalWatchdogStoreError({ operation: "readMessages", threadId, cause }),
          ),
        );

    const assistantMessagesSinceEnabled = messageRows.map((row) => {
      const payload = parseJsonObject(row.payload_json);
      return {
        id: row.message_id,
        text: typeof payload.text === "string" ? payload.text : "",
        createdAt: row.created_at,
      };
    });

    const subagentRows = yield* sql<{
      readonly subagent_id: string;
      readonly child_thread_id: string | null;
      readonly origin: string;
      readonly status: string;
      readonly completion_delivery_state: string | null;
      readonly completed_at: string | null;
      readonly updated_at: string;
      readonly payload_json: string;
    }>`
      SELECT
        subagent_id,
        child_thread_id,
        origin,
        status,
        completion_delivery_state,
        completed_at,
        updated_at,
        payload_json
      FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
      ORDER BY updated_at DESC, subagent_id ASC
    `.pipe(
      Effect.mapError(
        (cause) => new GoalWatchdogStoreError({ operation: "readSubagents", threadId, cause }),
      ),
    );

    const children: Array<GoalWatchdogChildSnapshot> = [];
    const childThreadIds: Array<string> = [];

    for (const sub of subagentRows) {
      const subPayload = parseJsonObject(sub.payload_json);
      let childLive = false;
      let childLatestRunStatus: string | null = null;
      let childErrorClass: string | null = null;
      let childErrorMessage: string | null = null;

      if (sub.child_thread_id) {
        childThreadIds.push(sub.child_thread_id);
        const childShell = yield* projections
          .getThreadShell(ThreadId.make(sub.child_thread_id))
          .pipe(Effect.orElseSucceed(() => null));
        if (childShell !== null) {
          childLive = isLiveSubagentShell(childShell);
          childErrorClass = childShell.lastErrorClass ?? null;
        }
        const childRuns = yield* sql<{
          readonly run_id: string;
          readonly status: string;
        }>`
          SELECT run_id, status
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${sub.child_thread_id}
          ORDER BY ordinal DESC
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (cause) => new GoalWatchdogStoreError({ operation: "readChildRun", threadId, cause }),
          ),
        );
        childLatestRunStatus = childRuns[0]?.status ?? null;

        if (childRuns[0]) {
          const childErrorRows = yield* sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${sub.child_thread_id}
              AND run_id = ${childRuns[0].run_id}
              AND type = 'error'
            ORDER BY ordinal DESC
            LIMIT 1
          `.pipe(
            Effect.mapError(
              (cause) =>
                new GoalWatchdogStoreError({ operation: "readChildError", threadId, cause }),
            ),
          );
          const childErrorPayload = parseJsonObject(childErrorRows[0]?.payload_json ?? null);
          childErrorClass = readStringField(childErrorPayload, "errorClass") ?? childErrorClass;
          childErrorMessage =
            readStringField(childErrorPayload, "message") ??
            readStringField(childErrorPayload, "text");
        }
      }

      children.push({
        subagentId: sub.subagent_id,
        childThreadId: sub.child_thread_id,
        title: readStringField(subPayload, "title"),
        origin: sub.origin,
        subagentStatus: sub.status,
        completionDeliveryState: sub.completion_delivery_state,
        completedAt: sub.completed_at,
        updatedAt: sub.updated_at,
        childLive,
        childLatestRunStatus,
        childErrorClass,
        childErrorMessage,
      });
    }

    const allThreadIds = [threadId, ...childThreadIds];
    let toolItemCount = 0;
    let childRunCount = 0;
    for (const id of allThreadIds) {
      const toolCountRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${id}
          AND type IN (
            'file_change',
            'command_execution',
            'file_search',
            'web_search',
            'dynamic_tool',
            'subagent',
            'proposed_plan',
            'todo_list'
          )
      `.pipe(
        Effect.mapError(
          (cause) => new GoalWatchdogStoreError({ operation: "readToolCount", threadId, cause }),
        ),
      );
      toolItemCount += toolCountRows[0]?.count ?? 0;

      if (id !== threadId) {
        const childRunCountRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${id}
        `.pipe(
          Effect.mapError(
            (cause) =>
              new GoalWatchdogStoreError({ operation: "readChildRunCount", threadId, cause }),
          ),
        );
        childRunCount += childRunCountRows[0]?.count ?? 0;
      }
    }

    const checkpointRows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_checkpoints
      WHERE thread_id = ${threadId}
    `.pipe(
      Effect.mapError(
        (cause) => new GoalWatchdogStoreError({ operation: "readCheckpoints", threadId, cause }),
      ),
    );
    const checkpointCount = checkpointRows[0]?.count ?? 0;

    let cwd = worktreePath;
    const projectId = parentShell?.projectId ?? threadRow?.project_id ?? null;
    if (!cwd && projectId) {
      const projectOpt = yield* projects
        .getById(ProjectId.make(projectId))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(projectOpt)) {
        cwd = projectOpt.value.workspaceRoot;
      }
    }
    const gitHead = yield* resolveGitHead(spawnerOpt, cwd);

    const childSignature = children
      .map(
        (c) =>
          `${c.subagentId}:${c.subagentStatus}:${c.childLatestRunStatus ?? ""}:${c.completionDeliveryState ?? ""}:${c.completedAt ?? ""}`,
      )
      .sort()
      .join("|");

    const progressFingerprint = formatProgressFingerprint({
      gitHead,
      checkpointCount,
      toolItemCount,
      childRunCount,
      childCount: children.length,
      childSignature,
    });

    return {
      threadExists: true,
      archivedOrDeleted,
      settled,
      parentLive,
      parentHasActiveProviderGoal,
      parentHasActivePullRequestWatch,
      parentUsageLimited,
      latestRun,
      assistantMessagesSinceEnabled,
      children,
      progressFingerprint,
    };
  });

  return GoalWatchdogStore.of({
    get,
    listActive,
    listAll,
    setEnabled,
    recordWake,
    recordStop,
    recordBackoff,
    updateIdleState,
    appendEvent,
    listEvents,
    readMonitorSnapshot,
  });
});

export const layer = Layer.effect(GoalWatchdogStore, make);

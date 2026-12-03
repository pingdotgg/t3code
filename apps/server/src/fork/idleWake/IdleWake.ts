import {
  IdleWakeError,
  parseIdleWakeAtMs,
  ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type IdleWakeScheduleInput,
  type IdleWakeScheduleResult,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { dispatchWasNotAccepted } from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as DueHint from "../../scheduling/DueHint.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ENDED_RUN_STATUSES } from "../fyi/Fyi.ts";
import { LATEST_ROOT_FAILURE_JOINS_SQL, LIMIT_RESET_AT_SQL } from "../fyi/FyiWakeWorker.ts";
import {
  decideIdleWake,
  decideIdleWakeInflight,
  ENDED_WAKE_RUN_STATUSES,
  IDLE_WAKE_RECHECK_MS,
  idleWakeCommand,
  MAX_WAKE_RETRIES,
  RETRYABLE_WAKE_RUN_STATUSES,
  type IdleWakeGuard,
  type MessageDispatch,
} from "./idleWakeGate.ts";

export {
  decideIdleWake,
  decideIdleWakeInflight,
  IDLE_WAKE_DEFAULT_PROMPT,
  IDLE_WAKE_EXPIRE_AFTER_MS,
  IDLE_WAKE_RECHECK_MS,
  IDLE_WAKE_RETRY_BACKOFF_MS,
  idleWakeCommand,
  idleWakeDispatchRefusal,
  MAX_WAKE_RETRIES,
  type IdleWakeFacts,
  type IdleWakeInflightFacts,
} from "./idleWakeGate.ts";

const createTable = Effect.fn("IdleWake.createTable")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`CREATE TABLE IF NOT EXISTS fork_idle_wakes (
      wake_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      dedup_key TEXT,
      wake_at_ms INTEGER NOT NULL,
      guard_path TEXT,
      prompt TEXT,
      created_at_ms INTEGER NOT NULL,
      -- Bumped by each coalescing schedule, so a sweep removes only the row it read.
      version INTEGER NOT NULL DEFAULT 1,
      -- Bumped after each refused dispatch or failed-turn retry, so the next one takes new ids.
      attempt INTEGER NOT NULL DEFAULT 0,
      -- Failed-turn retries already performed for this wake, bounded by MAX_WAKE_RETRIES.
      retry_count INTEGER NOT NULL DEFAULT 0
    )`;
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(fork_idle_wakes)`;
    if (!columns.some((column) => column.name === "retry_count")) {
      yield* sql`ALTER TABLE fork_idle_wakes ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`;
    }
    // Rows without a key never conflict: SQLite unique indexes treat NULLs as distinct.
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS fork_idle_wakes_dedup_idx
      ON fork_idle_wakes(thread_id, dedup_key)`;
    yield* sql`CREATE INDEX IF NOT EXISTS fork_idle_wakes_due_idx ON fork_idle_wakes(wake_at_ms)`;
    yield* sql`CREATE TABLE IF NOT EXISTS fork_idle_wake_inflight (
      run_id TEXT PRIMARY KEY,
      wake_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      dedup_key TEXT,
      guard_path TEXT NOT NULL,
      prompt TEXT,
      created_at_ms INTEGER NOT NULL,
      wake_at_ms INTEGER NOT NULL,
      retry_count INTEGER NOT NULL,
      version INTEGER NOT NULL,
      attempt INTEGER NOT NULL
    )`;
  },
  (effect) =>
    effect.pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("fork.idle-wake.table-failed", { cause }).pipe(Effect.as(false)),
      ),
    ),
);

interface DueRow {
  readonly wake_id: string;
  readonly thread_id: ThreadId;
  readonly dedup_key: string | null;
  readonly wake_at_ms: number;
  readonly created_at_ms: number;
  readonly version: number;
  readonly attempt: number;
  readonly retry_count: number;
  readonly guard_path: string | null;
  readonly prompt: string | null;
  readonly found: string | null;
  readonly project_id: string | null;
  readonly instance_id: string | null;
  readonly deleted_at: string | null;
  readonly archived_at: string | null;
  readonly settled_override: string | null;
  readonly snoozed_until: string | null;
  readonly busy: "live_run" | "queued_run" | null;
  readonly pending_request: number;
  readonly usage_limited: number;
  readonly limit_reset_at: string | null;
}

interface InflightRow {
  readonly run_id: RunId;
  readonly wake_id: string;
  readonly thread_id: ThreadId;
  readonly dedup_key: string | null;
  readonly guard_path: string;
  readonly prompt: string | null;
  readonly created_at_ms: number;
  readonly wake_at_ms: number;
  readonly retry_count: number;
  readonly version: number;
  readonly attempt: number;
  readonly run_status: OrchestrationV2Run["status"] | null;
  readonly found: string | null;
  readonly deleted_at: string | null;
  readonly archived_at: string | null;
  readonly settled_override: string | null;
}

const dueSelectSql = (sql: SqlClient.SqlClient) => sql`
  SELECT w.wake_id, w.thread_id, w.dedup_key, w.wake_at_ms, w.created_at_ms,
    w.version, w.attempt, w.retry_count, w.guard_path, w.prompt,
    t.thread_id AS found, t.project_id, t.deleted_at,
    json_extract(t.payload_json, '$.modelSelection.instanceId') AS instance_id,
    json_extract(t.payload_json, '$.archivedAt') AS archived_at,
    json_extract(t.payload_json, '$.settledOverride') AS settled_override,
    json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until,
    CASE
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = w.thread_id AND run.status = 'queued'
      ) THEN 'queued_run'
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = w.thread_id AND run.status NOT IN ${sql.in(ENDED_RUN_STATUSES)}
      ) THEN 'live_run'
    END AS busy,
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests request
      WHERE request.thread_id = w.thread_id AND request.status = 'pending'
    ) AS pending_request,
    json_extract(failure.payload_json, '$.failure.class') IS 'usage_limit' AS usage_limited,
    ${sql.literal(LIMIT_RESET_AT_SQL)} AS limit_reset_at
  FROM fork_idle_wakes w
  LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = w.thread_id
  ${sql.literal(LATEST_ROOT_FAILURE_JOINS_SQL)}`;

/** Due wakes and their thread's facts, as `wakeRuns` and the FYI wake gate read them. */
const readDue = (sql: SqlClient.SqlClient, nowMs: number) =>
  sql<DueRow>`${dueSelectSql(sql)} WHERE w.wake_at_ms <= ${nowMs} ORDER BY w.wake_at_ms, w.wake_id`;

const readRow = (sql: SqlClient.SqlClient, wakeId: string) =>
  sql<DueRow>`${dueSelectSql(sql)} WHERE w.wake_id = ${wakeId}`.pipe(Effect.map((rows) => rows[0]));

const readInflight = (sql: SqlClient.SqlClient) =>
  sql<InflightRow>`
    SELECT f.run_id, f.wake_id, f.thread_id, f.dedup_key, f.guard_path, f.prompt,
      f.created_at_ms, f.wake_at_ms, f.retry_count, f.version, f.attempt,
      r.status AS run_status,
      t.thread_id AS found, t.deleted_at,
      json_extract(t.payload_json, '$.archivedAt') AS archived_at,
      json_extract(t.payload_json, '$.settledOverride') AS settled_override
    FROM fork_idle_wake_inflight f
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = f.run_id
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = f.thread_id`;

const epochMs = (iso: string | null) => {
  if (iso === null) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

const decideRow = (
  row: DueRow,
  input: {
    readonly guard: IdleWakeGuard;
    readonly providerEnabled: boolean;
    readonly woken: ReadonlySet<ThreadId>;
    readonly nowMs: number;
  },
) =>
  decideIdleWake({
    wakeAtMs: row.wake_at_ms,
    guard: input.guard,
    thread:
      row.found !== null
        ? {
            deleted: row.deleted_at !== null,
            archived: row.archived_at !== null,
            settled: row.settled_override === "settled",
            snoozedUntilMs: epochMs(row.snoozed_until),
          }
        : undefined,
    busy: row.busy ?? (input.woken.has(row.thread_id) ? "queued_run" : undefined),
    pendingRequest: row.pending_request === 1,
    providerEnabled: input.providerEnabled,
    usageLimit: row.usage_limited === 1 ? { resetAtMs: epochMs(row.limit_reset_at) } : undefined,
    nowMs: input.nowMs,
  });

export type IdleWakeDispatchOutcome =
  | { readonly kind: "sent"; readonly runId?: RunId | undefined }
  | { readonly kind: "busy" }
  | { readonly kind: "refused" }
  | { readonly kind: "unknown" };

/** What a sweep reaches outside the table; the worker layer supplies it. */
export interface IdleWakeSweepIo {
  /**
   * Sends a scheduled wake to the orchestrator. "sent" means accepted. "busy" means the thread was
   * no longer idle under the orchestrator lock, so the wake stays pending with no receipt written.
   * "refused" may be stored, so retry with a new command id. "unknown" may be accepted, so reuse
   * the same id to replay.
   */
  readonly dispatch: (command: MessageDispatch) => Effect.Effect<IdleWakeDispatchOutcome>;
  readonly providerEnabled: (projectId: string, instanceId: string) => Effect.Effect<boolean>;
  readonly guard: (path: string) => Effect.Effect<Exclude<IdleWakeGuard, "none">>;
}

export interface IdleWakeShape {
  readonly schedule: (
    input: IdleWakeScheduleInput,
  ) => Effect.Effect<IdleWakeScheduleResult, IdleWakeError>;
  /** Wakes or drops each due row once. The worker runs it on the scheduler. */
  readonly sweep: (io: IdleWakeSweepIo) => Effect.Effect<void, SqlError.SqlError>;
  /** Clears the due hint so the next scheduler tick re-checks waiting and inflight wakes. */
  readonly invalidateDue: Effect.Effect<void>;
}

const unavailable: IdleWakeShape = {
  schedule: () =>
    Effect.fail(new IdleWakeError({ message: "Idle wakes are not available on this server." })),
  sweep: () => Effect.void,
  invalidateDue: Effect.void,
};

/** A runtime without the layer, such as a test of a calling service, schedules nothing. */
export class IdleWake extends Context.Reference<IdleWakeShape>("t3/fork/idleWake/IdleWake", {
  defaultValue: () => unavailable,
}) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  let ready = yield* createTable(sql);
  const ensureReady = Effect.suspend(() =>
    ready
      ? Effect.succeed(true)
      : createTable(sql).pipe(
          Effect.tap((ok) =>
            Effect.sync(() => {
              ready = ok;
            }),
          ),
        ),
  );
  // Scheduling and run-end events invalidate it, so an idle server reads nothing until work is due.
  const due = DueHint.make();

  const insert = Effect.fn("IdleWake.insert")(function* (input: IdleWakeScheduleInput) {
    const wakeAtMs = parseIdleWakeAtMs(input.wakeAt);
    if (wakeAtMs === undefined) {
      return yield* new IdleWakeError({ message: `Invalid wakeAt: ${input.wakeAt}` });
    }
    // The contract also takes Windows paths, which this host may read as relative ones.
    if (input.guardPath !== undefined && !path.isAbsolute(input.guardPath)) {
      return yield* new IdleWakeError({ message: "guardPath must be an absolute path" });
    }
    if (!(yield* ensureReady)) {
      return yield* new IdleWakeError({ message: "The idle wake table is not available." });
    }
    const threads = yield* sql<{ readonly deleted_at: string | null }>`
        SELECT deleted_at FROM orchestration_v2_projection_threads
        WHERE thread_id = ${input.threadId}`;
    if (threads.length === 0 || threads[0]!.deleted_at !== null) {
      return yield* new IdleWakeError({ message: `No thread ${input.threadId}.` });
    }
    const wakeId = yield* random.uuidV4();
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    // A wake with the same key keeps its id and the earlier time and takes the new guard and prompt.
    const [row] = yield* sql<{ readonly wake_id: string; readonly wake_at_ms: number }>`
        INSERT INTO fork_idle_wakes
          (wake_id, thread_id, dedup_key, wake_at_ms, guard_path, prompt, created_at_ms)
        VALUES (
          ${wakeId}, ${input.threadId}, ${input.dedupKey ?? null}, ${wakeAtMs},
          ${input.guardPath ?? null}, ${input.prompt ?? null}, ${nowMs}
        )
        ON CONFLICT (thread_id, dedup_key) DO UPDATE SET
          wake_at_ms = MIN(fork_idle_wakes.wake_at_ms, excluded.wake_at_ms),
          guard_path = excluded.guard_path,
          prompt = excluded.prompt,
          version = fork_idle_wakes.version + 1,
          retry_count = 0
        RETURNING wake_id, wake_at_ms`;
    yield* due.invalidate;
    return {
      wakeId: row!.wake_id,
      threadId: input.threadId,
      wakeAt: DateTime.formatIso(DateTime.makeUnsafe(row!.wake_at_ms)),
      coalesced: row!.wake_id !== wakeId,
    } satisfies IdleWakeScheduleResult;
  });
  const schedule: IdleWakeShape["schedule"] = (input) =>
    insert(input).pipe(
      Effect.catchTags({
        SqlError: (error) => Effect.fail(new IdleWakeError({ message: error.message })),
      }),
    );

  // A schedule that coalesced into the row since the sweep read it keeps the row pending.
  const remove = (row: DueRow) =>
    sql`DELETE FROM fork_idle_wakes WHERE wake_id = ${row.wake_id} AND version = ${row.version}`;
  const nextAttempt = (row: DueRow) =>
    sql`UPDATE fork_idle_wakes SET attempt = attempt + 1
      WHERE wake_id = ${row.wake_id} AND version = ${row.version}`;

  const recordSent = (row: DueRow, runId: RunId | undefined) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const deleted = yield* sql<{ readonly wake_id: string }>`
          DELETE FROM fork_idle_wakes
          WHERE wake_id = ${row.wake_id} AND version = ${row.version}
          RETURNING wake_id`;
        const tracked =
          deleted.length > 0 &&
          row.guard_path !== null &&
          row.retry_count < MAX_WAKE_RETRIES &&
          runId !== undefined;
        if (tracked) {
          yield* sql`
            INSERT OR IGNORE INTO fork_idle_wake_inflight
              (run_id, wake_id, thread_id, dedup_key, guard_path, prompt,
               created_at_ms, wake_at_ms, retry_count, version, attempt)
            VALUES (
              ${runId}, ${row.wake_id}, ${row.thread_id}, ${row.dedup_key}, ${row.guard_path},
              ${row.prompt}, ${row.created_at_ms}, ${row.wake_at_ms}, ${row.retry_count},
              ${row.version}, ${row.attempt}
            )`;
        }
        return tracked;
      }),
    );

  const removeInflight = (runId: RunId) =>
    sql`DELETE FROM fork_idle_wake_inflight WHERE run_id = ${runId}`;

  const rearmInflight = (row: InflightRow, retryCount: number, wakeAtMs: number) =>
    sql.withTransaction(
      Effect.gen(function* () {
        // ON CONFLICT DO NOTHING leaves a newer pending wake with the same wake_id or dedup_key intact.
        yield* sql`
          INSERT INTO fork_idle_wakes
            (wake_id, thread_id, dedup_key, wake_at_ms, guard_path, prompt,
             created_at_ms, version, attempt, retry_count)
          VALUES (
            ${row.wake_id}, ${row.thread_id}, ${row.dedup_key}, ${wakeAtMs},
            ${row.guard_path}, ${row.prompt}, ${row.created_at_ms},
            ${row.version}, ${row.attempt + 1}, ${retryCount}
          )
          ON CONFLICT DO NOTHING`;
        yield* removeInflight(row.run_id);
      }),
    );

  const sweep: IdleWakeShape["sweep"] = Effect.fnUntraced(function* (io) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    if (!(yield* ensureReady)) return;
    const readVersion = yield* due.version;
    let nextDueMs = Infinity;

    for (const inflight of yield* readInflight(sql)) {
      const guard =
        inflight.run_status !== null && RETRYABLE_WAKE_RUN_STATUSES.has(inflight.run_status)
          ? yield* io.guard(inflight.guard_path)
          : "present";
      const decision = decideIdleWakeInflight({
        runStatus: inflight.run_status ?? undefined,
        wakeAtMs: inflight.wake_at_ms,
        retryCount: inflight.retry_count,
        guard,
        thread:
          inflight.found !== null
            ? {
                deleted: inflight.deleted_at !== null,
                archived: inflight.archived_at !== null,
                settled: inflight.settled_override === "settled",
              }
            : undefined,
        nowMs,
      });
      if (decision.kind === "watch") {
        nextDueMs = Math.min(nextDueMs, decision.recheckAtMs);
        continue;
      }
      if (decision.kind === "wait") {
        nextDueMs = Math.min(nextDueMs, decision.retryAtMs);
        continue;
      }
      if (decision.kind === "rearm") {
        yield* Effect.logDebug("fork.idle-wake.rearmed", {
          threadId: inflight.thread_id,
          runId: inflight.run_id,
          runStatus: inflight.run_status,
          retryCount: decision.retryCount,
        });
        yield* rearmInflight(inflight, decision.retryCount, decision.wakeAtMs);
        nextDueMs = Math.min(nextDueMs, decision.wakeAtMs);
        continue;
      }
      yield* Effect.logDebug("fork.idle-wake.inflight-dropped", {
        threadId: inflight.thread_id,
        runId: inflight.run_id,
        reason: decision.reason,
      });
      yield* removeInflight(inflight.run_id);
    }

    const [next] = yield* sql<{ readonly next_ms: number | null }>`
      SELECT MIN(wake_at_ms) AS next_ms FROM fork_idle_wakes WHERE wake_at_ms > ${nowMs}`;
    nextDueMs = Math.min(nextDueMs, next?.next_ms ?? Infinity);
    // A thread this sweep woke counts as busy, so its next wake reads its guard after that turn.
    const woken = new Set<ThreadId>();
    for (const row of yield* readDue(sql, nowMs)) {
      const providerEnabled =
        row.found !== null && row.project_id !== null && row.instance_id !== null
          ? yield* io.providerEnabled(row.project_id, row.instance_id)
          : true;
      const guard: IdleWakeGuard =
        row.guard_path === null ? "none" : yield* io.guard(row.guard_path);
      const decision = decideRow(row, { guard, providerEnabled, woken, nowMs });
      if (decision.kind === "wait") {
        nextDueMs = Math.min(nextDueMs, decision.retryAtMs);
        continue;
      }
      if (decision.kind === "drop") {
        yield* Effect.logDebug("fork.idle-wake.dropped", {
          threadId: row.thread_id,
          reason: decision.reason,
        });
        yield* remove(row);
        continue;
      }

      // Re-check row version and thread facts right before dispatch so a coalescing update or new
      // run during the async checks above never dispatches a stale wake.
      const fresh = yield* readRow(sql, row.wake_id);
      if (fresh === undefined) continue;
      if (fresh.version !== row.version || fresh.attempt !== row.attempt) {
        nextDueMs = Math.min(nextDueMs, fresh.wake_at_ms);
        continue;
      }
      const freshDecision = decideRow(fresh, { guard, providerEnabled, woken, nowMs });
      if (freshDecision.kind === "wait") {
        nextDueMs = Math.min(nextDueMs, freshDecision.retryAtMs);
        continue;
      }
      if (freshDecision.kind === "drop") {
        yield* Effect.logDebug("fork.idle-wake.dropped", {
          threadId: row.thread_id,
          reason: freshDecision.reason,
        });
        yield* remove(row);
        continue;
      }

      woken.add(row.thread_id);
      const outcome = yield* io.dispatch(
        idleWakeCommand({
          wakeId: row.wake_id,
          version: row.version,
          attempt: row.attempt,
          threadId: row.thread_id,
          prompt: row.prompt,
        }),
      );
      if (outcome.kind !== "sent") {
        // "busy" leaves no receipt; "unknown" keeps its ids to replay; "refused" takes new ids.
        if (outcome.kind === "refused") yield* nextAttempt(row);
        nextDueMs = Math.min(nextDueMs, nowMs + IDLE_WAKE_RECHECK_MS);
        continue;
      }
      // A row coalesced during the send stays, and its new version is a new wake.
      const tracked = yield* recordSent(row, outcome.runId);
      if (tracked) {
        nextDueMs = Math.min(nextDueMs, nowMs + IDLE_WAKE_RECHECK_MS);
      }
    }
    yield* due.record(readVersion, nextDueMs, nowMs);
  });

  return IdleWake.of({ schedule, sweep, invalidateDue: due.invalidate });
});

export const layer = Layer.effect(IdleWake, make);

const affectsIdleWake = (event: OrchestrationV2DomainEvent) =>
  (event.type === "run.updated" && ENDED_WAKE_RUN_STATUSES.has(event.payload.status)) ||
  (event.type === "runtime-request.updated" && event.payload.status !== "pending");

/** Registers the sweep with the scheduler and invalidates its due hint when runs end. */
export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const idleWake = yield* IdleWake;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const fs = yield* FileSystem.FileSystem;
    const scheduler = yield* Scheduler.Scheduler;
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        affectsIdleWake(event) ? idleWake.invalidateDue : Effect.void,
      ),
    );
    yield* scheduler.register(
      "idle-wake",
      idleWake.sweep({
        dispatch: (command): Effect.Effect<IdleWakeDispatchOutcome> => {
          const failed = (
            cause: unknown,
            outcome: "refused" | "unknown",
          ): Effect.Effect<IdleWakeDispatchOutcome> =>
            Effect.logWarning("fork.idle-wake.dispatch-failed", {
              threadId: command.threadId,
              cause,
            }).pipe(Effect.as<IdleWakeDispatchOutcome>({ kind: outcome }));
          return threads.dispatch(command).pipe(
            Effect.map((result): IdleWakeDispatchOutcome => {
              for (const stored of result.storedEvents) {
                if (stored.event.type === "run.created") {
                  return { kind: "sent", runId: stored.event.payload.id };
                }
              }
              return { kind: "sent" };
            }),
            Effect.catch((error): Effect.Effect<IdleWakeDispatchOutcome> =>
              error._tag === "OrchestratorIdleWakeNotIdleError"
                ? Effect.logDebug("fork.idle-wake.dispatch-busy", {
                    threadId: command.threadId,
                    reason: error.reason,
                  }).pipe(Effect.as<IdleWakeDispatchOutcome>({ kind: "busy" }))
                : failed(error, dispatchWasNotAccepted(error) ? "refused" : "unknown"),
            ),
            Effect.catchDefect((defect) => failed(defect, "unknown")),
          );
        },
        // Unreadable settings keep the wake pending rather than send it to a disabled provider.
        providerEnabled: (projectId, instanceId) =>
          settings.getSettings.pipe(
            Effect.map((preferences) =>
              resolveProjectProviderInstanceEnabled(
                preferences,
                ProjectId.make(projectId),
                ProviderInstanceId.make(instanceId),
              ),
            ),
            Effect.orElseSucceed(() => false),
          ),
        guard: (path) =>
          fs.exists(path).pipe(
            Effect.map((exists): "present" | "missing" => (exists ? "present" : "missing")),
            Effect.catchCause((cause) =>
              Effect.logWarning("fork.idle-wake.guard-unreadable", { path, cause }).pipe(
                Effect.as("unreadable" as const),
              ),
            ),
          ),
      }),
    );
  }),
);

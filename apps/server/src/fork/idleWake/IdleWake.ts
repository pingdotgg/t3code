import {
  CommandId,
  IdleWakeError,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type IdleWakeScheduleInput,
  type IdleWakeScheduleResult,
  type OrchestrationV2Command,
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

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { dispatchWasNotAccepted } from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as DueHint from "../../scheduling/DueHint.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ENDED_RUN_STATUSES } from "../fyi/Fyi.ts";
import { LATEST_ROOT_FAILURE_JOINS_SQL, LIMIT_RESET_AT_SQL } from "../fyi/FyiWakeWorker.ts";

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export const IDLE_WAKE_DEFAULT_PROMPT =
  "Scheduled wake: this thread asked to be woken now. Check whether anything needs your action. If nothing does, reply in one line and stop.";

/** How soon a wake blocked with no known end is checked again. */
export const IDLE_WAKE_RECHECK_MS = 30 * 1_000;
/** A wake still pending this long after its time is dropped, so a stuck one does not live forever. */
export const IDLE_WAKE_EXPIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1_000;

export type IdleWakeGuard = "none" | "present" | "missing" | "unreadable";

export interface IdleWakeFacts {
  readonly wakeAtMs: number;
  readonly guard: IdleWakeGuard;
  /** Undefined when the thread is not in the projection. */
  readonly thread:
    | {
        readonly deleted: boolean;
        readonly archived: boolean;
        readonly settled: boolean;
        readonly snoozedUntilMs: number | undefined;
      }
    | undefined;
  readonly busy: "live_run" | "queued_run" | undefined;
  readonly pendingRequest: boolean;
  readonly providerEnabled: boolean;
  /** Set while a usage limit failed the latest run on the provider the thread still uses. */
  readonly usageLimit: { readonly resetAtMs: number | undefined } | undefined;
  readonly nowMs: number;
}

export type IdleWakeDecision =
  | { readonly kind: "wake" }
  | {
      readonly kind: "drop";
      readonly reason:
        | "guard_missing"
        | "thread_missing"
        | "deleted"
        | "archived"
        | "settled"
        | "expired";
    }
  | {
      readonly kind: "wait";
      readonly reason:
        | "not_yet"
        | "guard_unreadable"
        | "live_run"
        | "queued_run"
        | "pending_request"
        | "provider_disabled"
        | "snoozed"
        | "usage_limit";
      readonly retryAtMs: number;
    };

/**
 * A due wake runs only on an idle thread that may take a turn, and only while its guard file, if
 * any, still exists. A thread that can never take it, or a gone guard, drops it; a thread that may
 * take it later keeps it pending, and the guard is read again then.
 */
export function decideIdleWake(facts: IdleWakeFacts): IdleWakeDecision {
  const { nowMs, thread } = facts;
  if (facts.wakeAtMs > nowMs) return { kind: "wait", reason: "not_yet", retryAtMs: facts.wakeAtMs };
  if (facts.guard === "missing") return { kind: "drop", reason: "guard_missing" };
  if (thread === undefined) return { kind: "drop", reason: "thread_missing" };
  if (thread.deleted) return { kind: "drop", reason: "deleted" };
  if (thread.archived) return { kind: "drop", reason: "archived" };
  if (thread.settled) return { kind: "drop", reason: "settled" };
  if (nowMs - facts.wakeAtMs > IDLE_WAKE_EXPIRE_AFTER_MS)
    return { kind: "drop", reason: "expired" };
  const recheck = (reason: Extract<IdleWakeDecision, { kind: "wait" }>["reason"]) =>
    ({ kind: "wait", reason, retryAtMs: nowMs + IDLE_WAKE_RECHECK_MS }) as const;
  if (facts.guard === "unreadable") return recheck("guard_unreadable");
  if (facts.busy !== undefined) return recheck(facts.busy);
  if (facts.pendingRequest) return recheck("pending_request");
  if (!facts.providerEnabled) return recheck("provider_disabled");
  // A limit with no known reset holds the wake until the limit clears or the wake expires.
  if (facts.usageLimit !== undefined && facts.usageLimit.resetAtMs === undefined)
    return recheck("usage_limit");
  // As for FYI wakes, a limited agent may run again at the later of its reset and its snooze end.
  const limitMs = facts.usageLimit?.resetAtMs ?? -Infinity;
  const snoozeMs = thread.snoozedUntilMs ?? -Infinity;
  if (Math.max(limitMs, snoozeMs) > nowMs) {
    return {
      kind: "wait",
      reason: limitMs > nowMs ? "usage_limit" : "snoozed",
      retryAtMs: Math.max(limitMs, snoozeMs),
    };
  }
  return { kind: "wake" };
}

/**
 * Its ids come from the wake row, so a retried dispatch replays instead of waking twice. A
 * coalescing schedule bumps `version` and a refusal bumps `attempt`, so either takes new ids.
 */
export function idleWakeCommand(wake: {
  readonly wakeId: string;
  readonly version: number;
  readonly attempt: number;
  readonly threadId: ThreadId;
  readonly prompt: string | null;
}): MessageDispatch {
  const id = `${wake.wakeId}:v${wake.version}:a${wake.attempt}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`command:idle-wake:${id}`),
    threadId: wake.threadId,
    messageId: MessageId.make(`message:idle-wake:${id}`),
    text: wake.prompt ?? IDLE_WAKE_DEFAULT_PROMPT,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  };
}

const createTable = (sql: SqlClient.SqlClient) =>
  Effect.all(
    [
      sql`CREATE TABLE IF NOT EXISTS fork_idle_wakes (
        wake_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        dedup_key TEXT,
        wake_at_ms INTEGER NOT NULL,
        guard_path TEXT,
        prompt TEXT,
        created_at_ms INTEGER NOT NULL,
        -- Bumped by each coalescing schedule, so a sweep removes only the row it read.
        version INTEGER NOT NULL DEFAULT 1,
        -- Bumped after each refused dispatch, so the next one takes new ids.
        attempt INTEGER NOT NULL DEFAULT 0
      )`,
      // Rows without a key never conflict: SQLite unique indexes treat NULLs as distinct.
      sql`CREATE UNIQUE INDEX IF NOT EXISTS fork_idle_wakes_dedup_idx
        ON fork_idle_wakes(thread_id, dedup_key)`,
      sql`CREATE INDEX IF NOT EXISTS fork_idle_wakes_due_idx ON fork_idle_wakes(wake_at_ms)`,
    ],
    { discard: true },
  ).pipe(
    Effect.as(true),
    Effect.catchCause((cause) =>
      Effect.logWarning("fork.idle-wake.table-failed", { cause }).pipe(Effect.as(false)),
    ),
  );

interface DueRow {
  readonly wake_id: string;
  readonly thread_id: ThreadId;
  readonly wake_at_ms: number;
  readonly version: number;
  readonly attempt: number;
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

/** Due wakes and their thread's facts, as `wakeRuns` and the FYI wake gate read them. */
const readDue = (sql: SqlClient.SqlClient, nowMs: number) =>
  sql<DueRow>`
    SELECT w.wake_id, w.thread_id, w.wake_at_ms, w.version, w.attempt, w.guard_path, w.prompt,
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
    ${sql.literal(LATEST_ROOT_FAILURE_JOINS_SQL)}
    WHERE w.wake_at_ms <= ${nowMs}
    ORDER BY w.wake_at_ms, w.wake_id`;

const epochMs = (iso: string | null) => {
  if (iso === null) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

/** What a sweep reaches outside the table; the worker layer supplies it. */
export interface IdleWakeSweepIo {
  /**
   * Sends a scheduled wake to the orchestrator. "sent" means accepted. "refused" may be stored,
   * so retry with a new command id. "unknown" may be accepted, so reuse the same id to replay.
   */
  readonly dispatch: (command: MessageDispatch) => Effect.Effect<"sent" | "refused" | "unknown">;
  readonly providerEnabled: (projectId: string, instanceId: string) => Effect.Effect<boolean>;
  readonly guard: (path: string) => Effect.Effect<Exclude<IdleWakeGuard, "none">>;
}

export interface IdleWakeShape {
  readonly schedule: (
    input: IdleWakeScheduleInput,
  ) => Effect.Effect<IdleWakeScheduleResult, IdleWakeError>;
  /** Wakes or drops each due row once. The worker runs it on the scheduler. */
  readonly sweep: (io: IdleWakeSweepIo) => Effect.Effect<void, SqlError.SqlError>;
}

const unavailable: IdleWakeShape = {
  schedule: () =>
    Effect.fail(new IdleWakeError({ message: "Idle wakes are not available on this server." })),
  sweep: () => Effect.void,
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
  // Scheduling invalidates it, so an idle server reads nothing until the next wake is due.
  const due = DueHint.make();

  const insert = Effect.fn("IdleWake.insert")(function* (input: IdleWakeScheduleInput) {
    const wakeAtMs = Date.parse(input.wakeAt);
    if (!Number.isFinite(wakeAtMs)) {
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
          version = fork_idle_wakes.version + 1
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
    sql`UPDATE fork_idle_wakes SET attempt = attempt + 1 WHERE wake_id = ${row.wake_id}`;

  const sweep: IdleWakeShape["sweep"] = Effect.fn("IdleWake.sweep")(function* (io) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    if (!(yield* ensureReady)) return;
    const readVersion = yield* due.version;
    const [next] = yield* sql<{ readonly next_ms: number | null }>`
      SELECT MIN(wake_at_ms) AS next_ms FROM fork_idle_wakes WHERE wake_at_ms > ${nowMs}`;
    let nextDueMs = next?.next_ms ?? Infinity;
    // A thread this sweep woke counts as busy, so its next wake reads its guard after that turn.
    const woken = new Set<ThreadId>();
    for (const row of yield* readDue(sql, nowMs)) {
      const found = row.found !== null;
      const decision = decideIdleWake({
        wakeAtMs: row.wake_at_ms,
        guard: row.guard_path === null ? "none" : yield* io.guard(row.guard_path),
        thread: found
          ? {
              deleted: row.deleted_at !== null,
              archived: row.archived_at !== null,
              settled: row.settled_override === "settled",
              snoozedUntilMs: epochMs(row.snoozed_until),
            }
          : undefined,
        busy: row.busy ?? (woken.has(row.thread_id) ? "queued_run" : undefined),
        pendingRequest: row.pending_request === 1,
        providerEnabled:
          found && row.project_id !== null && row.instance_id !== null
            ? yield* io.providerEnabled(row.project_id, row.instance_id)
            : true,
        usageLimit:
          row.usage_limited === 1 ? { resetAtMs: epochMs(row.limit_reset_at) } : undefined,
        nowMs,
      });
      if (decision.kind === "wait") {
        nextDueMs = Math.min(nextDueMs, decision.retryAtMs);
        continue;
      }
      if (decision.kind === "wake") {
        // Between this read and the dispatch a user send can start a run; the wake then queues
        // behind it instead of steering it.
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
        if (outcome !== "sent") {
          // An unknown outcome keeps its ids, so the retry replays whatever the orchestrator kept.
          if (outcome === "refused") yield* nextAttempt(row);
          nextDueMs = Math.min(nextDueMs, nowMs + IDLE_WAKE_RECHECK_MS);
          continue;
        }
        // A row coalesced during the send stays, and its new version is a new wake.
        yield* remove(row);
        continue;
      }
      yield* Effect.logDebug("fork.idle-wake.dropped", {
        threadId: row.thread_id,
        reason: decision.reason,
      });
      yield* remove(row);
    }
    yield* due.record(readVersion, nextDueMs, nowMs);
  });

  return IdleWake.of({ schedule, sweep });
});

export const layer = Layer.effect(IdleWake, make);

/** Registers the sweep with the scheduler. */
export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const idleWake = yield* IdleWake;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const fs = yield* FileSystem.FileSystem;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register(
      "idle-wake",
      idleWake.sweep({
        dispatch: (command) => {
          const failed = (cause: unknown, outcome: "refused" | "unknown") =>
            Effect.logWarning("fork.idle-wake.dispatch-failed", {
              threadId: command.threadId,
              cause,
            }).pipe(Effect.as(outcome));
          return threads.dispatch(command).pipe(
            Effect.as("sent" as const),
            Effect.catch((error) =>
              failed(error, dispatchWasNotAccepted(error) ? "refused" : "unknown"),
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

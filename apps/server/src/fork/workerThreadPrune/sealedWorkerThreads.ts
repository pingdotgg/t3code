import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2RunJson,
  OrchestrationV2SubagentJson,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import type * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";

export interface PrunedWorkerRecord {
  readonly threadId: ThreadId;
  readonly prunedAt: string;
}

export class OrchestratorWorkerHistoryPrunedError extends Schema.TaggedError<OrchestratorWorkerHistoryPrunedError>()(
  "OrchestratorWorkerHistoryPrunedError",
  {
    threadId: ThreadId,
    prunedAt: Schema.String,
  },
) {
  override get message(): string {
    return `Worker thread ${this.threadId} history was pruned at ${this.prunedAt} and is sealed. Start a new thread instead.`;
  }
}

export class PrunedWorkerHistoryError extends Schema.TaggedError<PrunedWorkerHistoryError>()(
  "PrunedWorkerHistoryError",
  {
    threadId: ThreadId,
    prunedAt: Schema.String,
  },
) {
  override get message(): string {
    return `Worker thread ${this.threadId} history was pruned at ${this.prunedAt} and is sealed. Start a new thread instead.`;
  }
}

export const isOrchestratorWorkerHistoryPrunedError = Schema.is(
  OrchestratorWorkerHistoryPrunedError,
);
export const isPrunedWorkerHistoryError = Schema.is(PrunedWorkerHistoryError);

export function toOrchestratorWorkerHistoryPrunedError(
  error: PrunedWorkerRecord,
): OrchestratorWorkerHistoryPrunedError {
  return new OrchestratorWorkerHistoryPrunedError({
    threadId: error.threadId,
    prunedAt: error.prunedAt,
  });
}

export function unwrapPrunedWorkerHistoryError(
  value: unknown,
): OrchestratorWorkerHistoryPrunedError | undefined {
  const seen = new Set<unknown>();
  let current: unknown = value;
  while (Predicate.isObject(current) && !seen.has(current)) {
    seen.add(current);
    if (isOrchestratorWorkerHistoryPrunedError(current)) {
      return current;
    }
    if (isPrunedWorkerHistoryError(current)) {
      return toOrchestratorWorkerHistoryPrunedError(current);
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

const earlierLifecycleRefusalErrors = new WeakSet<object>();

export function markEarlierLifecycleRefusal<E extends object>(error: E): E {
  earlierLifecycleRefusalErrors.add(error);
  return error;
}

export function isEarlierLifecycleRefusal(error: unknown): boolean {
  return Predicate.isObject(error) && earlierLifecycleRefusalErrors.has(error);
}

const encodeAppThreadJson = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const encodeRunJson = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2RunJson));
const encodeSubagentJson = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2SubagentJson));

function jsonDeepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonDeepEqual(left[i], right[i])) return false;
    }
    return true;
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false;
      if (!jsonDeepEqual(leftRecord[key], rightRecord[key])) return false;
    }
    return true;
  }
  return false;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Predicate.isObject(parsed) && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const ensureSealedWorkerThreadsSchema = Effect.fn("SealedWorkerThreads.ensureSchema")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
    CREATE TABLE IF NOT EXISTS fork_pruned_worker_threads (
      thread_id TEXT PRIMARY KEY,
      pruned_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

    const threadsTable = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
  `;
    if (threadsTable.length > 0) {
      yield* sql`
      CREATE INDEX IF NOT EXISTS fork_threads_parent_idx
      ON orchestration_v2_projection_threads(json_extract(payload_json, '$.lineage.parentThreadId'))
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS fork_threads_fork_source_idx
      ON orchestration_v2_projection_threads(json_extract(payload_json, '$.forkedFrom.threadId'))
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
    `;
    }

    const scheduledTasksTable = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'scheduled_tasks'
  `;
    if (scheduledTasksTable.length > 0) {
      yield* sql`
      CREATE INDEX IF NOT EXISTS idx_fork_scheduled_tasks_thread
      ON scheduled_tasks(thread_id)
      WHERE thread_id IS NOT NULL
    `;
      const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('scheduled_tasks')
    `;
      if (columns.some((col) => col.name === "pending_outcome_thread_id")) {
        yield* sql`
        CREATE INDEX IF NOT EXISTS idx_fork_scheduled_tasks_pending_outcome
        ON scheduled_tasks(pending_outcome_thread_id)
        WHERE pending_outcome_thread_id IS NOT NULL
      `;
      }
    }
  },
);

export const hasPrunedWorkerLedgerTable = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'fork_pruned_worker_threads'
  `.pipe(Effect.map((rows) => rows.length > 0));

export const getPrunedWorkerRecord = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId | string,
) {
  if (!(yield* hasPrunedWorkerLedgerTable(sql))) return null;
  const rows = yield* sql<{ readonly thread_id: string; readonly pruned_at: string }>`
    SELECT thread_id, pruned_at
    FROM fork_pruned_worker_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { threadId: ThreadId.make(row.thread_id), prunedAt: row.pruned_at };
});

const getPrunedWorkerRecords = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: Iterable<ThreadId | string>,
) {
  const unique = [...new Set(threadIds)];
  const result = new Map<string, PrunedWorkerRecord>();
  if (unique.length === 0) return result;
  if (!(yield* hasPrunedWorkerLedgerTable(sql))) return result;
  const rows = yield* sql<{ readonly thread_id: string; readonly pruned_at: string }>`
    SELECT thread_id, pruned_at
    FROM fork_pruned_worker_threads
    WHERE thread_id IN ${sql.in(unique)}
  `;
  for (const row of rows) {
    result.set(row.thread_id, {
      threadId: ThreadId.make(row.thread_id),
      prunedAt: row.pruned_at,
    });
  }
  return result;
});

const findFirstPrunedWorkerRecord = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId | string>,
) {
  if (threadIds.length === 0) return null;
  const map = yield* getPrunedWorkerRecords(sql, threadIds);
  for (const id of threadIds) {
    const record = map.get(id);
    if (record !== undefined) return record;
  }
  return null;
});

export const assertNotPrunedWorker = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.fn.Return<void, OrchestratorWorkerHistoryPrunedError> {
  const record = yield* getPrunedWorkerRecord(sql, threadId).pipe(Effect.orElseSucceed(() => null));
  if (record !== null) {
    return yield* toOrchestratorWorkerHistoryPrunedError(record);
  }
});

const attachedSqlClients = new WeakMap<object, SqlClient.SqlClient>();

export function attachSqlClient<T extends object>(
  service: T,
  sql: SqlClient.SqlClient | undefined,
): T {
  if (sql !== undefined) {
    attachedSqlClients.set(service, sql);
  }
  return service;
}

export function getAttachedSqlClient(service: object | undefined): SqlClient.SqlClient | undefined {
  return service === undefined ? undefined : attachedSqlClients.get(service);
}

export const getPrunedWorkerRecordForService = (
  service: object | undefined,
  threadId: ThreadId | string,
): Effect.Effect<PrunedWorkerRecord | null> => {
  const attached = getAttachedSqlClient(service);
  if (attached !== undefined) {
    return getPrunedWorkerRecord(attached, threadId).pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => null),
    );
  }
  return getPrunedWorkerRecordIfSqlAvailable(threadId);
};

const getPrunedWorkerRecordIfSqlAvailable = (
  threadId: ThreadId | string,
): Effect.Effect<PrunedWorkerRecord | null> =>
  Effect.serviceOption(SqlClient.SqlClient).pipe(
    Effect.flatMap((maybeSql) =>
      Option.isNone(maybeSql)
        ? Effect.succeed(null)
        : getPrunedWorkerRecord(maybeSql.value, threadId).pipe(
            NodeSqliteClient.readOnly,
            Effect.orElseSucceed(() => null),
          ),
    ),
  );

export function commandTargetThreadIds(
  command: OrchestrationV2ServerCommand,
  cascadeIds: ReadonlyArray<ThreadId> = [],
): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "thread.fork":
    case "thread.merge_back":
      return [command.targetThreadId, command.sourceThreadId];
    case "thread.created.record":
      return [command.parentThreadId, command.targetThreadId];
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
      return [command.parentThreadId];
    case "thread.delete":
    case "thread.archive":
    case "thread.unarchive":
      return [command.threadId, ...cascadeIds];
    default:
      return [command.threadId];
  }
}

export function isAllowedOnSealedThread(
  command: OrchestrationV2ServerCommand,
  storedThread: Pick<OrchestrationV2AppThread, "providerInstanceId"> | null,
): boolean {
  switch (command.type) {
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.guest-share.close":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tag.set":
    case "thread.tool-overrides.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.pull-request.sync":
    case "thread.issue.link":
    case "thread.issue.unlink":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "provider-session.detach":
    case "delegated_task.completion-delivery.dispose":
      return true;

    case "thread.pull-request.watch":
      return command.watching === false;

    case "thread.pull-request-watch.sync":
      return (
        command.wake === undefined &&
        command.watch === null &&
        !(command.others?.some((entry) => entry.watch !== null) ?? false)
      );

    case "thread.metadata.update":
      if (command.continuation !== undefined) return false;
      if (command.regenerateTitle === true) return false;
      if (
        command.limitRecovery != null &&
        (command.limitRecovery.autoResume === true || command.limitRecovery.snooze === true)
      ) {
        return false;
      }
      return true;

    case "thread.model-selection.set":
      return (
        storedThread !== null &&
        storedThread.providerInstanceId === command.modelSelection.instanceId
      );

    case "thread.stop":
    case "thread.create":
    case "thread.guest-share.open":
    case "thread.guest-share.redeem":
    case "thread.guest-message.submit":
    case "thread.guest-message.dismiss":
    case "thread.title.regeneration.complete":
    case "thread.workspace.move":
    case "thread.project.adopt-folder":
    case "thread.pull-request-watch.checks-reopen":
    case "thread.link-origin.adopt":
    case "thread.handoff.update":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "run.interrupt":
    case "run.output.submit":
    case "queued-message.promote-to-steer":
    case "queue.resume":
    case "queued-run.start":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "runtime-request.delivery.fail":
    case "thread.user-input.dismiss":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.fork":
    case "thread.merge_back":
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "thread.created.record":
    case "provider.switch":
    case "thread.interrupt.unresponsive":
    case "thread.background-work.settle":
    case "secret_request.record":
    case "feedback_request.record":
    case "handoff_request.record":
    case "link_request.record":
    case "chat.reply.publish":
    case "chat.reply.edit":
      return false;

    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
}

function isTerminalProviderSessionEvent(event: OrchestrationV2DomainEvent): boolean {
  return (
    event.type === "provider-session.updated" &&
    (event.payload.status === "stopped" || event.payload.status === "error") &&
    (event.payload.extensionStatuses === undefined || event.payload.extensionStatuses.length === 0)
  );
}

export function isTerminalProviderSessionOnlyReconcile(
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): boolean {
  return events.length > 0 && events.every((event) => isTerminalProviderSessionEvent(event));
}

function isCleanupEffectAllowedOnSealed(
  effect: EffectOutbox.PendingOrchestrationEffectV2,
): boolean {
  switch (effect.request.type) {
    case "attachment.cleanup":
    case "thread-content.purge":
    case "provider-session.detach":
    case "provider-session.apply-thread-title":
    case "scheduled-tasks.cleanup":
    case "terminal.cleanup":
    case "preview.cleanup":
      return true;
    case "provider-runtime.continue":
    case "provider-session.apply-model-selection":
    case "provider-turn.start":
    case "provider-turn.interrupt":
    case "provider-turn.steer":
    case "provider-turn.restart":
    case "runtime-request.respond":
    case "provider-thread.rollback":
    case "checkpoint.capture":
    case "thread-title.generate":
    case "delegated-tasks.stop":
      return false;
    default: {
      const exhaustive: never = effect.request;
      return exhaustive;
    }
  }
}

function isArmedLimitRecoveryJson(value: unknown): boolean {
  if (!Predicate.isObject(value)) return false;
  return value.autoResume === true || value.snooze === true;
}

const checkThreadCreatedAncestry = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  event: Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
) {
  const selfSealed = yield* getPrunedWorkerRecord(sql, event.threadId);
  if (selfSealed !== null) {
    return yield* new PrunedWorkerHistoryError(selfSealed);
  }
  const queue: Array<string> = [];
  if (event.payload.lineage.parentThreadId !== null) {
    queue.push(event.payload.lineage.parentThreadId);
  }
  if (event.payload.forkedFrom?.type === "run") {
    queue.push(event.payload.forkedFrom.threadId);
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const ancestorId = queue.shift()!;
    if (visited.has(ancestorId)) continue;
    visited.add(ancestorId);
    const sealed = yield* getPrunedWorkerRecord(sql, ancestorId);
    if (sealed !== null) {
      return yield* new PrunedWorkerHistoryError(sealed);
    }
    const rows = yield* sql<{
      readonly parent_id: string | null;
      readonly fork_source_id: string | null;
    }>`
      SELECT
        CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId')
          ELSE NULL END AS parent_id,
        CASE WHEN json_valid(payload_json) AND json_extract(payload_json, '$.forkedFrom.type') = 'run'
          THEN json_extract(payload_json, '$.forkedFrom.threadId')
          ELSE NULL END AS fork_source_id
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${ancestorId}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) continue;
    if (row.parent_id !== null && !visited.has(row.parent_id)) {
      queue.push(row.parent_id);
    }
    if (row.fork_source_id !== null && !visited.has(row.fork_source_id)) {
      queue.push(row.fork_source_id);
    }
  }
});

/** Unconditional command-level gate run inside EventSink.commitCommand's BEGIN IMMEDIATE transaction. */
export const assertSealedCommandGate = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  targetThreadIds: ReadonlyArray<ThreadId>,
  allowedOnSealed: boolean,
) {
  if (allowedOnSealed) return;
  const sealed = yield* findFirstPrunedWorkerRecord(sql, targetThreadIds);
  if (sealed !== null) {
    return yield* new PrunedWorkerHistoryError(sealed);
  }
});

/** Transactional gate inside EventSink.commitRejectedCommand (preserving deleted/archived ahead of Sealed). */
export const assertSealedRejectedCommandGate = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  targetThreadIds: ReadonlyArray<ThreadId>,
  allowedOnSealed: boolean,
  earlierLifecycleRefusal: boolean,
) {
  if (allowedOnSealed || earlierLifecycleRefusal) return;
  const sealed = yield* findFirstPrunedWorkerRecord(sql, targetThreadIds);
  if (sealed === null) return;
  const deleted = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_threads
    WHERE thread_id IN ${sql.in([...new Set(targetThreadIds)])}
      AND deleted_at IS NOT NULL
    LIMIT 1
  `;
  if (deleted.length > 0) return;
  return yield* new PrunedWorkerHistoryError(sealed);
});

/**
 * Exhaustive structural backstop run inside EventSink.commitCommand and all EventSink.write*
 * transactions before appending events or enqueueing effects.
 */
export const assertSealedWriteAllowed = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2> = [],
) {
  if (events.length === 0 && effects.length === 0) return;
  if (!(yield* hasPrunedWorkerLedgerTable(sql))) return;

  for (const event of events) {
    if (event.type === "thread.created") {
      yield* checkThreadCreatedAncestry(sql, event);
    }
  }

  const candidateThreadIds = new Set<string>();
  for (const event of events) {
    candidateThreadIds.add(event.threadId);
    if (event.type === "provider-thread.updated" && event.payload.appThreadId !== null) {
      candidateThreadIds.add(event.payload.appThreadId);
    }
  }
  for (const effect of effects) {
    candidateThreadIds.add(effect.threadId);
  }

  const sealedMap = yield* getPrunedWorkerRecords(sql, candidateThreadIds);
  if (sealedMap.size === 0) return;

  for (const effect of effects) {
    const sealed = sealedMap.get(effect.threadId);
    if (sealed !== undefined && !isCleanupEffectAllowedOnSealed(effect)) {
      return yield* new PrunedWorkerHistoryError(sealed);
    }
  }

  const stagedRuns = new Map<string, Record<string, unknown>>();
  const stagedSubagents = new Map<string, Record<string, unknown>>();
  const stagedThreads = new Map<string, Record<string, unknown>>();

  for (const event of events) {
    const sealed =
      sealedMap.get(event.threadId) ??
      (event.type === "provider-thread.updated" && event.payload.appThreadId !== null
        ? sealedMap.get(event.payload.appThreadId)
        : undefined);
    if (sealed === undefined) continue;

    switch (event.type) {
      case "thread.archived":
      case "thread.unarchived":
      case "thread.deleted":
      case "thread.settled":
      case "thread.unsettled":
      case "thread.snoozed":
      case "thread.unsnoozed":
      case "thread.pinned":
      case "thread.unpinned":
      case "thread.auto-settle-set":
      case "thread.pin-reordered":
      case "thread.active-reordered":
      case "thread.tags-updated":
      case "thread.tool-overrides-updated":
      case "thread.visited":
      case "thread.visit-recorded":
      case "thread.marked-unread":
      case "thread.pull-request-synced":
      case "thread.pull-request-link-updated":
      case "thread.issue-synced":
      case "thread.runtime-mode-updated":
      case "thread.interaction-mode-updated":
      case "thread.model-selection-updated":
      case "provider-session.detached":
        break;

      case "provider-session.updated": {
        if (!isTerminalProviderSessionEvent(event)) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        break;
      }

      case "run.updated": {
        if (
          event.payload.delegatedCompletion?.disposition !== "disposed" ||
          event.payload.delegatedCompletion.delivery !== null
        ) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        let existing = stagedRuns.get(event.payload.id);
        if (existing === undefined) {
          const rows = yield* sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${event.payload.id}
              AND thread_id = ${event.threadId}
            LIMIT 1
          `;
          const parsed = rows[0] === undefined ? null : parseJsonRecord(rows[0].payload_json);
          if (parsed === null) {
            return yield* new PrunedWorkerHistoryError(sealed);
          }
          existing = parsed;
        }
        const nextEncoded = yield* encodeRunJson(event.payload);
        const next = parseJsonRecord(nextEncoded);
        if (next === null) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        const { delegatedCompletion: _a, ...existingRest } = existing;
        const { delegatedCompletion: _b, ...nextRest } = next;
        if (!jsonDeepEqual(existingRest, nextRest)) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        stagedRuns.set(event.payload.id, next);
        break;
      }

      case "subagent.updated": {
        if (
          event.payload.completionDelivery?.state !== "disposed" ||
          event.payload.completionDelivery.observedByRunId !== null
        ) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        let existing = stagedSubagents.get(event.payload.id);
        if (existing === undefined) {
          const rows = yield* sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents
            WHERE subagent_id = ${event.payload.id}
              AND thread_id = ${event.threadId}
            LIMIT 1
          `;
          const parsed = rows[0] === undefined ? null : parseJsonRecord(rows[0].payload_json);
          if (parsed === null) {
            return yield* new PrunedWorkerHistoryError(sealed);
          }
          existing = parsed;
        }
        const nextEncoded = yield* encodeSubagentJson(event.payload);
        const next = parseJsonRecord(nextEncoded);
        if (next === null) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        const { completionDelivery: _a, updatedAt: _u1, ...existingRest } = existing;
        const { completionDelivery: _b, updatedAt: _u2, ...nextRest } = next;
        if (!jsonDeepEqual(existingRest, nextRest)) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        stagedSubagents.set(event.payload.id, next);
        break;
      }

      case "thread.guest-share-updated": {
        if ((event.payload.guestShare ?? null) !== null) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        break;
      }

      case "thread.metadata-updated": {
        let existing = stagedThreads.get(event.threadId);
        if (existing === undefined) {
          const rows = yield* sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${event.threadId}
            LIMIT 1
          `;
          const parsed = rows[0] === undefined ? null : parseJsonRecord(rows[0].payload_json);
          if (parsed === null) {
            return yield* new PrunedWorkerHistoryError(sealed);
          }
          existing = parsed;
        }
        const nextEncoded = yield* encodeAppThreadJson(event.payload);
        const next = parseJsonRecord(nextEncoded);
        if (next === null) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        const titleRegenNewlyNonNull =
          (next.titleRegeneration ?? null) !== null &&
          !jsonDeepEqual(existing.titleRegeneration ?? null, next.titleRegeneration ?? null);
        const handoffChanged = !jsonDeepEqual(existing.handoff ?? null, next.handoff ?? null);
        const limitRecoveryNewlyArmed =
          isArmedLimitRecoveryJson(next.limitRecovery) &&
          !jsonDeepEqual(existing.limitRecovery ?? null, next.limitRecovery ?? null);
        const rollbackMutated =
          !jsonDeepEqual(existing.rollbackFailure ?? null, next.rollbackFailure ?? null) ||
          !jsonDeepEqual(existing.rollbackRequestId ?? null, next.rollbackRequestId ?? null);
        const providerChanged = existing.providerInstanceId !== next.providerInstanceId;
        if (
          titleRegenNewlyNonNull ||
          handoffChanged ||
          limitRecoveryNewlyArmed ||
          rollbackMutated ||
          providerChanged
        ) {
          return yield* new PrunedWorkerHistoryError(sealed);
        }
        stagedThreads.set(event.threadId, next);
        break;
      }

      case "thread.created":
      case "thread.provider-switched":
      case "run.created":
      case "run.background-work-cancelled":
      case "run.output-submitted":
      case "run-attempt.created":
      case "run-attempt.updated":
      case "node.updated":
      case "provider-session.attached":
      case "provider-thread.updated":
      case "provider-turn.updated":
      case "runtime-request.updated":
      case "message.updated":
      case "turn-item.updated":
      case "plan.updated":
      case "checkpoint-scope.created":
      case "checkpoint.captured":
      case "checkpoint.rollback-requested":
      case "context-handoff.updated":
      case "context-transfer.created":
      case "context-transfer.updated":
        return yield* new PrunedWorkerHistoryError(sealed);

      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  }
});

const readStoredProviderInstanceId = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly provider_instance_id: string | null }>`
    SELECT
      CASE WHEN json_valid(payload_json)
        THEN COALESCE(json_extract(payload_json, '$.providerInstanceId'), default_provider)
        ELSE default_provider END AS provider_instance_id
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `.pipe(
    Effect.map((rows) => {
      const id = rows[0]?.provider_instance_id;
      return id == null
        ? null
        : ({ providerInstanceId: id as ProviderInstanceId } satisfies Pick<
            OrchestrationV2AppThread,
            "providerInstanceId"
          >);
    }),
  );

export const resolveAllowedOnSealedForCommand = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  command: OrchestrationV2ServerCommand,
) {
  if (command.type !== "thread.model-selection.set") {
    return isAllowedOnSealedThread(command, null);
  }
  const stored = yield* readStoredProviderInstanceId(sql, command.threadId);
  return isAllowedOnSealedThread(command, stored);
});

/**
 * Single read-only snapshot lookup for Orchestrator's receipt replay fast path:
 * reads the receipt and seal state together so pre-seal accepted receipts on a
 * Sealed thread always throw OrchestratorWorkerHistoryPrunedError.
 */
export const readReceiptWithSealedGuard = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  commandReceipts: CommandReceiptStore.CommandReceiptStoreV2["Service"],
  command: OrchestrationV2ServerCommand,
  cascadeIds: ReadonlyArray<ThreadId> = [],
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId);
        if (Option.isNone(existingReceipt)) {
          return existingReceipt;
        }
        const targetThreadIds = commandTargetThreadIds(command, cascadeIds);
        const sealed = yield* findFirstPrunedWorkerRecord(sql, targetThreadIds);
        if (sealed === null) {
          return existingReceipt;
        }
        const allowed = yield* resolveAllowedOnSealedForCommand(sql, command);
        if (allowed) {
          return existingReceipt;
        }
        if (existingReceipt.value.status === "accepted") {
          return yield* toOrchestratorWorkerHistoryPrunedError(sealed);
        }
        // Keep deleted/archived earlier-lifecycle rejections ahead of Sealed on replay.
        const lifecycle = yield* sql`
          SELECT 1
          FROM orchestration_v2_projection_threads
          WHERE thread_id IN ${sql.in([...new Set(targetThreadIds)])}
            AND (deleted_at IS NOT NULL OR archived_at IS NOT NULL)
          LIMIT 1
        `;
        if (lifecycle.length === 0) {
          return yield* toOrchestratorWorkerHistoryPrunedError(sealed);
        }
        return existingReceipt;
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
});

/** Pre-check in ThreadMessageIntake before validating or claiming attachments (deleted/archived stay ahead). */
export const checkSealedBeforeAttachments = Effect.fnUntraced(function* (
  threadId: ThreadId,
  idleOnly?: boolean,
  service?: object,
): Effect.fn.Return<void, OrchestratorWorkerHistoryPrunedError> {
  if (idleOnly === true) return;
  const attachedSql = getAttachedSqlClient(service);
  const sql =
    attachedSql ?? Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  if (sql === undefined) return;
  const check = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly deleted_at: string | null;
      readonly archived_at: string | null;
    }>`
      SELECT deleted_at, archived_at
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined || row.deleted_at !== null || row.archived_at !== null) {
      return null;
    }
    return yield* getPrunedWorkerRecord(sql, threadId);
  }).pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => null),
  );
  const sealed = yield* check;
  if (sealed !== null) {
    return yield* toOrchestratorWorkerHistoryPrunedError(sealed);
  }
});

/**
 * ScheduledTaskService transactional seal check for `upsert` inside BEGIN IMMEDIATE.
 * Evaluates post-COALESCE effective thread_id, disallows rebinding while running, and
 * rejects new, changed, or enabled bindings to a Sealed worker thread.
 */
export const assertScheduledTaskUpsertAllowed = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly taskId: string;
    readonly projectId: string;
    readonly threadId: string | null;
    readonly threadMode: "new_thread" | "continue" | "fresh_session";
    readonly enabled: boolean;
    readonly unboundThreadId: string | null;
  },
): Effect.fn.Return<void, string> {
  const existingRows = yield* sql<{
    readonly thread_id: string | null;
    readonly project_id: string;
    readonly last_run_status: string;
  }>`
    SELECT thread_id, project_id, last_run_status
    FROM scheduled_tasks
    WHERE task_id = ${input.taskId}
    LIMIT 1
  `.pipe(Effect.orDie);
  const existing = existingRows[0];
  const effectiveThreadId =
    existing === undefined
      ? input.threadId
      : input.threadMode === "new_thread"
        ? null
        : input.projectId !== existing.project_id
          ? input.threadId
          : (input.threadId ??
            (existing.thread_id === input.unboundThreadId ? null : existing.thread_id));

  if (
    existing !== undefined &&
    existing.last_run_status === "running" &&
    existing.thread_id !== effectiveThreadId
  ) {
    return yield* Effect.fail(
      "Cannot change a scheduled task's target thread while it is running.",
    );
  }

  if (effectiveThreadId === null) return;
  const sealed = yield* getPrunedWorkerRecord(sql, effectiveThreadId).pipe(Effect.orDie);
  if (sealed === null) return;

  const unchangedDisabled =
    !input.enabled &&
    existing !== undefined &&
    existing.thread_id === effectiveThreadId &&
    existing.last_run_status !== "running";
  if (!unchangedDisabled) {
    return yield* Effect.fail(toOrchestratorWorkerHistoryPrunedError(sealed).message);
  }
});

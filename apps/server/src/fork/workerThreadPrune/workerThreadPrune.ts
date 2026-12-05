import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PROJECTION_RECOVERY_PREDICATES } from "../../orchestration-v2/ProjectionStore.ts";
import { holdServerOwnershipLock, isServerOwnershipHeld } from "../../serverOwnership.ts";
import {
  clearPersistedServerRuntimeState,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../../serverRuntimeState.ts";
import {
  ensureSealedWorkerThreadsSchema,
  getPrunedWorkerRecord,
  hasPrunedWorkerLedgerTable,
} from "./sealedWorkerThreads.ts";

export const DEFAULT_WORKER_THREAD_IDLE_DAYS = 7;
// SQLite's busy handler sleeps up to 100 ms between tries, so a writer that waits on one
// transaction would otherwise keep missing the lock between back-to-back transactions.
const LOCK_HANDOFF_PAUSE = Duration.millis(100);

/**
 * The transcript of a worker thread. The thread row, runs, run attempts, subagent records, provider
 * and checkpoint records, and pull request links stay, so lists, parents, and usage still read them.
 */
export const WORKER_CONTENT_TABLES = [
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_runtime_requests",
] as const;
export type WorkerContentTable = (typeof WORKER_CONTENT_TABLES)[number];
export type WorkerContentRows = Readonly<Record<WorkerContentTable, number>>;

export class WorkerThreadPruneOwnershipError extends Schema.TaggedError<WorkerThreadPruneOwnershipError>()(
  "WorkerThreadPruneOwnershipError",
  {
    reason: Schema.Literals(["live_server_required", "incompatible_live_server"]),
    statePath: Schema.String,
  },
) {
  override get message(): string {
    return this.reason === "live_server_required"
      ? `No live T3 Code server with sealed-pruned-worker support is running for ${this.statePath}. Start or restart the server, or omit --require-live-server for an offline prune.`
      : `The running T3 Code server for ${this.statePath} does not advertise sealed-pruned-worker support (sealedPrunedWorkers: true). Restart the server on the current build before pruning worker threads.`;
  }
}

export interface WorkerThreadPruneOptions {
  readonly idleDays?: number;
}

export interface WorkerThreadPruneExecutionOptions {
  readonly serverRuntimeStatePath?: string;
  readonly requireLiveServer?: boolean;
}

export interface WorkerThreadPrunePlan {
  readonly now: DateTime.Utc;
  readonly idleDays: number;
  readonly workerThreadCount: number;
  /** Idle workers that keep their transcript because recovery, holds, schedules, a child, or a fork reads it. */
  readonly keptThreadCount: number;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly rows: WorkerContentRows;
  /** Bytes of the rows' own values; index entries and page slack free more. */
  readonly rowBytes: number;
}

export interface WorkerThreadPruneResult {
  readonly prunedThreadCount: number;
  /** Planned threads whose transcript the check at delete time kept. */
  readonly skippedThreadCount: number;
  readonly rows: WorkerContentRows;
  readonly usedBytesBefore: number;
  readonly usedBytesAfter: number;
  /** A running server returns freed pages to disk only in incremental auto_vacuum mode. */
  readonly incrementalVacuum: boolean;
}

const emptyRows = (): Record<WorkerContentTable, number> =>
  Object.fromEntries(WORKER_CONTENT_TABLES.map((table) => [table, 0])) as Record<
    WorkerContentTable,
    number
  >;

const normalizeIdleDays = (idleDays: number | undefined): number => {
  const days = idleDays ?? DEFAULT_WORKER_THREAD_IDLE_DAYS;
  if (!Number.isInteger(days) || days < 1) {
    throw new RangeError(`idleDays must be an integer >= 1 (received ${String(days)}).`);
  }
  return days;
};

/** Verifies a live Slice-1 server holds the ownership lock and advertises sealedPrunedWorkers: true. */
export const verifyLiveSlice1Server = Effect.fn("WorkerThreadPrune.verifyLiveSlice1Server")(
  function* (serverRuntimeStatePath: string) {
    if (!isServerOwnershipHeld(serverRuntimeStatePath)) {
      return yield* new WorkerThreadPruneOwnershipError({
        reason: "live_server_required",
        statePath: serverRuntimeStatePath,
      });
    }
    const state = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
    if (Option.isNone(state)) {
      return yield* new WorkerThreadPruneOwnershipError({
        reason: "live_server_required",
        statePath: serverRuntimeStatePath,
      });
    }
    if (state.value.sealedPrunedWorkers !== true) {
      return yield* new WorkerThreadPruneOwnershipError({
        reason: "incompatible_live_server",
        statePath: serverRuntimeStatePath,
      });
    }
  },
);

/**
 * Ownership fence for non-dry-run pruning:
 * - `--require-live-server`: verifies a live Slice-1 server initially and before each transaction.
 * - Otherwise: acquires the exclusive offline lock (clearing any stale owned server-runtime.json)
 *   for the full prune run, or if busy falls back to verifying the live Slice-1 server.
 */
export const withPruneOwnershipFence = <A, E, R>(
  options: {
    readonly serverRuntimeStatePath: string;
    readonly requireLiveServer: boolean;
  },
  body: (context: {
    readonly mode: "live" | "offline";
    readonly beforeEachTransaction: Effect.Effect<
      void,
      WorkerThreadPruneOwnershipError,
      Effect.Services<ReturnType<typeof verifyLiveSlice1Server>>
    >;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { serverRuntimeStatePath, requireLiveServer } = options;
      if (requireLiveServer) {
        yield* verifyLiveSlice1Server(serverRuntimeStatePath);
        return yield* body({
          mode: "live",
          beforeEachTransaction: verifyLiveSlice1Server(serverRuntimeStatePath),
        });
      }
      const acquiredOffline = yield* holdServerOwnershipLock(serverRuntimeStatePath).pipe(
        Effect.as(true),
        Effect.catchTags({
          ServerAlreadyRunningError: () => Effect.succeed(false),
        }),
      );
      if (acquiredOffline) {
        const previous = yield* readPersistedServerRuntimeState(serverRuntimeStatePath);
        if (Option.isSome(previous) && previous.value.ownerId !== undefined) {
          yield* clearPersistedServerRuntimeState(serverRuntimeStatePath);
        }
        return yield* body({
          mode: "offline",
          beforeEachTransaction: Effect.void,
        });
      }
      yield* verifyLiveSlice1Server(serverRuntimeStatePath);
      return yield* body({
        mode: "live",
        beforeEachTransaction: verifyLiveSlice1Server(serverRuntimeStatePath),
      });
    }),
  );

type ThreadDagRow = {
  readonly thread_id: string;
  readonly deleted_at: string | null;
  readonly parent_thread_id: string | null;
  readonly relationship_to_parent: string | null;
  readonly creation_source: string | null;
  readonly fork_source_thread_id: string | null;
};

/**
 * A T3-controlled worker is a live subagent thread started by T3 (not provider-native).
 */
const isLiveT3ControlledWorker = (row: ThreadDagRow): boolean =>
  row.deleted_at === null &&
  row.relationship_to_parent === "subagent" &&
  row.parent_thread_id !== null &&
  row.creation_source !== "provider";

const readThreadDagRows = (sql: SqlClient.SqlClient) =>
  sql<ThreadDagRow>`
    SELECT
      thread_id,
      deleted_at,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent_thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END AS relationship_to_parent,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.creationSource') END AS creation_source,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END AS fork_source_thread_id
    FROM orchestration_v2_projection_threads
    ORDER BY thread_id ASC
  `;

/**
 * Computes iterative post-order over ALL rows in `orchestration_v2_projection_threads`
 * (including deleted tombstones) so descendants and forks always appear before their ancestors.
 */
function buildPostOrderThreadDag(rows: ReadonlyArray<ThreadDagRow>): {
  readonly postOrder: ReadonlyArray<string>;
  readonly byId: ReadonlyMap<string, ThreadDagRow>;
  readonly childrenOf: ReadonlyMap<string, ReadonlyArray<string>>;
} {
  const byId = new Map<string, ThreadDagRow>();
  const childrenMap = new Map<string, Array<string>>();
  const addChild = (ancestor: string | null, child: string) => {
    if (ancestor === null || ancestor === child) return;
    let list = childrenMap.get(ancestor);
    if (list === undefined) {
      list = [];
      childrenMap.set(ancestor, list);
    }
    if (!list.includes(child)) {
      list.push(child);
    }
  };

  for (const row of rows) {
    byId.set(row.thread_id, row);
  }
  for (const row of rows) {
    addChild(row.parent_thread_id, row.thread_id);
    addChild(row.fork_source_thread_id, row.thread_id);
  }
  for (const list of childrenMap.values()) {
    list.sort();
  }

  const visited = new Set<string>();
  const expanded = new Set<string>();
  const postOrder: Array<string> = [];
  const allIds = [...byId.keys()].sort();

  for (const rootId of allIds) {
    if (visited.has(rootId)) continue;
    const stack: Array<string> = [rootId];
    while (stack.length > 0) {
      const current = stack[stack.length - 1]!;
      if (expanded.has(current)) {
        stack.pop();
        if (!visited.has(current)) {
          visited.add(current);
          postOrder.push(current);
        }
        continue;
      }
      expanded.add(current);
      const children = childrenMap.get(current) ?? [];
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i]!;
        if (!visited.has(child) && !expanded.has(child)) {
          stack.push(child);
        }
      }
    }
  }

  return { postOrder, byId, childrenOf: childrenMap };
}

function hasThreadActiveHoldFromPayload(payloadJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!Predicate.isObject(parsed)) return true;
    const lineage = Predicate.isObject(parsed.lineage) ? parsed.lineage : null;
    if (
      lineage === null ||
      lineage.relationshipToParent !== "subagent" ||
      typeof lineage.parentThreadId !== "string" ||
      lineage.parentThreadId.length === 0
    ) {
      return true;
    }
    if (parsed.creationSource === "provider") return true;
    const handoff = Predicate.isObject(parsed.handoff) ? parsed.handoff : null;
    if (handoff !== null && (handoff.state === "pending" || handoff.state === "departing")) {
      return true;
    }
    if (parsed.guestShare != null) return true;
    if (parsed.titleRegeneration != null) return true;
    if (Array.isArray(parsed.pullRequests)) {
      for (const pr of parsed.pullRequests) {
        if (Predicate.isObject(pr) && pr.watch != null) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/** Single-thread base eligibility check (PK + indexed queries, zero table scans). */
const checkBaseWorkerEligibility = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
  idleDays: number,
  options?: { readonly sealedOverride?: ReadonlySet<string> },
) {
  const isSealed =
    options?.sealedOverride !== undefined
      ? options.sealedOverride.has(threadId)
      : (yield* getPrunedWorkerRecord(sql, threadId)) !== null;
  if (isSealed) return { idle: false, eligible: false };

  const threadRows = yield* sql<{
    readonly deleted_at: string | null;
    readonly created_at: string;
    readonly payload_json: string;
  }>`
    SELECT deleted_at, created_at, payload_json
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `;
  const threadRow = threadRows[0];
  if (threadRow === undefined || threadRow.deleted_at !== null) {
    return { idle: false, eligible: false };
  }

  const openRunRows = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId}
      AND status NOT IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
    LIMIT 1
  `;
  if (openRunRows.length > 0) {
    return { idle: false, eligible: false };
  }

  const activityRows = yield* sql<{ readonly last_activity_at: string }>`
    SELECT MAX(
      ${threadRow.created_at},
      COALESCE((
        SELECT MAX(MAX(requested_at, COALESCE(completed_at, '')))
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
      ), ''),
      COALESCE((
        SELECT MAX(updated_at)
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
      ), ''),
      COALESCE((
        SELECT MAX(updated_at)
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${threadId}
      ), '')
    ) AS last_activity_at
  `;
  const cutoff = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(idleDays)));
  const lastActivity = activityRows[0]?.last_activity_at ?? threadRow.created_at;
  if (!(lastActivity < cutoff)) {
    return { idle: false, eligible: false };
  }

  if (hasThreadActiveHoldFromPayload(threadRow.payload_json)) {
    return { idle: true, eligible: false };
  }

  const pendingMergeBack = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_context_transfers
    WHERE target_thread_id = ${threadId}
      AND status = 'pending'
      AND type = 'merge_back'
    LIMIT 1
  `;
  if (pendingMergeBack.length > 0) {
    return { idle: true, eligible: false };
  }

  return { idle: true, eligible: true };
});

/**
 * Two-query iterative TypeScript BFS over `fork_threads_parent_idx` and `fork_threads_fork_source_idx`,
 * traversing deleted intermediate tombstones to verify zero live unsealed descendants exist.
 */
const hasLiveUnsealedDescendant = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  sealedOverride?: ReadonlySet<string>,
) {
  const hasLedger = sealedOverride === undefined ? yield* hasPrunedWorkerLedgerTable(sql) : false;
  const visited = new Set<string>([threadId]);
  const queue: Array<string> = [threadId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const parentChildren = yield* sql<{
      readonly thread_id: string;
      readonly deleted_at: string | null;
    }>`
      SELECT thread_id, deleted_at
      FROM orchestration_v2_projection_threads
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND json_extract(payload_json, '$.lineage.parentThreadId') = ${currentId}
    `;
    const forkChildren = yield* sql<{
      readonly thread_id: string;
      readonly deleted_at: string | null;
    }>`
      SELECT thread_id, deleted_at
      FROM orchestration_v2_projection_threads
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
        AND json_extract(payload_json, '$.forkedFrom.threadId') = ${currentId}
    `;

    for (const child of [...parentChildren, ...forkChildren]) {
      if (visited.has(child.thread_id)) continue;
      visited.add(child.thread_id);
      if (child.deleted_at === null) {
        const childSealed =
          sealedOverride !== undefined
            ? sealedOverride.has(child.thread_id)
            : hasLedger &&
              (yield* sql`
                SELECT 1 FROM fork_pruned_worker_threads
                WHERE thread_id = ${child.thread_id}
                LIMIT 1
              `).length > 0;
        if (!childSealed) return true;
      }
      queue.push(child.thread_id);
    }
  }

  return false;
});

function hasLiveUnsealedDescendantInMemory(
  threadId: string,
  byId: ReadonlyMap<string, ThreadDagRow>,
  childrenOf: ReadonlyMap<string, ReadonlyArray<string>>,
  sealedSet: ReadonlySet<string>,
): boolean {
  const visited = new Set<string>([threadId]);
  const queue: Array<string> = [threadId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    for (const childId of childrenOf.get(currentId) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      const childRow = byId.get(childId);
      if (childRow !== undefined && childRow.deleted_at === null && !sealedSet.has(childId)) {
        return true;
      }
      queue.push(childId);
    }
  }
  return false;
}

/**
 * Single-thread indexed recovery check covering a superset of all 6 ProjectionStore
 * recovery kinds plus waiting request cards, open remote delegations, non-terminal app-owned
 * subagents, and dormant/armed usage-limit recovery.
 */
export const isThreadInRecovery = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
) {
  // 1. Pending/running outbox effects
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId}
        AND status IN ('pending', 'running')
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 2. Pending runtime requests
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${threadId}
        AND status = 'pending'
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 3a. Pending unread steers
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
      JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_message'
        AND item.status = 'pending'
        AND run.status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.unreadSteerRunStatuses)}
        AND CASE WHEN json_valid(item.payload_json)
          THEN json_extract(item.payload_json, '$.inputIntent') IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.unreadSteerInputIntents)}
          ELSE 0 END
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 3b. Waiting interactive cards (handoff/link/feedback/secret)
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND type IN ('handoff_request', 'link_request', 'feedback_request', 'secret_request')
        AND status = 'waiting'
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 3c. Active background work turn items matching recovery predicate
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
      WHERE item.thread_id = ${threadId}
        AND item.type IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.activeBackgroundTurnItemTypes)}
        AND item.status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.activeBackgroundTurnItemStatuses)}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
        )
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 4a. Non-terminal runs (covers queued-runs, runtime active/queued runs, restart-continuations starting)
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND status NOT IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 4b. Delegated completion deliveries (079 partial index)
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.delegatedCompletionDeliverySql)}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 5a. subagent-results branch 1 & 2 (forkedFrom.type = 'node' on child thread T)
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads AS child
      WHERE child.thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.subagentResultChildSql("child"))}
        AND (EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS requested
          JOIN orchestration_v2_projection_subagents AS task
            ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
          WHERE requested.thread_id = child.thread_id
            AND requested.status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
            AND task.child_thread_id = child.thread_id
            AND json_extract(task.payload_json, '$.origin') = 'app_owned'
            AND json_extract(task.payload_json, '$.result') IS NULL
        ) OR (
          (SELECT status FROM orchestration_v2_projection_runs
           WHERE thread_id = child.thread_id
             AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
           ORDER BY ordinal DESC LIMIT 1
          ) IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_context_transfers
            WHERE source_thread_id = child.thread_id
              AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
              AND type = 'subagent_result'
          )
        ))
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 5b. Direct child_thread_id = T subagent rows awaiting completion or result
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_subagents
      WHERE child_thread_id = ${threadId}
        AND origin = 'app_owned'
        AND (
          status IN ('idle', 'pending', 'running', 'waiting')
          OR (json_valid(payload_json) AND json_extract(payload_json, '$.result') IS NULL)
        )
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 6. Active provider_native subagents and non-terminal app_owned subagents owned by T
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
        AND (
          (origin = 'provider_native' AND status IN ('pending', 'running', 'waiting'))
          OR (origin = 'app_owned' AND status IN ('idle', 'pending', 'running', 'waiting'))
        )
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 7. Run-less root_turn nodes
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_nodes
      WHERE thread_id = ${threadId}
        AND status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.liveNodeStatuses)}
        AND run_id IS NULL
        AND kind = 'root_turn'
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 8. Open remote delegations owned by T
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.openRemoteDelegationSql)}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 9a. Pending provider_threads owned directly by T
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_provider_threads
      WHERE thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.pendingProviderThreadSql())}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 9b. Inverted nodes -> pending provider_threads
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_nodes AS nodes
      JOIN orchestration_v2_projection_provider_threads AS pt
        ON pt.owner_node_id = nodes.node_id
      WHERE nodes.thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.pendingProviderThreadSql("pt"))}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 9c. Inverted provider_native subagents -> pending provider_threads
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_subagents AS subagents
      JOIN orchestration_v2_projection_provider_threads AS pt
        ON pt.provider_thread_id = subagents.provider_thread_id
      WHERE subagents.thread_id = ${threadId}
        AND subagents.origin = 'provider_native'
        AND subagents.provider_thread_id IS NOT NULL
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.pendingProviderThreadSql("pt"))}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 9d. Bound provider_sessions via provider_session_bindings
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
      JOIN orchestration_v2_projection_provider_sessions AS sessions
        ON sessions.provider_session_id = bindings.provider_session_id
      WHERE bindings.thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.nonTerminalSessionOrExtensionSql("sessions"))}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 9e. Detached non-terminal provider_sessions targeting T
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_provider_sessions AS sessions
      WHERE sessions.thread_id = ${threadId}
        AND sessions.status NOT IN ('stopped', 'error')
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
          WHERE bindings.provider_session_id = sessions.provider_session_id
        )
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  // 10. Single-thread usage-limit recovery (honoring explicit autoResume = 0 opt-out while
  // preserving archived, settled, or snoozedUntil > now failures).
  const nowIso = DateTime.formatIso(now);
  if (
    (yield* sql`
      SELECT 1
      FROM orchestration_v2_projection_threads AS t
      INNER JOIN orchestration_v2_projection_runs AS r ON r.run_id = (
        SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
        WHERE latest.thread_id = t.thread_id
          AND NOT (
            latest.status IN ('queued', 'preparing', 'cancelled')
            AND json_extract(latest.payload_json, '$.startedAt') IS NULL
          )
        ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
          latest.ordinal DESC, latest.run_id DESC
        LIMIT 1
      ) AND r.status = 'failed'
      INNER JOIN orchestration_v2_projection_turn_items AS item ON item.turn_item_id = (
        SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items AS error
        WHERE error.thread_id = t.thread_id
          AND error.run_id = r.run_id
          AND error.type = 'error'
          AND error.status = 'failed'
          AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
        ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
        LIMIT 1
      )
      WHERE t.thread_id = ${threadId}
        AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
        AND json_extract(item.payload_json, '$.failure.resetAt') IS NOT NULL
        AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) >
            julianday(COALESCE(r.completed_at, json_extract(t.payload_json, '$.updatedAt')))
        AND NOT (
          json_valid(t.payload_json)
          AND json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
          AND json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
          AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 0
          AND (
            json_extract(t.payload_json, '$.snoozedUntil') IS NULL
            OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday(${nowIso})
          )
        )
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  return false;
});

const readScheduledTasksSchemaInfo = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const table = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'scheduled_tasks'
  `;
  if (table.length === 0) {
    return { hasTable: false, hasPendingOutcomeColumn: false };
  }
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('scheduled_tasks')
  `;
  return {
    hasTable: true,
    hasPendingOutcomeColumn: columns.some((col) => col.name === "pending_outcome_thread_id"),
  };
});

/** Single-thread indexed active-schedule check (via idx_fork_scheduled_tasks_*). */
const hasActiveSchedule = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  schemaInfo?: { readonly hasTable: boolean; readonly hasPendingOutcomeColumn: boolean },
) {
  const info = schemaInfo ?? (yield* readScheduledTasksSchemaInfo(sql));
  if (!info.hasTable) return false;
  if (
    (yield* sql`
      SELECT 1 FROM scheduled_tasks
      WHERE thread_id IS NOT NULL
        AND thread_id = ${threadId}
        AND (enabled = 1 OR last_run_status = 'running')
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }
  if (
    info.hasPendingOutcomeColumn &&
    (yield* sql`
      SELECT 1 FROM scheduled_tasks
      WHERE pending_outcome_thread_id IS NOT NULL
        AND pending_outcome_thread_id = ${threadId}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }
  return false;
});

/** Atomic single-thread eligibility check (`canPrune`) run inside BEGIN IMMEDIATE. */
const canPruneWorkerInTransaction = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
  idleDays: number,
  scheduledTasksSchema?: { readonly hasTable: boolean; readonly hasPendingOutcomeColumn: boolean },
) {
  const base = yield* checkBaseWorkerEligibility(sql, threadId, now, idleDays);
  if (!base.eligible) return false;
  if (yield* hasLiveUnsealedDescendant(sql, threadId)) return false;
  if (yield* isThreadInRecovery(sql, threadId, now)) return false;
  if (yield* hasActiveSchedule(sql, threadId, scheduledTasksSchema)) return false;
  return true;
});

const readUsedBytes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [pages] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
  const [free] = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
  const [size] = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  return ((pages?.page_count ?? 0) - (free?.freelist_count ?? 0)) * (size?.page_size ?? 0);
});

/**
 * Finds T3-controlled worker threads idle for `idleDays` (default 7) whose transcript nothing
 * still reads. Simulates each eligible `content_rows > 0` worker's seal in post-order across one
 * read snapshot so dry-run parent+child pairs match live prune.
 */
export const planWorkerThreadPrune = Effect.fn("WorkerThreadPrune.plan")(function* (
  options?: WorkerThreadPruneOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const idleDays = normalizeIdleDays(options?.idleDays);
  const now = yield* DateTime.now;

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const dagRows = yield* readThreadDagRows(sql);
        const { postOrder, byId, childrenOf } = buildPostOrderThreadDag(dagRows);
        const scheduledTasksSchema = yield* readScheduledTasksSchemaInfo(sql);

        const existingSealed = new Set<string>();
        if (yield* hasPrunedWorkerLedgerTable(sql)) {
          const sealedRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM fork_pruned_worker_threads
          `;
          for (const row of sealedRows) existingSealed.add(row.thread_id);
        }
        const simulatedSealed = new Set(existingSealed);

        const columns = new Map<WorkerContentTable, string>();
        for (const table of WORKER_CONTENT_TABLES) {
          const info = yield* sql<{ readonly name: string }>`
            SELECT name FROM pragma_table_info(${table})
          `;
          columns.set(
            table,
            info.map(({ name }) => `COALESCE(LENGTH(CAST("${name}" AS BLOB)), 0)`).join(" + "),
          );
        }

        let workerThreadCount = 0;
        let keptThreadCount = 0;
        const rows = emptyRows();
        let rowBytes = 0;
        const threadIds: Array<ThreadId> = [];

        for (const threadId of postOrder) {
          const row = byId.get(threadId);
          if (row === undefined || !isLiveT3ControlledWorker(row)) continue;
          workerThreadCount += 1;
          if (existingSealed.has(threadId)) continue;

          const base = yield* checkBaseWorkerEligibility(sql, threadId, now, idleDays, {
            sealedOverride: simulatedSealed,
          });
          if (!base.idle) continue;
          const blocked =
            !base.eligible ||
            hasLiveUnsealedDescendantInMemory(threadId, byId, childrenOf, simulatedSealed) ||
            (yield* isThreadInRecovery(sql, threadId, now)) ||
            (yield* hasActiveSchedule(sql, threadId, scheduledTasksSchema));
          if (blocked) {
            keptThreadCount += 1;
            continue;
          }

          let threadRows = 0;
          let threadBytes = 0;
          const measuredCounts = emptyRows();
          for (const table of WORKER_CONTENT_TABLES) {
            const [measured] = yield* sql<{
              readonly count: number;
              readonly bytes: number | null;
            }>`
              SELECT COUNT(*) AS count, SUM(${sql.literal(columns.get(table)!)}) AS bytes
              FROM ${sql(table)} WHERE thread_id = ${threadId}
            `;
            const count = measured?.count ?? 0;
            measuredCounts[table] = count;
            threadRows += count;
            threadBytes += measured?.bytes ?? 0;
          }
          if (threadRows > 0) {
            threadIds.push(ThreadId.make(threadId));
            simulatedSealed.add(threadId);
            for (const table of WORKER_CONTENT_TABLES) rows[table] += measuredCounts[table];
            rowBytes += threadBytes;
          }
        }

        return {
          now,
          idleDays,
          workerThreadCount,
          keptThreadCount,
          threadIds,
          rows,
          rowBytes,
        } satisfies WorkerThreadPrunePlan;
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
});

export const prunePlannedThreads = Effect.fnUntraced(function* <R = never>(
  plan: WorkerThreadPrunePlan,
  beforeEachTransaction: Effect.Effect<void, WorkerThreadPruneOwnershipError, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureSealedWorkerThreadsSchema(sql);
  const usedBytesBefore = yield* readUsedBytes;
  const scheduledTasksSchema = yield* readScheduledTasksSchemaInfo(sql);

  // Order planned threads in post-order over all rows (including deleted tombstones)
  // even when a caller supplies a custom plan.
  const dagRows = yield* readThreadDagRows(sql).pipe(NodeSqliteClient.readOnly);
  const { postOrder } = buildPostOrderThreadDag(dagRows);
  const plannedSet = new Set<string>(plan.threadIds);
  const orderedIds: Array<ThreadId> = [];
  for (const id of postOrder) {
    if (plannedSet.has(id)) {
      orderedIds.push(ThreadId.make(id));
      plannedSet.delete(id);
    }
  }
  for (const remaining of plannedSet) {
    orderedIds.push(ThreadId.make(remaining));
  }

  const rows = emptyRows();
  let prunedThreadCount = 0;
  let skippedThreadCount = 0;

  for (const threadId of orderedIds) {
    yield* beforeEachTransaction;
    const deleted = yield* sql.withTransaction(
      Effect.gen(function* () {
        if (
          !(yield* canPruneWorkerInTransaction(
            sql,
            threadId,
            plan.now,
            plan.idleDays,
            scheduledTasksSchema,
          ))
        ) {
          return null;
        }
        const counts = emptyRows();
        let totalDeleted = 0;
        for (const table of WORKER_CONTENT_TABLES) {
          yield* sql`DELETE FROM ${sql(table)} WHERE thread_id = ${threadId}`;
          // changes() leaves out the message search rows the delete trigger removes.
          const [result] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
          const count = result?.count ?? 0;
          counts[table] = count;
          totalDeleted += count;
        }
        if (totalDeleted === 0) {
          return null;
        }
        const prunedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT OR IGNORE INTO fork_pruned_worker_threads (thread_id, pruned_at)
          VALUES (${threadId}, ${prunedAt})
        `;
        yield* sql`
          DELETE FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = ${threadId}
        `;
        return counts;
      }),
    );
    yield* Effect.sleep(LOCK_HANDOFF_PAUSE);
    if (deleted === null) {
      skippedThreadCount += 1;
      continue;
    }
    prunedThreadCount += 1;
    for (const table of WORKER_CONTENT_TABLES) rows[table] += deleted[table];
  }

  const [mode] = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  return {
    prunedThreadCount,
    skippedThreadCount,
    rows,
    usedBytesBefore,
    usedBytesAfter: yield* readUsedBytes,
    incrementalVacuum: mode?.auto_vacuum === 2,
  } satisfies WorkerThreadPruneResult;
});

/**
 * Deletes and permanently seals each planned worker's transcript in its own BEGIN IMMEDIATE
 * transaction after re-verifying all single-thread indexed eligibility checks.
 */
export const pruneWorkerThreads = Effect.fn("WorkerThreadPrune.prune")(function* (
  plan: WorkerThreadPrunePlan,
) {
  return yield* prunePlannedThreads(plan, Effect.void);
});

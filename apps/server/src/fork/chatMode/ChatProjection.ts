import {
  IDLE_COMPACTION_TEXT,
  isChatThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import {
  ProjectionStoreThreadNotFoundError,
  type ProjectionRecordField,
  type ProjectionStoreV2Error,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
} from "../../orchestration-v2/ProjectionStore.ts";
import {
  computeLatestLocalTurnOrdinal,
  encodeThreadHistoryCursor,
  projectedRowBoundedSnapshotEncodedBytes,
  selectRecentTimelineWindow,
  THREAD_HISTORY_PAGE_POLICY,
  type BoundedProjectionResult,
  type SelectTimelinePageResult,
  type ThreadHistoryPagePolicy,
} from "../../orchestration-v2/threadHistoryPaging.ts";
import {
  filterChatThreadProjection,
  isChatVisibleMessage,
  isChatVisibleTurnItem,
  redactChatTurnItem,
} from "./ChatFilter.ts";
import * as ChatHistory from "./ChatHistory.ts";

export {
  filterChatThreadProjection,
  isChatVisibleMessage,
  isChatVisibleTurnItem,
  redactChatTurnItem,
};
export {
  chatRetainedRows,
  chatVisibleMessageSql,
  selectChatSnapshotWindow,
  withChatVisibleTurnItems,
  type ChatHistoryKey,
  type ChatHistoryWalk,
} from "./ChatHistory.ts";

type PayloadRow = {
  readonly payload_json: string;
};

const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export interface ChatWindowQueries {
  readonly plans: Effect.Effect<ReadonlyArray<PayloadRow>, SqlError.SqlError>;
  readonly checkpointScopes: Effect.Effect<ReadonlyArray<PayloadRow>, SqlError.SqlError>;
  readonly checkpoints: Effect.Effect<ReadonlyArray<PayloadRow>, SqlError.SqlError>;
}

/**
 * Prepares Chat-mode bounded window SQL queries for plans, checkpoint scopes, and checkpoints.
 * Keeps Chat's local-cut metadata span and SQL predicates out of upstream `ProjectionStore.ts`.
 */
export const prepareWindowQueries = Effect.fn("ChatProjection.prepareWindowQueries")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly fields: ReadonlyArray<ProjectionRecordField> | undefined;
    readonly chatWalk: ChatHistory.ChatHistoryWalk;
    readonly storedTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly cohortRunIds: string;
    readonly cohortNodeIds: string;
    readonly cohortPlanIds: string;
    readonly cohortCheckpointIds: string;
    readonly latestTodoList:
      | {
          readonly plan_id: string;
          readonly last_plan_id: string;
        }
      | undefined;
    readonly todoListOfSettledRun: (row: Statement.Fragment) => Statement.Fragment;
  },
): Effect.fn.Return<ChatWindowQueries, SqlError.SqlError> {
  const {
    threadId,
    fields,
    chatWalk,
    storedTurnItems,
    cohortRunIds,
    cohortNodeIds,
    cohortPlanIds,
    cohortCheckpointIds,
    latestTodoList,
    todoListOfSettledRun,
  } = input;

  const chatLocalCut =
    chatWalk.next !== null && chatWalk.next.threadId === threadId ? chatWalk.next : null;
  const chatNeedsMeta =
    chatLocalCut !== null &&
    (fields === undefined ||
      fields.includes("plans") ||
      fields.includes("checkpoints") ||
      fields.includes("checkpointScopes"));

  const chatSpanMeta = chatNeedsMeta
    ? yield* sql<{
        readonly run_id: string | null;
        readonly node_id: string | null;
        readonly plan_id: string | null;
        readonly checkpoint_id: string | null;
      }>`
        SELECT DISTINCT run_id, node_id,
          CASE WHEN type IN ('proposed_plan', 'todo_list') AND json_valid(payload_json)
            THEN json_extract(payload_json, '$.planId') END AS plan_id,
          CASE WHEN type = 'checkpoint' AND json_valid(payload_json)
            THEN json_extract(payload_json, '$.checkpointId') END AS checkpoint_id
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
          AND (
            ordinal > ${chatLocalCut.ordinal}
            OR (ordinal = ${chatLocalCut.ordinal} AND turn_item_id > ${chatLocalCut.itemId})
          )
      `
    : [];

  const chatSpanRunIds = chatNeedsMeta
    ? encodeIdList([
        ...storedTurnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
        ...chatSpanMeta.flatMap((row) => (row.run_id === null ? [] : [row.run_id])),
      ])
    : cohortRunIds;
  const chatSpanNodeIds = chatNeedsMeta
    ? encodeIdList([
        ...storedTurnItems.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
        ...chatSpanMeta.flatMap((row) => (row.node_id === null ? [] : [row.node_id])),
      ])
    : cohortNodeIds;
  const chatSpanPlanIds = chatNeedsMeta
    ? encodeIdList(chatSpanMeta.flatMap((row) => (row.plan_id === null ? [] : [row.plan_id])))
    : cohortPlanIds;
  const chatSpanCheckpointIds = chatNeedsMeta
    ? encodeIdList(
        chatSpanMeta.flatMap((row) => (row.checkpoint_id === null ? [] : [row.checkpoint_id])),
      )
    : cohortCheckpointIds;

  const chatBoundedCheckpointWhere = sql`(
    status IN ('pending','capturing')
    OR (run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready')
    OR checkpoint_id = (
      SELECT checkpoint_id FROM orchestration_v2_projection_checkpoints
      WHERE thread_id = ${threadId} AND status = 'ready'
        AND app_run_ordinal IS NOT NULL
      ORDER BY app_run_ordinal DESC LIMIT 1
    )
    OR checkpoint_id IN (SELECT value FROM json_each(${chatSpanCheckpointIds}))
    OR run_id IN (SELECT value FROM json_each(${chatSpanRunIds}))
    OR node_id IN (SELECT value FROM json_each(${chatSpanNodeIds}))
    OR node_id IN (
      SELECT value FROM json_each(${cohortNodeIds})
    )
    OR node_id IN (
      SELECT subagent_id FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
        AND run_id IN (SELECT value FROM json_each(${chatSpanRunIds}))
    )
  )`;

  const plans =
    chatLocalCut === null
      ? sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_plans AS plan
          WHERE plan.thread_id = ${threadId}
          ORDER BY CASE WHEN plan_id = ${latestTodoList?.plan_id ?? null}
            THEN ${latestTodoList?.last_plan_id ?? null} ELSE plan_id END ASC,
            plan_id = ${latestTodoList?.plan_id ?? null} ASC
        `
      : sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_plans AS plan
          WHERE plan.thread_id = ${threadId}
            AND (
              (plan.status = 'active' AND NOT ${todoListOfSettledRun(sql`plan`)})
              OR plan.plan_id = ${latestTodoList?.plan_id ?? null}
              OR plan.plan_id IN (
                SELECT value FROM json_each(${chatSpanPlanIds})
              )
              OR plan.run_id IN (SELECT value FROM json_each(${chatSpanRunIds}))
            )
          ORDER BY CASE WHEN plan_id = ${latestTodoList?.plan_id ?? null}
            THEN ${latestTodoList?.last_plan_id ?? null} ELSE plan_id END ASC,
            plan_id = ${latestTodoList?.plan_id ?? null} ASC
        `;

  const checkpointScopes =
    chatLocalCut === null
      ? sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_checkpoint_scopes
          WHERE thread_id = ${threadId}
          ORDER BY ordinal_within_parent ASC, scope_id ASC
        `
      : sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
          WHERE thread_id = ${threadId}
            AND (run_id IN (SELECT value FROM json_each(${chatSpanRunIds}))
              OR node_id IN (SELECT value FROM json_each(${chatSpanNodeIds}))
              OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
              OR kind = 'manual'
              OR scope_id IN (
                SELECT scope_id FROM orchestration_v2_projection_checkpoints
                WHERE thread_id = ${threadId} AND ${chatBoundedCheckpointWhere}
              ))
          ORDER BY ordinal_within_parent ASC, scope_id ASC
        `;

  const checkpoints =
    chatLocalCut === null
      ? sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = ${threadId}
          ORDER BY scope_id ASC, ordinal_within_scope ASC
        `
      : sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = ${threadId}
            AND ${chatBoundedCheckpointWhere}
          ORDER BY scope_id ASC, ordinal_within_scope ASC
        `;

  return { plans, checkpointScopes, checkpoints };
});

/**
 * Computes a sound lower-bound byte floor for Chat transcript exports by summing visible
 * `user_message` and `chat-reply:*` payloads (excluding hidden tool output and rolled-back runs),
 * evaluating `classicFloorSql` for non-Chat threads in a single SQL query.
 */
export const getTranscriptByteFloor = Effect.fn("ChatProjection.getTranscriptByteFloor")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  limit: number,
  classicFloorSql: Statement.Fragment,
): Effect.fn.Return<number, SqlError.SqlError> {
  const [bytesRow] = yield* sql<{ readonly bytes: number }>`
    SELECT CASE
      WHEN ${ChatHistory.isChatThreadSql(sql, threadId)} THEN (
        WITH chat_rows AS (
          SELECT item.payload_json
          FROM orchestration_v2_projection_turn_items AS item
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
          WHERE item.thread_id = ${threadId}
            AND (
              ${ChatHistory.chatVisibleUserTurnItemSql(sql, "item")}
              OR ${ChatHistory.chatVisibleAssistantTurnItemSql(sql, "item")}
            )
            AND (run.status IS NULL OR run.status <> 'rolled_back')
            AND NOT (
              item.type = 'user_message'
              AND (
                json_extract(item.payload_json, '$.text') = ${IDLE_COMPACTION_TEXT}
                OR (
                  json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
                  AND (
                    run.status = 'queued'
                    OR (run.status = 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NULL)
                  )
                )
              )
            )
        )
        SELECT CASE
          WHEN (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM chat_rows) <= ${limit}
            THEN 0
          ELSE (
            SELECT COALESCE(SUM(
              CASE WHEN json_type(payload_json, '$.text') = 'text'
                THEN octet_length(json_extract(payload_json, '$.text'))
                ELSE 0
              END
            ), 0)
            FROM chat_rows
          )
        END
      )
      ELSE (
        ${classicFloorSql}
      )
    END AS bytes
  `;
  return bytesRow?.bytes ?? 0;
});

/**
 * Dispatches Chat history paging before falling through to Classic `readClassic`.
 */
export const getThreadHistoryPage = Effect.fn("ChatProjection.getThreadHistoryPage")(function* <
  E,
  EClassic,
>(
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly cursor: string;
    readonly throughEntryId: string | undefined;
    readonly conversationOnly: boolean | undefined;
    readonly mode: "deferred" | "work" | "detached" | undefined;
  },
  deps: {
    readonly inheritedRunFork: (
      thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "lineage">,
    ) => { readonly threadId: ThreadId; readonly runId: RunId } | null;
    readonly getForkSourceRunIds: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<RunId>, E>;
    readonly controlReadError: (threadId: ThreadId) => (cause: unknown) => ProjectionStoreV2Error;
    readonly readClassic: (
      threadId: ThreadId,
      cursor: string,
      throughEntryId?: string,
      conversationOnly?: boolean,
      mode?: "deferred" | "work" | "detached",
    ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, EClassic>;
  },
) {
  const { threadId, cursor, throughEntryId, conversationOnly, mode } = input;
  const chatPage = yield* sql
    .withTransaction(
      ChatHistory.chatHistoryPage(
        sql,
        threadId,
        cursor,
        throughEntryId,
        conversationOnly,
        mode,
        deps.inheritedRunFork,
        deps.getForkSourceRunIds,
      ),
    )
    .pipe(Effect.mapError(deps.controlReadError(threadId)));
  if (chatPage.kind === "not_found") {
    return yield* new ProjectionStoreThreadNotFoundError({ threadId });
  }
  if (chatPage.kind === "page") return chatPage.page;
  return yield* deps.readClassic(threadId, cursor, throughEntryId, conversationOnly, mode);
});

/**
 * Handles Chat message-view timeline paging inside `getTimelinePage`, returning `null` for Classic
 * or non-message views so the upstream path runs unchanged.
 */
export const tryTimelinePage = Effect.fn("ChatProjection.tryTimelinePage")(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options: ProjectionTimelinePageOptions,
  readSnapshotTimelineIndex: (
    threadId: ThreadId,
    includeAttempts: boolean,
  ) => Effect.Effect<{ readonly visible: ReadonlyArray<ChatHistory.ChatTimelineIndexRow> }, E>,
): Effect.fn.Return<
  ProjectionTimelinePage | null,
  ProjectionStoreThreadNotFoundError | SqlError.SqlError | Schema.SchemaError | E
> {
  if (options.itemId !== undefined || options.view === "activity") return null;
  const chatKind = yield* ChatHistory.isChatThreadId(sql, threadId);
  if (chatKind === "not_found") {
    return yield* new ProjectionStoreThreadNotFoundError({ threadId });
  }
  if (chatKind !== "chat") return null;
  const index = yield* readSnapshotTimelineIndex(threadId, false);
  return yield* ChatHistory.chatTimelineMessagePage(sql, index.visible, options);
});

export interface ChatBoundedProjectionHelpers {
  readonly bytesOfJson: (value: unknown) => number;
  readonly pendingRequestIdsOf: (
    projection: OrchestrationV2ThreadProjection,
  ) => ReadonlySet<string>;
  readonly isRetainedDependency: (
    item: OrchestrationV2TurnItem,
    pendingRequestIds: ReadonlySet<string>,
  ) => boolean;
  readonly renumberPositions: (
    items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  ) => OrchestrationV2ProjectedTurnItem[];
  readonly localTurnItemsForVisibleWindow: (
    projection: OrchestrationV2ThreadProjection,
    visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  ) => OrchestrationV2TurnItem[];
  readonly retainedInterruptRequestTurnItems: (
    projection: OrchestrationV2ThreadProjection,
    visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  ) => OrchestrationV2TurnItem[];
  readonly messagesForBoundedProjection: (
    projection: OrchestrationV2ThreadProjection,
    turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  ) => OrchestrationV2ThreadProjection["messages"];
}

/**
 * Early handoff from `buildBoundedThreadProjection` for Chat threads and pre-bounded Chat windows.
 * Retains local Chat plans while enforcing `windowPolicy.maxEncodedBytes` on the visible timeline
 * rows, returning `null` for Classic projections without a pre-bounded window.
 */
export function tryBuildChatBoundedThreadProjection(
  input: {
    readonly projection: OrchestrationV2ThreadProjection;
    readonly snapshotSequence: number;
    readonly policy?: ThreadHistoryPagePolicy | undefined;
    readonly window?: Pick<SelectTimelinePageResult, "nextCursor" | "hasMoreHistory"> | undefined;
  },
  helpers: ChatBoundedProjectionHelpers,
): BoundedProjectionResult | null {
  if (input.window === undefined && !isChatThread(input.projection.thread)) {
    return null;
  }

  const policy = input.policy ?? THREAD_HISTORY_PAGE_POLICY;
  const threadId = input.projection.thread.id;
  const controlProjection = {
    ...input.projection,
    plans: input.projection.plans,
    contextHandoffs: input.projection.contextHandoffs.filter(
      (handoff) => handoff.status === "pending" || handoff.status === "ready",
    ),
  };
  const latestLocalTurnOrdinal = computeLatestLocalTurnOrdinal(input.projection.turnItems);

  const dependencyReserve = (() => {
    let reserve = 0;
    const pendingRequestIds = helpers.pendingRequestIdsOf(controlProjection);
    for (const item of controlProjection.turnItems) {
      if (helpers.isRetainedDependency(item, pendingRequestIds)) {
        reserve += helpers.bytesOfJson(item);
      }
    }
    return reserve;
  })();
  const controlBytes = helpers.bytesOfJson({
    ...controlProjection,
    messages: [],
    turnItems: [],
    visibleTurnItems: [],
  });
  const windowBudget = Math.max(
    Math.max(policy.maxEncodedBytes / 2 - dependencyReserve, 0),
    policy.maxEncodedBytes - dependencyReserve - controlBytes - 1_024,
  );
  const windowPolicy: ThreadHistoryPagePolicy = { ...policy, maxEncodedBytes: windowBudget };

  const window =
    input.window === undefined
      ? selectRecentTimelineWindow({
          items: controlProjection.visibleTurnItems,
          snapshotSequence: input.snapshotSequence,
          policy: windowPolicy,
          rowEncodedBytes: (row) => projectedRowBoundedSnapshotEncodedBytes(row, threadId),
        })
      : trimPreBoundedWindowToBudget({
          rows: controlProjection.visibleTurnItems,
          window: input.window,
          threadId,
          snapshotSequence: input.snapshotSequence,
          maxEncodedBytes: windowPolicy.maxEncodedBytes,
        });

  const visibleTurnItems = helpers.renumberPositions(window.items);
  const windowTurnItems = helpers.localTurnItemsForVisibleWindow(
    controlProjection,
    visibleTurnItems,
  );
  const dependencyTurnItems = helpers.retainedInterruptRequestTurnItems(
    controlProjection,
    visibleTurnItems,
  );
  const turnItemById = new Map<string, OrchestrationV2TurnItem>();
  for (const item of windowTurnItems) {
    turnItemById.set(String(item.id), item);
  }
  for (const item of dependencyTurnItems) {
    turnItemById.set(String(item.id), item);
  }
  const turnItems = [...turnItemById.values()];

  const visibleHandoffIds = new Set(
    turnItems.flatMap((item) => (item.type === "handoff" ? [String(item.contextHandoffId)] : [])),
  );
  const contextHandoffs = input.projection.contextHandoffs
    .filter(
      (handoff) =>
        handoff.status === "pending" ||
        handoff.status === "ready" ||
        visibleHandoffIds.has(String(handoff.id)),
    )
    .map((handoff) =>
      handoff.status === "pending" || handoff.status === "ready"
        ? handoff
        : { ...handoff, summaryText: "", detailInTurnItem: true as const },
    );

  const projection = {
    ...controlProjection,
    plans: input.projection.plans,
    contextHandoffs,
    messages: helpers.messagesForBoundedProjection(controlProjection, turnItems),
    turnItems,
    visibleTurnItems,
  };
  return {
    projection,
    historyCursor: window.nextCursor,
    hasMoreHistory: window.hasMoreHistory,
    latestLocalTurnOrdinal,
  };
}

function trimPreBoundedWindowToBudget(input: {
  readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly window: Pick<SelectTimelinePageResult, "nextCursor" | "hasMoreHistory">;
  readonly threadId: ThreadId;
  readonly snapshotSequence: number;
  readonly maxEncodedBytes: number;
}): SelectTimelinePageResult {
  const { rows } = input;
  let keptBytes = 0;
  let startIndex = rows.length;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const rowBytes = projectedRowBoundedSnapshotEncodedBytes(rows[index]!, input.threadId);
    if (startIndex < rows.length && keptBytes + rowBytes > input.maxEncodedBytes) {
      break;
    }
    keptBytes += rowBytes;
    startIndex = index;
  }
  if (startIndex === 0) {
    return { ...input.window, items: rows };
  }
  const dropped = rows[startIndex - 1]!;
  return {
    items: rows.slice(startIndex),
    hasMoreHistory: true,
    nextCursor: encodeThreadHistoryCursor({
      snapshotSequence: input.snapshotSequence,
      sourceThreadId: dropped.sourceThreadId,
      sourceItemId: dropped.sourceItemId,
      position: dropped.position,
      ordinal: dropped.item.ordinal,
      inclusive: true,
    }),
  };
}

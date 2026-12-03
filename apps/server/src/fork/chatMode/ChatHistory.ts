import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  CHAT_THREAD_TAG,
  WHILE_IDLE_COMPACTION_ID_PREFIX,
  type ChatAttachment,
  isChatReplyMessageId,
  isChatReplyTurnItemId,
  isChatThread,
  type MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { recreateMessageSearchTriggers } from "../../orchestration-v2/messageSearchIndex.ts";
import {
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  InvalidThreadHistoryCursorError,
  isConversationHistoryItem,
  projectedRowBoundedSnapshotEncodedBytes,
  projectedRowEncodedBytes,
  type SelectTimelinePageResult,
  THREAD_HISTORY_DETACH_MIN_ROWS,
  THREAD_HISTORY_PAGE_POLICY,
  type ThreadHistoryCursorPayload,
} from "../../orchestration-v2/threadHistoryPaging.ts";
import { projectTurnItemForWire } from "../../orchestration-v2/WireProjection.ts";
import {
  chatIndexedMessageGuardSql,
  isChatVisibleMessage,
  isChatVisibleTurnItem,
  redactChatTurnItem,
} from "./ChatFilter.ts";

export const CHAT_HISTORY_PAGE_SIZE = 40;

const CHAT_HISTORY_TARGETED_MAX_ITEMS = 2_000;
const CHAT_HISTORY_TARGETED_MAX_BYTES = 2 * 1_048_576;
const CHAT_HISTORY_BATCH_ROWS = 48;
const CHAT_HISTORY_DETACHED_LEAD_ROWS = 30;
const CHAT_HISTORY_DETACHED_NEAR_ROWS = 5;

export interface ChatHistoryKey {
  readonly threadId: ThreadId;
  readonly ordinal: number;
  readonly itemId: TurnItemId;
}

interface ChatHistoryRow extends ChatHistoryKey {
  readonly rowid: number | null;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: OrchestrationV2TurnItem;
}

export interface ChatHistoryWalk {
  readonly rows: ReadonlyArray<ChatHistoryRow>;
  readonly next: ChatHistoryKey | null;
}

interface ChatBound {
  readonly ordinal: number;
  readonly itemId: string;
  readonly inclusive: boolean;
}

interface ChatSegment {
  readonly threadId: ThreadId;
  readonly from: ChatBound;
  readonly inherited: {
    readonly runIdsJson: string;
    readonly runlessRows: boolean;
  } | null;
  readonly forkMarker: {
    readonly visibility: "synthetic" | "inherited";
    readonly sourceThreadId: ThreadId;
    readonly item: Extract<OrchestrationV2TurnItem, { readonly type: "fork" }>;
  } | null;
  readonly startAtMarkerOnly?: boolean;
}

interface ChatTarget {
  readonly index: number;
  readonly ordinal: number;
  readonly itemId: string;
}

interface ChatWalkLimits {
  readonly minItems: number;
  readonly hardMaxItems: number;
  readonly maxBytes: number;
}

const NEWEST: ChatBound = {
  ordinal: Number.MAX_SAFE_INTEGER,
  itemId: "",
  inclusive: false,
};

const decodeTurnItem = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const decodeConversationMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeForkRunIds = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(RunId)));
const decodeThreadSegmentFields = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    OrchestrationV2AppThreadJson.mapFields(
      ({ id, tags, forkedFrom, lineage, historyOrigin, createdAt, deletedAt }) => ({
        id,
        tags,
        forkedFrom,
        lineage,
        historyOrigin,
        createdAt,
        deletedAt,
      }),
    ),
  ),
);

const encodeRunIdsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeTimelineSources = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: Schema.String, id: Schema.String })),
  ),
);

type ForkOf = (
  thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "lineage">,
) => { readonly threadId: ThreadId; readonly runId: RunId } | null;

type ForkSourceRunIds<E> = (threadId: ThreadId) => Effect.Effect<ReadonlyArray<RunId>, E>;

function makeChatForkMarker(input: {
  readonly targetThread: Pick<OrchestrationV2AppThread, "id" | "createdAt">;
  readonly sourceThreadId: ThreadId;
  readonly sourceRunId: RunId;
}): Extract<OrchestrationV2TurnItem, { readonly type: "fork" }> {
  const createdAt = input.targetThread.createdAt;
  return {
    id: TurnItemId.make(`turn-item:fork:${input.targetThread.id}`),
    threadId: input.targetThread.id,
    runId: null,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Forked from conversation",
    startedAt: null,
    completedAt: createdAt,
    updatedAt: createdAt,
    type: "fork",
    source: { type: "run", threadId: input.sourceThreadId, runId: input.sourceRunId },
    targetThreadId: input.targetThread.id,
  };
}

const chatVisibleUserTurnItemSql = (sql: SqlClient.SqlClient, alias = "item") => {
  const a = sql.literal(alias);
  return sql`(
    ${a}.type = 'user_message'
    AND json_valid(${a}.payload_json)
    AND json_extract(${a}.payload_json, '$.idleCompaction') IS NULL
    AND json_extract(${a}.payload_json, '$.senderThreadId') IS NULL
    AND (
      COALESCE(json_extract(${a}.payload_json, '$.createdBy'), 'user') = 'user'
      OR (
        json_extract(${a}.payload_json, '$.createdBy') = 'agent'
        AND json_extract(${a}.payload_json, '$.scheduledTaskId') IS NOT NULL
      )
    )
    AND COALESCE(json_extract(${a}.payload_json, '$.messageId'), '') NOT LIKE ${`${WHILE_IDLE_COMPACTION_ID_PREFIX}%`}
  )`;
};

const chatVisibleAssistantTurnItemSql = (sql: SqlClient.SqlClient, alias = "item") => {
  const a = sql.literal(alias);
  return sql`(
    ${a}.type = 'assistant_message'
    AND ${a}.turn_item_id LIKE ${`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}%`}
    AND json_valid(${a}.payload_json)
    AND json_extract(${a}.payload_json, '$.messageId') LIKE ${`${CHAT_REPLY_MESSAGE_ID_PREFIX}%`}
  )`;
};

export const chatVisibleMessageSql = (sql: SqlClient.SqlClient, alias = "message") => {
  const a = sql.literal(alias);
  return sql`(
    (${a}.role = 'assistant' AND ${a}.message_id LIKE ${`${CHAT_REPLY_MESSAGE_ID_PREFIX}%`})
    OR (
      ${a}.role = 'user'
      AND json_valid(${a}.payload_json)
      AND json_extract(${a}.payload_json, '$.idleCompaction') IS NULL
      AND json_extract(${a}.payload_json, '$.senderThreadId') IS NULL
      AND json_extract(${a}.payload_json, '$.delegatedCompletion') IS NULL
      AND json_extract(${a}.payload_json, '$.notification') IS NULL
      AND (
        COALESCE(json_extract(${a}.payload_json, '$.createdBy'), 'user') = 'user'
        OR (
          json_extract(${a}.payload_json, '$.createdBy') = 'agent'
          AND json_extract(${a}.payload_json, '$.scheduledTaskId') IS NOT NULL
        )
      )
      AND ${a}.message_id NOT LIKE ${`${WHILE_IDLE_COMPACTION_ID_PREFIX}%`}
    )
  )`;
};

export const chatFindTurnItemSql = (sql: SqlClient.SqlClient, alias = "item") => {
  const a = sql.literal(alias);
  return sql`(
    ${chatVisibleUserTurnItemSql(sql, alias)}
    OR ${chatVisibleAssistantTurnItemSql(sql, alias)}
    OR ${a}.type = 'user_input_request'
  )`;
};

export const isChatThreadSql = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql`EXISTS (
  SELECT 1 FROM orchestration_v2_projection_threads AS chat_threads
  WHERE chat_threads.thread_id = ${threadId}
    AND json_valid(chat_threads.payload_json)
    AND json_type(chat_threads.payload_json, '$.tags') = 'array'
    AND EXISTS (
      SELECT 1 FROM json_each(chat_threads.payload_json, '$.tags') AS chat_tag
      WHERE chat_tag.value = ${CHAT_THREAD_TAG}
    )
)`;

export const isChatThreadId = Effect.fn("ChatHistory.isChatThreadId")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [row] = yield* sql<{ readonly payload_json: string }>`
    SELECT payload_json FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `;
  if (row === undefined) return "not_found" as const;
  const thread = yield* decodeThreadSegmentFields(row.payload_json);
  if (thread.deletedAt !== null) return "not_found" as const;
  return isChatThread(thread) ? ("chat" as const) : ("not_chat" as const);
});

export const isDeletedOrMissingChatThread = Effect.fn("ChatHistory.isDeletedOrMissingChatThread")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    const [projectionRow] = yield* sql<{ readonly is_chat: number }>`
      SELECT CASE
        WHEN json_valid(payload_json)
          AND json_type(payload_json, '$.tags') = 'array'
          AND EXISTS (
            SELECT 1 FROM json_each(payload_json, '$.tags') AS chat_tag
            WHERE chat_tag.value = ${CHAT_THREAD_TAG}
          )
        THEN 1 ELSE 0
      END AS is_chat
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    if (projectionRow !== undefined) {
      return projectionRow.is_chat === 1;
    }
    const [eventRow] = yield* sql<{ readonly is_chat: number }>`
      SELECT CASE
        WHEN json_valid(payload_json)
          AND json_type(payload_json, '$.tags') = 'array'
          AND EXISTS (
            SELECT 1 FROM json_each(payload_json, '$.tags') AS chat_tag
            WHERE chat_tag.value = ${CHAT_THREAD_TAG}
          )
        THEN 1 ELSE 0
      END AS is_chat
      FROM orchestration_events
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND stream_id = ${threadId}
        AND event_type IN ('thread.deleted', 'thread.created', 'thread.tags-updated')
      ORDER BY sequence DESC
      LIMIT 1
    `;
    return eventRow?.is_chat === 1;
  },
);

export const syncChatMessageSearchTriggers = Effect.fn("ChatHistory.syncMessageSearchTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const existing = yield* sql<{ readonly sql: string }>`
      SELECT sql FROM sqlite_schema
      WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
    `;
    if (existing[0] !== undefined && !existing[0].sql.includes(CHAT_THREAD_TAG)) {
      yield* recreateMessageSearchTriggers(sql);
      const index = yield* sql`
        SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
      `;
      if (index.length > 0) {
        yield* sql`
          DELETE FROM orchestration_v2_message_search
          WHERE rowid IN (
            SELECT messages.rowid
            FROM orchestration_v2_projection_messages AS messages
            WHERE NOT (${chatIndexedMessageGuardSql(sql, "messages")})
          )
        `;
      }
    }
  },
);

const chatCandidateTurnItemSql = (sql: SqlClient.SqlClient, alias = "item") => {
  const a = sql.literal(alias);
  return sql`(
    ${chatVisibleUserTurnItemSql(sql, alias)}
    OR ${chatVisibleAssistantTurnItemSql(sql, alias)}
    OR (
      ${a}.type = 'dynamic_tool'
      AND ${a}.status = 'completed'
      AND (${a}.payload_json LIKE '%htmlRender%' OR ${a}.payload_json LIKE '%t3McpApp%')
    )
    OR (${a}.type IN ('approval_request', 'user_input_request') AND ${a}.status = 'pending')
    OR (${a}.type IN ('secret_request', 'link_request') AND ${a}.status = 'waiting')
    OR ${a}.type IN ('compaction', 'fork', 'handoff', 'error', 'run_interrupt_request')
  )`;
};

const segmentVisibleSql = (sql: SqlClient.SqlClient, segment: ChatSegment) =>
  segment.inherited === null
    ? sql`(run.status IS NULL OR run.status <> 'rolled_back')
        AND NOT (
          item.type = 'user_message'
          AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
          AND (
            run.status = 'queued'
            OR (run.status = 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NULL)
          )
        )`
    : sql`(
        item.run_id IN (SELECT value FROM json_each(${segment.inherited.runIdsJson}))
        OR (item.run_id IS NULL AND ${segment.inherited.runlessRows ? 1 : 0} = 1)
      )
      AND NOT (
        item.type = 'user_message'
        AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
        AND (
          run.status = 'queued'
          OR (run.status = 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NULL)
          OR (
            run.status = 'rolled_back'
            AND json_extract(run.payload_json, '$.startedAt') IS NULL
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
              WHERE attempt.run_id = run.run_id AND attempt.status = 'cancelled'
            )
          )
        )
      )`;

interface CandidateRow {
  readonly item_rowid: number;
  readonly turn_item_id: string;
  readonly ordinal: number;
  readonly payload_json: string;
}

const isBelow = (key: { readonly ordinal: number; readonly itemId: string }, bound: ChatBound) =>
  key.ordinal < bound.ordinal ||
  (key.ordinal === bound.ordinal &&
    (bound.inclusive ? key.itemId <= bound.itemId : key.itemId < bound.itemId));

const readCandidates = (sql: SqlClient.SqlClient, segment: ChatSegment, from: ChatBound) =>
  sql<CandidateRow>`
    SELECT item.rowid AS item_rowid, item.turn_item_id, item.ordinal, item.payload_json
    FROM orchestration_v2_projection_turn_items AS item
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
    WHERE item.thread_id = ${segment.threadId}
      AND item.ordinal <= ${from.ordinal}
      AND (
        item.ordinal < ${from.ordinal}
        OR item.turn_item_id ${sql.literal(from.inclusive ? "<=" : "<")} ${from.itemId}
      )
      AND ${chatCandidateTurnItemSql(sql, "item")}
      AND ${segmentVisibleSql(sql, segment)}
    ORDER BY item.ordinal DESC, item.turn_item_id DESC
    LIMIT ${CHAT_HISTORY_BATCH_ROWS}
  `;

const chatSegments = Effect.fn("ChatHistory.segments")(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  forkOf: ForkOf,
  getForkSourceRunIds: ForkSourceRunIds<E>,
) {
  const readThread = (id: ThreadId) =>
    sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_threads
      WHERE thread_id = ${id}
      LIMIT 1
    `.pipe(
      Effect.flatMap(([row]) =>
        row === undefined ? Effect.succeed(null) : decodeThreadSegmentFields(row.payload_json),
      ),
    );
  const root = yield* readThread(threadId);
  if (root === null || root.deletedAt !== null) return { kind: "not_found" as const };
  if (!isChatThread(root)) return { kind: "not_chat" as const };

  const segments: Array<ChatSegment> = [];
  const seen = new Set<ThreadId>([threadId]);
  let current = root;
  let currentInherited: ChatSegment["inherited"] = null;

  while (true) {
    const fork = forkOf(current);
    if (fork === null || seen.has(fork.threadId)) {
      segments.push({
        threadId: current.id,
        from: NEWEST,
        inherited: currentInherited,
        forkMarker: null,
      });
      break;
    }
    const source = yield* readThread(fork.threadId);
    const [sourceRun] = yield* sql<{ readonly ordinal: number }>`
      SELECT ordinal FROM orchestration_v2_projection_runs
      WHERE thread_id = ${fork.threadId} AND run_id = ${fork.runId}
      LIMIT 1
    `;
    if (source === null || sourceRun === undefined) {
      segments.push({
        threadId: current.id,
        from: NEWEST,
        inherited: currentInherited,
        forkMarker: null,
      });
      break;
    }
    const inheritedRunIds = yield* getForkSourceRunIds(current.id);
    const markerItem = makeChatForkMarker({
      targetThread: current,
      sourceThreadId: fork.threadId,
      sourceRunId: fork.runId,
    });
    segments.push({
      threadId: current.id,
      from: NEWEST,
      inherited: currentInherited,
      forkMarker: {
        visibility: segments.length === 0 ? "synthetic" : "inherited",
        sourceThreadId: fork.threadId,
        item: markerItem,
      },
    });
    seen.add(fork.threadId);
    current = source;
    currentInherited = {
      runIdsJson: encodeRunIdsJson(inheritedRunIds),
      runlessRows: source.historyOrigin === "v1_import",
    };
  }
  return { kind: "chat" as const, segments };
});

const segmentsFromCursor = Effect.fn("ChatHistory.segmentsFromCursor")(function* (
  sql: SqlClient.SqlClient,
  segments: ReadonlyArray<ChatSegment>,
  cursor: ThreadHistoryCursorPayload,
) {
  const inclusive = cursor.inclusive === true;
  const markerIndex = segments.findIndex(
    (segment) =>
      segment.forkMarker !== null &&
      segment.forkMarker.item.id === cursor.si &&
      segment.forkMarker.sourceThreadId === cursor.st,
  );
  if (markerIndex !== -1) {
    if (inclusive) {
      return [
        { ...segments[markerIndex]!, startAtMarkerOnly: true },
        ...segments.slice(markerIndex + 1),
      ];
    }
    return segments.slice(markerIndex + 1);
  }
  const index = segments.findIndex((segment) => segment.threadId === cursor.st);
  if (index === -1) return null;
  let ordinal = cursor.o;
  if (ordinal === undefined) {
    const [row] = yield* sql<{ readonly ordinal: number }>`
      SELECT ordinal FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${cursor.st} AND turn_item_id = ${cursor.si}
      LIMIT 1
    `;
    if (row === undefined) return null;
    ordinal = row.ordinal;
  }
  return [
    { ...segments[index]!, from: { ordinal, itemId: cursor.si, inclusive } },
    ...segments.slice(index + 1),
  ];
});

const locateTarget = Effect.fn("ChatHistory.locateTarget")(function* (
  sql: SqlClient.SqlClient,
  segments: ReadonlyArray<ChatSegment>,
  entryId: string,
) {
  const threadIds = [...new Set(segments.map((segment) => segment.threadId))];
  if (threadIds.length === 0) return null;
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly ordinal: number;
    readonly turn_item_id: string;
  }>`
    SELECT item.thread_id, item.ordinal, item.turn_item_id
    FROM orchestration_v2_projection_turn_items AS item
    WHERE item.turn_item_id = ${entryId}
      AND ${chatCandidateTurnItemSql(sql, "item")}
    UNION ALL
    SELECT item.thread_id, item.ordinal, item.turn_item_id
    FROM orchestration_v2_projection_turn_items AS item
    WHERE item.thread_id IN ${sql.in(threadIds)}
      AND item.type IN ('user_message', 'assistant_message')
      AND json_valid(item.payload_json)
      AND json_extract(item.payload_json, '$.messageId') = ${entryId}
      AND ${chatCandidateTurnItemSql(sql, "item")}
  `;
  let target: ChatTarget | null = null;
  for (const row of rows) {
    const key = { ordinal: row.ordinal, itemId: row.turn_item_id };
    const index = segments.findIndex(
      (segment) =>
        segment.startAtMarkerOnly !== true &&
        segment.threadId === row.thread_id &&
        isBelow(key, segment.from),
    );
    if (index === -1) continue;
    if (
      target === null ||
      index > target.index ||
      (index === target.index && isBelow(key, { ...target, inclusive: false }))
    ) {
      target = { index, ...key };
    }
  }
  return target;
});

function chatWireRow(row: ChatHistoryRow, position: number): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: row.visibility,
    sourceThreadId: row.threadId,
    sourceItemId: row.itemId,
    item: projectTurnItemForWire(row.item),
  };
}

const walkChatRows = Effect.fn("ChatHistory.walk")(function* (
  sql: SqlClient.SqlClient,
  segments: ReadonlyArray<ChatSegment>,
  limits: ChatWalkLimits,
  rowBytes: (row: ChatHistoryRow) => number,
  target: ChatTarget | null,
  conversationOnly = false,
) {
  const rows: Array<ChatHistoryRow> = [];
  let bytes = 0;
  let reachedTarget = target === null;

  const tryAccept = (row: ChatHistoryRow, segmentIndex: number): ChatHistoryWalk | null => {
    const size = rowBytes(row);
    const key: ChatHistoryKey = {
      threadId: row.threadId,
      ordinal: row.ordinal,
      itemId: row.itemId,
    };
    const overMin = reachedTarget && rows.length >= limits.minItems;
    const overHard = rows.length >= limits.hardMaxItems;
    const overBytes = rows.length > 0 && bytes + size > limits.maxBytes;
    if (overMin || overHard || overBytes) {
      return { rows, next: key };
    }
    rows.push(row);
    bytes += size;
    if (
      !reachedTarget &&
      target !== null &&
      (segmentIndex > target.index ||
        (segmentIndex === target.index &&
          isBelow(
            { ordinal: row.ordinal, itemId: row.itemId },
            { ordinal: target.ordinal, itemId: target.itemId, inclusive: true },
          )))
    ) {
      reachedTarget = true;
    }
    return null;
  };

  for (const [index, segment] of segments.entries()) {
    if (segment.startAtMarkerOnly !== true) {
      let from = segment.from;
      while (true) {
        const batch = yield* readCandidates(sql, segment, from);
        if (batch.length === 0) break;
        for (const candidate of batch) {
          const decoded = yield* decodeTurnItem(candidate.payload_json);
          if (!isChatVisibleTurnItem(decoded, { forLive: false })) continue;
          if (conversationOnly && !isConversationHistoryItem(decoded)) continue;
          const redacted = redactChatTurnItem(decoded);
          const row: ChatHistoryRow = {
            threadId: segment.threadId,
            ordinal: candidate.ordinal,
            itemId: TurnItemId.make(candidate.turn_item_id),
            rowid: candidate.item_rowid,
            visibility: segment.inherited === null ? "local" : "inherited",
            item: redacted,
          };
          const finished = tryAccept(row, index);
          if (finished !== null) return finished;
        }
        if (batch.length < CHAT_HISTORY_BATCH_ROWS) break;
        const oldest = batch.at(-1)!;
        from = { ordinal: oldest.ordinal, itemId: oldest.turn_item_id, inclusive: false };
      }
    }

    if (segment.forkMarker !== null) {
      const markerRow: ChatHistoryRow = {
        threadId: segment.forkMarker.sourceThreadId,
        ordinal: 0,
        itemId: segment.forkMarker.item.id,
        rowid: null,
        visibility: segment.forkMarker.visibility,
        item: segment.forkMarker.item,
      };
      if (!conversationOnly || isConversationHistoryItem(markerRow.item)) {
        const finished = tryAccept(markerRow, index);
        if (finished !== null) return finished;
      }
    }
  }

  return { rows, next: null };
});

function encodeChatHistoryCursor(snapshotSequence: number, key: ChatHistoryKey): string {
  return encodeThreadHistoryCursor({
    snapshotSequence,
    sourceThreadId: key.threadId,
    sourceItemId: key.itemId,
    position: 0,
    ordinal: key.ordinal,
    inclusive: true,
  });
}

export function chatWindow(snapshot: {
  readonly snapshotSequence: number;
  readonly chatHistory?: { readonly next: ChatHistoryKey | null } | undefined;
}): Pick<SelectTimelinePageResult, "nextCursor" | "hasMoreHistory"> | undefined {
  const next = snapshot.chatHistory?.next;
  return next === undefined
    ? undefined
    : {
        nextCursor: next === null ? null : encodeChatHistoryCursor(snapshot.snapshotSequence, next),
        hasMoreHistory: next !== null,
      };
}

/**
 * Auto-detects `t3:chat` in SQL and walks visible turn items (local + fork ancestors) before LIMIT.
 * Returns `null` for Classic threads or missing/deleted threads so `ProjectionStore` handles them.
 */
export const selectChatSnapshotWindow = Effect.fn("ChatHistory.selectSnapshotWindow")(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options: {
    readonly rowLimit: number;
    readonly anchorItemId?: TurnItemId | undefined;
  },
  forkOf: ForkOf,
  getForkSourceRunIds: ForkSourceRunIds<E>,
) {
  const result = yield* chatSegments(sql, threadId, forkOf, getForkSourceRunIds);
  if (result.kind !== "chat") return null;
  const target =
    options.anchorItemId === undefined
      ? null
      : yield* locateTarget(sql, result.segments, options.anchorItemId);
  const pageCap = Math.min(Math.max(options.rowLimit, 0), CHAT_HISTORY_PAGE_SIZE);
  const limits: ChatWalkLimits =
    target === null
      ? {
          minItems: pageCap,
          hardMaxItems: pageCap,
          maxBytes: THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        }
      : {
          minItems: Math.max(pageCap, 1),
          hardMaxItems: CHAT_HISTORY_TARGETED_MAX_ITEMS,
          maxBytes: CHAT_HISTORY_TARGETED_MAX_BYTES,
        };
  return yield* walkChatRows(
    sql,
    result.segments,
    limits,
    (row) => projectedRowBoundedSnapshotEncodedBytes(chatWireRow(row, 0), threadId),
    target,
  );
});

export function chatRetainedRows(sql: SqlClient.SqlClient, walk: ChatHistoryWalk) {
  const localRowIds = walk.rows.flatMap((row) =>
    row.visibility === "local" && row.rowid !== null ? [row.rowid] : [],
  );
  if (localRowIds.length === 0) {
    return sql`
      WITH retained AS MATERIALIZED (
        SELECT NULL AS item_rowid, 0 AS ordinal, '' AS turn_item_id
        WHERE 0
      ), deferred_work AS (
        SELECT NULL AS run_id, NULL AS first_ordinal, NULL AS last_ordinal, NULL AS item_count
        WHERE 0
      )
    `;
  }
  return sql`
    WITH retained AS MATERIALIZED (
      SELECT rowid AS item_rowid, ordinal, turn_item_id
      FROM orchestration_v2_projection_turn_items
      WHERE rowid IN (SELECT value FROM json_each(${JSON.stringify(localRowIds)}))
      ORDER BY ordinal ASC, turn_item_id ASC
    ), deferred_work AS (
      SELECT NULL AS run_id, NULL AS first_ordinal, NULL AS last_ordinal, NULL AS item_count
      WHERE 0
    )
  `;
}

/**
 * Populates `visibleTurnItems` from a `ChatHistoryWalk` while sharing exact object references
 * with `projection.turnItems` for local rows (required by snapshot body dedupe and compaction).
 */
export function withChatVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
  walk: ChatHistoryWalk,
): OrchestrationV2ThreadProjection {
  const localById = new Map(projection.turnItems.map((item) => [item.id, item] as const));
  const visibleTurnItems = walk.rows
    .toReversed()
    .map((row, position): OrchestrationV2ProjectedTurnItem => ({
      position,
      visibility: row.visibility,
      sourceThreadId: row.threadId,
      sourceItemId: row.itemId,
      item: row.visibility === "local" ? (localById.get(row.itemId) ?? row.item) : row.item,
    }));
  return {
    ...projection,
    visibleTurnItems,
  };
}

export const chatHistoryPage = Effect.fn("ChatHistory.page")(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  cursor: string,
  throughEntryId: string | undefined,
  conversationOnly: boolean | undefined,
  mode: "deferred" | "work" | "detached" | undefined,
  forkOf: ForkOf,
  getForkSourceRunIds: ForkSourceRunIds<E>,
) {
  const result = yield* chatSegments(sql, threadId, forkOf, getForkSourceRunIds);
  if (result.kind !== "chat") return result;

  const decoded = Result.try(() => decodeThreadHistoryCursor(cursor));
  if (Result.isFailure(decoded)) {
    return yield* new InvalidThreadHistoryCursorError();
  }
  const from = yield* segmentsFromCursor(sql, result.segments, decoded.success);
  if (from === null) {
    return yield* new InvalidThreadHistoryCursorError();
  }
  const target =
    throughEntryId === undefined ? null : yield* locateTarget(sql, from, throughEntryId);

  const readSnapshotSequence = () =>
    sql<{ readonly sequence: number }>`
      SELECT COALESCE(MAX(sequence), 0) AS sequence
      FROM orchestration_events
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND stream_id = ${threadId}
    `.pipe(Effect.map(([revision]) => revision?.sequence ?? 0));

  if (
    mode === "detached" &&
    throughEntryId !== undefined &&
    result.segments.length === 1 &&
    from.length === 1 &&
    target !== null &&
    target.index === 0
  ) {
    const segment = from[0]!;
    const [between] = yield* sql<{ readonly rows: number }>`
      SELECT COUNT(*) AS rows FROM (
        SELECT 1
        FROM orchestration_v2_projection_turn_items AS item
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
        WHERE item.thread_id = ${segment.threadId}
          AND (
            item.ordinal > ${target.ordinal}
            OR (item.ordinal = ${target.ordinal} AND item.turn_item_id > ${target.itemId})
          )
          AND item.ordinal <= ${segment.from.ordinal}
          AND (
            item.ordinal < ${segment.from.ordinal}
            OR item.turn_item_id ${sql.literal(segment.from.inclusive ? "<=" : "<")} ${segment.from.itemId}
          )
          AND ${chatCandidateTurnItemSql(sql, "item")}
          AND ${segmentVisibleSql(sql, segment)}
        LIMIT ${THREAD_HISTORY_DETACH_MIN_ROWS + 1}
      )
    `;
    if ((between?.rows ?? 0) > THREAD_HISTORY_DETACH_MIN_ROWS) {
      const rowPast = (offset: number) =>
        sql<{ readonly turn_item_id: string; readonly ordinal: number }>`
          SELECT item.turn_item_id, item.ordinal
          FROM orchestration_v2_projection_turn_items AS item
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
          WHERE item.thread_id = ${segment.threadId}
            AND (
              item.ordinal > ${target.ordinal}
              OR (item.ordinal = ${target.ordinal} AND item.turn_item_id > ${target.itemId})
            )
            AND item.ordinal <= ${segment.from.ordinal}
            AND (
              item.ordinal < ${segment.from.ordinal}
              OR item.turn_item_id ${sql.literal(segment.from.inclusive ? "<=" : "<")} ${segment.from.itemId}
            )
            AND ${chatCandidateTurnItemSql(sql, "item")}
            AND ${segmentVisibleSql(sql, segment)}
          ORDER BY item.ordinal ASC, item.turn_item_id ASC
          LIMIT 1 OFFSET ${offset}
        `.pipe(Effect.map((rows) => rows[0]));
      const lead = yield* rowPast(CHAT_HISTORY_DETACHED_LEAD_ROWS);
      const near = yield* rowPast(CHAT_HISTORY_DETACHED_NEAR_ROWS);
      const ends: Array<{ readonly turn_item_id: string; readonly ordinal: number }> = [];
      for (const candidate of [
        lead,
        near,
        { turn_item_id: target.itemId, ordinal: target.ordinal },
      ]) {
        if (
          candidate !== undefined &&
          !ends.some((existing) => existing.turn_item_id === candidate.turn_item_id)
        ) {
          ends.push(candidate);
        }
      }
      const detachedLimits: ChatWalkLimits = {
        minItems: CHAT_HISTORY_PAGE_SIZE,
        hardMaxItems: CHAT_HISTORY_PAGE_SIZE,
        maxBytes: THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      };
      for (const end of ends) {
        const detachedSegment: ChatSegment = {
          ...segment,
          from: { ordinal: end.ordinal, itemId: end.turn_item_id, inclusive: true },
        };
        const detachedWalk = yield* walkChatRows(
          sql,
          [detachedSegment],
          detachedLimits,
          (row) => projectedRowEncodedBytes(chatWireRow(row, 0)),
          null,
          conversationOnly === true,
        );
        const reached = detachedWalk.rows.some(
          (row) =>
            row.itemId === throughEntryId ||
            ("messageId" in row.item && row.item.messageId === throughEntryId),
        );
        if (reached) {
          const snapshotSequence = yield* readSnapshotSequence();
          const page: OrchestrationV2ThreadHistoryPage = {
            snapshotSequence,
            items: detachedWalk.rows
              .toReversed()
              .map((row, position) => chatWireRow(row, position)),
            nextCursor:
              detachedWalk.next === null
                ? null
                : encodeChatHistoryCursor(snapshotSequence, detachedWalk.next),
            hasMoreHistory: detachedWalk.next !== null,
            detached: true as const,
          };
          return {
            kind: "page" as const,
            page,
          };
        }
      }
    }
  }

  const limits: ChatWalkLimits =
    target === null
      ? {
          minItems: CHAT_HISTORY_PAGE_SIZE,
          hardMaxItems: CHAT_HISTORY_PAGE_SIZE,
          maxBytes: THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        }
      : {
          minItems: CHAT_HISTORY_PAGE_SIZE,
          hardMaxItems: CHAT_HISTORY_TARGETED_MAX_ITEMS,
          maxBytes: CHAT_HISTORY_TARGETED_MAX_BYTES,
        };
  const walk = yield* walkChatRows(
    sql,
    from,
    limits,
    (row) => projectedRowEncodedBytes(chatWireRow(row, 0)),
    target,
    conversationOnly === true,
  );
  const snapshotSequence = yield* readSnapshotSequence();
  const page: OrchestrationV2ThreadHistoryPage = {
    snapshotSequence,
    items: walk.rows.toReversed().map((row, position) => chatWireRow(row, position)),
    nextCursor: walk.next === null ? null : encodeChatHistoryCursor(snapshotSequence, walk.next),
    hasMoreHistory: walk.next !== null,
  };
  return {
    kind: "page" as const,
    page,
  };
});

export interface ChatTimelineIndexRow {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: {
    readonly type: OrchestrationV2TurnItem["type"];
    readonly messageId?: MessageId | undefined;
  };
}

export const chatTimelineMessagePage = Effect.fn("ChatHistory.timelineMessagePage")(function* (
  sql: SqlClient.SqlClient,
  visibleRows: ReadonlyArray<ChatTimelineIndexRow>,
  options: {
    readonly afterPosition?: number | undefined;
    readonly beforePosition?: number | undefined;
    readonly limit: number;
    readonly attachmentId?: string | undefined;
  },
) {
  const candidates: Array<{
    readonly position: number;
    readonly row: ChatTimelineIndexRow;
  }> = [];
  for (let position = 0; position < visibleRows.length; position += 1) {
    const row = visibleRows[position]!;
    if (
      row.item.type === "user_message" ||
      (row.item.type === "assistant_message" &&
        isChatReplyTurnItemId(row.sourceItemId) &&
        row.item.messageId !== undefined &&
        isChatReplyMessageId(row.item.messageId))
    ) {
      candidates.push({ position, row });
    }
  }

  const sourcesJson = yield* encodeTimelineSources(
    candidates.map(({ row }) => ({
      threadId: row.sourceThreadId,
      id: row.sourceItemId,
    })),
  );
  const payloads =
    candidates.length === 0
      ? []
      : yield* sql<{
          readonly thread_id: string;
          readonly turn_item_id: string;
          readonly payload_json: string;
        }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items AS item
          JOIN json_each(${sourcesJson}) AS wanted
            ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')
          WHERE (${chatVisibleUserTurnItemSql(sql, "item")} OR ${chatVisibleAssistantTurnItemSql(sql, "item")})
            ${
              options.attachmentId === undefined
                ? sql``
                : sql`AND json_type(item.payload_json, '$.attachments') = 'array'
                    AND EXISTS (
                      SELECT 1 FROM json_each(item.payload_json, '$.attachments') AS attachment
                      WHERE json_extract(attachment.value, '$.id') = ${options.attachmentId}
                    )`
            }
        `;
  const byIdentity = new Map(
    payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json] as const),
  );

  const inView: Array<OrchestrationV2ProjectedTurnItem> = [];
  for (const { position, row } of candidates) {
    const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
    if (payload === undefined) continue;
    const item = yield* decodeTurnItem(payload);
    if (!isChatVisibleTurnItem(item, { forLive: false })) continue;
    inView.push({
      position,
      visibility: row.visibility,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item,
    });
  }

  const after = options.afterPosition ?? -1;
  const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
  const matching = inView.filter((row) => row.position > after && row.position < before);
  const page =
    options.beforePosition === undefined
      ? matching.slice(0, options.limit)
      : matching.slice(Math.max(0, matching.length - options.limit));
  const pageStart = page[0]?.position ?? after + 1;
  return {
    items: page,
    totalItems: visibleRows.length,
    hasMore:
      options.beforePosition === undefined
        ? matching.length > page.length
        : (inView.at(-1)?.position ?? -1) >= before,
    hasEarlier: (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
  };
});

export const CHAT_EXTERNAL_AUTHOR_CONTEXT_ID = "chat-author" as const;
export const CHAT_EXTERNAL_AUTHOR_CONTEXT_KIND = "chat-author" as const;

export interface ChatPublishedMessageRecord {
  readonly id: MessageId;
  readonly sourceThreadId: ThreadId;
  readonly role: "user" | "agent";
  readonly text: string;
  readonly author?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly editedAt?: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}

function extractChatMessageAuthor(
  context: OrchestrationMessageContext | undefined,
): string | undefined {
  if (context === undefined) return undefined;
  if (context.guest !== undefined) return context.guest.name;
  for (const record of context.records) {
    if (
      record.kind === CHAT_EXTERNAL_AUTHOR_CONTEXT_KIND &&
      record.contextId === CHAT_EXTERNAL_AUTHOR_CONTEXT_ID
    ) {
      return record.label;
    }
  }
  return undefined;
}

const inheritedChatFork: ForkOf = (thread) =>
  thread.forkedFrom?.type === "run" && thread.lineage.sideChat !== true ? thread.forkedFrom : null;

const readChatForkSourceRunIds = Effect.fn("ChatHistory.readForkSourceRunIds")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql<{ readonly run_ids: string }>`
    SELECT COALESCE(fork.fork_run_ids_json, (
      SELECT json_group_array(run.run_id)
      FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id = json_extract(fork.payload_json, '$.forkedFrom.threadId')
        AND run.ordinal <= (
          SELECT ordinal FROM orchestration_v2_projection_runs
          WHERE run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
        )
        AND NOT COALESCE(
          run.status = 'rolled_back' AND julianday(run.completed_at) < julianday(fork.created_at), 0
        )
    )) AS run_ids
    FROM orchestration_v2_projection_threads AS fork
    WHERE fork.thread_id = ${threadId}
  `;
  return yield* decodeForkRunIds(rows[0]?.run_ids ?? "[]");
});

export const listChatPublishedMessages = Effect.fn("ChatHistory.listPublishedMessages")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options: {
    readonly limit: number;
    readonly before?: string | undefined;
    readonly after?: string | undefined;
  },
) {
  const result = yield* chatSegments(sql, threadId, inheritedChatFork, (id) =>
    readChatForkSourceRunIds(sql, id),
  );
  if (result.kind !== "chat") return result;

  const allMessages: Array<ChatPublishedMessageRecord> = [];
  const seenMessageIds = new Set<string>();
  for (const segment of result.segments.toReversed()) {
    const rows = yield* sql<{
      readonly item_payload_json: string;
      readonly message_payload_json: string | null;
    }>`
      SELECT
        item.payload_json AS item_payload_json,
        msg.payload_json AS message_payload_json
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
      LEFT JOIN orchestration_v2_projection_messages AS msg
        ON msg.thread_id = item.thread_id
        AND msg.message_id = json_extract(item.payload_json, '$.messageId')
      WHERE item.thread_id = ${segment.threadId}
        AND (${chatVisibleUserTurnItemSql(sql, "item")} OR ${chatVisibleAssistantTurnItemSql(sql, "item")})
        AND ${segmentVisibleSql(sql, segment)}
      ORDER BY item.ordinal ASC, item.turn_item_id ASC
    `;
    for (const row of rows) {
      const item = yield* decodeTurnItem(row.item_payload_json);
      if (item.type !== "user_message" && item.type !== "assistant_message") continue;
      if (!isChatVisibleTurnItem(item, { forLive: false })) continue;
      const msg =
        row.message_payload_json === null
          ? null
          : yield* decodeConversationMessage(row.message_payload_json);
      if (msg !== null && !isChatVisibleMessage(msg)) continue;
      if (seenMessageIds.has(item.messageId)) continue;
      seenMessageIds.add(item.messageId);

      const createdAt =
        msg !== null
          ? DateTime.formatIso(msg.createdAt)
          : DateTime.formatIso(item.startedAt ?? item.completedAt ?? item.updatedAt);
      const updatedAt =
        msg !== null ? DateTime.formatIso(msg.updatedAt) : DateTime.formatIso(item.updatedAt);
      if (item.type === "user_message") {
        const context = msg?.context ?? item.context;
        const author = extractChatMessageAuthor(context);
        const text = context?.guest !== undefined ? context.guest.text : (msg?.text ?? item.text);
        allMessages.push({
          id: item.messageId,
          sourceThreadId: segment.threadId,
          role: "user",
          text,
          ...(author === undefined ? {} : { author }),
          createdAt,
          updatedAt,
          attachments: msg?.attachments ?? item.attachments,
        });
      } else {
        const editedAt = msg?.editedAt ?? item.editedAt;
        allMessages.push({
          id: item.messageId,
          sourceThreadId: segment.threadId,
          role: "agent",
          text: msg?.text ?? item.text,
          createdAt,
          updatedAt,
          ...(editedAt === undefined ? {} : { editedAt }),
          attachments: msg?.attachments ?? item.attachments ?? [],
        });
      }
    }
  }

  const segmentThreadIds = result.segments.map((segment) => segment.threadId);
  let startIndex = 0;
  let endIndex = allMessages.length;
  if (options.after !== undefined) {
    const afterIndex = allMessages.findIndex((message) => message.id === options.after);
    if (afterIndex === -1) {
      return {
        kind: "chat" as const,
        segmentThreadIds,
        messages: [] as ReadonlyArray<ChatPublishedMessageRecord>,
      };
    }
    startIndex = afterIndex + 1;
  }
  if (options.before !== undefined) {
    const beforeIndex = allMessages.findIndex((message) => message.id === options.before);
    if (beforeIndex === -1) {
      return {
        kind: "chat" as const,
        segmentThreadIds,
        messages: [] as ReadonlyArray<ChatPublishedMessageRecord>,
      };
    }
    endIndex = beforeIndex;
  }
  const sliced =
    startIndex >= endIndex
      ? []
      : options.after !== undefined
        ? allMessages.slice(startIndex, Math.min(endIndex, startIndex + options.limit))
        : allMessages.slice(Math.max(startIndex, endIndex - options.limit), endIndex);

  return {
    kind: "chat" as const,
    segmentThreadIds,
    messages: sliced,
  };
});

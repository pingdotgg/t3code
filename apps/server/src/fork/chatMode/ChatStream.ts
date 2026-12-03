import {
  CHAT_THREAD_TAG,
  isChatThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { projectThreadProjectionForWire } from "../../orchestration-v2/WireProjection.ts";
import {
  filterChatThreadProjection,
  isChatVisibleStoredEvent,
  redactChatThreadStreamItem,
} from "./ChatFilter.ts";

export { chatWindow } from "./ChatHistory.ts";

const CHAT_CACHE_MAX_ENTRIES = 4_096;
const chatThreadCacheByScope = new WeakMap<object, Map<ThreadId, boolean>>();

function getScopeCache(scope: object): Map<ThreadId, boolean> {
  let cache = chatThreadCacheByScope.get(scope);
  if (cache === undefined) {
    cache = new Map();
    chatThreadCacheByScope.set(scope, cache);
  }
  return cache;
}

function rememberChatThread(scope: object, threadId: ThreadId, isChat: boolean): void {
  const cache = getScopeCache(scope);
  cache.delete(threadId);
  cache.set(threadId, isChat);
  if (cache.size > CHAT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) {
      cache.delete(oldest.value);
    }
  }
}

function readCachedChatThread(scope: object, threadId: ThreadId): boolean | undefined {
  const cache = chatThreadCacheByScope.get(scope);
  const cached = cache?.get(threadId);
  if (cached !== undefined && cache !== undefined) {
    cache.delete(threadId);
    cache.set(threadId, cached);
  }
  return cached;
}

export interface ThreadStreamMode {
  readonly streamOptions: {
    readonly predicate?: (stored: OrchestrationV2StoredEvent) => boolean;
  };
  readonly redactLiveStream: <Item extends OrchestrationV2ThreadStreamItem, E, R>(
    stream: Stream.Stream<Item, E, R>,
  ) => Stream.Stream<Item, E, R>;
  readonly filterReplayStream: <E, R>(
    stream: Stream.Stream<OrchestrationV2StoredEvent, E, R>,
  ) => Stream.Stream<OrchestrationV2StoredEvent, E, R>;
  readonly redactReplayStream: <Item extends OrchestrationV2ThreadStreamItem, E, R>(
    stream: Stream.Stream<Item, E, R>,
  ) => Stream.Stream<Item, E, R>;
}

const identityStream = <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> => stream;

const CLASSIC_STREAM_MODE: ThreadStreamMode = {
  streamOptions: {},
  redactLiveStream: identityStream,
  filterReplayStream: identityStream,
  redactReplayStream: identityStream,
};

const CHAT_STREAM_MODE: ThreadStreamMode = {
  streamOptions: { predicate: isChatVisibleStoredEvent },
  redactLiveStream: Stream.map(redactChatThreadStreamItem),
  filterReplayStream: Stream.filter(isChatVisibleStoredEvent),
  redactReplayStream: Stream.map(redactChatThreadStreamItem),
};

const modeFor = (isChat: boolean): ThreadStreamMode =>
  isChat ? CHAT_STREAM_MODE : CLASSIC_STREAM_MODE;

const lookupChatThreadInSql = Effect.fn("ChatStream.lookupChatThreadInSql")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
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
  `.pipe(NodeSqliteClient.readOnly);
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
  `.pipe(NodeSqliteClient.readOnly);
  return eventRow === undefined ? null : eventRow.is_chat === 1;
});

/**
 * Resolves live stream filtering from a loaded thread snapshot and populates the per-service
 * bounded LRU cache (`t3:chat` is immutable from thread creation).
 */
export function forSnapshot(
  scope: object,
  thread: Pick<OrchestrationV2AppThread, "id" | "tags">,
): ThreadStreamMode {
  const isChat = isChatThread(thread);
  rememberChatThread(scope, thread.id, isChat);
  return modeFor(isChat);
}

/**
 * Resolves replay and live stream filtering for `afterSequence` reconnects without calling
 * `getThreadShell` or introducing error paths on Classic reconnects. Uses a per-service bounded
 * LRU cache backed by a lightweight 1-column PK SQL lookup on cold start.
 */
export const forThreadReplay = Effect.fn("ChatStream.forThreadReplay")(function* (
  scope: object,
  threadId: ThreadId,
  options?: { readonly hasCreateEvent?: boolean },
): Effect.fn.Return<ThreadStreamMode> {
  if (options?.hasCreateEvent !== true) {
    const cached = readCachedChatThread(scope, threadId);
    if (cached !== undefined) {
      return modeFor(cached);
    }
  }
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(sqlOption)) return CLASSIC_STREAM_MODE;
  const resolved = yield* lookupChatThreadInSql(sqlOption.value, threadId).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (resolved === null) return CLASSIC_STREAM_MODE;
  rememberChatThread(scope, threadId, resolved);
  return modeFor(resolved);
});

export function projectLaunchedThreadResultForWire<
  Result extends { readonly projection: OrchestrationV2ThreadProjection },
>(result: Result): Result {
  return {
    ...result,
    projection: projectThreadProjectionForWire(
      isChatThread(result.projection.thread)
        ? filterChatThreadProjection(result.projection)
        : result.projection,
    ),
  };
}

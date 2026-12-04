import {
  isChatThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { projectThreadProjectionForWire } from "../../orchestration-v2/WireProjection.ts";
import {
  chatThreadTagSql,
  filterChatThreadProjection,
  isChatVisibleDomainEvent,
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
  readonly filterReplayStream: <E, R>(
    stream: Stream.Stream<OrchestrationV2StoredEvent, E, R>,
  ) => Stream.Stream<OrchestrationV2StoredEvent, E, R>;
  readonly redactStream: <Item extends OrchestrationV2ThreadStreamItem, E, R>(
    stream: Stream.Stream<Item, E, R>,
  ) => Stream.Stream<Item, E, R>;
}

const identityStream = <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> => stream;

const CLASSIC_STREAM_MODE: ThreadStreamMode = {
  streamOptions: {},
  filterReplayStream: identityStream,
  redactStream: identityStream,
};

const CHAT_STREAM_MODE: ThreadStreamMode = {
  streamOptions: { predicate: isChatVisibleStoredEvent },
  filterReplayStream: Stream.filter(isChatVisibleStoredEvent),
  redactStream: Stream.map(redactChatThreadStreamItem),
};

const modeFor = (isChat: boolean): ThreadStreamMode =>
  isChat ? CHAT_STREAM_MODE : CLASSIC_STREAM_MODE;

const pendingCreateStreamMode = (scope: object, threadId: ThreadId): ThreadStreamMode => {
  let state: "pending" | "chat" | "classic" = "pending";
  const allowEvent = (event: OrchestrationV2DomainEvent): boolean => {
    if (state === "pending") {
      if (event.type !== "thread.created") return false;
      const isChat = isChatThread(event.payload);
      state = isChat ? "chat" : "classic";
      rememberChatThread(scope, threadId, isChat);
      return true;
    }
    return state === "classic" || isChatVisibleDomainEvent(event);
  };
  return {
    streamOptions: {},
    filterReplayStream: Stream.filter((stored) => allowEvent(stored.event)),
    redactStream: (stream) =>
      stream.pipe(
        Stream.filter((item) => item.kind !== "event" || allowEvent(item.event)),
        Stream.map((item) => (state === "chat" ? redactChatThreadStreamItem(item) : item)),
      ),
  };
};

const lookupChatThreadInSql = Effect.fn("ChatStream.lookupChatThreadInSql")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [projectionRow] = yield* sql<{ readonly is_chat: number }>`
    SELECT CASE
      WHEN ${sql.literal(chatThreadTagSql("payload_json"))}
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
      WHEN ${sql.literal(chatThreadTagSql("payload_json"))}
      THEN 1 ELSE 0
    END AS is_chat
    FROM orchestration_events
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND stream_id = ${threadId}
      AND event_type = 'thread.created'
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
 * `getThreadShell`. Fails closed on SQL read errors and latches on `thread.created` when a
 * subscriber attaches before thread creation.
 */
export const forThreadReplay = Effect.fn("ChatStream.forThreadReplay")(function* (
  scope: object,
  threadId: ThreadId,
  options?: { readonly hasCreateEvent?: boolean },
) {
  if (options?.hasCreateEvent !== true) {
    const cached = readCachedChatThread(scope, threadId);
    if (cached !== undefined) {
      return modeFor(cached);
    }
  }
  const sql = yield* SqlClient.SqlClient;
  const resolved = yield* lookupChatThreadInSql(sql, threadId);
  if (resolved === null) return pendingCreateStreamMode(scope, threadId);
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

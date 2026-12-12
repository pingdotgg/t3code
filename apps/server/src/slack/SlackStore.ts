import { SlackActivityReason, SlackConversationKind, SlackListTab } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "../persistence/Errors.ts";

export type SlackStoreError = PersistenceSqlError | PersistenceDecodeError;

export interface SlackStoredPerson {
  id: string;
  name: string | null;
  displayName: string | null;
  realName: string | null;
  avatarUrl: string | null;
  isBot: boolean;
  deleted: boolean;
  updatedAt: number;
}

export interface SlackStoredConversation {
  id: string;
  kind: SlackConversationKind;
  name: string | null;
  topic: string | null;
  teamId: string | null;
  dmUserId: string | null;
  lastReadTs: string | null;
  unreadCount: number | null;
  latestTs: string | null;
  readable: boolean;
  updatedAt: number;
}

export interface SlackStoredReaction {
  name: string;
  count: number;
  userIds: ReadonlyArray<string>;
}

export interface SlackStoredMessage {
  channelId: string;
  ts: string;
  threadTs: string | null;
  userId: string | null;
  authorName: string | null;
  text: string;
  subtype: string | null;
  files: ReadonlyArray<{ name: string; permalink?: string }>;
  reactions: ReadonlyArray<SlackStoredReaction>;
  replyCount: number;
  replyUserIds: ReadonlyArray<string>;
  latestReplyTs: string | null;
  editedTs: string | null;
  permalink: string | null;
  fetchedAt: number;
}

export interface SlackStoredListEntry {
  tab: SlackListTab;
  channelId: string;
  threadTs: string | null;
  sortTs: string;
  reason: SlackActivityReason | null;
}

export interface SlackHistorySync {
  syncedAt: number;
  /** Bottom of the stored range known to be contiguous; messages below it may have gaps. */
  oldestTs: string | null;
  complete: boolean;
  /** Top of the contiguous range; a message stored above it on its own leaves a gap below. */
  newestSyncedTs: string | null;
}

export type SlackStoreChange =
  | { _tag: "Messages"; channelId: string; threadTs: string | null; latestTs: string }
  | { _tag: "Lists"; tabs: ReadonlyArray<SlackListTab> }
  | { _tag: "People" };

interface ConversationRef {
  channelId: string;
  threadTs: string | null;
}

export interface SlackStoreShape {
  readonly upsertPeople: (
    people: ReadonlyArray<SlackStoredPerson>,
  ) => Effect.Effect<void, SlackStoreError>;
  readonly people: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, SlackStoredPerson>, SlackStoreError>;
  readonly directoryLoadedAt: Effect.Effect<Option.Option<number>, SlackStoreError>;
  readonly setDirectoryLoadedAt: (at: number) => Effect.Effect<void, SlackStoreError>;
  /** Whether `claimOwner` has ever run on this database. */
  readonly hasOwner: Effect.Effect<boolean, SlackStoreError>;
  readonly upsertConversations: (
    conversations: ReadonlyArray<SlackStoredConversation>,
  ) => Effect.Effect<void, SlackStoreError>;
  readonly conversations: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, SlackStoredConversation>, SlackStoreError>;
  /**
   * Publishes one `Messages` change per conversation view whose page changed: the channel's top
   * level for a top-level message, the thread for a reply, both for a thread parent. A message
   * written again with the same content publishes nothing.
   */
  readonly upsertMessages: (
    messages: ReadonlyArray<SlackStoredMessage>,
  ) => Effect.Effect<void, SlackStoreError>;
  readonly removeMessage: (channelId: string, ts: string) => Effect.Effect<void, SlackStoreError>;
  /**
   * Oldest-first page of the `limit` newest messages strictly before `beforeTs` (the newest when
   * absent). A null `threadTs` is the channel's top level; otherwise the thread parent and its
   * replies.
   */
  readonly messages: (
    input: ConversationRef & { beforeTs?: string; limit: number },
  ) => Effect.Effect<ReadonlyArray<SlackStoredMessage>, SlackStoreError>;
  /** Keyed `${channelId}:${threadTs ?? ""}`. */
  readonly latestMessages: (
    refs: ReadonlyArray<ConversationRef>,
  ) => Effect.Effect<ReadonlyMap<string, SlackStoredMessage>, SlackStoreError>;
  readonly historySync: (
    ref: ConversationRef,
  ) => Effect.Effect<Option.Option<SlackHistorySync>, SlackStoreError>;
  readonly setHistorySync: (
    ref: ConversationRef,
    sync: SlackHistorySync,
  ) => Effect.Effect<void, SlackStoreError>;
  readonly clearHistorySync: (ref: ConversationRef) => Effect.Effect<void, SlackStoreError>;
  /**
   * Records the account that owns the copy. When it is not the account that wrote the copy, or no
   * account is recorded, every table is cleared first. Returns whether it cleared.
   */
  readonly claimOwner: (owner: {
    userId: string;
    teamId: string | undefined;
  }) => Effect.Effect<boolean, SlackStoreError>;
  /** The thread parent's `last_read` as Slack last reported it, keyed `${channelId}:${threadTs}`. */
  readonly threadLastReads: (
    refs: ReadonlyArray<{ channelId: string; threadTs: string }>,
  ) => Effect.Effect<ReadonlyMap<string, string>, SlackStoreError>;
  readonly setThreadLastRead: (
    ref: { channelId: string; threadTs: string },
    ts: string,
  ) => Effect.Effect<void, SlackStoreError>;
  /** Newest `sortTs` first. */
  readonly listEntries: (tab: SlackListTab) => Effect.Effect<
    {
      entries: ReadonlyArray<SlackStoredListEntry>;
      fetchedAt: Option.Option<number>;
    },
    SlackStoreError
  >;
  /** Entries naming another tab are ignored. */
  readonly replaceListEntries: (
    tab: SlackListTab,
    entries: ReadonlyArray<SlackStoredListEntry>,
    fetchedAt: number,
  ) => Effect.Effect<void, SlackStoreError>;
  readonly upsertListEntries: (
    entries: ReadonlyArray<SlackStoredListEntry>,
  ) => Effect.Effect<void, SlackStoreError>;
  /**
   * Keeps list-entry messages and the parents of listed threads. A conversation that loses
   * messages has its sync's `oldestTs` raised to the cutoff, so older history reads through to
   * Slack. Returns how many messages it deleted.
   */
  readonly pruneMessagesOlderThan: (cutoffTs: string) => Effect.Effect<number, SlackStoreError>;
  /** Published after the write commits; a subscriber sees only changes made after it starts. */
  readonly changes: Stream.Stream<SlackStoreChange>;
}

export class SlackStore extends Context.Service<SlackStore, SlackStoreShape>()(
  "t3/slack/SlackStore",
) {}

const DIRECTORY_LOADED_AT = "directory_loaded_at";
const THREAD_LAST_READ_PREFIX = "thread_last_read:";
const OWNER = "owner";
const SLACK_TABLES = [
  "slack_people",
  "slack_conversations",
  "slack_messages",
  "slack_history_sync",
  "slack_list_entries",
  "slack_list_fetches",
  "slack_meta",
] as const;

// Slack timestamps are not zero-padded, so text order is not time order: compare this padded
// form, which the migration stores beside every timestamp that is ordered in SQL.
function tsKey(ts: string): string {
  const [seconds = "", fraction = ""] = ts.split(".");
  return `${seconds.padStart(12, "0")}.${fraction.padEnd(6, "0")}`;
}

const refKey = (ref: ConversationRef) => `${ref.channelId}:${ref.threadTs ?? ""}`;

// The conversation views a message appears in: the channel's top level unless it is a reply,
// and its thread when it is a reply or the parent of one.
function messageChanges(
  messages: ReadonlyArray<{
    channelId: string;
    ts: string;
    threadTs: string | null;
    replyCount: number;
  }>,
): ReadonlyArray<SlackStoreChange> {
  const latest = new Map<string, Extract<SlackStoreChange, { _tag: "Messages" }>>();
  const touch = (channelId: string, threadTs: string | null, ts: string) => {
    const key = refKey({ channelId, threadTs });
    const current = latest.get(key);
    if (current === undefined || tsKey(ts) > tsKey(current.latestTs)) {
      latest.set(key, { _tag: "Messages", channelId, threadTs, latestTs: ts });
    }
  };
  for (const message of messages) {
    const isReply = message.threadTs !== null && message.threadTs !== message.ts;
    if (!isReply) touch(message.channelId, null, message.ts);
    const thread = isReply
      ? message.threadTs
      : message.threadTs !== null || message.replyCount > 0
        ? message.ts
        : null;
    if (thread !== null) touch(message.channelId, thread, message.ts);
  }
  return [...latest.values()];
}

function sqlOrDecodeError(operation: string) {
  return (cause: unknown): SlackStoreError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(operation, cause)
      : new PersistenceSqlError({ operation, cause });
}

const OptionalString = Schema.NullOr(Schema.String);

const PersonRow = Schema.Struct({
  id: Schema.String,
  name: OptionalString,
  displayName: OptionalString,
  realName: OptionalString,
  avatarUrl: OptionalString,
  isBot: Schema.Number,
  deleted: Schema.Number,
  updatedAt: Schema.Number,
});

const ConversationRow = Schema.Struct({
  id: Schema.String,
  kind: SlackConversationKind,
  name: OptionalString,
  topic: OptionalString,
  teamId: OptionalString,
  dmUserId: OptionalString,
  lastReadTs: OptionalString,
  unreadCount: Schema.NullOr(Schema.Number),
  latestTs: OptionalString,
  readable: Schema.Number,
  updatedAt: Schema.Number,
});

const MessageRow = Schema.Struct({
  channelId: Schema.String,
  ts: Schema.String,
  threadTs: OptionalString,
  userId: OptionalString,
  authorName: OptionalString,
  text: Schema.String,
  subtype: OptionalString,
  files: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ name: Schema.String, permalink: Schema.optionalKey(Schema.String) }),
    ),
  ),
  reactions: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        count: Schema.Number,
        userIds: Schema.Array(Schema.String),
      }),
    ),
  ),
  replyCount: Schema.Number,
  replyUserIds: Schema.fromJsonString(Schema.Array(Schema.String)),
  latestReplyTs: OptionalString,
  editedTs: OptionalString,
  permalink: OptionalString,
  fetchedAt: Schema.Number,
});

const MessageView = Schema.Struct({ threadTs: OptionalString, replyCount: Schema.Number });

const ListEntryRow = Schema.Struct({
  tab: SlackListTab,
  channelId: Schema.String,
  threadTs: Schema.String,
  sortTs: Schema.String,
  reason: Schema.NullOr(SlackActivityReason),
});

const HistorySyncRow = Schema.Struct({
  syncedAt: Schema.Number,
  oldestTs: OptionalString,
  complete: Schema.Number,
  newestSyncedTs: OptionalString,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pubsub = yield* Effect.acquireRelease(
    PubSub.unbounded<SlackStoreChange>(),
    PubSub.shutdown,
  );
  const publish = (changes: ReadonlyArray<SlackStoreChange>) =>
    changes.length === 0 ? Effect.void : PubSub.publishAll(pubsub, changes);

  const peopleRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: PersonRow,
    execute: (ids) => sql`
      SELECT user_id AS "id", name AS "name", display_name AS "displayName",
        real_name AS "realName", avatar_url AS "avatarUrl", is_bot AS "isBot",
        deleted AS "deleted", updated_at AS "updatedAt"
      FROM slack_people WHERE user_id IN ${sql.in(ids)}
    `,
  });

  const conversationRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: ConversationRow,
    execute: (ids) => sql`
      SELECT channel_id AS "id", kind AS "kind", name AS "name", topic AS "topic",
        team_id AS "teamId", dm_user_id AS "dmUserId", last_read_ts AS "lastReadTs",
        unread_count AS "unreadCount", latest_ts AS "latestTs", readable AS "readable",
        updated_at AS "updatedAt"
      FROM slack_conversations WHERE channel_id IN ${sql.in(ids)}
    `,
  });

  const selectMessages = sql`
    SELECT channel_id AS "channelId", ts AS "ts", thread_ts AS "threadTs", user_id AS "userId",
      author_name AS "authorName", text AS "text", subtype AS "subtype", files_json AS "files",
      reactions_json AS "reactions", reply_count AS "replyCount",
      reply_user_ids_json AS "replyUserIds", latest_reply_ts AS "latestReplyTs",
      edited_ts AS "editedTs", permalink AS "permalink", fetched_at AS "fetchedAt"
    FROM slack_messages
  `;
  const newestFirst = SqlSchema.findAll({
    Request: Schema.Struct({
      channelId: Schema.String,
      threadTs: OptionalString,
      beforeKey: OptionalString,
      limit: Schema.Number,
    }),
    Result: MessageRow,
    execute: ({ channelId, threadTs, beforeKey, limit }) => sql`
      ${selectMessages}
      WHERE channel_id = ${channelId}
        AND ${
          threadTs === null
            ? sql`(thread_ts IS NULL OR thread_ts = ts)`
            : sql`(ts = ${threadTs} OR thread_ts = ${threadTs})`
        }
        AND ${beforeKey === null ? sql`1 = 1` : sql`ts_key < ${beforeKey}`}
      ORDER BY ts_key DESC
      LIMIT ${limit}
    `,
  });

  const storedView = SqlSchema.findOneOption({
    Request: Schema.Struct({ channelId: Schema.String, ts: Schema.String }),
    Result: MessageView,
    execute: ({ channelId, ts }) => sql`
      SELECT thread_ts AS "threadTs", reply_count AS "replyCount"
      FROM slack_messages WHERE channel_id = ${channelId} AND ts = ${ts}
    `,
  });
  // Everything but fetched_at, which moves on every refresh. `IS` compares NULLs as equal.
  const hasSameStoredContent = (message: SlackStoredMessage) =>
    sql<{ same: number }>`
      SELECT (
        thread_ts IS ${message.threadTs} AND user_id IS ${message.userId}
        AND author_name IS ${message.authorName} AND text = ${message.text}
        AND subtype IS ${message.subtype} AND files_json = ${JSON.stringify(message.files)}
        AND reactions_json = ${JSON.stringify(message.reactions)}
        AND reply_count = ${message.replyCount}
        AND reply_user_ids_json = ${JSON.stringify(message.replyUserIds)}
        AND latest_reply_ts IS ${message.latestReplyTs} AND edited_ts IS ${message.editedTs}
        AND permalink IS ${message.permalink}
      ) AS "same"
      FROM slack_messages WHERE channel_id = ${message.channelId} AND ts = ${message.ts}
    `.pipe(Effect.map((rows) => rows[0]?.same === 1));

  const listRows = SqlSchema.findAll({
    Request: SlackListTab,
    Result: ListEntryRow,
    execute: (tab) => sql`
      SELECT tab AS "tab", channel_id AS "channelId", thread_ts AS "threadTs",
        sort_ts AS "sortTs", reason AS "reason"
      FROM slack_list_entries WHERE tab = ${tab}
      ORDER BY sort_key DESC, channel_id, thread_ts
    `,
  });
  const listFetchedAt = SqlSchema.findOneOption({
    Request: SlackListTab,
    Result: Schema.Struct({ fetchedAt: Schema.Number }),
    execute: (tab) =>
      sql`SELECT fetched_at AS "fetchedAt" FROM slack_list_fetches WHERE tab = ${tab}`,
  });

  const historySyncRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ channelId: Schema.String, threadTs: Schema.String }),
    Result: HistorySyncRow,
    execute: ({ channelId, threadTs }) => sql`
      SELECT synced_at AS "syncedAt", oldest_ts AS "oldestTs", complete AS "complete",
        newest_synced_ts AS "newestSyncedTs"
      FROM slack_history_sync WHERE channel_id = ${channelId} AND thread_ts = ${threadTs}
    `,
  });

  const loadedAtRow = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ value: Schema.NumberFromString }),
    execute: () => sql`SELECT value AS "value" FROM slack_meta WHERE key = ${DIRECTORY_LOADED_AT}`,
  });

  const ownerRow = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ value: Schema.String }),
    execute: () => sql`SELECT value AS "value" FROM slack_meta WHERE key = ${OWNER}`,
  });

  const threadLastReadRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ key: Schema.String, value: Schema.String }),
    execute: (keys) =>
      sql`SELECT key AS "key", value AS "value" FROM slack_meta WHERE key IN ${sql.in(keys)}`,
  });

  const page = (ref: ConversationRef, beforeTs: string | undefined, limit: number) =>
    newestFirst({
      ...ref,
      beforeKey: beforeTs === undefined ? null : tsKey(beforeTs),
      limit,
    });

  const writeMessage = (message: SlackStoredMessage) => sql`
    INSERT INTO slack_messages (
      channel_id, ts, ts_key, thread_ts, user_id, author_name, text, subtype, files_json,
      reactions_json, reply_count, reply_user_ids_json, latest_reply_ts, edited_ts, permalink,
      fetched_at
    ) VALUES (
      ${message.channelId}, ${message.ts}, ${tsKey(message.ts)}, ${message.threadTs},
      ${message.userId}, ${message.authorName}, ${message.text}, ${message.subtype},
      ${JSON.stringify(message.files)}, ${JSON.stringify(message.reactions)},
      ${message.replyCount}, ${JSON.stringify(message.replyUserIds)}, ${message.latestReplyTs},
      ${message.editedTs}, ${message.permalink}, ${message.fetchedAt}
    )
    ON CONFLICT (channel_id, ts) DO UPDATE SET
      thread_ts = excluded.thread_ts, user_id = excluded.user_id,
      author_name = excluded.author_name, text = excluded.text, subtype = excluded.subtype,
      files_json = excluded.files_json, reactions_json = excluded.reactions_json,
      reply_count = excluded.reply_count, reply_user_ids_json = excluded.reply_user_ids_json,
      latest_reply_ts = excluded.latest_reply_ts, edited_ts = excluded.edited_ts,
      permalink = excluded.permalink, fetched_at = excluded.fetched_at
  `;

  const writeListEntry = (entry: SlackStoredListEntry) => sql`
    INSERT INTO slack_list_entries (tab, channel_id, thread_ts, sort_ts, sort_key, reason)
    VALUES (
      ${entry.tab}, ${entry.channelId}, ${entry.threadTs ?? ""}, ${entry.sortTs},
      ${tsKey(entry.sortTs)}, ${entry.reason}
    )
    ON CONFLICT (tab, channel_id, thread_ts) DO UPDATE SET
      sort_ts = excluded.sort_ts, sort_key = excluded.sort_key, reason = excluded.reason
  `;

  return SlackStore.of({
    upsertPeople: Effect.fn("SlackStore.upsertPeople")(
      function* (people) {
        if (people.length === 0) return;
        yield* sql.withTransaction(
          Effect.forEach(
            people,
            (person) => sql`
              INSERT INTO slack_people (
                user_id, name, display_name, real_name, avatar_url, is_bot, deleted, updated_at
              ) VALUES (
                ${person.id}, ${person.name}, ${person.displayName}, ${person.realName},
                ${person.avatarUrl}, ${person.isBot ? 1 : 0}, ${person.deleted ? 1 : 0},
                ${person.updatedAt}
              )
              ON CONFLICT (user_id) DO UPDATE SET
                name = excluded.name, display_name = excluded.display_name,
                real_name = excluded.real_name, avatar_url = excluded.avatar_url,
                is_bot = excluded.is_bot, deleted = excluded.deleted,
                updated_at = excluded.updated_at
            `,
            { discard: true },
          ),
        );
        yield* publish([{ _tag: "People" }]);
      },
      Effect.mapError(sqlOrDecodeError("upsertSlackPeople")),
    ),

    people: Effect.fn("SlackStore.people")(
      function* (ids) {
        if (ids.length === 0) return new Map<string, SlackStoredPerson>();
        const rows = yield* peopleRows(ids);
        return new Map(
          rows.map((row) => [
            row.id,
            { ...row, isBot: row.isBot !== 0, deleted: row.deleted !== 0 },
          ]),
        );
      },
      Effect.mapError(sqlOrDecodeError("readSlackPeople")),
    ),

    directoryLoadedAt: loadedAtRow(undefined).pipe(
      Effect.map(Option.map((row) => row.value)),
      Effect.mapError(sqlOrDecodeError("readSlackDirectoryLoadedAt")),
    ),

    hasOwner: ownerRow(undefined).pipe(
      Effect.map(Option.isSome),
      Effect.mapError(sqlOrDecodeError("readSlackOwner")),
    ),

    setDirectoryLoadedAt: Effect.fn("SlackStore.setDirectoryLoadedAt")(
      function* (at) {
        yield* sql`
          INSERT INTO slack_meta (key, value) VALUES (${DIRECTORY_LOADED_AT}, ${String(at)})
          ON CONFLICT (key) DO UPDATE SET value = excluded.value
        `;
      },
      Effect.mapError(sqlOrDecodeError("setSlackDirectoryLoadedAt")),
    ),

    upsertConversations: Effect.fn("SlackStore.upsertConversations")(
      function* (conversations) {
        if (conversations.length === 0) return;
        yield* sql.withTransaction(
          Effect.forEach(
            conversations,
            (conversation) => sql`
              INSERT INTO slack_conversations (
                channel_id, kind, name, topic, team_id, dm_user_id, last_read_ts, unread_count,
                latest_ts, readable, updated_at
              ) VALUES (
                ${conversation.id}, ${conversation.kind}, ${conversation.name}, ${conversation.topic},
                ${conversation.teamId}, ${conversation.dmUserId}, ${conversation.lastReadTs},
                ${conversation.unreadCount}, ${conversation.latestTs},
                ${conversation.readable ? 1 : 0}, ${conversation.updatedAt}
              )
              ON CONFLICT (channel_id) DO UPDATE SET
                kind = excluded.kind, name = excluded.name, topic = excluded.topic,
                team_id = excluded.team_id, dm_user_id = excluded.dm_user_id,
                last_read_ts = excluded.last_read_ts, unread_count = excluded.unread_count,
                latest_ts = excluded.latest_ts, readable = excluded.readable,
                updated_at = excluded.updated_at
            `,
            { discard: true },
          ),
        );
      },
      Effect.mapError(sqlOrDecodeError("upsertSlackConversations")),
    ),

    conversations: Effect.fn("SlackStore.conversations")(
      function* (ids) {
        if (ids.length === 0) return new Map<string, SlackStoredConversation>();
        const rows = yield* conversationRows(ids);
        return new Map(rows.map((row) => [row.id, { ...row, readable: row.readable !== 0 }]));
      },
      Effect.mapError(sqlOrDecodeError("readSlackConversations")),
    ),

    upsertMessages: Effect.fn("SlackStore.upsertMessages")(
      function* (messages) {
        const changed = yield* sql.withTransaction(
          Effect.forEach(messages, (message) =>
            Effect.gen(function* () {
              const unchanged = yield* hasSameStoredContent(message);
              yield* writeMessage(message);
              return unchanged ? Option.none() : Option.some(message);
            }),
          ),
        );
        yield* publish(messageChanges(changed.flatMap(Option.toArray)));
      },
      Effect.mapError(sqlOrDecodeError("upsertSlackMessages")),
    ),

    removeMessage: Effect.fn("SlackStore.removeMessage")(
      function* (channelId, ts) {
        const removed = yield* sql.withTransaction(
          Effect.gen(function* () {
            const existing = yield* storedView({ channelId, ts });
            yield* sql`DELETE FROM slack_messages WHERE channel_id = ${channelId} AND ts = ${ts}`;
            return existing;
          }),
        );
        if (Option.isNone(removed)) return;
        yield* publish(
          messageChanges([
            {
              channelId,
              ts,
              threadTs: removed.value.threadTs,
              replyCount: removed.value.replyCount,
            },
          ]),
        );
      },
      Effect.mapError(sqlOrDecodeError("removeSlackMessage")),
    ),

    messages: Effect.fn("SlackStore.messages")(
      function* (input) {
        if (input.limit <= 0) return [];
        const newest = yield* page(input, input.beforeTs, input.limit);
        return newest.toReversed();
      },
      Effect.mapError(sqlOrDecodeError("readSlackMessages")),
    ),

    latestMessages: Effect.fn("SlackStore.latestMessages")(
      function* (refs) {
        const latest = new Map<string, SlackStoredMessage>();
        yield* Effect.forEach(
          refs,
          (ref) =>
            page(ref, undefined, 1).pipe(
              Effect.map((rows) => {
                if (rows[0] !== undefined) latest.set(refKey(ref), rows[0]);
              }),
            ),
          { discard: true },
        );
        return latest;
      },
      Effect.mapError(sqlOrDecodeError("readLatestSlackMessages")),
    ),

    historySync: Effect.fn("SlackStore.historySync")(
      function* (ref) {
        const row = yield* historySyncRow({
          channelId: ref.channelId,
          threadTs: ref.threadTs ?? "",
        });
        return Option.map(row, (value) => ({ ...value, complete: value.complete !== 0 }));
      },
      Effect.mapError(sqlOrDecodeError("readSlackHistorySync")),
    ),

    setHistorySync: Effect.fn("SlackStore.setHistorySync")(
      function* (ref, sync) {
        yield* sql`
          INSERT INTO slack_history_sync (
            channel_id, thread_ts, synced_at, oldest_ts, complete, newest_synced_ts
          )
          VALUES (
            ${ref.channelId}, ${ref.threadTs ?? ""}, ${sync.syncedAt}, ${sync.oldestTs},
            ${sync.complete ? 1 : 0}, ${sync.newestSyncedTs}
          )
          ON CONFLICT (channel_id, thread_ts) DO UPDATE SET
            synced_at = excluded.synced_at, oldest_ts = excluded.oldest_ts,
            complete = excluded.complete, newest_synced_ts = excluded.newest_synced_ts
        `;
      },
      Effect.mapError(sqlOrDecodeError("setSlackHistorySync")),
    ),

    clearHistorySync: Effect.fn("SlackStore.clearHistorySync")(
      function* (ref) {
        yield* sql`
          DELETE FROM slack_history_sync
          WHERE channel_id = ${ref.channelId} AND thread_ts = ${ref.threadTs ?? ""}
        `;
      },
      Effect.mapError(sqlOrDecodeError("clearSlackHistorySync")),
    ),

    claimOwner: Effect.fn("SlackStore.claimOwner")(
      function* (owner) {
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const stored = Option.map(yield* ownerRow(undefined), (row) => {
              const [teamId = "", userId = ""] = row.value.split(":");
              return { teamId, userId };
            });
            const sameAccount =
              Option.isSome(stored) &&
              stored.value.userId === owner.userId &&
              (owner.teamId === undefined ||
                stored.value.teamId === "" ||
                stored.value.teamId === owner.teamId);
            if (!sameAccount) {
              // The directory loads before the stream connects; with no owner recorded yet its
              // people are the only rows this process wrote, and the next load is an hour away.
              const keepDirectory = Option.isNone(stored);
              yield* Effect.forEach(
                SLACK_TABLES.filter((table) => !(keepDirectory && table === "slack_people")),
                (table) =>
                  table === "slack_meta" && keepDirectory
                    ? sql`DELETE FROM slack_meta WHERE key <> ${DIRECTORY_LOADED_AT}`
                    : sql`DELETE FROM ${sql(table)}`,
                { discard: true },
              );
            }
            // Keeps a known team when a later connection reports only the user.
            const teamId = owner.teamId ?? (sameAccount ? stored.value.teamId : "");
            yield* sql`
              INSERT INTO slack_meta (key, value)
              VALUES (${OWNER}, ${`${teamId}:${owner.userId}`})
              ON CONFLICT (key) DO UPDATE SET value = excluded.value
            `;
            return !sameAccount;
          }),
        );
      },
      Effect.mapError(sqlOrDecodeError("claimSlackOwner")),
    ),

    threadLastReads: Effect.fn("SlackStore.threadLastReads")(
      function* (refs) {
        const keyed = new Map(
          refs.map((ref) => [`${THREAD_LAST_READ_PREFIX}${refKey(ref)}`, refKey(ref)]),
        );
        if (keyed.size === 0) return new Map<string, string>();
        const rows = yield* threadLastReadRows([...keyed.keys()]);
        return new Map(
          rows.flatMap((row) => {
            const key = keyed.get(row.key);
            return key === undefined ? [] : [[key, row.value] as const];
          }),
        );
      },
      Effect.mapError(sqlOrDecodeError("readSlackThreadLastReads")),
    ),

    setThreadLastRead: Effect.fn("SlackStore.setThreadLastRead")(
      function* (ref, ts) {
        yield* sql`
          INSERT INTO slack_meta (key, value)
          VALUES (${`${THREAD_LAST_READ_PREFIX}${refKey(ref)}`}, ${ts})
          ON CONFLICT (key) DO UPDATE SET value = excluded.value
        `;
      },
      Effect.mapError(sqlOrDecodeError("setSlackThreadLastRead")),
    ),

    listEntries: Effect.fn("SlackStore.listEntries")(
      function* (tab) {
        const [rows, fetchedAt] = yield* Effect.all([listRows(tab), listFetchedAt(tab)]);
        return {
          entries: rows.map((row) => ({
            ...row,
            threadTs: row.threadTs === "" ? null : row.threadTs,
          })),
          fetchedAt: Option.map(fetchedAt, (value) => value.fetchedAt),
        };
      },
      Effect.mapError(sqlOrDecodeError("readSlackListEntries")),
    ),

    replaceListEntries: Effect.fn("SlackStore.replaceListEntries")(
      function* (tab, entries, fetchedAt) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM slack_list_entries WHERE tab = ${tab}`;
            yield* Effect.forEach(
              entries.filter((entry) => entry.tab === tab),
              writeListEntry,
              { discard: true },
            );
            yield* sql`
              INSERT INTO slack_list_fetches (tab, fetched_at) VALUES (${tab}, ${fetchedAt})
              ON CONFLICT (tab) DO UPDATE SET fetched_at = excluded.fetched_at
            `;
          }),
        );
        yield* publish([{ _tag: "Lists", tabs: [tab] }]);
      },
      Effect.mapError(sqlOrDecodeError("replaceSlackListEntries")),
    ),

    upsertListEntries: Effect.fn("SlackStore.upsertListEntries")(
      function* (entries) {
        if (entries.length === 0) return;
        yield* sql.withTransaction(Effect.forEach(entries, writeListEntry, { discard: true }));
        yield* publish([{ _tag: "Lists", tabs: [...new Set(entries.map((entry) => entry.tab))] }]);
      },
      Effect.mapError(sqlOrDecodeError("upsertSlackListEntries")),
    ),

    pruneMessagesOlderThan: Effect.fn("SlackStore.pruneMessagesOlderThan")(
      function* (cutoffTs) {
        const cutoffKey = tsKey(cutoffTs);
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const deleted = yield* sql<{
              channelId: string;
              ts: string;
              threadTs: string | null;
            }>`
              DELETE FROM slack_messages
              WHERE ts_key < ${cutoffKey}
                AND NOT EXISTS (
                  SELECT 1 FROM slack_list_entries entry
                  WHERE entry.channel_id = slack_messages.channel_id
                    AND (entry.sort_key = slack_messages.ts_key
                      OR entry.thread_ts = slack_messages.ts)
                )
              RETURNING channel_id AS "channelId", ts AS "ts", thread_ts AS "threadTs"
            `;
            const affected = new Map<string, ConversationRef>();
            for (const message of deleted) {
              const isReply = message.threadTs !== null && message.threadTs !== message.ts;
              const refs: ReadonlyArray<ConversationRef> = isReply
                ? [{ channelId: message.channelId, threadTs: message.threadTs }]
                : [
                    { channelId: message.channelId, threadTs: null },
                    { channelId: message.channelId, threadTs: message.ts },
                  ];
              for (const ref of refs) affected.set(refKey(ref), ref);
            }
            yield* Effect.forEach(
              affected.values(),
              (ref) =>
                historySyncRow({ channelId: ref.channelId, threadTs: ref.threadTs ?? "" }).pipe(
                  Effect.flatMap((row) =>
                    Option.isSome(row) &&
                    row.value.oldestTs !== null &&
                    tsKey(row.value.oldestTs) < cutoffKey
                      ? sql`
                          UPDATE slack_history_sync SET oldest_ts = ${cutoffTs}
                          WHERE channel_id = ${ref.channelId} AND thread_ts = ${ref.threadTs ?? ""}
                        `
                      : Effect.void,
                  ),
                ),
              { discard: true },
            );
            return deleted.length;
          }),
        );
      },
      Effect.mapError(sqlOrDecodeError("pruneSlackMessages")),
    ),

    changes: Stream.fromPubSub(pubsub),
  });
});

export const layer = Layer.effect(SlackStore, make);

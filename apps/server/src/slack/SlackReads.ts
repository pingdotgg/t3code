import {
  compareSlackTs,
  maxSlackTs,
  isSlackUnread,
  SLACK_LIST_STALE_MS,
  SlackChannelId,
  type SlackConversation,
  type SlackConversationList,
  slackConversationKey,
  SlackError,
  type SlackListInput,
  type SlackListTab,
  type SlackPerson,
  type SlackReadInput,
  type SlackReadThreadInput,
  type SlackRow,
  type SlackSearchInput,
  type SlackSearchResult,
  type SlackTeamId,
  SlackTs,
  SlackUserId,
  slackWebUrl,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  mentionNames,
  SLACKBOT_ID,
  SlackDirectory,
  type SlackConversationInfo,
} from "./SlackDirectory.ts";
import { SlackGateway, type SlackToolArgs, type SlackToolResponse } from "./SlackGateway.ts";
import { SlackLocalState } from "./SlackLocalState.ts";
import { SlackSearchBudget } from "./SlackSearchBudget.ts";
import {
  conversationKindFromId,
  historyMessageText,
  messageFromHistory,
  rowFromHistoryMessage,
  rowFromSearchMessage,
  searchMessageText,
  threadTsFromPermalink,
  tsBefore,
} from "./slackRows.ts";

type SearchMessage = NonNullable<
  NonNullable<SlackToolResponse<"slack_search">["results"]>["messages"]
>[number];
type HistoryMessage = NonNullable<
  SlackToolResponse<"slack_get_thread_replies">["messages"]
>[number];
type ChannelType = NonNullable<SlackToolArgs["slack_search"]["channel_types"]>[number];

const SEARCH_LIMIT = 20;
const LIST_CONVERSATION_LIMIT = 20;
const LIST_THREAD_LIMIT = 15;
const INFO_CONCURRENCY = 4;
const DEFAULT_READ_LIMIT = 50;
const DM_TYPES: ReadonlyArray<ChannelType> = ["im", "mpim"];
const ALL_TYPES: ReadonlyArray<ChannelType> = ["public_channel", "private_channel", "mpim", "im"];
const CHANNEL_TYPES: ReadonlyArray<ChannelType> = ["public_channel", "private_channel"];
const TABS: ReadonlyArray<SlackListTab> = ["dms", "threads", "channels"];

const decodeChannelId = Schema.decodeUnknownOption(SlackChannelId);
const decodeTs = Schema.decodeUnknownOption(SlackTs);
const decodeUserId = Schema.decodeUnknownOption(SlackUserId);
const optionalTs = (value: unknown) => Option.getOrUndefined(decodeTs(value));

interface Identity {
  readonly userId: SlackUserId;
  readonly teamId: SlackTeamId | undefined;
}

interface ListEntry {
  readonly hit: SearchMessage;
  readonly channelId: SlackChannelId;
  readonly ts: SlackTs;
  readonly threadTs?: SlackTs;
  readonly parent?: HistoryMessage;
  readonly lastReply?: HistoryMessage;
  readonly degraded?: boolean;
}

interface TabCache {
  readonly entries: ReadonlyArray<ListEntry>;
  readonly degraded: boolean;
  /** Epoch milliseconds. */
  readonly fetchedAt: number;
  readonly invalidated: boolean;
}

interface PreparedRow {
  readonly conversationKey: string;
  readonly degraded: boolean;
  /** False when the conversation lookup failed; such a row is rebuilt on the next list call. */
  readonly complete: boolean;
  readonly render: (seenTs: SlackTs | undefined) => SlackRow;
}

interface PreparedList {
  readonly cache: TabCache;
  readonly team: SlackTeamId | undefined;
  readonly rows: ReadonlyArray<PreparedRow>;
}

interface TabState {
  readonly cache: TabCache | undefined;
  readonly prepared?: PreparedList;
  /** Bumped by every invalidation, so a fetch that started earlier stores an invalidated cache. */
  readonly generation: number;
}

interface ReadState {
  readonly current: Identity | undefined;
  /** Retains the last known team across disconnects and incomplete identity updates. */
  readonly confirmed: Identity | undefined;
  /** Bumped on account changes to reject lists that were already in flight. */
  readonly epoch: number;
  readonly tabs: Readonly<Record<SlackListTab, TabState>>;
}

const sameAccount = (a: Identity, b: Identity) =>
  a.userId === b.userId &&
  (a.teamId === undefined || b.teamId === undefined || a.teamId === b.teamId);

export class SlackReads extends Context.Service<
  SlackReads,
  {
    readonly listConversations: (
      input: SlackListInput,
    ) => Effect.Effect<SlackConversationList, SlackError>;
    readonly search: (
      input: SlackSearchInput,
      options?: { readonly fullText?: boolean },
    ) => Effect.Effect<SlackSearchResult, SlackError>;
    readonly readConversation: (
      input: SlackReadInput,
    ) => Effect.Effect<SlackConversation, SlackError>;
    readonly readThread: (
      input: SlackReadThreadInput,
    ) => Effect.Effect<SlackConversation, SlackError>;
    readonly invalidate: (tabs: ReadonlyArray<SlackListTab>) => Effect.Effect<void>;
    readonly setIdentity: (identity: Identity | undefined) => Effect.Effect<void>;
  }
>()("t3/slack/SlackReads") {}

function searchHits(response: SlackToolResponse<"slack_search">): ReadonlyArray<ListEntry> {
  const entries: ListEntry[] = [];
  for (const hit of response.results?.messages ?? []) {
    const channelId = Option.getOrUndefined(decodeChannelId(hit.channel_id));
    const ts = optionalTs(hit.message_ts);
    if (channelId !== undefined && ts !== undefined) entries.push({ hit, channelId, ts });
  }
  return entries;
}

function newestPerKey(
  entries: ReadonlyArray<ListEntry>,
  keyOf: (entry: ListEntry) => string,
  limit: number,
): ReadonlyArray<ListEntry> {
  const newest = new Map<string, ListEntry>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const known = newest.get(key);
    if (known === undefined || compareSlackTs(entry.ts, known.ts) > 0) newest.set(key, entry);
  }
  return [...newest.values()].sort((a, b) => compareSlackTs(b.ts, a.ts)).slice(0, limit);
}

function searchAuthor(hit: SearchMessage): SlackPerson | null {
  const id = Option.getOrUndefined(decodeUserId(hit.author_user_id));
  if (id === undefined && hit.author_name === undefined) return null;
  return {
    ...(id === undefined ? {} : { id }),
    name: hit.author_name ?? null,
    isBot: hit.is_author_bot ?? false,
  };
}

/**
 * One search that spends a budget slot per attempt, reports an upstream rate limit to the budget,
 * and retries once without group DMs when Slack lacks that scope (`degraded` then).
 */
export const searchWithBudget = Effect.fn("SlackReads.runSearch")(function* (
  services: {
    readonly gateway: SlackGateway["Service"];
    readonly budget: SlackSearchBudget["Service"];
  },
  args: Omit<SlackToolArgs["slack_search"], "sort">,
) {
  const { gateway, budget } = services;
  const searchOnce = (request: SlackToolArgs["slack_search"]) =>
    budget.acquire.pipe(
      Effect.andThen(() =>
        gateway
          .call("slack_search", request)
          .pipe(
            Effect.tapError((error) =>
              error.reason === "rate-limited" && error.retryAfterSeconds !== undefined
                ? budget.reportRateLimited(error.retryAfterSeconds)
                : Effect.void,
            ),
          ),
      ),
    );
  const request = { ...args, sort: "timestamp" as const };
  const types = request.channel_types;
  return yield* searchOnce(request).pipe(
    Effect.map((response) => ({ response, degraded: false })),
    Effect.catchIf(
      (error) => error.reason === "missing-scope" && types?.includes("mpim") === true,
      () =>
        searchOnce({
          ...request,
          channel_types: (types ?? []).filter((type) => type !== "mpim"),
        }).pipe(Effect.map((response) => ({ response, degraded: true }))),
    ),
  );
});

export const make = Effect.gen(function* () {
  const gateway = yield* SlackGateway;
  const directory = yield* SlackDirectory;
  const budget = yield* SlackSearchBudget;
  const localState = yield* SlackLocalState;

  const state = yield* Ref.make<ReadState>({
    current: undefined,
    confirmed: undefined,
    epoch: 0,
    tabs: {
      dms: { cache: undefined, generation: 0 },
      threads: { cache: undefined, generation: 0 },
      channels: { cache: undefined, generation: 0 },
    },
  });
  const locks = {
    dms: yield* Semaphore.make(1),
    threads: yield* Semaphore.make(1),
    channels: yield* Semaphore.make(1),
  };

  const teamId = Ref.get(state).pipe(Effect.map(({ current }) => current?.teamId));

  const runSearch = (args: Omit<SlackToolArgs["slack_search"], "sort">) =>
    searchWithBudget({ gateway, budget }, args);

  const conversationInfo = (channelId: SlackChannelId) =>
    directory.conversation(channelId).pipe(
      Effect.map((info): SlackConversationInfo | undefined => info),
      Effect.orElseSucceed(() => undefined),
    );

  const historyAuthor = (message: HistoryMessage): Effect.Effect<SlackPerson | null> => {
    const id = Option.getOrUndefined(decodeUserId(message.user));
    const name = message.author_name?.trim();
    const isBot = message.bot_id !== undefined || id === SLACKBOT_ID;
    if (name) {
      return Effect.succeed({ ...(id === undefined ? {} : { id }), name, isBot });
    }
    if (id !== undefined) return directory.person(id);
    return Effect.succeed(isBot ? { name: null, isBot } : null);
  };

  const readThreadSummary = Effect.fn("SlackReads.readThreadSummary")(
    function* (entry: ListEntry & { readonly threadTs: SlackTs }) {
      const first = yield* gateway.call("slack_get_thread_replies", {
        channel_id: entry.channelId,
        thread_ts: entry.threadTs,
        limit: 1,
        resolve_names: true,
      });
      const parent =
        first.messages?.find((message) => message.ts === entry.threadTs) ?? first.messages?.[0];
      const latestReply = optionalTs(parent?.latest_reply);
      if (latestReply === undefined || compareSlackTs(latestReply, entry.ts) <= 0) {
        return { ...entry, ...(parent === undefined ? {} : { parent }) };
      }
      const last = yield* gateway.call("slack_get_thread_replies", {
        channel_id: entry.channelId,
        thread_ts: entry.threadTs,
        oldest: tsBefore(latestReply),
        limit: 1,
        resolve_names: true,
      });
      const lastReply = last.messages?.find((message) => message.ts === latestReply);
      return {
        ...entry,
        ...(parent === undefined ? {} : { parent }),
        ...(lastReply === undefined ? {} : { lastReply }),
      };
    },
    (effect, entry) =>
      effect.pipe(
        Effect.catchIf(
          (error) => error.reason === "not-found" || error.reason === "missing-scope",
          (error): Effect.Effect<ListEntry> =>
            Effect.succeed({ ...entry, degraded: error.reason === "missing-scope" }),
        ),
      ),
  );

  // Legacy private channels share the G prefix with group DMs; only the channel info tells them apart.
  const isChannelHit = (entry: ListEntry) => {
    if (entry.channelId.startsWith("C")) return Effect.succeed(true);
    if (!entry.channelId.startsWith("G")) return Effect.succeed(false);
    return conversationInfo(entry.channelId).pipe(
      Effect.map((info) => info?.summary.kind === "private-channel"),
    );
  };

  const fetchers: Record<
    SlackListTab,
    Effect.Effect<
      { readonly entries: ReadonlyArray<ListEntry>; readonly degraded: boolean },
      SlackError
    >
  > = {
    dms: runSearch({ query: "*", channel_types: DM_TYPES, limit: SEARCH_LIMIT }).pipe(
      Effect.map(({ response, degraded }) => ({
        entries: newestPerKey(
          searchHits(response),
          (entry) => entry.channelId,
          LIST_CONVERSATION_LIMIT,
        ),
        degraded,
      })),
    ),
    threads: Effect.gen(function* () {
      const { response, degraded } = yield* runSearch({
        query: "is:thread from:me",
        channel_types: ALL_TYPES,
        limit: SEARCH_LIMIT,
      });
      const threads = newestPerKey(
        searchHits(response).map((entry) => ({
          ...entry,
          threadTs: threadTsFromPermalink(entry.hit.permalink) ?? entry.ts,
        })),
        (entry) => `${entry.channelId}/${entry.threadTs}`,
        LIST_THREAD_LIMIT,
      );
      const entries = yield* Effect.forEach(
        threads,
        (entry) => readThreadSummary({ ...entry, threadTs: entry.threadTs ?? entry.ts }),
        { concurrency: INFO_CONCURRENCY },
      );
      return { entries, degraded };
    }),
    channels: Effect.gen(function* () {
      const { response, degraded } = yield* runSearch({
        query: "from:me",
        channel_types: CHANNEL_TYPES,
        limit: SEARCH_LIMIT,
      });
      const entries = yield* Effect.filter(searchHits(response), isChannelHit, {
        concurrency: INFO_CONCURRENCY,
      });
      return {
        entries: newestPerKey(entries, (entry) => entry.channelId, LIST_CONVERSATION_LIMIT),
        degraded,
      };
    }),
  };

  const identityChanged = Effect.fail(
    new SlackError({ reason: "unavailable", message: "Slack account changed during list request" }),
  );

  const loadCache = Effect.fn("SlackReads.loadCache")(function* (tab: SlackListTab) {
    const now = yield* Clock.currentTimeMillis;
    const { current, tabs, epoch } = yield* Ref.get(state);
    const { cache, generation } = tabs[tab];
    const team = current?.teamId;
    if (cache !== undefined && !cache.invalidated && now - cache.fetchedAt < SLACK_LIST_STALE_MS) {
      return { cache, stale: false, epoch, team };
    }
    const fetched = yield* Effect.result(fetchers[tab]);
    if (fetched._tag === "Failure") {
      if (fetched.failure.reason === "rate-limited" && cache !== undefined) {
        if ((yield* Ref.get(state)).epoch !== epoch) return yield* identityChanged;
        return { cache, stale: true, epoch, team };
      }
      return yield* fetched.failure;
    }
    const stored = yield* Ref.modify(state, (current) => {
      if (current.epoch !== epoch) return [undefined, current];
      const tabState = current.tabs[tab];
      const next: TabCache = {
        ...fetched.success,
        fetchedAt: now,
        invalidated: tabState.generation !== generation,
      };
      return [
        next,
        {
          ...current,
          tabs: { ...current.tabs, [tab]: { generation: tabState.generation, cache: next } },
        },
      ];
    });
    if (stored === undefined) return yield* identityChanged;
    return { cache: stored, stale: false, epoch, team };
  });

  // The listConversations span covers preparation for all rows.
  const prepareListRow = Effect.fnUntraced(function* (
    tab: SlackListTab,
    entry: ListEntry,
    team: SlackTeamId | undefined,
  ): Effect.fn.Return<PreparedRow> {
    const info = yield* conversationInfo(entry.channelId);
    const infoDegraded = info === undefined || info.degraded;
    if (tab !== "threads") {
      const ref = { channelId: entry.channelId };
      const context = {
        message: entry.hit,
        teamId: team,
        info,
        author: searchAuthor(entry.hit),
        withUnreadCount: tab === "dms",
        userNames: yield* mentionNames(directory, searchMessageText(entry.hit)),
      };
      return {
        conversationKey: slackConversationKey(ref),
        degraded: infoDegraded,
        complete: info !== undefined,
        render: (seenTs) => ({ ...rowFromSearchMessage({ ...context, seenTs }), ref }),
      };
    }

    const threadTs = entry.threadTs ?? entry.ts;
    const { parent, lastReply } = entry;
    const threadInfo: SlackConversationInfo = {
      summary: info?.summary ?? {
        id: entry.channelId,
        kind: conversationKindFromId(entry.channelId),
        name: entry.hit.channel_name ?? null,
      },
      readable: info?.readable ?? true,
      degraded: infoDegraded,
      // A thread the user replied in is read at least up to their own reply.
      slackLastReadTs: maxSlackTs(optionalTs(parent?.last_read), entry.ts),
      latestTs: optionalTs(parent?.latest_reply),
      unreadCountDisplay: undefined,
    };
    const context = {
      teamId: team,
      info: threadInfo,
      author: lastReply === undefined ? searchAuthor(entry.hit) : yield* historyAuthor(lastReply),
      userNames: yield* mentionNames(
        directory,
        lastReply === undefined ? searchMessageText(entry.hit) : historyMessageText(lastReply),
      ),
    };
    const replyCount = parent?.reply_count;
    return {
      conversationKey: slackConversationKey({ channelId: entry.channelId, threadTs }),
      degraded: infoDegraded || entry.degraded === true,
      complete: info !== undefined,
      render: (seenTs) => {
        const row =
          lastReply === undefined
            ? rowFromSearchMessage({ ...context, seenTs, message: entry.hit, threadTs })
            : rowFromHistoryMessage({
                ...context,
                seenTs,
                channelId: entry.channelId,
                message: { ...lastReply, thread_ts: threadTs },
                ...(entry.hit.permalink === undefined ? {} : { permalink: entry.hit.permalink }),
              });
        return replyCount === undefined ? row : { ...row, replyCount };
      },
    };
  });

  const listConversations = Effect.fn("SlackReads.listConversations")(function* ({
    tab,
  }: SlackListInput) {
    const { cache, stale, epoch, prepared } = yield* locks[tab].withPermits(1)(
      Effect.gen(function* () {
        const loaded = yield* loadCache(tab);
        const { cache, team } = loaded;
        const memo = (yield* Ref.get(state)).tabs[tab].prepared;
        const memoRows = memo?.cache === cache && memo.team === team ? memo.rows : undefined;
        if (memoRows?.every(({ complete }) => complete)) {
          return { ...loaded, prepared: memoRows };
        }
        const prepared = yield* Effect.forEach(
          cache.entries,
          (entry, index) => {
            const kept = memoRows?.[index];
            return kept?.complete ? Effect.succeed(kept) : prepareListRow(tab, entry, team);
          },
          { concurrency: INFO_CONCURRENCY },
        );
        yield* Ref.update(state, (current) => {
          const tabState = current.tabs[tab];
          if (tabState.cache !== cache || current.current?.teamId !== team) return current;
          return {
            ...current,
            tabs: {
              ...current.tabs,
              [tab]: { ...tabState, prepared: { cache, team, rows: prepared } },
            },
          };
        });
        return { ...loaded, prepared };
      }),
    );
    const rows = yield* Effect.forEach(
      prepared,
      ({ conversationKey, render }) => localState.seenTs(conversationKey).pipe(Effect.map(render)),
      { concurrency: INFO_CONCURRENCY },
    );
    const current = yield* Ref.get(state);
    if (current.epoch !== epoch) return yield* identityChanged;
    return {
      tab,
      rows: rows.sort((a, b) => compareSlackTs(b.ts, a.ts)),
      fetchedAt: DateTime.formatIso(DateTime.makeUnsafe(cache.fetchedAt)),
      stale,
      degraded: cache.degraded || prepared.some(({ degraded }) => degraded),
    };
  });

  const search = Effect.fn("SlackReads.search")(function* (
    input: SlackSearchInput,
    options?: { readonly fullText?: boolean },
  ) {
    const { response } = yield* runSearch({
      query: input.query,
      channel_types: ALL_TYPES,
      limit: input.limit ?? SEARCH_LIMIT,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    const team = yield* teamId;
    const hits = yield* Effect.forEach(
      searchHits(response),
      (entry) =>
        Effect.gen(function* () {
          const threadTs = threadTsFromPermalink(entry.hit.permalink);
          const row = rowFromSearchMessage({
            message: entry.hit,
            teamId: team,
            info: yield* conversationInfo(entry.channelId),
            author: searchAuthor(entry.hit),
            seenTs: yield* localState.seenTs(
              slackConversationKey({
                channelId: entry.channelId,
                ...(threadTs === undefined ? {} : { threadTs }),
              }),
            ),
            userNames: yield* mentionNames(directory, searchMessageText(entry.hit)),
          });
          return options?.fullText ? { row, text: entry.hit.content ?? "" } : { row };
        }),
      { concurrency: INFO_CONCURRENCY },
    );
    const nextCursor = response.response_metadata?.next_cursor;
    return { query: input.query, hits, ...(nextCursor ? { nextCursor } : {}) };
  });

  const readConversation = Effect.fn("SlackReads.readConversation")(function* (
    input: SlackReadInput,
  ) {
    const { channelId, threadTs, after } = input;
    const info = yield* directory.conversation(channelId);
    if (!info.readable) {
      return yield* new SlackError({
        reason: "not-found",
        message: "Slack cannot show this conversation.",
      });
    }
    const args = {
      channel_id: channelId,
      limit: input.limit ?? DEFAULT_READ_LIMIT,
      resolve_names: true,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      ...(after === undefined ? {} : { oldest: after }),
    };
    const response =
      threadTs === undefined
        ? yield* gateway.call("slack_get_channel_history", args)
        : yield* gateway.call("slack_get_thread_replies", { ...args, thread_ts: threadTs });

    const ordered = (response.messages ?? [])
      .flatMap((message) => {
        const ts = optionalTs(message.ts);
        return ts === undefined || (after !== undefined && compareSlackTs(ts, after) <= 0)
          ? []
          : [{ ts, message }];
      })
      .sort((a, b) => compareSlackTs(a.ts, b.ts));
    const messages = yield* Effect.forEach(
      ordered,
      ({ message }) =>
        historyAuthor(message).pipe(
          Effect.map((author) => messageFromHistory({ message, author })),
        ),
      { concurrency: INFO_CONCURRENCY },
    );

    const ref = { channelId, ...(threadTs === undefined ? {} : { threadTs }) };
    const parent = response.messages?.find((message) => message.ts === threadTs);
    const slackLastReadTs =
      threadTs === undefined ? info.slackLastReadTs : optionalTs(parent?.last_read);
    const latestKnownTs = maxSlackTs(
      ordered.at(-1)?.ts,
      threadTs === undefined ? info.latestTs : optionalTs(parent?.latest_reply),
      after,
    );
    const seenTs = yield* localState.seenTs(slackConversationKey(ref));
    const team = (yield* teamId) ?? info.summary.teamId;
    const nextCursor = response.has_more ? response.response_metadata?.next_cursor : undefined;
    return {
      ref,
      conversation: {
        ...info.summary,
        ...(team === undefined ? {} : { teamId: team }),
        ...(info.topic === undefined ? {} : { topic: info.topic }),
      },
      messages,
      ...(nextCursor ? { nextCursor } : {}),
      unread: isSlackUnread({ latestTs: latestKnownTs, slackLastReadTs, seenTs }),
      ...(slackLastReadTs === undefined ? {} : { slackLastReadTs }),
      ...(seenTs === undefined ? {} : { seenTs }),
      permalink: team === undefined ? "" : slackWebUrl({ ...ref, teamId: team }),
    };
  });

  const readThread = Effect.fn("SlackReads.readThread")(function* (input: SlackReadThreadInput) {
    return yield* readConversation(input);
  });

  const invalidate = Effect.fn("SlackReads.invalidate")(function* (
    invalidated: ReadonlyArray<SlackListTab>,
  ) {
    yield* Ref.update(state, (current) => {
      const tabs = { ...current.tabs };
      for (const tab of TABS) {
        if (!invalidated.includes(tab)) continue;
        const { cache, generation } = tabs[tab];
        tabs[tab] = {
          cache: cache === undefined ? undefined : { ...cache, invalidated: true },
          generation: generation + 1,
        };
      }
      return { ...current, tabs };
    });
  });

  const setIdentity = Effect.fn("SlackReads.setIdentity")(function* (next: Identity | undefined) {
    yield* Ref.update(state, ({ confirmed, tabs, epoch }) => {
      const changed =
        next !== undefined && confirmed !== undefined && !sameAccount(confirmed, next);
      const known =
        next !== undefined && (changed || next.teamId !== undefined) ? next : (confirmed ?? next);
      if (!changed) return { current: next, confirmed: known, tabs, epoch };
      const reset = { ...tabs };
      for (const tab of TABS) {
        reset[tab] = { cache: undefined, generation: tabs[tab].generation + 1 };
      }
      return { current: next, confirmed: known, tabs: reset, epoch: epoch + 1 };
    });
  });

  return SlackReads.of({
    listConversations,
    search,
    readConversation,
    readThread,
    invalidate,
    setIdentity,
  });
});

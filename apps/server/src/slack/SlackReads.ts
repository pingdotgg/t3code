import {
  compareSlackTs,
  isSlackUnread,
  maxSlackTs,
  SLACK_LIST_STALE_MS,
  SLACK_LOCAL_HISTORY_DAYS,
  SlackChannelId,
  type SlackConversation,
  type SlackConversationList,
  slackConversationKey,
  SlackError,
  type SlackListInput,
  type SlackListTab,
  type SlackMessage,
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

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
  SlackStore,
  type SlackHistorySync,
  type SlackStoredListEntry,
  type SlackStoredMessage,
  type SlackStoreError,
} from "./SlackStore.ts";
import {
  conversationInfoFromStored,
  conversationKindFromId,
  historyMessageText,
  messageFromHistory,
  messageFromStored,
  rowFromHistoryMessage,
  rowFromSearchMessage,
  rowFromStoredMessage,
  searchMessageText,
  storedConversationFromInfo,
  storedMentionNames,
  storedMessageAuthor,
  storedMessageFromHistory,
  storedMessageFromSearch,
  storedMessagePeopleIds,
  threadTsFromPermalink,
  tsAfter,
  tsBefore,
} from "./slackRows.ts";

type SearchMessage = NonNullable<
  NonNullable<SlackToolResponse<"slack_search">["results"]>["messages"]
>[number];
type HistoryResponse = SlackToolResponse<"slack_get_channel_history">;
type HistoryMessage = NonNullable<HistoryResponse["messages"]>[number];
type ChannelType = NonNullable<SlackToolArgs["slack_search"]["channel_types"]>[number];

const SEARCH_LIMIT = 20;
const LIST_CONVERSATION_LIMIT = 20;
const LIST_THREAD_LIMIT = 15;
const INFO_CONCURRENCY = 4;
const DEFAULT_READ_LIMIT = 50;
/** The largest page `SlackReadInput` allows, reused for background history pages. */
const HISTORY_PAGE_LIMIT = 100;
/** Caps a busy channel's backfill at a few thousand messages. */
const MAX_BACKFILL_PAGES = 20;
const MAX_NEWER_PAGES = 5;
/** Enough of a thread to find the user's own newest reply, which marks it read up to there. */
const THREAD_READ_SCAN = 50;
const CONVERSATION_FRESH_MS = 10 * 60_000;
const READER_FRESH_MS = 30_000;
const DAY_MS = 24 * 60 * 60_000;
const LOCAL_CURSOR_PREFIX = "local:";
/** A history sync whose window reaches back to this has stored the whole conversation. */
const HISTORY_START = "0.000000";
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

interface SearchHit {
  readonly hit: SearchMessage;
  readonly channelId: SlackChannelId;
  readonly ts: SlackTs;
  readonly threadTs: SlackTs | undefined;
}

interface ThroughEntry extends SearchHit {
  readonly parent?: HistoryMessage;
  readonly lastReply?: HistoryMessage;
  readonly degraded?: boolean;
}

interface TabRuntime {
  /** A refresh for the current account has committed in this process. */
  readonly refreshed: boolean;
  readonly failed: boolean;
  readonly degraded: boolean;
  /** The stored entries belong to an earlier account, so the next list waits for Slack. */
  readonly mustAwait: boolean;
  readonly inFlight: Deferred.Deferred<void, SlackError> | undefined;
}

interface ReadState {
  readonly current: Identity | undefined;
  /** Retains the last known team across disconnects and incomplete identity updates. */
  readonly confirmed: Identity | undefined;
  /** Bumped on account changes so a refresh that started earlier never commits. */
  readonly epoch: number;
  readonly tabs: Readonly<Record<SlackListTab, TabRuntime>>;
}

interface ConversationRef {
  readonly channelId: SlackChannelId;
  readonly threadTs: SlackTs | undefined;
}

interface ReaderPage {
  readonly messages: ReadonlyArray<SlackStoredMessage>;
  readonly nextCursor: string | undefined;
}

const idleTab: TabRuntime = {
  refreshed: false,
  failed: false,
  degraded: false,
  mustAwait: false,
  inFlight: undefined,
};

const sameAccount = (a: Identity, b: Identity) =>
  a.userId === b.userId &&
  (a.teamId === undefined || b.teamId === undefined || a.teamId === b.teamId);

const withTab = (state: ReadState, tab: SlackListTab, runtime: TabRuntime): ReadState => ({
  ...state,
  tabs: { ...state.tabs, [tab]: runtime },
});

const isTopLevel = (entry: SearchHit) =>
  entry.threadTs === undefined || entry.threadTs === entry.ts;

const storeKey = (ref: { readonly channelId: string; readonly threadTs: string | null }) =>
  `${ref.channelId}:${ref.threadTs ?? ""}`;

const localCursor = (ts: string) => `${LOCAL_CURSOR_PREFIX}${ts}`;

function historyCutoffTs(now: number): string {
  return `${Math.max(0, Math.floor((now - SLACK_LOCAL_HISTORY_DAYS * DAY_MS) / 1_000))}.000000`;
}

function isWithin(cutoff: string) {
  return (message: SlackStoredMessage) =>
    compareSlackTs(SlackTs.make(message.ts), SlackTs.make(cutoff)) >= 0;
}

const reachedStart = (sync: SlackHistorySync) => sync.complete && sync.oldestTs === HISTORY_START;

function newestOwnTs(
  messages: ReadonlyArray<SlackStoredMessage>,
  me: SlackUserId | undefined,
): SlackTs | undefined {
  if (me === undefined) return undefined;
  return maxSlackTs(
    ...messages.filter((message) => message.userId === me).map((message) => optionalTs(message.ts)),
  );
}

export class SlackReads extends Context.Service<
  SlackReads,
  {
    /**
     * Rows come from the local copy; a refresh from Slack runs behind them, and is awaited only
     * when the tab has never been fetched on this database or the account changed.
     */
    readonly listConversations: (
      input: SlackListInput,
    ) => Effect.Effect<SlackConversationList, SlackError>;
    readonly search: (
      input: SlackSearchInput,
      options?: { readonly fullText?: boolean },
    ) => Effect.Effect<SlackSearchResult, SlackError>;
    /** Cursors this returns page the local copy and read through to Slack past its oldest message. */
    readonly readConversation: (
      input: SlackReadInput,
    ) => Effect.Effect<SlackConversation, SlackError>;
    readonly readThread: (
      input: SlackReadThreadInput,
    ) => Effect.Effect<SlackConversation, SlackError>;
    readonly setIdentity: (identity: Identity | undefined) => Effect.Effect<void>;
  }
>()("t3/slack/SlackReads") {}

function searchHits(response: SlackToolResponse<"slack_search">): ReadonlyArray<SearchHit> {
  const entries: SearchHit[] = [];
  for (const hit of response.results?.messages ?? []) {
    const channelId = Option.getOrUndefined(decodeChannelId(hit.channel_id));
    const ts = optionalTs(hit.message_ts);
    if (channelId !== undefined && ts !== undefined) {
      entries.push({ hit, channelId, ts, threadTs: threadTsFromPermalink(hit.permalink) });
    }
  }
  return entries;
}

function newestPerKey<A extends SearchHit>(
  entries: ReadonlyArray<A>,
  keyOf: (entry: A) => string,
  limit: number,
): ReadonlyArray<A> {
  const newest = new Map<string, A>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const known = newest.get(key);
    if (known === undefined || compareSlackTs(entry.ts, known.ts) > 0) newest.set(key, entry);
  }
  return [...newest.values()].sort((a, b) => compareSlackTs(b.ts, a.ts)).slice(0, limit);
}

// A channel row shows the channel's newest top-level message, so a thread reply only stands in
// for a conversation that has no top-level hit.
function newestPerConversation(entries: ReadonlyArray<SearchHit>, limit: number) {
  const withTopLevel = new Set(entries.filter(isTopLevel).map((entry) => entry.channelId));
  return newestPerKey(
    entries.filter((entry) => isTopLevel(entry) || !withTopLevel.has(entry.channelId)),
    (entry) => entry.channelId,
    limit,
  );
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
  const store = yield* SlackStore;
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<ReadState>({
    current: undefined,
    confirmed: undefined,
    epoch: 0,
    tabs: { dms: idleTab, threads: idleTab, channels: idleTab },
  });
  const conversationSyncs = yield* Ref.make<ReadonlySet<string>>(new Set());
  const claimed = yield* Deferred.make<void>();

  const local = <A>(effect: Effect.Effect<A, SlackStoreError>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new SlackError({ reason: "failed", message: "Slack's local copy failed.", cause }),
      ),
    );

  // The identity reaches `setIdentity` only after the store has claimed the copy for it. Until then
  // a copy left by another account must not be served, so reads go to Slack and leave the store alone.
  const trustsLocalCopy = Effect.fnUntraced(function* () {
    return (yield* Deferred.isDone(claimed)) || !(yield* local(store.hasOwner));
  });

  const teamId = Ref.get(state).pipe(Effect.map(({ current }) => current?.teamId));
  const myUserId = Ref.get(state).pipe(
    Effect.map(({ current, confirmed }) => (current ?? confirmed)?.userId),
  );

  const runSearch = (args: Omit<SlackToolArgs["slack_search"], "sort">) =>
    searchWithBudget({ gateway, budget }, args);

  const conversationInfo = (channelId: SlackChannelId) =>
    directory.conversation(channelId).pipe(
      Effect.map((info): SlackConversationInfo | undefined => info),
      Effect.orElseSucceed(() => undefined),
    );

  const identityChanged = Effect.fail(
    new SlackError({ reason: "unavailable", message: "Slack account changed during list request" }),
  );

  // The directory stores what it looks up, with details the info cannot carry, so a record is
  // written here only when the directory left none. A refused lookup stays unstored: a missing
  // record marks the row degraded and is looked up again on the next refresh.
  const storeInfos = Effect.fnUntraced(function* (
    infos: ReadonlyArray<SlackConversationInfo | undefined>,
    now: number,
  ) {
    const looked = infos.flatMap((info) => (info === undefined || info.degraded ? [] : [info]));
    const stored = yield* local(store.conversations(looked.map((info) => info.summary.id)));
    yield* local(
      store.upsertConversations(
        looked.flatMap((info) =>
          stored.has(info.summary.id) ? [] : [storedConversationFromInfo(info, now)],
        ),
      ),
    );
  });

  const ensureConversations = Effect.fnUntraced(function* (
    channelIds: ReadonlyArray<SlackChannelId>,
    now: number,
  ) {
    const unique = [...new Set(channelIds)];
    const known = yield* local(store.conversations(unique));
    const due = unique.filter((id) => {
      const stored = known.get(id);
      return stored === undefined || now - stored.updatedAt >= CONVERSATION_FRESH_MS;
    });
    if (due.length === 0) return known;
    const looked = yield* Effect.forEach(due, conversationInfo, { concurrency: INFO_CONCURRENCY });
    yield* storeInfos(looked, now);
    return yield* local(store.conversations(unique));
  });

  // A search hit is thinner than the history copy of the same message, so it is stored only when
  // the message is not stored yet.
  const storeHits = Effect.fnUntraced(function* (
    hits: ReadonlyArray<SearchHit>,
    fetchedAt: number,
  ) {
    const missing = yield* Effect.filter(hits, (entry) =>
      local(
        store.messages({
          channelId: entry.channelId,
          threadTs: isTopLevel(entry) ? null : (entry.threadTs ?? null),
          beforeTs: tsAfter(entry.ts),
          limit: 1,
        }),
      ).pipe(Effect.map(([found]) => found?.ts !== entry.ts)),
    );
    yield* local(
      store.upsertMessages(
        missing.map((entry) => storedMessageFromSearch(entry.hit, entry.threadTs, fetchedAt)),
      ),
    );
  });

  const listEntry = (
    tab: SlackListTab,
    channelId: SlackChannelId,
    threadTs: SlackTs | null,
    sortTs: string,
  ): SlackStoredListEntry => ({ tab, channelId, threadTs, sortTs, reason: null });

  const latestStored = (channelId: string, threadTs: string | null) =>
    local(store.latestMessages([{ channelId, threadTs }])).pipe(
      Effect.map((latest) => latest.get(storeKey({ channelId, threadTs }))),
    );

  const storeParentLastRead = (
    channelId: SlackChannelId,
    threadTs: SlackTs,
    response: HistoryResponse,
  ) => {
    const lastRead = optionalTs(
      response.messages?.find((message) => message.ts === threadTs)?.last_read,
    );
    return lastRead === undefined
      ? Effect.void
      : local(store.setThreadLastRead({ channelId, threadTs }, lastRead));
  };

  const syncThreadSummary = Effect.fn("SlackReads.syncThreadSummary")(
    function* (entry: SearchHit & { readonly threadTs: SlackTs }, now: number) {
      const { channelId, threadTs } = entry;
      const first = yield* gateway.call("slack_get_thread_replies", {
        channel_id: channelId,
        thread_ts: threadTs,
        limit: 1,
        resolve_names: true,
      });
      const parent =
        first.messages?.find((message) => message.ts === threadTs) ?? first.messages?.[0];
      yield* storeParentLastRead(channelId, threadTs, first);
      const updates =
        parent === undefined ? [] : [storedMessageFromHistory(channelId, parent, now)];
      const latestReply = optionalTs(parent?.latest_reply);
      const newest = optionalTs((yield* latestStored(channelId, threadTs))?.ts);
      if (
        latestReply !== undefined &&
        (newest === undefined || compareSlackTs(latestReply, newest) > 0)
      ) {
        const last = yield* gateway.call("slack_get_thread_replies", {
          channel_id: channelId,
          thread_ts: threadTs,
          oldest: tsBefore(latestReply),
          limit: 1,
          resolve_names: true,
        });
        const lastReply = last.messages?.find((message) => message.ts === latestReply);
        if (lastReply !== undefined) {
          updates.push(
            storedMessageFromHistory(
              channelId,
              { ...lastReply, thread_ts: lastReply.thread_ts ?? threadTs },
              now,
            ),
          );
        }
      }
      yield* local(store.upsertMessages(updates.filter((update) => update !== undefined)));
      const sortTs = (yield* latestStored(channelId, threadTs))?.ts ?? entry.ts;
      return { entry: listEntry("threads", channelId, threadTs, sortTs), degraded: false };
    },
    (effect, entry) =>
      effect.pipe(
        Effect.catchIf(
          (error) => error.reason === "not-found" || error.reason === "missing-scope",
          (error) =>
            Effect.succeed({
              entry: listEntry("threads", entry.channelId, entry.threadTs, entry.ts),
              degraded: error.reason === "missing-scope",
            }),
        ),
      ),
  );

  const refreshers: Record<
    SlackListTab,
    (now: number) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<SlackStoredListEntry>;
        readonly degraded: boolean;
      },
      SlackError
    >
  > = {
    dms: Effect.fn("SlackReads.refreshDms")(function* (now) {
      const { response, degraded } = yield* runSearch({
        query: "*",
        channel_types: DM_TYPES,
        limit: SEARCH_LIMIT,
      });
      const hits = newestPerConversation(searchHits(response), LIST_CONVERSATION_LIMIT);
      yield* storeHits(hits, now);
      yield* ensureConversations(
        hits.map((hit) => hit.channelId),
        now,
      );
      return {
        entries: hits.map((hit) => listEntry("dms", hit.channelId, null, hit.ts)),
        degraded,
      };
    }),
    threads: Effect.fn("SlackReads.refreshThreads")(function* (now) {
      const { response, degraded } = yield* runSearch({
        query: "is:thread from:me",
        channel_types: ALL_TYPES,
        limit: SEARCH_LIMIT,
      });
      const threads = newestPerKey(
        searchHits(response).map((entry) => ({ ...entry, threadTs: entry.threadTs ?? entry.ts })),
        (entry) => `${entry.channelId}/${entry.threadTs}`,
        LIST_THREAD_LIMIT,
      );
      yield* storeHits(threads, now);
      yield* ensureConversations(
        threads.map((thread) => thread.channelId),
        now,
      );
      const summaries = yield* Effect.forEach(threads, (thread) => syncThreadSummary(thread, now), {
        concurrency: INFO_CONCURRENCY,
      });
      return {
        entries: summaries.map((summary) => summary.entry),
        degraded: degraded || summaries.some((summary) => summary.degraded),
      };
    }),
    channels: Effect.fn("SlackReads.refreshChannels")(function* (now) {
      const { response, degraded } = yield* runSearch({
        query: "from:me",
        channel_types: CHANNEL_TYPES,
        limit: SEARCH_LIMIT,
      });
      const candidates = newestPerConversation(
        searchHits(response).filter(
          (entry) => entry.channelId.startsWith("C") || entry.channelId.startsWith("G"),
        ),
        Number.POSITIVE_INFINITY,
      );
      const conversations = yield* ensureConversations(
        candidates.map((entry) => entry.channelId),
        now,
      );
      // Legacy private channels share the G prefix with group DMs; only the channel info tells them apart.
      const hits = candidates
        .filter(
          (entry) =>
            entry.channelId.startsWith("C") ||
            conversations.get(entry.channelId)?.kind === "private-channel",
        )
        .slice(0, LIST_CONVERSATION_LIMIT);
      yield* storeHits(hits, now);
      return {
        entries: hits.map((hit) => listEntry("channels", hit.channelId, null, hit.ts)),
        degraded,
      };
    }),
  };

  const refresh = Effect.fn("SlackReads.refresh")(function* (tab: SlackListTab, epoch: number) {
    const now = yield* Clock.currentTimeMillis;
    const { entries, degraded } = yield* refreshers[tab](now);
    if ((yield* Ref.get(state)).epoch !== epoch) return yield* identityChanged;
    yield* Ref.update(state, (current) =>
      current.epoch !== epoch
        ? current
        : withTab(current, tab, {
            ...current.tabs[tab],
            refreshed: true,
            failed: false,
            degraded,
            mustAwait: false,
          }),
    );
    yield* local(store.replaceListEntries(tab, entries, now));
    yield* local(store.pruneMessagesOlderThan(historyCutoffTs(now)));
  });

  // One refresh per tab at a time: later callers share the running one.
  const startRefresh = Effect.fnUntraced(function* (tab: SlackListTab) {
    const candidate = Deferred.makeUnsafe<void, SlackError>();
    const { running, epoch } = yield* Ref.modify(
      state,
      (
        current,
      ): [
        {
          readonly running: Deferred.Deferred<void, SlackError>;
          readonly epoch: number | undefined;
        },
        ReadState,
      ] => {
        const inFlight = current.tabs[tab].inFlight;
        if (inFlight !== undefined) return [{ running: inFlight, epoch: undefined }, current];
        return [
          { running: candidate, epoch: current.epoch },
          withTab(current, tab, { ...current.tabs[tab], inFlight: candidate }),
        ];
      },
    );
    if (epoch === undefined) return running;
    const settle = Effect.fn("SlackReads.settleRefresh")(function* (
      exit: Exit.Exit<void, SlackError>,
    ) {
      yield* Ref.update(state, (current) => {
        const runtime = current.tabs[tab];
        if (runtime.inFlight !== candidate) return current;
        const settled = { ...runtime, inFlight: undefined };
        return withTab(
          current,
          tab,
          Exit.isSuccess(exit) ? settled : { ...settled, refreshed: false, failed: true },
        );
      });
      if (Exit.isFailure(exit)) {
        yield* Effect.logWarning("Slack list refresh failed; keeping the stored rows", {
          tab,
          cause: exit.cause,
        });
      }
      yield* Deferred.done(candidate, exit);
    });
    yield* refresh(tab, epoch).pipe(Effect.onExit(settle), Effect.exit, Effect.forkIn(scope));
    return candidate;
  });

  const threadContext = Effect.fnUntraced(function* (
    channelId: SlackChannelId,
    threadTs: SlackTs,
    me: SlackUserId | undefined,
  ) {
    const [parent] = yield* local(
      store.messages({ channelId, threadTs: null, beforeTs: tsAfter(threadTs), limit: 1 }),
    );
    const recent = yield* local(store.messages({ channelId, threadTs, limit: THREAD_READ_SCAN }));
    const lastReads = yield* local(store.threadLastReads([{ channelId, threadTs }]));
    return {
      parent: parent?.ts === threadTs ? parent : undefined,
      lastReadTs: maxSlackTs(
        optionalTs(lastReads.get(storeKey({ channelId, threadTs }))),
        newestOwnTs(recent, me),
      ),
    };
  });

  const buildRows = Effect.fnUntraced(function* (
    tab: SlackListTab,
    entries: ReadonlyArray<SlackStoredListEntry>,
  ) {
    const refs = entries.flatMap((entry) => {
      const channelId = Option.getOrUndefined(decodeChannelId(entry.channelId));
      const threadTs = entry.threadTs === null ? undefined : optionalTs(entry.threadTs);
      if (channelId === undefined || (entry.threadTs !== null && threadTs === undefined)) return [];
      return [{ channelId, threadTs }];
    });
    const conversations = yield* local(
      store.conversations([...new Set(refs.map((ref) => ref.channelId))]),
    );
    const latest = yield* local(
      store.latestMessages(
        refs.map(({ channelId, threadTs }) => ({ channelId, threadTs: threadTs ?? null })),
      ),
    );
    const me = yield* myUserId;
    const threads = yield* Effect.forEach(refs, ({ channelId, threadTs }) =>
      tab === "threads" && threadTs !== undefined
        ? Effect.asSome(threadContext(channelId, threadTs, me))
        : Effect.succeedNone,
    );
    const personIds = new Set<string>();
    for (const message of latest.values()) {
      for (const id of storedMessagePeopleIds(message)) personIds.add(id);
    }
    for (const conversation of conversations.values()) {
      if (conversation.dmUserId !== null) personIds.add(conversation.dmUserId);
    }
    const people = yield* local(store.people([...personIds]));
    const team = yield* teamId;

    let degraded = false;
    const rows = yield* Effect.forEach(refs, (ref, index) =>
      Effect.gen(function* () {
        const message = latest.get(storeKey({ ...ref, threadTs: ref.threadTs ?? null }));
        if (message === undefined) return [];
        const conversation = conversations.get(ref.channelId);
        if (conversation === undefined) degraded = true;
        const info =
          conversation === undefined
            ? undefined
            : conversationInfoFromStored(ref.channelId, conversation, people);
        const thread = Option.getOrUndefined(threads[index] ?? Option.none());
        const rowInfo: SlackConversationInfo | undefined =
          thread === undefined
            ? info
            : {
                summary: info?.summary ?? {
                  id: ref.channelId,
                  kind: conversationKindFromId(ref.channelId),
                  name: null,
                },
                readable: info?.readable ?? true,
                degraded: info === undefined,
                // A thread is read up to Slack's marker on the parent, or the user's own newest reply.
                slackLastReadTs: thread.lastReadTs,
                latestTs: optionalTs(thread.parent?.latestReplyTs),
                unreadCountDisplay: undefined,
              };
        const seenTs = yield* localState.seenTs(
          slackConversationKey(
            ref.threadTs === undefined
              ? { channelId: ref.channelId }
              : { channelId: ref.channelId, threadTs: ref.threadTs },
          ),
        );
        const row = rowFromStoredMessage({
          teamId: team,
          info: rowInfo,
          author: storedMessageAuthor(message, people),
          seenTs,
          withUnreadCount: tab === "dms",
          userNames: storedMentionNames(message.text, people),
          channelId: ref.channelId,
          threadTs: ref.threadTs,
          message,
          replyCount: thread?.parent?.replyCount,
        });
        return [row];
      }),
    );
    return {
      rows: rows.flat().sort((a: SlackRow, b: SlackRow) => compareSlackTs(b.ts, a.ts)),
      degraded,
    };
  });

  const historyAuthor = (message: HistoryMessage): Effect.Effect<SlackPerson | null> => {
    const id = Option.getOrUndefined(decodeUserId(message.user));
    const name = message.author_name?.trim();
    const isBot = message.bot_id !== undefined || id === SLACKBOT_ID;
    if (name) return Effect.succeed({ ...(id === undefined ? {} : { id }), name, isBot });
    if (id !== undefined) return directory.person(id);
    return Effect.succeed(isBot ? { name: null, isBot } : null);
  };

  const readThroughThreadSummary = Effect.fn("SlackReads.readThroughThreadSummary")(
    function* (entry: ThroughEntry & { readonly threadTs: SlackTs }) {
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
          (error): Effect.Effect<ThroughEntry> =>
            Effect.succeed({ ...entry, degraded: error.reason === "missing-scope" }),
        ),
      ),
  );

  const readThroughEntries = Effect.fnUntraced(function* (tab: SlackListTab) {
    if (tab === "dms") {
      const { response, degraded } = yield* runSearch({
        query: "*",
        channel_types: DM_TYPES,
        limit: SEARCH_LIMIT,
      });
      const entries: ReadonlyArray<ThroughEntry> = newestPerConversation(
        searchHits(response),
        LIST_CONVERSATION_LIMIT,
      );
      return { entries, degraded };
    }
    if (tab === "threads") {
      const { response, degraded } = yield* runSearch({
        query: "is:thread from:me",
        channel_types: ALL_TYPES,
        limit: SEARCH_LIMIT,
      });
      const threads = newestPerKey(
        searchHits(response).map((entry) => ({ ...entry, threadTs: entry.threadTs ?? entry.ts })),
        (entry) => `${entry.channelId}/${entry.threadTs}`,
        LIST_THREAD_LIMIT,
      );
      const entries = yield* Effect.forEach(threads, readThroughThreadSummary, {
        concurrency: INFO_CONCURRENCY,
      });
      return { entries, degraded };
    }
    const { response, degraded } = yield* runSearch({
      query: "from:me",
      channel_types: CHANNEL_TYPES,
      limit: SEARCH_LIMIT,
    });
    const candidates = newestPerConversation(
      searchHits(response).filter(
        (entry) => entry.channelId.startsWith("C") || entry.channelId.startsWith("G"),
      ),
      Number.POSITIVE_INFINITY,
    );
    // Legacy private channels share the G prefix with group DMs; only the channel info tells them apart.
    const channels = yield* Effect.filter(
      candidates,
      (entry) =>
        entry.channelId.startsWith("C")
          ? Effect.succeed(true)
          : conversationInfo(entry.channelId).pipe(
              Effect.map((info) => info?.summary.kind === "private-channel"),
            ),
      { concurrency: INFO_CONCURRENCY },
    );
    return {
      entries: channels.slice(0, LIST_CONVERSATION_LIMIT) as ReadonlyArray<ThroughEntry>,
      degraded,
    };
  });

  const readThroughRow = Effect.fnUntraced(function* (
    tab: SlackListTab,
    entry: ThroughEntry,
    team: SlackTeamId | undefined,
  ) {
    const info = yield* conversationInfo(entry.channelId);
    const infoDegraded = info === undefined || info.degraded;
    if (tab !== "threads") {
      const ref = { channelId: entry.channelId };
      const row = rowFromSearchMessage({
        message: entry.hit,
        teamId: team,
        info,
        author: searchAuthor(entry.hit),
        seenTs: yield* localState.seenTs(slackConversationKey(ref)),
        withUnreadCount: tab === "dms",
        userNames: yield* mentionNames(directory, searchMessageText(entry.hit)),
      });
      return { row: { ...row, ref }, degraded: infoDegraded };
    }
    const threadTs = entry.threadTs ?? entry.ts;
    const { parent, lastReply } = entry;
    const context = {
      teamId: team,
      info: {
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
      } satisfies SlackConversationInfo,
      author: lastReply === undefined ? searchAuthor(entry.hit) : yield* historyAuthor(lastReply),
      userNames: yield* mentionNames(
        directory,
        lastReply === undefined ? searchMessageText(entry.hit) : historyMessageText(lastReply),
      ),
      seenTs: yield* localState.seenTs(
        slackConversationKey({ channelId: entry.channelId, threadTs }),
      ),
    };
    const row =
      lastReply === undefined
        ? rowFromSearchMessage({ ...context, message: entry.hit, threadTs })
        : rowFromHistoryMessage({
            ...context,
            channelId: entry.channelId,
            message: { ...lastReply, thread_ts: threadTs },
            ...(entry.hit.permalink === undefined ? {} : { permalink: entry.hit.permalink }),
          });
    const replyCount = parent?.reply_count;
    return {
      row: replyCount === undefined ? row : { ...row, replyCount },
      degraded: infoDegraded || entry.degraded === true,
    };
  });

  const readThroughList = Effect.fn("SlackReads.readThroughList")(function* (tab: SlackListTab) {
    const { epoch } = yield* Ref.get(state);
    const now = yield* Clock.currentTimeMillis;
    const { entries, degraded } = yield* readThroughEntries(tab);
    const team = yield* teamId;
    const prepared = yield* Effect.forEach(entries, (entry) => readThroughRow(tab, entry, team), {
      concurrency: INFO_CONCURRENCY,
    });
    if ((yield* Ref.get(state)).epoch !== epoch) return yield* identityChanged;
    return {
      tab,
      rows: prepared.map(({ row }) => row).sort((a, b) => compareSlackTs(b.ts, a.ts)),
      fetchedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      stale: false,
      degraded: degraded || prepared.some((row) => row.degraded),
    };
  });

  const listConversations = Effect.fn("SlackReads.listConversations")(function* ({
    tab,
  }: SlackListInput) {
    if (!(yield* trustsLocalCopy())) return yield* readThroughList(tab);
    const { epoch, tabs } = yield* Ref.get(state);
    let stored = yield* local(store.listEntries(tab));
    if (Option.isNone(stored.fetchedAt) || tabs[tab].mustAwait) {
      yield* Deferred.await(yield* startRefresh(tab));
      stored = yield* local(store.listEntries(tab));
    }
    const now = yield* Clock.currentTimeMillis;
    const runtime = (yield* Ref.get(state)).tabs[tab];
    const fetchedAt = Option.getOrElse(stored.fetchedAt, () => now);
    const stale = now - fetchedAt >= SLACK_LIST_STALE_MS || runtime.failed;
    if (stale || !runtime.refreshed) yield* startRefresh(tab);

    const { rows, degraded } = yield* buildRows(tab, stored.entries);
    if ((yield* Ref.get(state)).epoch !== epoch) return yield* identityChanged;
    return {
      tab,
      rows,
      fetchedAt: DateTime.formatIso(DateTime.makeUnsafe(fetchedAt)),
      stale,
      degraded: runtime.degraded || degraded,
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
          const row = rowFromSearchMessage({
            message: entry.hit,
            teamId: team,
            info: yield* conversationInfo(entry.channelId),
            author: searchAuthor(entry.hit),
            seenTs: yield* localState.seenTs(
              slackConversationKey({
                channelId: entry.channelId,
                ...(entry.threadTs === undefined ? {} : { threadTs: entry.threadTs }),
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

  const fetchHistory = (
    ref: ConversationRef,
    page: {
      readonly limit: number;
      readonly cursor?: string | undefined;
      readonly oldest?: string | undefined;
      readonly latest?: string | undefined;
    },
  ): Effect.Effect<HistoryResponse, SlackError> => {
    const args = {
      channel_id: ref.channelId,
      limit: page.limit,
      resolve_names: true,
      ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      ...(page.oldest === undefined ? {} : { oldest: page.oldest }),
      ...(page.latest === undefined ? {} : { latest: page.latest }),
    };
    return ref.threadTs === undefined
      ? gateway.call("slack_get_channel_history", args)
      : gateway.call("slack_get_thread_replies", { ...args, thread_ts: ref.threadTs });
  };

  const decodeMessages = (
    channelId: SlackChannelId,
    messages: ReadonlyArray<HistoryMessage>,
    fetchedAt: number,
  ): ReadonlyArray<SlackStoredMessage> =>
    messages
      .flatMap((message) => {
        const stored = storedMessageFromHistory(channelId, message, fetchedAt);
        return stored === undefined ? [] : [stored];
      })
      .sort((a, b) => compareSlackTs(SlackTs.make(a.ts), SlackTs.make(b.ts)));

  const decodeHistory = (channelId: SlackChannelId, response: HistoryResponse, fetchedAt: number) =>
    decodeMessages(channelId, response.messages ?? [], fetchedAt);

  const storeRefOf = (ref: ConversationRef) => ({
    channelId: ref.channelId,
    threadTs: ref.threadTs ?? null,
  });

  const updateHistorySync = Effect.fn("SlackReads.updateHistorySync")(function* (
    ref: ConversationRef,
    update: (sync: SlackHistorySync) => SlackHistorySync,
  ) {
    const current = yield* local(store.historySync(storeRefOf(ref)));
    if (Option.isSome(current)) {
      yield* local(store.setHistorySync(storeRefOf(ref), update(current.value)));
    }
  });

  // Channel history pages run newest first, so the backfill walks back from the oldest stored message.
  const backfillChannel = Effect.fnUntraced(function* (ref: ConversationRef, fromTs: string) {
    let latest = fromTs;
    let bound: string | undefined;
    for (let page = 0; page < MAX_BACKFILL_PAGES && bound === undefined; page++) {
      const now = yield* Clock.currentTimeMillis;
      const cutoff = historyCutoffTs(now);
      const response = yield* fetchHistory(ref, { limit: HISTORY_PAGE_LIMIT, latest });
      const older = decodeHistory(ref.channelId, response, now).filter(
        (message) => compareSlackTs(SlackTs.make(message.ts), SlackTs.make(latest)) < 0,
      );
      const kept = older.filter(isWithin(cutoff));
      yield* local(store.upsertMessages(kept));
      if (kept.length < older.length) bound = cutoff;
      else if (!response.has_more || older.length === 0) bound = HISTORY_START;
      else latest = older[0]?.ts ?? latest;
    }
    const oldestTs = bound ?? latest;
    yield* updateHistorySync(ref, (sync) => ({ ...sync, oldestTs, complete: true }));
  });

  // Thread replies page oldest first, so the backfill follows Slack's cursor forward.
  const backfillThread = Effect.fnUntraced(function* (ref: ConversationRef, startCursor: string) {
    let cursor: string | undefined = startCursor;
    let dropped = false;
    let newest: string | undefined;
    for (let page = 0; page < MAX_BACKFILL_PAGES && cursor !== undefined; page++) {
      const now = yield* Clock.currentTimeMillis;
      const response: HistoryResponse = yield* fetchHistory(ref, {
        limit: HISTORY_PAGE_LIMIT,
        cursor,
      });
      const messages = decodeHistory(ref.channelId, response, now);
      const kept = messages.filter(isWithin(historyCutoffTs(now)));
      yield* local(store.upsertMessages(kept));
      dropped ||= kept.length < messages.length;
      newest = messages.at(-1)?.ts ?? newest;
      cursor = response.has_more ? response.response_metadata?.next_cursor || undefined : undefined;
    }
    const finished = cursor === undefined;
    const now = yield* Clock.currentTimeMillis;
    yield* updateHistorySync(ref, (sync) => ({
      ...sync,
      oldestTs: dropped ? historyCutoffTs(now) : HISTORY_START,
      complete: finished,
      newestSyncedTs: finished ? (newest ?? sync.newestSyncedTs) : sync.newestSyncedTs,
    }));
  });

  // Fetches everything after the synced range's top. The range only grows when the fetch runs to
  // its end: a capped fetch leaves a gap, so the sync is dropped and the next read starts over.
  const syncNewer = Effect.fnUntraced(function* (
    ref: ConversationRef,
    newestSyncedTs: string | null,
  ) {
    let cursor: string | undefined;
    let newest = newestSyncedTs;
    for (let page = 0; page < MAX_NEWER_PAGES; page++) {
      const now = yield* Clock.currentTimeMillis;
      const response = yield* fetchHistory(ref, {
        limit: HISTORY_PAGE_LIMIT,
        oldest: newestSyncedTs ?? undefined,
        cursor,
      });
      if (ref.threadTs !== undefined) {
        yield* storeParentLastRead(ref.channelId, ref.threadTs, response);
      }
      const fetched = decodeHistory(ref.channelId, response, now);
      yield* local(store.upsertMessages(fetched.filter(isWithin(historyCutoffTs(now)))));
      const top = fetched.at(-1)?.ts;
      if (
        top !== undefined &&
        (newest === null || compareSlackTs(SlackTs.make(top), SlackTs.make(newest)) > 0)
      ) {
        newest = top;
      }
      cursor = response.has_more ? response.response_metadata?.next_cursor || undefined : undefined;
      if (cursor === undefined) break;
    }
    if (cursor !== undefined) {
      yield* local(store.clearHistorySync(storeRefOf(ref)));
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    yield* updateHistorySync(ref, (sync) => ({ ...sync, syncedAt: now, newestSyncedTs: newest }));
    yield* ensureConversations([ref.channelId], now);
  });

  // One background sync per conversation at a time; a sync already running covers a later request.
  const startConversationSync = Effect.fnUntraced(function* (
    ref: ConversationRef,
    work: Effect.Effect<void, SlackError>,
  ) {
    const key = slackConversationKey(
      ref.threadTs === undefined
        ? { channelId: ref.channelId }
        : { ...ref, threadTs: ref.threadTs },
    );
    const claimed = yield* Ref.modify(conversationSyncs, (running) =>
      running.has(key) ? [false, running] : [true, new Set([...running, key])],
    );
    if (!claimed) return;
    yield* work.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Slack conversation sync failed", { key, reason: error.reason }),
      ),
      Effect.ensuring(
        Ref.update(conversationSyncs, (running) => {
          const next = new Set(running);
          next.delete(key);
          return next;
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  // Unreadable records are looked up again once stale, so a conversation can become readable.
  const readerInfo = Effect.fnUntraced(function* (channelId: SlackChannelId, now: number) {
    const stored = (yield* local(store.conversations([channelId]))).get(channelId);
    if (
      stored !== undefined &&
      (stored.readable || now - stored.updatedAt < CONVERSATION_FRESH_MS)
    ) {
      const people = yield* local(store.people(stored.dmUserId === null ? [] : [stored.dmUserId]));
      return conversationInfoFromStored(channelId, stored, people);
    }
    const info = yield* directory.conversation(channelId);
    if (stored === undefined) yield* storeInfos([info], now);
    return info;
  });

  const firstPage = Effect.fnUntraced(function* (ref: ConversationRef, limit: number, now: number) {
    const response = yield* fetchHistory(ref, { limit });
    if (ref.threadTs !== undefined) {
      yield* storeParentLastRead(ref.channelId, ref.threadTs, response);
    }
    const messages = decodeHistory(ref.channelId, response, now);
    const cutoff = historyCutoffTs(now);
    const kept = messages.filter(isWithin(cutoff));
    yield* local(store.upsertMessages(kept));
    const dropped = kept.length < messages.length;
    const hasMore = response.has_more === true;
    const nextSlackCursor = response.response_metadata?.next_cursor || undefined;
    const oldestFetched = messages[0]?.ts;
    const isThread = ref.threadTs !== undefined;
    const newestFetched = messages.at(-1)?.ts ?? null;
    const sync: SlackHistorySync = isThread
      ? {
          syncedAt: now,
          oldestTs: hasMore ? null : dropped ? cutoff : HISTORY_START,
          complete: !hasMore || nextSlackCursor === undefined,
          newestSyncedTs: hasMore ? null : newestFetched,
        }
      : {
          syncedAt: now,
          oldestTs: dropped ? cutoff : hasMore ? (oldestFetched ?? null) : HISTORY_START,
          complete: dropped || !hasMore || oldestFetched === undefined,
          newestSyncedTs: newestFetched,
        };
    yield* local(store.setHistorySync(storeRefOf(ref), sync));
    if (!sync.complete) {
      yield* startConversationSync(
        ref,
        isThread && nextSlackCursor !== undefined
          ? backfillThread(ref, nextSlackCursor)
          : backfillChannel(ref, oldestFetched ?? HISTORY_START),
      );
    }
    return {
      messages,
      nextCursor:
        !isThread && hasMore && oldestFetched !== undefined
          ? localCursor(oldestFetched)
          : undefined,
    };
  });

  // Slack pages a thread's replies oldest first from the parent, so the replies just below
  // `beforeTs` are the end of a forward walk; only the newest `limit` of them are kept.
  const fetchOlderThread = Effect.fnUntraced(function* (
    ref: ConversationRef,
    beforeTs: string | undefined,
    limit: number,
  ) {
    const window: Array<{ readonly ts: SlackTs; readonly message: HistoryMessage }> = [];
    let hasMore = false;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_BACKFILL_PAGES; page++) {
      const response: HistoryResponse = yield* fetchHistory(ref, {
        limit: HISTORY_PAGE_LIMIT,
        latest: beforeTs,
        cursor,
      });
      let reached = false;
      for (const message of response.messages ?? []) {
        const ts = optionalTs(message.ts);
        if (ts === undefined) continue;
        if (beforeTs !== undefined && compareSlackTs(ts, SlackTs.make(beforeTs)) >= 0) {
          reached = true;
        } else {
          window.push({ ts, message });
        }
      }
      window.sort((a, b) => compareSlackTs(a.ts, b.ts));
      if (window.length > limit) {
        window.splice(0, window.length - limit);
        hasMore = true;
      }
      cursor = response.has_more ? response.response_metadata?.next_cursor || undefined : undefined;
      if (reached || cursor === undefined) {
        return { messages: window.map(({ message }) => message), hasMore };
      }
    }
    return yield* new SlackError({
      reason: "failed",
      message: "This Slack thread is too long to page back through.",
    });
  });

  const fetchOlder = Effect.fnUntraced(function* (
    ref: ConversationRef,
    beforeTs: string | undefined,
    limit: number,
  ): Effect.fn.Return<
    { readonly messages: ReadonlyArray<HistoryMessage>; readonly hasMore: boolean },
    SlackError
  > {
    if (ref.threadTs !== undefined) return yield* fetchOlderThread(ref, beforeTs, limit);
    const response = yield* fetchHistory(ref, { limit, latest: beforeTs });
    const messages = (response.messages ?? []).filter((message) => {
      const ts = optionalTs(message.ts);
      return (
        ts !== undefined &&
        (beforeTs === undefined || compareSlackTs(ts, SlackTs.make(beforeTs)) < 0)
      );
    });
    return { messages, hasMore: response.has_more === true };
  });

  const olderPage = Effect.fnUntraced(function* (
    ref: ConversationRef,
    beforeTs: string | undefined,
    limit: number,
    now: number,
  ) {
    const sync = yield* local(store.historySync(storeRefOf(ref)));
    // Stored rows below the sync's oldest mark may have gaps above them, so only the range at or
    // above it is served without asking Slack.
    const floor = Option.isSome(sync) ? sync.value.oldestTs : undefined;
    const read =
      beforeTs === undefined || floor === undefined
        ? []
        : yield* local(store.messages({ ...storeRefOf(ref), beforeTs, limit }));
    const stored = floor === null || floor === undefined ? read : read.filter(isWithin(floor));
    const oldestStored = stored[0]?.ts;
    if (stored.length === limit && oldestStored !== undefined) {
      return { messages: stored, nextCursor: localCursor(oldestStored) };
    }
    if (Option.isSome(sync) && reachedStart(sync.value)) {
      return { messages: stored, nextCursor: undefined };
    }
    const from = oldestStored ?? beforeTs;
    const older = yield* fetchOlder(ref, from, limit - stored.length);
    const fetched = decodeMessages(ref.channelId, older.messages, now);
    yield* local(store.upsertMessages(fetched.filter(isWithin(historyCutoffTs(now)))));
    const messages = [...fetched, ...stored];
    const oldest = messages[0]?.ts;
    return {
      messages,
      nextCursor: older.hasMore && oldest !== undefined ? localCursor(oldest) : undefined,
    };
  });

  const slackCursorPage = Effect.fnUntraced(function* (
    ref: ConversationRef,
    cursor: string,
    limit: number,
    now: number,
  ) {
    const response = yield* fetchHistory(ref, { limit, cursor });
    return {
      messages: decodeHistory(ref.channelId, response, now),
      nextCursor: response.has_more
        ? response.response_metadata?.next_cursor || undefined
        : undefined,
    };
  });

  const readPage = Effect.fnUntraced(function* (
    ref: ConversationRef,
    input: SlackReadInput,
    now: number,
  ): Effect.fn.Return<ReaderPage, SlackError> {
    const limit = input.limit ?? DEFAULT_READ_LIMIT;
    const { cursor } = input;
    if (cursor !== undefined) {
      if (!cursor.startsWith(LOCAL_CURSOR_PREFIX)) {
        return yield* slackCursorPage(ref, cursor, limit, now);
      }
      const beforeTs = optionalTs(cursor.slice(LOCAL_CURSOR_PREFIX.length));
      if (beforeTs === undefined) {
        return yield* new SlackError({ reason: "failed", message: "Invalid Slack page cursor." });
      }
      return yield* olderPage(ref, beforeTs, limit, now);
    }
    const sync = yield* local(store.historySync(storeRefOf(ref)));
    if (Option.isNone(sync)) return yield* firstPage(ref, limit, now);

    const messages = yield* local(store.messages({ ...storeRefOf(ref), limit }));
    if (now - sync.value.syncedAt >= READER_FRESH_MS) {
      yield* startConversationSync(ref, syncNewer(ref, sync.value.newestSyncedTs));
    }
    if (messages.length === 0) {
      return reachedStart(sync.value)
        ? { messages, nextCursor: undefined }
        : yield* olderPage(ref, undefined, limit, now);
    }
    // A kept thread parent can sit below the floor; paging from it would skip the replies between.
    const floor = sync.value.oldestTs;
    const inRange = floor === null ? messages : messages.filter(isWithin(floor));
    const cursorTs = inRange[0]?.ts ?? floor;
    return {
      messages,
      nextCursor:
        cursorTs !== null && (messages.length === limit || !reachedStart(sync.value))
          ? localCursor(cursorTs)
          : undefined,
    };
  });

  const conversationResult = Effect.fnUntraced(function* (input: {
    readonly ref: { readonly channelId: SlackChannelId; readonly threadTs?: SlackTs };
    readonly info: SlackConversationInfo;
    readonly messages: ReadonlyArray<SlackMessage>;
    readonly nextCursor: string | undefined;
    readonly slackLastReadTs: SlackTs | undefined;
    readonly latestKnownTs: SlackTs | undefined;
  }): Effect.fn.Return<SlackConversation> {
    const { ref, info, messages, nextCursor, slackLastReadTs, latestKnownTs } = input;
    const seenTs = yield* localState.seenTs(slackConversationKey(ref));
    const team = (yield* teamId) ?? info.summary.teamId;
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

  // The reader as it was before the local copy existed: Slack's page, nothing stored. A local
  // cursor from an earlier page still resolves, against Slack's history instead of the copy.
  const readThrough = Effect.fnUntraced(function* (input: SlackReadInput) {
    const { channelId, threadTs, after, cursor } = input;
    const info = yield* directory.conversation(channelId);
    if (!info.readable) {
      return yield* new SlackError({
        reason: "not-found",
        message: "Slack cannot show this conversation.",
      });
    }
    const limit = input.limit ?? DEFAULT_READ_LIMIT;
    const ref = { channelId, threadTs };
    const localBefore = cursor?.startsWith(LOCAL_CURSOR_PREFIX)
      ? optionalTs(cursor.slice(LOCAL_CURSOR_PREFIX.length))
      : undefined;
    if (cursor?.startsWith(LOCAL_CURSOR_PREFIX) && localBefore === undefined) {
      return yield* new SlackError({ reason: "failed", message: "Invalid Slack page cursor." });
    }
    let page: {
      readonly messages: ReadonlyArray<HistoryMessage>;
      readonly nextCursor: string | undefined;
    };
    if (localBefore !== undefined) {
      const older = yield* fetchOlder(ref, localBefore, limit);
      const oldest = optionalTs(older.messages[0]?.ts);
      page = {
        messages: older.messages,
        nextCursor: older.hasMore && oldest !== undefined ? localCursor(oldest) : undefined,
      };
    } else {
      const response = yield* fetchHistory(ref, { limit, cursor, oldest: after });
      page = {
        messages: response.messages ?? [],
        nextCursor: response.has_more ? response.response_metadata?.next_cursor : undefined,
      };
    }

    const ordered = page.messages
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
    const parent = page.messages.find((message) => message.ts === threadTs);
    return yield* conversationResult({
      ref: { channelId, ...(threadTs === undefined ? {} : { threadTs }) },
      info,
      messages,
      nextCursor: page.nextCursor,
      slackLastReadTs:
        threadTs === undefined ? info.slackLastReadTs : optionalTs(parent?.last_read),
      latestKnownTs: maxSlackTs(
        ordered.at(-1)?.ts,
        threadTs === undefined ? info.latestTs : optionalTs(parent?.latest_reply),
        after,
      ),
    });
  });

  const readConversation = Effect.fn("SlackReads.readConversation")(function* (
    input: SlackReadInput,
  ) {
    const { channelId, threadTs, after } = input;
    if (!(yield* trustsLocalCopy())) return yield* readThrough(input);
    const now = yield* Clock.currentTimeMillis;
    const info = yield* readerInfo(channelId, now);
    if (!info.readable) {
      return yield* new SlackError({
        reason: "not-found",
        message: "Slack cannot show this conversation.",
      });
    }
    const conversationRef = { channelId, threadTs };
    const page = yield* readPage(conversationRef, input, now);

    const me = yield* myUserId;
    const personIds = new Set(page.messages.flatMap(storedMessagePeopleIds));
    const people = yield* local(store.people([...personIds]));
    const messages = page.messages
      .filter(
        (message) => after === undefined || compareSlackTs(SlackTs.make(message.ts), after) > 0,
      )
      .map((message) => messageFromStored({ message, people, me }));

    const ref = { channelId, ...(threadTs === undefined ? {} : { threadTs }) };
    const parent =
      threadTs === undefined ? undefined : page.messages.find((message) => message.ts === threadTs);
    const threadLastRead =
      threadTs === undefined
        ? undefined
        : (yield* local(store.threadLastReads([{ channelId, threadTs }]))).get(
            storeKey({ channelId, threadTs }),
          );
    return yield* conversationResult({
      ref,
      info,
      messages,
      nextCursor: page.nextCursor,
      slackLastReadTs:
        threadTs === undefined
          ? info.slackLastReadTs
          : maxSlackTs(optionalTs(threadLastRead), newestOwnTs(page.messages, me)),
      latestKnownTs: maxSlackTs(
        optionalTs(page.messages.at(-1)?.ts),
        threadTs === undefined ? info.latestTs : optionalTs(parent?.latestReplyTs),
        after,
      ),
    });
  });

  const readThread = Effect.fn("SlackReads.readThread")(function* (input: SlackReadThreadInput) {
    return yield* readConversation(input);
  });

  const setIdentity = Effect.fn("SlackReads.setIdentity")(function* (next: Identity | undefined) {
    if (next !== undefined) yield* Deferred.succeed(claimed, undefined);
    yield* Ref.update(state, ({ confirmed, tabs, epoch }) => {
      const changed =
        next !== undefined && confirmed !== undefined && !sameAccount(confirmed, next);
      const known =
        next !== undefined && (changed || next.teamId !== undefined) ? next : (confirmed ?? next);
      if (!changed) return { current: next, confirmed: known, tabs, epoch };
      const reset = { ...tabs };
      for (const tab of TABS) reset[tab] = { ...idleTab, mustAwait: true };
      return { current: next, confirmed: known, tabs: reset, epoch: epoch + 1 };
    });
  });

  return SlackReads.of({
    listConversations,
    search,
    readConversation,
    readThread,
    setIdentity,
  });
});

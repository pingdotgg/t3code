import {
  isSlackUnread,
  compareSlackTs,
  type SlackActivityKeyInput,
  type SlackActivityReason,
  type SlackConnectionStatus,
  type SlackConversationKind,
  type SlackConversationRef,
  type SlackError,
  type SlackErrorReason,
  type SlackListTab,
  type SlackMarkSeenInput,
  type SlackRow,
  type SlackStreamEvent,
  type SlackTeamId,
  SlackChannelId,
  SlackTs,
  SlackUserId,
  slackConversationKey,
  slackMessageKey,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  mentionNames,
  SLACKBOT_ID,
  SlackDirectory,
  type SlackConversationInfo,
} from "./SlackDirectory.ts";
import {
  SlackEventSource,
  SlackGateway,
  type SlackToolResponse,
  type SlackTrigger,
} from "./SlackGateway.ts";
import * as SlackLiveEvents from "./SlackLiveEvents.ts";
import { SlackLocalState } from "./SlackLocalState.ts";
import { SlackSearchBudget } from "./SlackSearchBudget.ts";
import {
  SlackStore,
  type SlackStoreChange,
  type SlackStoredConversation,
  type SlackStoredListEntry,
} from "./SlackStore.ts";
import {
  conversationKindFromId,
  historyMessageText,
  knownSlackCount,
  rowFromHistoryMessage,
  rowFromSearchMessage,
  searchMessageText,
  storedMessageFromHistory,
  tsAfter,
  tsBefore,
  unreadableRow,
} from "./slackRows.ts";

export interface SlackIdentity {
  readonly userId: SlackUserId;
  readonly teamId: SlackTeamId | undefined;
}

export class SlackActivity extends Context.Service<
  SlackActivity,
  {
    readonly status: Effect.Effect<SlackConnectionStatus>;
    /** Every subscription starts with a snapshot. */
    readonly events: Stream.Stream<SlackStreamEvent>;
    /** Emits the current identity first, then each change. */
    readonly identity: Stream.Stream<SlackIdentity | undefined>;
    /** Replaces the live-event loop and returns the status once the new attempt settles. */
    readonly restart: Effect.Effect<SlackConnectionStatus>;
    readonly markSeen: (input: SlackMarkSeenInput) => Effect.Effect<void, SlackError>;
    readonly markUnseen: (input: SlackConversationRef) => Effect.Effect<void, SlackError>;
    readonly dismiss: (input: SlackActivityKeyInput) => Effect.Effect<void, SlackError>;
    readonly undismiss: (input: SlackActivityKeyInput) => Effect.Effect<void, SlackError>;
  }
>()("t3/slack/SlackActivity") {}

interface Markers {
  readonly latestTs: SlackTs | undefined;
  readonly slackLastReadTs: SlackTs | undefined;
  /** Slack's unread count for a DM row; absent where Slack gives none. */
  readonly slackCount?: number | undefined;
}

const unreadFields = (
  { slackCount, ...markers }: Markers,
  seenTs: SlackTs | undefined,
  readable: boolean,
): Pick<SlackRow, "unread" | "unreadCount"> => {
  if (!readable) return { unread: false, unreadCount: null };
  const unread = isSlackUnread({ ...markers, seenTs });
  return { unread, unreadCount: slackCount === undefined ? null : unread ? slackCount : 0 };
};

interface Entry {
  readonly row: SlackRow;
  readonly markers: Markers;
  readonly dismissed: boolean;
}

interface ReadToken {
  readonly ticket: Ticket;
  readonly reasons: ReadonlyArray<string>;
}

interface ReadPlan {
  readonly reason: SlackActivityReason | undefined;
  readonly reasons: ReadonlyArray<string>;
  readonly mode: "upsert" | "update";
}

type Rows = ReadonlyMap<string, Entry>;

/** Slack's DM count covers the whole conversation, so each of its rows shows the newest row's count. */
function alignUnreadCounts(
  rows: Map<string, Entry>,
  conversationKey: string,
  seenTs: SlackTs | undefined,
): Array<SlackRow> {
  const group = [...rows].filter(
    ([, entry]) =>
      entry.markers.slackCount !== undefined &&
      slackConversationKey(entry.row.ref) === conversationKey,
  );
  const newest = group.reduce((a, b) => (compareSlackTs(b[1].row.ts, a[1].row.ts) > 0 ? b : a));
  const slackCount = newest[1].markers.slackCount;
  const shown: Array<SlackRow> = [];
  for (const [key, entry] of group) {
    if (entry.markers.slackCount === slackCount) continue;
    const markers = { ...entry.markers, slackCount };
    const updated = {
      ...entry,
      markers,
      row: { ...entry.row, ...unreadFields(markers, seenTs, entry.row.readable) },
    };
    rows.set(key, updated);
    if (!updated.dismissed) shown.push(updated.row);
  }
  return shown;
}

type HistoryMessage = NonNullable<
  SlackToolResponse<"slack_get_channel_history">["messages"]
>[number];
type SearchMessage = NonNullable<
  NonNullable<SlackToolResponse<"slack_search">["results"]>["messages"]
>[number];

const ROW_LIMIT = 200;
const ROW_MAX_AGE_MS = 7 * 24 * 3_600_000;
const SETTLE_WAIT = "10 seconds";
const READ_CONCURRENCY = 2;
const LOCAL_COPY_REFRESH_BACKLOG = 64;
/** The live cursor moves past a trigger once it is delivered, so a failed read is not retried by replay. */
const TRIGGER_READ_RETRIES = 3;
const TRIGGER_READ_RETRY_BASE = "1 second";
const TRANSIENT_READ_REASONS: ReadonlySet<SlackErrorReason> = new Set([
  "unavailable",
  "rate-limited",
  "failed",
]);
const CATCH_UP_LIMIT = 20;
const EVENT_BACKLOG = 256;
const ALL_TABS: ReadonlyArray<SlackListTab> = ["dms", "threads", "channels"];
const ALL_CHANNEL_TYPES = ["public_channel", "private_channel", "mpim", "im"] as const;
const CHANNEL_TYPES_WITHOUT_MPIM = ["public_channel", "private_channel", "im"] as const;
const READ_REASONS: ReadonlyArray<SlackActivityReason> = ["mention", "dm", "thread"];
const CHANGE_WINDOW = "100 millis";
// Slack's event `channel_type`, where "group" is a private channel.
const KIND_FOR_CHANNEL_TYPE: Readonly<Record<string, SlackConversationKind>> = {
  im: "dm",
  mpim: "group-dm",
  channel: "channel",
  group: "private-channel",
};

const decodeUserId = Schema.decodeUnknownOption(SlackUserId);
const decodeChannelId = Schema.decodeUnknownOption(SlackChannelId);
const decodeTs = Schema.decodeUnknownOption(SlackTs);

type TriggerRead =
  | {
      readonly _tag: "Found";
      readonly message: HistoryMessage;
      // Present for a reply when Slack returned the thread's parent with it.
      readonly parent: HistoryMessage | undefined;
    }
  | { readonly _tag: "Refused" };

const replyThreadTs = ({ state }: SlackTrigger): SlackTs | undefined =>
  state.thread_ts !== undefined && state.thread_ts !== state.ts ? state.thread_ts : undefined;

const isNewer = (ts: SlackTs, than: string | null | undefined) => {
  const other = Option.getOrUndefined(decodeTs(than));
  return other === undefined || compareSlackTs(ts, other) > 0;
};

// A thread change also changes its channel, whose page shows the thread's reply summary.
function changedConversations(
  change: Extract<SlackStoreChange, { _tag: "Messages" }>,
): ReadonlyArray<SlackConversationRef> {
  const channelId = Option.getOrUndefined(decodeChannelId(change.channelId));
  if (channelId === undefined) return [];
  if (change.threadTs === null) return [{ channelId }];
  const threadTs = Option.getOrUndefined(decodeTs(change.threadTs));
  return threadTs === undefined ? [{ channelId }] : [{ channelId, threadTs }, { channelId }];
}

interface Ticket {
  readonly seq: number;
  readonly generation: number;
}

/**
 * Orders asynchronous results per message key: a result is applied only when it was issued after
 * the last applied result or removal for that key, and within the current identity generation.
 */
function makeFence() {
  let sequence = 0;
  let generation = 0;
  let catchUps = 0;
  const floors = new Map<string, number>();
  const outstanding = new Map<string, number>();
  const sweep = (key: string) => {
    if (catchUps === 0 && !outstanding.has(key)) floors.delete(key);
  };
  const admits = (key: string, ticket: Ticket) =>
    ticket.generation === generation && ticket.seq > (floors.get(key) ?? 0);
  return {
    admits,
    catchingUp: () => catchUps > 0,
    issue(key: string): Ticket {
      outstanding.set(key, (outstanding.get(key) ?? 0) + 1);
      return { seq: ++sequence, generation };
    },
    settle(key: string) {
      const left = (outstanding.get(key) ?? 1) - 1;
      if (left > 0) outstanding.set(key, left);
      else outstanding.delete(key);
      sweep(key);
    },
    beginCatchUp(): Ticket {
      catchUps++;
      return { seq: ++sequence, generation };
    },
    endCatchUp() {
      catchUps--;
      for (const key of floors.keys()) sweep(key);
    },
    claim(key: string, ticket: Ticket) {
      if (!admits(key, ticket)) return false;
      floors.set(key, ticket.seq);
      return true;
    },
    remove(key: string) {
      floors.set(key, ++sequence);
      sweep(key);
    },
    reset() {
      generation++;
      floors.clear();
    },
  };
}

const tsMillis = (ts: SlackTs) => Number(ts.slice(0, -7)) * 1_000;

const sameStatus = (a: SlackConnectionStatus, b: SlackConnectionStatus) =>
  JSON.stringify(a) === JSON.stringify(b);

function visibleRows(rows: Rows): Array<SlackRow> {
  return [...rows.values()]
    .filter((entry) => !entry.dismissed)
    .map((entry) => entry.row)
    .sort((a, b) => compareSlackTs(b.ts, a.ts));
}

function prune(rows: Map<string, Entry>, now: number): Array<string> {
  const dropped: Array<string> = [];
  for (const [key, entry] of rows) {
    if (tsMillis(entry.row.ts) < now - ROW_MAX_AGE_MS) dropped.push(key);
  }
  for (const key of dropped) rows.delete(key);
  if (rows.size > ROW_LIMIT) {
    const oldest = [...rows.values()]
      .sort((a, b) => compareSlackTs(a.row.ts, b.row.ts))
      .slice(0, rows.size - ROW_LIMIT);
    for (const { row } of oldest) {
      rows.delete(row.key);
      dropped.push(row.key);
    }
  }
  return dropped;
}

const survive =
  <A>(message: string, fallback: A) =>
  (effect: Effect.Effect<A>): Effect.Effect<A> =>
    Effect.catchCauseIf(
      effect,
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning(message, { cause: Cause.pretty(cause) }).pipe(Effect.as(fallback)),
    );

export const make = Effect.fn("SlackActivity.make")(function* (options: {
  readonly command: Effect.Effect<string>;
}) {
  const gateway = yield* SlackGateway;
  const source = yield* SlackEventSource;
  const directory = yield* SlackDirectory;
  const budget = yield* SlackSearchBudget;
  const store = yield* SlackLocalState;
  const localCopy = yield* SlackStore;
  const scope = yield* Effect.scope;

  const events = yield* PubSub.sliding<{
    readonly sequence: number;
    readonly event: SlackStreamEvent;
  }>(EVENT_BACKLOG);
  const sequencing = yield* Semaphore.make(1);
  let published = 0;
  const identity = yield* SubscriptionRef.make<SlackIdentity | undefined>(undefined);
  const status = yield* Ref.make<SlackConnectionStatus>({ _tag: "reconnecting" });
  const settled = yield* Ref.make(yield* Deferred.make<void>());
  const rows = yield* Ref.make<Rows>(new Map());
  const loop = yield* Ref.make<Fiber.Fiber<void> | undefined>(undefined);
  const restarts = yield* Semaphore.make(1);
  let confirmed: SlackIdentity | undefined;

  const publish = (event: SlackStreamEvent) =>
    sequencing.withPermits(1)(
      Effect.suspend(() => PubSub.publish(events, { sequence: ++published, event })),
    );

  const setStatus = Effect.fnUntraced(function* (
    next: SlackConnectionStatus,
    settles: boolean = true,
  ) {
    const changed = yield* Ref.modify(status, (current) => [!sameStatus(current, next), next]);
    if (changed) yield* publish({ _tag: "status", status: next });
    if (settles) yield* Deferred.succeed(yield* Ref.get(settled), undefined);
  });

  const setIdentity = Effect.fnUntraced(function* (next: SlackIdentity | undefined) {
    const current = yield* SubscriptionRef.get(identity);
    if (current?.userId === next?.userId && current?.teamId === next?.teamId) return;
    yield* SubscriptionRef.set(identity, next);
  });

  const withUnread = Effect.fnUntraced(function* (row: SlackRow, markers: Markers) {
    const seenTs = yield* store.seenTs(slackConversationKey(row.ref));
    return { row: { ...row, ...unreadFields(markers, seenTs, row.readable) }, markers };
  });

  /**
   * `insert` keeps an existing row; `update` touches only an existing row. `claim` runs inside the
   * atomic update once the mode allows the write, and returns false to refuse a superseded result.
   * Returns whether the write was claimed.
   */
  const upsert = Effect.fnUntraced(function* (
    entry: { readonly row: SlackRow; readonly markers: Markers },
    mode: "upsert" | "insert" | "update",
    claim: () => boolean = () => true,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const storedDismissed = yield* store.isDismissed(entry.row.key);
    const conversationKey = slackConversationKey(entry.row.ref);
    const seenTs =
      entry.markers.slackCount === undefined ? undefined : yield* store.seenTs(conversationKey);
    const outcome = yield* Ref.modify(
      rows,
      (
        current,
      ): [
        {
          applied: boolean;
          shown: SlackRow | undefined;
          dropped: Array<string>;
          aligned: Array<SlackRow>;
        },
        Rows,
      ] => {
        const existing = current.get(entry.row.key);
        if (
          (mode === "insert" && existing !== undefined) ||
          (mode === "update" && existing === undefined) ||
          !claim()
        ) {
          return [{ applied: false, shown: undefined, dropped: [], aligned: [] }, current];
        }
        const next = new Map(current);
        next.set(entry.row.key, { ...entry, dismissed: existing?.dismissed ?? storedDismissed });
        const dropped = prune(next, now).filter((key) => {
          const previous = current.get(key);
          return previous !== undefined && !previous.dismissed;
        });
        const aligned =
          entry.markers.slackCount === undefined || !next.has(entry.row.key)
            ? []
            : alignUnreadCounts(next, conversationKey, seenTs);
        const kept = next.get(entry.row.key);
        return [
          {
            applied: true,
            shown: kept?.dismissed === false ? kept.row : undefined,
            dropped,
            aligned: aligned.filter((row) => row.key !== entry.row.key),
          },
          next,
        ];
      },
    );
    for (const key of outcome.dropped) yield* publish({ _tag: "activity-remove", key });
    for (const row of outcome.aligned) yield* publish({ _tag: "activity-upsert", row });
    if (outcome.shown !== undefined)
      yield* publish({ _tag: "activity-upsert", row: outcome.shown });
    return outcome.applied;
  });

  const remove = Effect.fnUntraced(function* (key: string) {
    const removed = yield* Ref.modify(rows, (current): [Entry | undefined, Rows] => {
      const existing = current.get(key);
      if (existing === undefined) return [undefined, current];
      const next = new Map(current);
      next.delete(key);
      return [existing, next];
    });
    if (removed !== undefined && !removed.dismissed)
      yield* publish({ _tag: "activity-remove", key });
  });

  const clearRows = Effect.fnUntraced(function* () {
    const cleared = yield* Ref.getAndSet(rows, new Map());
    for (const [key, entry] of cleared) {
      if (!entry.dismissed) yield* publish({ _tag: "activity-remove", key });
    }
  });

  const invalidateLists = Effect.fnUntraced(function* (tabs: ReadonlyArray<SlackListTab>) {
    yield* publish({ _tag: "lists-invalidated", tabs });
  });

  const authorOf = Effect.fnUntraced(function* (input: {
    readonly userId: string | undefined;
    readonly name: string | undefined;
    readonly isBot: boolean;
  }) {
    const id = Option.getOrUndefined(decodeUserId(input.userId));
    const name = input.name?.trim();
    if (name) {
      return {
        ...(id === undefined ? {} : { id }),
        name,
        isBot: input.isBot || id === SLACKBOT_ID,
      };
    }
    if (id !== undefined) return yield* directory.person(id);
    return input.isBot ? { name: null, isBot: true } : null;
  });

  const conversationInfo = (channelId: SlackChannelId) =>
    directory
      .conversation(channelId)
      .pipe(Effect.orElseSucceed((): SlackConversationInfo | undefined => undefined));

  const dmCount = (info: SlackConversationInfo | undefined) =>
    info?.summary.kind === "dm" || info?.summary.kind === "group-dm"
      ? knownSlackCount(info)
      : undefined;

  const readTriggerMessage = Effect.fn("SlackActivity.readTriggerMessage")(function* (
    trigger: SlackTrigger,
  ): Effect.fn.Return<TriggerRead | undefined> {
    const { channel, ts } = trigger.state;
    const threadTs = replyThreadTs(trigger);
    const response = yield* (
      threadTs === undefined
        ? gateway.call("slack_get_channel_history", {
            channel_id: channel,
            latest: tsAfter(ts),
            limit: 1,
            resolve_names: true,
          })
        : gateway.call("slack_get_thread_replies", {
            channel_id: channel,
            thread_ts: threadTs,
            oldest: tsBefore(ts),
            limit: 1,
            resolve_names: true,
          })
    ).pipe(
      Effect.retry({
        schedule: Schedule.exponential(TRIGGER_READ_RETRY_BASE),
        times: TRIGGER_READ_RETRIES,
        while: (error) => TRANSIENT_READ_REASONS.has(error.reason),
      }),
      Effect.result,
    );

    if (Result.isFailure(response)) {
      const error = response.failure;
      if (error.reason === "not-found") return { _tag: "Refused" };
      yield* Effect.logWarning("Could not read a Slack message a live event named.", {
        channel,
        reason: error.reason,
      });
      return undefined;
    }

    const messages: ReadonlyArray<HistoryMessage> = response.success.messages ?? [];
    const message = messages.find((candidate) => candidate.ts === ts);
    if (message === undefined) {
      yield* Effect.logDebug("Slack did not return the message a trigger named.", { channel });
      return undefined;
    }
    const parent =
      threadTs === undefined ? undefined : messages.find((candidate) => candidate.ts === threadTs);
    return { _tag: "Found", message, parent };
  });

  const rowFromTrigger = Effect.fnUntraced(function* (
    trigger: SlackTrigger,
    reason: SlackActivityReason | undefined,
    read: TriggerRead,
  ) {
    const { channel, ts } = trigger.state;
    const threadTs = replyThreadTs(trigger);
    const teamId = (yield* SubscriptionRef.get(identity))?.teamId;
    if (read._tag === "Refused") {
      const author = yield* authorOf({
        userId: trigger.state.author,
        name: undefined,
        isBot: false,
      });
      const row = unreadableRow({
        channelId: channel,
        ts,
        ...(threadTs === undefined ? {} : { threadTs }),
        teamId,
        ...(reason === undefined ? {} : { reason }),
        author,
      });
      return {
        entry: yield* withUnread(row, { latestTs: undefined, slackLastReadTs: undefined }),
        info: undefined,
      };
    }

    const { message, parent } = read;
    const author = yield* authorOf({
      userId: message.user,
      name: message.author_name,
      isBot: message.bot_id !== undefined,
    });
    const info = yield* conversationInfo(channel);
    const row = rowFromHistoryMessage({
      channelId: channel,
      message,
      teamId,
      info,
      author,
      seenTs: undefined,
      userNames: yield* mentionNames(directory, historyMessageText(message)),
      ...(reason === undefined ? {} : { reason }),
    });
    // A thread's read state is its parent's last_read; the channel's marker says nothing about it.
    const markers: Markers =
      threadTs === undefined
        ? {
            latestTs: ts,
            slackLastReadTs: info?.slackLastReadTs,
            slackCount: dmCount(info),
          }
        : {
            latestTs: ts,
            slackLastReadTs: Option.getOrUndefined(decodeTs(parent?.last_read)),
          };
    return { entry: yield* withUnread(row, markers), info };
  });

  const isStored = (channelId: SlackChannelId, ts: SlackTs, threadTs: SlackTs | undefined) =>
    localCopy
      .messages({ channelId, threadTs: threadTs ?? null, beforeTs: tsAfter(ts), limit: 1 })
      .pipe(Effect.map((rows) => rows[0]?.ts === ts));

  const conversationFromDirectory = Effect.fnUntraced(function* (
    channelId: SlackChannelId,
    known: SlackConversationInfo | undefined,
    now: number,
  ) {
    const info = known ?? (yield* conversationInfo(channelId));
    if (info === undefined || info.degraded || !info.readable) return undefined;
    const conversation: SlackStoredConversation = {
      id: channelId,
      kind: info.summary.kind,
      name: info.summary.name,
      topic: info.topic ?? null,
      teamId: info.summary.teamId ?? (yield* SubscriptionRef.get(identity))?.teamId ?? null,
      dmUserId: null,
      lastReadTs: info.slackLastReadTs ?? null,
      unreadCount: info.unreadCountDisplay ?? null,
      latestTs: info.latestTs ?? null,
      readable: info.readable,
      updatedAt: now,
    };
    return conversation;
  });

  // The user's own message reads the conversation, as posting does in Slack. `updatedAt` stays
  // the time the details were fetched, so a list refresh still renews them.
  const noteTopLevelMessage = Effect.fnUntraced(function* (
    trigger: SlackTrigger,
    message: HistoryMessage,
    info: SlackConversationInfo | undefined,
    fromMe: boolean,
    now: number,
  ) {
    const { channel, ts } = trigger.state;
    const stored = (yield* localCopy.conversations([channel])).get(channel);
    const base = stored ?? (yield* conversationFromDirectory(channel, info, now));
    const typed =
      trigger.state.channel_type === undefined
        ? undefined
        : KIND_FOR_CHANNEL_TYPE[trigger.state.channel_type];
    const kind = typed ?? base?.kind ?? conversationKindFromId(channel);
    if (base === undefined || (stored !== undefined && !isNewer(ts, stored.latestTs))) return kind;
    const newer = isNewer(ts, base.latestTs);
    const unreadCount =
      base.unreadCount === null || !newer
        ? base.unreadCount
        : fromMe
          ? 0
          : isNewer(ts, base.lastReadTs)
            ? base.unreadCount + 1
            : base.unreadCount;
    yield* localCopy.upsertConversations([
      {
        ...base,
        dmUserId: base.dmUserId ?? (kind === "dm" && !fromMe ? (message.user ?? null) : null),
        latestTs: newer ? ts : base.latestTs,
        lastReadTs: fromMe && isNewer(ts, base.lastReadTs) ? ts : base.lastReadTs,
        unreadCount,
      },
    ]);
    return kind;
  });

  const advanceListEntry = Effect.fnUntraced(function* (
    entry: Omit<SlackStoredListEntry, "sortTs"> & { readonly sortTs: SlackTs },
    options: { readonly onlyExisting: boolean },
  ) {
    const { entries } = yield* localCopy.listEntries(entry.tab);
    const existing = entries.find(
      (candidate) =>
        candidate.channelId === entry.channelId && candidate.threadTs === entry.threadTs,
    );
    if (existing === undefined ? options.onlyExisting : !isNewer(entry.sortTs, existing.sortTs)) {
      return;
    }
    yield* localCopy.upsertListEntries([{ ...entry, reason: existing?.reason ?? entry.reason }]);
  });

  const isThreadMember = Effect.fnUntraced(function* (
    trigger: SlackTrigger,
    threadTs: SlackTs,
    read: Extract<TriggerRead, { _tag: "Found" }>,
    me: SlackUserId | undefined,
  ) {
    if (trigger.state.reasons?.includes("thread")) return true;
    if (me === undefined) return false;
    if (read.message.user === me) return true;
    if (read.parent !== undefined) {
      return read.parent.user === me || (read.parent.reply_users ?? []).includes(me);
    }
    const stored = yield* localCopy.messages({
      channelId: trigger.state.channel,
      threadTs,
      beforeTs: tsAfter(threadTs),
      limit: 1,
    });
    const parent = stored.find((candidate) => candidate.ts === threadTs);
    return parent !== undefined && (parent.userId === me || parent.replyUserIds.includes(me));
  });

  // A channel message joins `channels` only where the channel is already listed. `info` is the
  // conversation as already read for this message's row, so the directory is not asked twice.
  const writeToLocalCopy = Effect.fn("SlackActivity.writeToLocalCopy")(
    function* (
      trigger: SlackTrigger,
      read: Extract<TriggerRead, { _tag: "Found" }>,
      info: SlackConversationInfo | undefined,
    ) {
      const { channel, ts } = trigger.state;
      const threadTs = replyThreadTs(trigger);
      const now = yield* Clock.currentTimeMillis;
      const me = (yield* SubscriptionRef.get(identity))?.userId;
      yield* localCopy.upsertMessages(
        [read.parent, read.message].flatMap((message) => {
          const stored =
            message === undefined ? undefined : storedMessageFromHistory(channel, message, now);
          return stored === undefined ? [] : [stored];
        }),
      );
      if (threadTs !== undefined) {
        const member = yield* isThreadMember(trigger, threadTs, read, me);
        return yield* advanceListEntry(
          { tab: "threads", channelId: channel, threadTs, sortTs: ts, reason: "thread" },
          { onlyExisting: !member },
        );
      }
      const kind = yield* noteTopLevelMessage(
        trigger,
        read.message,
        info,
        read.message.user === me,
        now,
      );
      const direct = kind === "dm" || kind === "group-dm";
      yield* advanceListEntry(
        {
          tab: direct ? "dms" : "channels",
          channelId: channel,
          threadTs: null,
          sortTs: ts,
          reason: direct ? "dm" : null,
        },
        { onlyExisting: !direct },
      );
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not write a Slack message to the local copy.", {
        operation: error.operation,
      }),
    ),
  );

  const rowFromSearch = Effect.fnUntraced(function* (
    message: SearchMessage,
    teamId: SlackTeamId | undefined,
  ) {
    const channelId = decodeChannelId(message.channel_id);
    const ts = decodeTs(message.message_ts);
    if (Option.isNone(channelId) || Option.isNone(ts)) return undefined;
    const key = slackMessageKey(channelId.value, ts.value);
    if ((yield* Ref.get(rows)).has(key) || (yield* store.isDismissed(key))) return undefined;
    const author = yield* authorOf({
      userId: message.author_user_id,
      name: message.author_name,
      isBot: message.is_author_bot ?? false,
    });
    const info = yield* conversationInfo(channelId.value);
    const row = rowFromSearchMessage({
      message,
      teamId,
      info,
      author,
      seenTs: undefined,
      userNames: yield* mentionNames(directory, searchMessageText(message)),
      reason: channelId.value.startsWith("D") ? "dm" : "mention",
    });
    return yield* withUnread(row, {
      latestTs: row.ts,
      slackLastReadTs: info?.slackLastReadTs,
      slackCount: row.ref.threadTs === undefined ? dmCount(info) : undefined,
    });
  });

  const catchUp = Effect.fn("SlackActivity.catchUp")(function* (
    since: number,
    who: SlackIdentity,
    claim: (key: string) => boolean,
  ) {
    const searchOnce = (channelTypes: ReadonlyArray<(typeof ALL_CHANNEL_TYPES)[number]>) =>
      budget.acquire.pipe(
        Effect.andThen(() =>
          gateway
            .call("slack_search", {
              query: `<@${who.userId}>`,
              channel_types: channelTypes,
              after: Math.floor(since / 1_000),
              sort: "timestamp",
              limit: CATCH_UP_LIMIT,
            })
            .pipe(
              Effect.tapError((error) =>
                error.reason === "rate-limited" && error.retryAfterSeconds !== undefined
                  ? budget.reportRateLimited(error.retryAfterSeconds)
                  : Effect.void,
              ),
            ),
        ),
      );
    const response = yield* searchOnce(ALL_CHANNEL_TYPES).pipe(
      // Group DMs need a scope some gateway accounts lack; the other channel types still work.
      Effect.catchIf(
        (error) => error.reason === "missing-scope",
        () => searchOnce(CHANNEL_TYPES_WITHOUT_MPIM),
      ),
      Effect.result,
    );
    if (Result.isFailure(response)) {
      const error = response.failure;
      if (error.reason === "rate-limited") {
        yield* Effect.logInfo("Skipped the Slack catch-up search: Slack search is rate-limited.", {
          retryAfterSeconds: error.retryAfterSeconds,
        });
      } else {
        yield* Effect.logWarning("The Slack catch-up search failed.", { reason: error.reason });
      }
      return;
    }
    const messages = response.success.results?.messages ?? [];
    yield* Effect.forEach(
      messages,
      (message) =>
        rowFromSearch(message, who.teamId).pipe(
          Effect.flatMap((entry) =>
            entry === undefined ? Effect.void : upsert(entry, "insert", () => claim(entry.row.key)),
          ),
        ),
      { concurrency: READ_CONCURRENCY, discard: true },
    );
  });

  const runLoop = Effect.gen(function* () {
    const catchUps = yield* FiberSet.make<void>();
    const readers = yield* FiberSet.make<void>();
    const permits = yield* Semaphore.make(READ_CONCURRENCY);
    const fence = makeFence();
    const reading = new Map<string, Set<ReadToken>>();
    let pendingCatchUp: number | undefined;
    const startCatchUp = Effect.fnUntraced(function* (since: number, who: SlackIdentity) {
      const ticket = fence.beginCatchUp();
      yield* FiberSet.run(catchUps)(
        catchUp(since, who, (key) => fence.claim(key, ticket)).pipe(
          survive<void>("The Slack catch-up failed.", undefined),
          Effect.ensuring(Effect.sync(() => fence.endCatchUp())),
        ),
      );
    });

    const pendingRead = (key: string): ReadToken | undefined => {
      let newest: ReadToken | undefined;
      for (const token of reading.get(key) ?? []) {
        if (
          fence.admits(key, token.ticket) &&
          (newest === undefined || token.ticket.seq > newest.ticket.seq)
        ) {
          newest = token;
        }
      }
      return newest;
    };

    const forget = (channelId: SlackChannelId, ts: SlackTs) =>
      localCopy.removeMessage(channelId, ts).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove a Slack message from the local copy.", {
            operation: error.operation,
          }),
        ),
      );

    // Without a plan the read only refreshes the local copy.
    const readAndApply = Effect.fnUntraced(function* (
      trigger: SlackTrigger,
      plan: ReadPlan | undefined,
      ticket: Ticket,
    ) {
      const { channel, ts } = trigger.state;
      const read = yield* readTriggerMessage(trigger);
      if (read === undefined) return;
      const key = slackMessageKey(channel, ts);
      let claimed: boolean | undefined;
      let info: SlackConversationInfo | undefined;
      if (plan !== undefined) {
        const row = yield* rowFromTrigger(trigger, plan.reason, read);
        info = row.info;
        const applied = yield* upsert(row.entry, plan.mode, () => {
          claimed = fence.claim(key, ticket);
          return claimed;
        });
        if (applied && plan.mode !== "update") yield* directory.invalidateConversation(channel);
      }
      // A deletion, a newer read or an account change since this read began supersedes it.
      const current = claimed ?? fence.admits(key, ticket);
      if (current && read._tag === "Found") yield* writeToLocalCopy(trigger, read, info);
    });

    const startRead = Effect.fnUntraced(function* (
      trigger: SlackTrigger,
      plan: ReadPlan | undefined,
    ) {
      const key = slackMessageKey(trigger.state.channel, trigger.state.ts);
      yield* permits.take(1);
      const ticket = fence.issue(key);
      // Only Activity reads are pending reads: a later trigger may still need a row for this key.
      const token: ReadToken | undefined =
        plan === undefined ? undefined : { ticket, reasons: plan.reasons };
      const tokens = reading.get(key) ?? new Set();
      if (token !== undefined) {
        tokens.add(token);
        reading.set(key, tokens);
      }
      const finish = Effect.suspend(() => {
        if (token !== undefined) tokens.delete(token);
        if (tokens.size === 0 && reading.get(key) === tokens) reading.delete(key);
        fence.settle(key);
        return permits.release(1);
      });
      yield* FiberSet.run(readers)(
        readAndApply(trigger, plan, ticket).pipe(
          survive<void>("Could not handle a Slack trigger.", undefined),
          Effect.ensuring(finish),
        ),
      );
    });

    // Refreshes have their own queue and permits, so a busy channel cannot hold up mention and DM
    // handling. A full queue drops the refresh and forgets the conversation's history sync, so its
    // next read fetches the newest page again; the contiguous mark alone would never refetch an edit.
    const refreshes = yield* Queue.dropping<{
      readonly trigger: SlackTrigger;
      readonly ticket: Ticket;
    }>(LOCAL_COPY_REFRESH_BACKLOG);
    const refreshPermits = yield* Semaphore.make(READ_CONCURRENCY);
    let overflowing = false;
    yield* Queue.take(refreshes).pipe(
      Effect.flatMap(({ trigger, ticket }) =>
        Effect.gen(function* () {
          overflowing = false;
          yield* refreshPermits.take(1);
          yield* FiberSet.run(readers)(
            readAndApply(trigger, undefined, ticket).pipe(
              survive<void>("Could not refresh the Slack local copy.", undefined),
              Effect.ensuring(
                Effect.suspend(() => {
                  fence.settle(slackMessageKey(trigger.state.channel, trigger.state.ts));
                  return refreshPermits.release(1);
                }),
              ),
            ),
          );
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    // A new message is fetched when the local copy lacks it; an edit only when it has it.
    const refreshLocalCopy = Effect.fnUntraced(function* (trigger: SlackTrigger) {
      const { kind, channel, ts } = trigger.state;
      if (kind !== "message" && kind !== "message_changed") return;
      const stored = yield* isStored(channel, ts, replyThreadTs(trigger)).pipe(
        Effect.orElseSucceed(() => false),
      );
      if (stored === (kind === "message")) return;
      const key = slackMessageKey(channel, ts);
      const ticket = fence.issue(key);
      const queued = yield* Queue.offer(refreshes, { trigger, ticket });
      if (queued) return;
      fence.settle(key);
      if (!overflowing) {
        overflowing = true;
        yield* Effect.logWarning("Slack local copy refreshes are backed up; dropping them", {
          channel,
        });
      }
      yield* localCopy
        .clearHistorySync({ channelId: channel, threadTs: replyThreadTs(trigger) ?? null })
        .pipe(Effect.ignoreCause({ log: true }));
    });

    const dispatchTrigger = Effect.fnUntraced(function* (trigger: SlackTrigger) {
      const { kind, channel, ts } = trigger.state;
      const reasons = trigger.state.reasons ?? [];
      const key = slackMessageKey(channel, ts);
      if (kind === "message_deleted" || reasons.includes("unmentioned")) {
        fence.remove(key);
        yield* remove(key);
        return yield* kind === "message_deleted" ? forget(channel, ts) : refreshLocalCopy(trigger);
      }
      if (kind !== "message" && kind !== "message_changed") return;
      const entry = (yield* Ref.get(rows)).get(key);
      const pending = pendingRead(key);
      if (kind === "message_changed") {
        // A running catch-up may insert this message from a search taken before the edit.
        const mayBeInCatchUp =
          fence.catchingUp() && READ_REASONS.some((candidate) => reasons.includes(candidate));
        if (
          entry?.dismissed === true ||
          (entry === undefined && pending === undefined && !mayBeInCatchUp) ||
          (entry === undefined && (yield* store.isDismissed(key)))
        ) {
          return yield* refreshLocalCopy(trigger);
        }
        const merged = [...(entry === undefined ? (pending?.reasons ?? []) : []), ...reasons];
        const reason = READ_REASONS.find((candidate) => merged.includes(candidate));
        return yield* startRead(
          trigger,
          entry === undefined
            ? { reason, reasons: merged, mode: "upsert" }
            : { reason: reason ?? entry.row.reason, reasons, mode: "update" },
        );
      }
      if (pending !== undefined || (yield* store.isDismissed(key))) return;
      const reason = READ_REASONS.find((candidate) => reasons.includes(candidate));
      if (entry !== undefined || reason === undefined) return yield* refreshLocalCopy(trigger);
      yield* startRead(trigger, { reason, reasons, mode: "upsert" });
    });

    const apply = (signal: SlackLiveEvents.SlackLiveSignal): Effect.Effect<void> => {
      switch (signal._tag) {
        case "Trigger":
          return dispatchTrigger(signal.trigger);
        case "Cursor":
          return store.saveStreamCursor(signal.cursor);
        case "CatchUp":
          // The catch-up signal precedes the snapshot that names the user, so it waits for Connected.
          return Effect.gen(function* () {
            const current = yield* Ref.get(status);
            const who = yield* SubscriptionRef.get(identity);
            if (current._tag === "connected" && who !== undefined) {
              return yield* startCatchUp(signal.since, who);
            }
            pendingCatchUp = Math.min(pendingCatchUp ?? signal.since, signal.since);
          });
        case "Connected":
          return Effect.gen(function* () {
            const who = { userId: signal.userId, teamId: signal.teamId };
            // A copy that cannot be tied to this account must not be served, so a failure stops here.
            yield* localCopy.claimOwner(who).pipe(Effect.orDie);
            const previous = confirmed;
            confirmed = who;
            if (
              previous !== undefined &&
              (previous.userId !== who.userId || previous.teamId !== who.teamId)
            ) {
              fence.reset();
              yield* clearRows();
              yield* invalidateLists(ALL_TABS);
            }
            yield* setIdentity(who);
            yield* setStatus({
              _tag: "connected",
              userId: signal.userId,
              ...(signal.teamId === undefined ? {} : { teamId: signal.teamId }),
            });
            if (pendingCatchUp !== undefined) {
              const since = pendingCatchUp;
              pendingCatchUp = undefined;
              yield* startCatchUp(since, who);
            }
          });
        case "Reconnecting":
          return Effect.gen(function* () {
            const who = yield* SubscriptionRef.get(identity);
            yield* setStatus({
              _tag: "reconnecting",
              ...(who === undefined ? {} : { userId: who.userId }),
              ...(who?.teamId === undefined ? {} : { teamId: who.teamId }),
              retryAt: DateTime.formatIso(DateTime.makeUnsafe(signal.retryAt)),
            });
          });
        case "Stopped":
          return Effect.gen(function* () {
            yield* setIdentity(undefined);
            yield* setStatus({
              _tag: "not-connected",
              reason: signal.reason,
              command: yield* options.command,
            });
          });
      }
    };

    const cursor = yield* store.streamCursor;
    yield* SlackLiveEvents.run(cursor, {
      catchUpOnFirstConnect: (yield* Ref.get(rows)).size === 0,
    }).pipe(
      Stream.provideService(SlackGateway, gateway),
      Stream.provideService(SlackEventSource, source),
      Stream.runForEach((signal) =>
        apply(signal).pipe(survive<void>("Could not apply a Slack live event.", undefined)),
      ),
    );
  }).pipe(Effect.scoped);

  const startLoop = Effect.gen(function* () {
    const fiber = yield* Effect.forkIn(runLoop, scope);
    yield* Ref.set(loop, fiber);
  });

  const awaitSettled = Effect.gen(function* () {
    yield* Deferred.await(yield* Ref.get(settled)).pipe(Effect.timeoutOption(SETTLE_WAIT));
  });

  const restart = restarts
    .withPermits(1)(
      Effect.gen(function* () {
        const previous = yield* Ref.get(loop);
        if (previous !== undefined) yield* Fiber.interrupt(previous);
        yield* Ref.set(settled, yield* Deferred.make<void>());
        const who = yield* SubscriptionRef.get(identity);
        yield* setStatus(
          {
            _tag: "reconnecting",
            ...(who === undefined ? {} : { userId: who.userId }),
            ...(who?.teamId === undefined ? {} : { teamId: who.teamId }),
          },
          false,
        );
        yield* startLoop;
        yield* awaitSettled;
        return yield* Ref.get(status);
      }),
    )
    .pipe(Effect.withSpan("SlackActivity.restart"));

  const snapshot: Effect.Effect<SlackStreamEvent> = Effect.gen(function* () {
    return {
      _tag: "snapshot",
      status: yield* Ref.get(status),
      activity: visibleRows(yield* Ref.get(rows)),
    };
  });

  // A subscriber that lags past EVENT_BACKLOG loses its oldest events; the sequence gap tells it so,
  // and it resumes from a fresh snapshot with every list marked stale.
  const eventStream: Stream.Stream<SlackStreamEvent> = Stream.unwrap(
    Effect.gen(function* () {
      yield* awaitSettled;
      const { subscription, next } = yield* sequencing.withPermits(1)(
        Effect.gen(function* () {
          return { subscription: yield* PubSub.subscribe(events), next: published + 1 };
        }),
      );
      let expected = next;
      const live = Stream.fromSubscription(subscription).pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (item) {
            const lagged = item.sequence !== expected;
            expected = item.sequence + 1;
            if (!lagged) return [item.event];
            const resync: SlackStreamEvent = { _tag: "lists-invalidated", tabs: ALL_TABS };
            return [yield* snapshot, resync, item.event];
          }),
        ),
        Stream.flattenIterable,
      );
      return Stream.concat(Stream.fromEffect(snapshot), live);
    }),
  );

  const recompute = Effect.fnUntraced(function* (ref: SlackConversationRef) {
    const conversationKey = slackConversationKey(ref);
    const seenTs = yield* store.seenTs(conversationKey);
    const changed = yield* Ref.modify(rows, (current): [Array<SlackRow>, Rows] => {
      const next = new Map(current);
      const shown: Array<SlackRow> = [];
      for (const [key, entry] of current) {
        if (slackConversationKey(entry.row.ref) !== conversationKey) continue;
        const fields = unreadFields(entry.markers, seenTs, entry.row.readable);
        if (fields.unread === entry.row.unread && fields.unreadCount === entry.row.unreadCount) {
          continue;
        }
        const updated = { ...entry, row: { ...entry.row, ...fields } };
        next.set(key, updated);
        if (!updated.dismissed) shown.push(updated.row);
      }
      return [shown, next];
    });
    for (const row of changed) yield* publish({ _tag: "activity-upsert", row });
    const tabs: ReadonlyArray<SlackListTab> =
      ref.threadTs !== undefined
        ? ["threads"]
        : ref.channelId.startsWith("D")
          ? ["dms"]
          : ref.channelId.startsWith("G")
            ? ["dms", "channels"]
            : ["channels"];
    yield* publish({ _tag: "lists-invalidated", tabs });
  });

  const markSeen = Effect.fn("SlackActivity.markSeen")(function* (input: SlackMarkSeenInput) {
    const conversationKey = slackConversationKey(input);
    yield* store.markSeen(conversationKey, input.ts);
    yield* recompute(input);
  });

  const markUnseen = Effect.fn("SlackActivity.markUnseen")(function* (input: SlackConversationRef) {
    const conversationKey = slackConversationKey(input);
    yield* store.clearSeen(conversationKey);
    yield* recompute(input);
  });

  const setDismissed = (key: string, dismissed: boolean) =>
    Ref.modify(rows, (current): [Entry | undefined, Rows] => {
      const existing = current.get(key);
      if (existing === undefined) return [undefined, current];
      const updated = { ...existing, dismissed };
      return [updated, new Map(current).set(key, updated)];
    });

  const dismiss = Effect.fn("SlackActivity.dismiss")(function* (input: SlackActivityKeyInput) {
    yield* store.dismiss(input.key);
    yield* setDismissed(input.key, true);
    yield* publish({ _tag: "activity-remove", key: input.key });
  });

  const undismiss = Effect.fn("SlackActivity.undismiss")(function* (input: SlackActivityKeyInput) {
    yield* store.undismiss(input.key);
    const restored = yield* setDismissed(input.key, false);
    if (restored !== undefined) yield* publish({ _tag: "activity-upsert", row: restored.row });
  });

  const relayChanges = Effect.fnUntraced(function* (changes: ReadonlyArray<SlackStoreChange>) {
    const latest = new Map<string, { ref: SlackConversationRef; latestTs: SlackTs }>();
    const tabs = new Set<SlackListTab>();
    for (const change of changes) {
      if (change._tag === "Lists") for (const tab of change.tabs) tabs.add(tab);
      if (change._tag !== "Messages") continue;
      const latestTs = Option.getOrUndefined(decodeTs(change.latestTs));
      if (latestTs === undefined) continue;
      for (const ref of changedConversations(change)) {
        const key = slackConversationKey(ref);
        const current = latest.get(key);
        if (current === undefined || compareSlackTs(latestTs, current.latestTs) > 0) {
          latest.set(key, { ref, latestTs });
        }
      }
    }
    for (const { ref, latestTs } of latest.values()) {
      yield* publish({ _tag: "conversation-changed", ref, latestTs });
    }
    if (tabs.size > 0) {
      yield* publish({ _tag: "lists-invalidated", tabs: ALL_TABS.filter((tab) => tabs.has(tab)) });
    }
  });

  const storeChanges = yield* Queue.unbounded<SlackStoreChange>();
  yield* localCopy.changes.pipe(
    Stream.runForEach((change) => Queue.offer(storeChanges, change)),
    Effect.forkIn(scope),
  );
  // The window opens at the first change, so a burst of writes reaches clients as one batch.
  yield* Queue.take(storeChanges).pipe(
    Effect.tap(() => Effect.sleep(CHANGE_WINDOW)),
    Effect.flatMap((first) =>
      Queue.clear(storeChanges).pipe(Effect.map((rest) => [first, ...rest])),
    ),
    Effect.flatMap(relayChanges),
    Effect.forever,
    Effect.forkIn(scope),
  );

  yield* startLoop;

  return SlackActivity.of({
    status: Ref.get(status),
    events: eventStream,
    identity: SubscriptionRef.changes(identity),
    restart,
    markSeen,
    markUnseen,
    dismiss,
    undismiss,
  });
});

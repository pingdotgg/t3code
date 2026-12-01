import {
  isSlackUnread,
  compareSlackTs,
  type SlackActivityKeyInput,
  type SlackActivityReason,
  type SlackConnectionStatus,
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
  historyMessageText,
  knownSlackCount,
  rowFromHistoryMessage,
  rowFromSearchMessage,
  searchMessageText,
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
    readonly invalidations: Stream.Stream<ReadonlyArray<SlackListTab>>;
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
const TAB_FOR_REASON: Record<SlackActivityReason, SlackListTab> = {
  mention: "channels",
  dm: "dms",
  thread: "threads",
};

const decodeUserId = Schema.decodeUnknownOption(SlackUserId);
const decodeChannelId = Schema.decodeUnknownOption(SlackChannelId);
const decodeTs = Schema.decodeUnknownOption(SlackTs);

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
  const scope = yield* Effect.scope;

  const events = yield* PubSub.sliding<{
    readonly sequence: number;
    readonly event: SlackStreamEvent;
  }>(EVENT_BACKLOG);
  const sequencing = yield* Semaphore.make(1);
  let published = 0;
  const invalidations = yield* PubSub.unbounded<ReadonlyArray<SlackListTab>>();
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
    yield* PubSub.publish(invalidations, tabs);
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

  const rowFromTrigger = Effect.fn("SlackActivity.readTriggerMessage")(function* (
    trigger: SlackTrigger,
    reason: SlackActivityReason | undefined,
  ) {
    const { channel, ts } = trigger.state;
    const threadTs =
      trigger.state.thread_ts !== undefined && trigger.state.thread_ts !== ts
        ? trigger.state.thread_ts
        : undefined;
    const teamId = (yield* SubscriptionRef.get(identity))?.teamId;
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
      if (error.reason !== "not-found") {
        yield* Effect.logWarning("Could not read a Slack message for Activity.", {
          channel,
          reason: error.reason,
        });
        return undefined;
      }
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
      return yield* withUnread(row, { latestTs: undefined, slackLastReadTs: undefined });
    }

    const messages: ReadonlyArray<HistoryMessage> = response.success.messages ?? [];
    const message = messages.find((candidate) => candidate.ts === ts);
    if (message === undefined) {
      yield* Effect.logDebug("Slack did not return the message a trigger named.", { channel });
      return undefined;
    }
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
            slackLastReadTs: Option.getOrUndefined(
              decodeTs(messages.find((candidate) => candidate.ts === threadTs)?.last_read),
            ),
          };
    return yield* withUnread(row, markers);
  });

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

    const readAndApply = Effect.fnUntraced(function* (
      trigger: SlackTrigger,
      plan: ReadPlan,
      ticket: Ticket,
    ) {
      const { channel, ts } = trigger.state;
      const read = yield* rowFromTrigger(trigger, plan.reason);
      if (read === undefined) return;
      const key = slackMessageKey(channel, ts);
      const applied = yield* upsert(read, plan.mode, () => fence.claim(key, ticket));
      if (!applied || plan.mode === "update") return;
      const tabs = [
        ...new Set(
          READ_REASONS.filter((candidate) => plan.reasons.includes(candidate)).map(
            (candidate) => TAB_FOR_REASON[candidate],
          ),
        ),
      ];
      yield* directory.invalidateConversation(channel);
      yield* invalidateLists(tabs);
    });

    const dispatchTrigger = Effect.fnUntraced(function* (trigger: SlackTrigger) {
      const { kind, channel, ts } = trigger.state;
      const reasons = trigger.state.reasons ?? [];
      const key = slackMessageKey(channel, ts);
      if (kind === "message_deleted" || reasons.includes("unmentioned")) {
        fence.remove(key);
        return yield* remove(key);
      }
      const entry = (yield* Ref.get(rows)).get(key);
      const pending = pendingRead(key);
      let plan: ReadPlan;
      if (kind === "message_changed") {
        // A running catch-up may insert this message from a search taken before the edit.
        const mayBeInCatchUp =
          fence.catchingUp() && READ_REASONS.some((candidate) => reasons.includes(candidate));
        if (
          entry?.dismissed === true ||
          (entry === undefined && pending === undefined && !mayBeInCatchUp)
        ) {
          return;
        }
        if (entry === undefined && (yield* store.isDismissed(key))) return;
        const merged = [...(entry === undefined ? (pending?.reasons ?? []) : []), ...reasons];
        const reason = READ_REASONS.find((candidate) => merged.includes(candidate));
        plan =
          entry === undefined
            ? { reason, reasons: merged, mode: "upsert" }
            : { reason: reason ?? entry.row.reason, reasons, mode: "update" };
      } else {
        const reason = READ_REASONS.find((candidate) => reasons.includes(candidate));
        if (kind !== "message" || reason === undefined) return;
        if (entry !== undefined || pending !== undefined || (yield* store.isDismissed(key))) {
          return;
        }
        plan = { reason, reasons, mode: "upsert" };
      }
      yield* permits.take(1);
      const ticket = fence.issue(key);
      const token: ReadToken = { ticket, reasons: plan.reasons };
      const tokens = reading.get(key) ?? new Set();
      tokens.add(token);
      reading.set(key, tokens);
      const finish = Effect.suspend(() => {
        tokens.delete(token);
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

  yield* startLoop;

  return SlackActivity.of({
    status: Ref.get(status),
    events: eventStream,
    invalidations: Stream.fromPubSub(invalidations),
    identity: SubscriptionRef.changes(identity),
    restart,
    markSeen,
    markUnseen,
    dismiss,
    undismiss,
  });
});

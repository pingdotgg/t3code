import type {
  PingInbox,
  PingInboxEvent,
  PingInboxInput,
  PingInboxThread,
} from "@t3tools/contracts/pingInbox";
import {
  compareActivity,
  compareThreads,
  inboxPageSize,
  matchesActivity,
  type PingInboxPatch,
  unreadReplies,
} from "@t3tools/contracts/pingInbox";
import { pingStateValue, type PingStateEntries } from "@t3tools/contracts/pingState";
import type { TeamRelayChatEvent } from "@t3tools/contracts/teamRelayChat";
import * as Effect from "effect/Effect";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import type { RelayConnection, NostrFilter } from "../relayConnection.ts";
import * as Clock from "effect/Clock";
import type { TeamRelayChat } from "../TeamRelayChat.ts";
import { makeChatMessages } from "../chatMessages.ts";
import { KIND, tagValue, tagValues, threadRefsOf, type NostrEvent } from "../nostr.ts";
import { parseInviteReaction, reactionTarget } from "../threadInvites.ts";
import { isBookmarkEvent, isBookmarkReaction } from "./PingFilesBookmarks.ts";
import type { PingState } from "./PingState.ts";

const DAYS = 30 * 86400;
const PAGE = 5000;
const CHUNK = 500;
const HEX = /^[0-9a-f]{64}$/;
const rootOf = (event: NostrEvent) => threadRefsOf(event).rootId ?? event.id;
const groupOf = (event: NostrEvent) => tagValue(event, "h") ?? "";
const threadId = (event: NostrEvent) => groupOf(event) + ":" + rootOf(event);
const distinct = (events: readonly NostrEvent[]) => [
  ...new Map(events.map((e) => [e.id, e])).values(),
];
/** Channel bookmarks travel as messages and reactions, but nobody wrote or reacted to anything. */
const isBookmark = (event: NostrEvent) => isBookmarkEvent(event) || isBookmarkReaction(event);
const mentions = (event: NostrEvent, keys: ReadonlySet<string>) =>
  tagValues(event, "p").some((key) => keys.has(key));

/** Only kind 9 can supply excerpts. Both ends of a reaction or reply must be in the same group. */
function inboxOf(
  view: PingInboxInput["view"],
  me: string,
  keys: ReadonlySet<string>,
  groups: ReadonlySet<string>,
  state: PingStateEntries<"threads">,
  events: readonly NostrEvent[],
  channelReadAt: (id: string) => number,
  since: number,
): PingInbox {
  const messages = new Map<string, NostrEvent>();
  const automatic = new Set<string>();
  const replies = new Map<string, NostrEvent[]>();
  const eligible = events.filter((e) => groups.has(groupOf(e)));
  for (const event of eligible) {
    if (event.kind !== KIND.chat) continue;
    messages.set(event.id, event);
    const id = threadId(event);
    if (keys.has(event.pubkey) || mentions(event, keys)) automatic.add(id);
    if (rootOf(event) !== event.id) {
      const list = replies.get(id) ?? [];
      list.push(event);
      replies.set(id, list);
    }
  }
  const follows = (id: string) => pingStateValue(state, id)?.follow ?? automatic.has(id);
  const excerpt = (e: NostrEvent) => ({
    id: e.id,
    groupId: groupOf(e),
    author: e.pubkey,
    at: e.created_at * 1000,
    text: "",
    ...(threadRefsOf(e).alsoToChannel ? { alsoToChannel: true } : {}),
  });
  const activity: PingInboxEvent[] = [];
  const threads: PingInboxThread[] = [];
  for (const event of eligible) {
    const id = threadId(event);
    if (view === "threads") {
      if (event.kind !== KIND.chat || rootOf(event) !== event.id || !follows(id)) continue;
      const children = (replies.get(id) ?? []).map(excerpt).sort((a, b) => a.at - b.at);
      if (!children.length && !pingStateValue(state, id)?.follow) continue;
      const unread = unreadReplies(children, keys, state, id, channelReadAt(groupOf(event)));
      threads.push({
        ...excerpt(event),
        lastReplyAt: children.at(-1)?.at ?? event.created_at * 1000,
        replyCount: children.length,
        unreadCount: unread.length,
        replies: unread.slice(-3),
      });
      continue;
    }
    if (keys.has(event.pubkey) || event.created_at < since) continue;
    if (event.kind === KIND.chat) {
      const root = messages.get(rootOf(event));
      const inThread =
        rootOf(event) !== event.id && !!root && groupOf(root) === groupOf(event) && follows(id);
      const mention = mentions(event, keys);
      if (mention || inThread)
        activity.push({
          ...excerpt(event),
          kind: mention ? "mention" : "reply",
          target: event.id,
          rootId: rootOf(event),
          inThread,
        });
    } else if (event.kind === KIND.groupPutUser && mentions(event, keys)) {
      activity.push({ ...excerpt(event), kind: "invite", inThread: false });
    } else if (event.kind === KIND.reaction && !parseInviteReaction(event)) {
      const target = messages.get(reactionTarget(event) ?? "");
      if (
        !target ||
        !keys.has(target.pubkey) ||
        groupOf(target) !== groupOf(event) ||
        event.content.length > 64
      )
        continue;
      activity.push({
        ...excerpt(event),
        kind: "reaction",
        target: target.id,
        rootId: rootOf(target),
        reaction: event.content || "+",
        inThread: false,
      });
    }
  }
  return {
    me,
    activity: activity.sort(compareActivity),
    threads: threads.sort(compareThreads),
  };
}

const readThreads = (state: Pick<PingState["Service"], "read">) =>
  state.read("threads").pipe(
    Effect.catchIf(
      (e) => e.reason === "disabled",
      () => Effect.succeed<PingStateEntries<"threads">>({}),
    ),
  );

/** REQ has an inclusive, second-resolution until. Re-read the boundary second and deduplicate by id. */
const pages = Effect.fn("PingInbox.pages")(function* (
  connection: RelayConnection,
  filter: NostrFilter,
  since: number,
) {
  let until: number | undefined;
  const events = new Map<string, NostrEvent>();
  while (until === undefined || until >= since) {
    const page = yield* connection.query([
      { ...filter, since, limit: PAGE, ...(until === undefined ? {} : { until }) },
    ]);
    for (const e of page) events.set(e.id, e);
    if (page.length < PAGE) break;
    const oldest = Math.min(...page.map((e) => e.created_at));
    until = oldest === until ? oldest - 1 : oldest;
  }
  return [...events.values()];
});

const tagged = Effect.fn("PingInbox.tagged")(function* (
  connection: RelayConnection,
  kinds: number[],
  tag: string,
  values: string[],
  since: number,
) {
  const events: NostrEvent[] = [];
  for (let i = 0; i < values.length; i += CHUNK) {
    const batch = values.slice(i, i + CHUNK);
    const matches = yield* pages(connection, { kinds, [tag]: batch }, since);
    for (const event of matches) if (!isBookmark(event)) events.push(event);
  }
  return events;
});

/** NIP-29 puts also edit roles. Replay membership for groups with a possible invitation. */
const invitations = Effect.fn("PingInbox.invitations")(function* (
  connection: RelayConnection,
  own: Set<string>,
  candidates: NostrEvent[],
) {
  const groups = new Set(candidates.filter((e) => e.kind === KIND.groupPutUser).map(groupOf));
  if (!groups.size) return [];
  const changes = yield* tagged(
    connection,
    [KIND.groupCreate, KIND.groupPutUser, KIND.groupRemoveUser],
    "#p",
    [...own],
    0,
  );
  const self = yield* tagged(
    connection,
    [KIND.groupCreate, KIND.groupJoin, KIND.groupLeave],
    "authors",
    [...own],
    0,
  );
  const joined = new Set<string>();
  const invites: NostrEvent[] = [];
  for (const e of distinct([...changes, ...self]).sort((a, b) => a.created_at - b.created_at)) {
    const group = groupOf(e);
    if (!groups.has(group)) continue;
    if (e.kind === KIND.groupRemoveUser || e.kind === KIND.groupLeave) joined.delete(group);
    else {
      if (e.kind === KIND.groupPutUser && !joined.has(group)) invites.push(e);
      joined.add(group);
    }
  }
  return invites;
});

type Interested = (event: NostrEvent) => boolean;
function interested(
  view: PingInboxInput["view"],
  own: Set<string>,
  groups: Set<string>,
  roots: Set<string>,
  mine: Set<string>,
  known: Set<string>,
): Interested {
  return (event) => {
    if (event.kind === KIND.groupMembers)
      return groups.has(tagValue(event, "d") ?? "") || mentions(event, own);
    if (event.kind === KIND.threadGrant) return mentions(event, own);
    if (!groups.has(groupOf(event)) || isBookmark(event)) return false;
    switch (event.kind) {
      case KIND.chat:
        return own.has(event.pubkey) || mentions(event, own) || roots.has(rootOf(event));
      case KIND.reaction:
        return (
          view === "activity" &&
          !own.has(event.pubkey) &&
          (mine.has(reactionTarget(event) ?? "") || mentions(event, own))
        );
      case KIND.messageEdit:
        return known.has(tagValue(event, "d") ?? "");
      case KIND.deletion:
        return tagValues(event, "e").some((id) => known.has(id));
      default:
        return false;
    }
  };
}

/** Query all relevant ids in chunks. Saved roots can predate the reply window. */
export const read = Effect.fn("PingInbox.read")(function* (
  chat: Pick<TeamRelayChat["Service"], "personSession">,
  state: Pick<PingState["Service"], "read">,
  { view }: PingInboxInput,
  watch?: (filter: Interested) => void,
) {
  if (view === "activity") yield* state.read("activity");
  const threads = view === "threads" ? yield* state.read("threads") : yield* readThreads(state);
  const { connection, secretKey, me, keys, membership, channelReadAt } = yield* chat.personSession;
  const since = Math.max(0, Math.floor((yield* Clock.currentTimeMillis) / 1000) - DAYS);
  const own = new Set(yield* keys);
  const { members, shared } = yield* membership;
  const groups = new Set<string>();
  for (const list of members.values()) {
    for (const [name, ...aliases] of list.tags) {
      if (name === "keys" && aliases.includes(me)) for (const key of aliases) own.add(key);
    }
  }
  for (const [id, list] of members) if (!shared.has(id) && mentions(list, own)) groups.add(id);
  const posts = yield* tagged(connection, [KIND.chat], "authors", [...own], since);
  const taggedMe = yield* tagged(
    connection,
    view === "activity" ? [KIND.chat, KIND.groupPutUser, KIND.reaction] : [KIND.chat],
    "#p",
    [...own],
    since,
  );
  const seed = distinct([...posts, ...taggedMe]).filter((e) => groups.has(groupOf(e)));
  const roots = new Set<string>();
  for (const id of Object.keys(threads)) {
    const [group, root] = id.split(":");
    if (group && root && groups.has(group) && pingStateValue(threads, id)?.follow) roots.add(root);
  }
  const mine = new Set<string>();
  for (const event of seed) {
    if (event.kind !== KIND.chat) continue;
    if (own.has(event.pubkey)) mine.add(event.id);
    if (HEX.test(rootOf(event)) && pingStateValue(threads, threadId(event))?.follow !== false)
      roots.add(rootOf(event));
  }
  const replies = yield* tagged(connection, [KIND.chat], "#e", [...roots], since);
  const reactions =
    view === "activity" ? yield* tagged(connection, [KIND.reaction], "#e", [...mine], since) : [];
  const invites = yield* invitations(connection, own, seed);
  const known = new Set(seed.map((e) => e.id));
  const needed = new Set(roots);
  for (const e of seed) {
    const target = e.kind === KIND.reaction ? reactionTarget(e) : null;
    if (target && HEX.test(target)) needed.add(target);
  }
  const missing = yield* tagged(
    connection,
    [KIND.chat],
    "ids",
    [...needed].filter((id) => !known.has(id)),
    0,
  );
  const events = distinct([
    ...seed.filter((e) => e.kind !== KIND.groupPutUser),
    ...replies,
    ...reactions,
    ...missing,
    ...invites,
  ]).filter((e) => groups.has(groupOf(e)));
  for (const e of events) known.add(e.id);
  watch?.(interested(view, own, groups, roots, mine, known));
  const inbox = inboxOf(view, me, own, groups, threads, events, channelReadAt, since);
  // Project edits only for excerpts we actually send.
  const shown = new Set(inbox.activity.map((e) => e.target));
  for (const thread of inbox.threads) {
    shown.add(thread.id);
    for (const reply of thread.replies) shown.add(reply.id);
  }
  const messages = events.filter((e) => e.kind === KIND.chat && shown.has(e.id));
  const projector = makeChatMessages(connection, secretKey);
  const text = new Map<string, string>();
  for (let i = 0; i < messages.length; i += CHUNK) {
    const projected = yield* projector.project(messages.slice(i, i + CHUNK), false, true);
    for (const m of projected) text.set(m.id, m.content.trim().replace(/\s+/gu, " ").slice(0, 240));
  }
  return {
    me,
    activity: inbox.activity.map((item) => ({ ...item, text: text.get(item.target ?? "") ?? "" })),
    threads: inbox.threads.map((thread) => ({
      ...thread,
      text: text.get(thread.id) ?? "",
      replies: thread.replies.map((reply) => ({ ...reply, text: text.get(reply.id) ?? "" })),
    })),
  };
});

/** Use chat's participation check unless an explicit choice or an earlier mention decides it. */
export const notification = Effect.fn("PingInbox.notification")(function* (
  chat: Pick<TeamRelayChat["Service"], "personSession">,
  state: Pick<PingState["Service"], "read">,
  event: TeamRelayChatEvent,
) {
  if (event._tag !== "incoming" || !event.message.rootId || !event.key.startsWith("g:"))
    return event;
  const groupId = event.key.slice(2);
  const root = event.message.rootId;
  const entries = yield* state.read("threads");
  const choice = pingStateValue(entries, groupId + ":" + root)?.follow;
  if (choice !== undefined) return { ...event, inThread: choice };
  if (event.inThread) return event;
  const person = yield* chat.personSession;
  const mine = yield* person.keys;
  const mentions = yield* person.connection.query([
    { kinds: [KIND.chat], "#h": [groupId], ids: [root], "#p": mine, limit: 1 },
    { kinds: [KIND.chat], "#h": [groupId], "#e": [root], "#p": mine, limit: 1 },
  ]);
  return { ...event, inThread: mentions.some((e) => rootOf(e) === root) };
});

type Window = Omit<PingInboxPatch, "removed">;

function pageOf(
  inbox: PingInbox,
  input: PingInboxInput,
  subscriptionId: string,
  limit: number,
): Window {
  const bots = new Set(input.bots);
  const activity =
    input.filter && input.filter !== "all"
      ? inbox.activity.filter((item) => matchesActivity(item, input.filter, bots))
      : inbox.activity;
  return {
    me: inbox.me,
    subscriptionId,
    activity: activity.slice(0, limit),
    threads: inbox.threads.slice(0, limit),
    hasMore: Math.max(activity.length, inbox.threads.length) > limit,
  };
}

function difference(previous: Window | undefined, current: Window): PingInboxPatch | null {
  const prior = new Map(
    [...(previous?.activity ?? []), ...(previous?.threads ?? [])].map((item) => [item.id, item]),
  );
  const changed = (item: PingInboxEvent | PingInboxThread) => {
    const old = prior.get(item.id);
    prior.delete(item.id);
    return !Equal.equals(old, item);
  };
  const activity = current.activity.filter(changed);
  const threads = current.threads.filter(changed);
  if (
    !activity.length &&
    !threads.length &&
    !prior.size &&
    previous?.hasMore === current.hasMore &&
    previous.me === current.me
  )
    return null;
  return { ...current, activity, threads, removed: [...prior.keys()] };
}

const inboxKinds = new Set<number>([
  KIND.groupMembers,
  KIND.threadGrant,
  KIND.chat,
  KIND.reaction,
  KIND.messageEdit,
  KIND.deletion,
]);

/** A single live projection per view, with independent windows for each subscriber. */
function projection(
  chat: TeamRelayChat["Service"],
  state: PingState["Service"],
  view: PingInboxInput["view"],
) {
  return Stream.unwrap(
    Effect.gen(function* () {
      let ready = yield* Deferred.make<Interested>();
      let initial = true;
      const inbox = (event: NostrEvent | undefined) => {
        if (!event) return Effect.succeed(view === "threads");
        if (!inboxKinds.has(event.kind)) return Effect.succeed(false);
        // Wait on this inbox's subscriber only. Chat's bounded live queue holds subsequent
        // events while we discover which roots, messages and memberships actually matter.
        return Deferred.await(ready).pipe(Effect.map((relevant) => relevant(event)));
      };
      const live = chat.subscribe({ conversation: null, inbox }, { present: true }).pipe(
        Stream.filter((event) => event._tag === "overviewChanged"),
        Stream.map(() => undefined),
      );
      const synced = state.changes.pipe(
        Stream.filter(
          (event) =>
            event._tag === "snapshot" ||
            (event._tag === "changed" && event.docs.some((d) => d.doc === "threads")),
        ),
        Stream.map(() => undefined),
      );
      const refresh = yield* Stream.toQueue(Stream.merge(live, synced), {
        capacity: 1,
        strategy: "sliding",
      });
      return Stream.fromQueue(refresh).pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* () {
            // The initial snapshot starts immediately. Coalesce subsequent changes into one read.
            if (!initial) {
              yield* Effect.sleep("1 second");
              yield* Queue.clear(refresh);
              ready = yield* Deferred.make<Interested>();
            }
            initial = false;
            const person = yield* chat.personSession;
            let next: Interested = () => false;
            const value = yield* read(
              { personSession: Effect.succeed(person) },
              state,
              { view },
              (filter) => {
                next = filter;
              },
            );
            yield* Deferred.succeed(ready, next);
            return { connection: person.connection, value };
          }),
        ),
      );
    }),
  ).pipe(
    // Keep the live read across the gap between releasing one filter and mounting the next.
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1, idleTimeToLive: "500 millis" }),
  );
}

/** Each client pages its own open subscriptions. Reuse their last read until a real change arrives. */
export const make = Effect.fnUntraced(function* (
  chat: TeamRelayChat["Service"],
  state: PingState["Service"],
  nextId: Effect.Effect<string>,
) {
  const views = {
    activity: yield* projection(chat, state, "activity"),
    threads: yield* projection(chat, state, "threads"),
  };
  const open = new Map<string, { view: PingInboxInput["view"]; more: Queue.Queue<void> }>();
  const older = Effect.fn("PingInbox.older")(function* (subscriptionId: string) {
    const session = open.get(subscriptionId);
    if (!session)
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "Reopen this inbox to load older items.",
      });
    yield* state.read(session.view);
    yield* Queue.offer(session.more, undefined);
  });
  const changes = (input: PingInboxInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* state.read(input.view);
        const subscriptionId = yield* nextId;
        const more = yield* Queue.sliding<void>(1);
        yield* Effect.acquireRelease(
          Effect.sync(() => open.set(subscriptionId, { view: input.view, more })),
          () =>
            Effect.sync(() => {
              open.delete(subscriptionId);
            }),
        );
        const size = inboxPageSize(input.view);
        let limit = size;
        let cached: { connection: RelayConnection; value: PingInbox } | undefined;
        let previous: Window | undefined;
        return Stream.merge(views[input.view], Stream.fromQueue(more)).pipe(
          Stream.mapEffect(
            Effect.fnUntraced(function* (snapshot) {
              if (snapshot) cached = snapshot;
              else limit += size;
              // A reconnected session must never replay another connection's cached excerpts.
              if (!cached || (yield* chat.personSession).connection !== cached.connection)
                return null;
              const current = pageOf(cached.value, input, subscriptionId, limit);
              const change = difference(
                previous?.me === current.me ? previous : undefined,
                current,
              );
              previous = current;
              return change;
            }),
          ),
          Stream.filter((change) => change !== null),
        );
      }),
    );
  return { changes, older };
});

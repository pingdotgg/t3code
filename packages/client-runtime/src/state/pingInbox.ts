import {
  compareActivity,
  compareThreads,
  matchesActivity,
  unreadReplies,
  type PingInboxPatch,
  type PingInbox,
  type PingInboxEvent,
} from "@t3tools/contracts/pingInbox";
import {
  PING_STATE_IMPORTED_AT,
  pingStateValue,
  type PingStateChange,
  type PingThreadState,
  type PingStateEntries,
} from "@t3tools/contracts/pingState";
import type { TeamRelayChatMessage, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import type { PingDestination } from "./pingSidebar.ts";

export type ActivityFilter = "all" | "mentions" | "threads" | "reactions" | "apps";

export function inboxPeople(overview: TeamRelayChatOverview) {
  const mine = new Set([overview.me]);
  const bots = new Set<string>();
  for (const person of overview.people) {
    if (person.sameAs === overview.me) mine.add(person.pubkey);
    if (person.bot) bots.add(person.pubkey);
  }
  const groups = new Map(
    overview.channels.filter((c) => c.member && c.kind !== "t3_thread").map((c) => [c.groupId, c]),
  );
  return { mine, bots, groups };
}

export function participates(mine: ReadonlySet<string>, messages: readonly TeamRelayChatMessage[]) {
  return messages.some((m) => mine.has(m.author) || m.mentions?.some((key) => mine.has(key)));
}

export type ActivityRow =
  | PingInboxEvent
  | {
      kind: "reminder";
      id: string;
      at: number;
      text: string;
      conversationKey?: string;
      target?: string;
    };

export function activityRows(
  inbox: PingInbox,
  overview: TeamRelayChatOverview,
  filter: ActivityFilter,
  later: PingStateEntries<"later"> | null,
  now: number,
) {
  const { groups, bots, mine } = inboxPeople(overview);
  const rows: ActivityRow[] = inbox.activity.filter((e) => {
    if (!groups.has(e.groupId) || mine.has(e.author)) return false;
    return matchesActivity(e, filter, bots);
  });
  if (filter === "all" && later)
    for (const { id, value } of Object.values(later)) {
      if (value?.state !== "in_progress" || value.remindAt === undefined || value.remindAt > now)
        continue;
      const key = value.conversationKey;
      if (key && (!key.startsWith("g:") || !groups.has(key.slice(2)))) continue;
      rows.push({
        kind: "reminder",
        id: ("due:" + value.remindAt + ":" + id).slice(0, 200),
        at: value.remindAt,
        text: value.text ?? "",
        ...(key ? { conversationKey: key } : {}),
        ...(value.eventId ? { target: value.eventId } : {}),
      });
    }
  return rows.sort((a, b) => b.at - a.at);
}

export function threadRows(
  inbox: PingInbox,
  overview: TeamRelayChatOverview,
  entries: PingStateEntries<"threads">,
) {
  const { groups, mine } = inboxPeople(overview);
  return inbox.threads
    .flatMap((thread) => {
      const key = thread.groupId + ":" + thread.id;
      const state = pingStateValue(entries, key);
      const group = groups.get(thread.groupId);
      if (!group || state?.follow === false) return [];
      // The server applies channel cursors to the full thread. Only apply local thread reads to previews.
      const unread = unreadReplies(thread.replies, mine, entries, key, 0);
      const unreadCount =
        unread.length === thread.replies.length ? thread.unreadCount : unread.length;
      return [{ thread, key, unread, unreadCount, at: thread.lastReplyAt }];
    })
    .sort((a, b) => Number(b.unreadCount > 0) - Number(a.unreadCount > 0) || b.at - a.at);
}

/** Only import visits that predate enabling Threads. Later visits mustn't undo an unfollow. */
export function importVisits(
  visits: readonly PingDestination[],
  entries: PingStateEntries<"threads">,
) {
  return visits.flatMap(({ key, rootId }) => {
    if (!/^g:[a-z0-9_-]{1,64}$/.test(key) || !rootId || !/^[a-f0-9]{64}$/.test(rootId)) return [];
    const id = key.slice(2) + ":" + rootId;
    return Object.hasOwn(entries, id)
      ? []
      : [{ id, value: { follow: true }, expectedUpdatedAt: null }];
  });
}

type ThreadEntry = { value: PingThreadState; updatedAt: number } | null;
export function threadReadChange(id: string, entry: ThreadEntry, readAt: number) {
  if (entry?.updatedAt === PING_STATE_IMPORTED_AT)
    return { id: `read:${id}` as const, value: { readAt } };
  return { id, value: { ...entry?.value, readAt }, expectedUpdatedAt: entry?.updatedAt ?? null };
}

export async function saveThreadRead(
  id: string,
  at: number,
  current: () => ThreadEntry,
  save: (
    change: ReturnType<typeof threadReadChange>,
    retry: boolean,
  ) => Promise<"conflict" | "failed" | "saved">,
) {
  for (const retry of [true, false]) {
    const entry = current();
    if ((entry?.value.readAt ?? 0) >= at) return;
    if ((await save(threadReadChange(id, entry, at), retry)) !== "conflict") return;
  }
}

export function threadReadMark(
  entries: PingStateEntries<"threads">,
  now: number,
): PingStateChange<"threads">[] {
  return [{ id: "prefs", value: { readAt: Math.max(now, entries.prefs?.value?.readAt ?? 0) } }];
}

/** A local first visit can precede the arrival of read marks and unfollows from other devices. */
export function firstThreadVisit(
  visits: readonly PingDestination[],
  entries: PingStateEntries<"threads">,
  now: number,
) {
  return {
    doc: "threads",
    import: true,
    changes: [
      ...importVisits(visits, entries),
      ...(entries.prefs ? [] : threadReadMark(entries, now)),
    ],
  } as const;
}

export type InboxPage = Omit<PingInboxPatch, "removed">;

/** Each new subscription starts with a complete first page, even after a reconnect. */
export function applyInboxPatch(previous: InboxPage | undefined, patch: PingInboxPatch): InboxPage {
  const { me, subscriptionId, hasMore, activity, threads, removed } = patch;
  if (!previous || previous.subscriptionId !== subscriptionId || previous.me !== me)
    return { me, subscriptionId, hasMore, activity, threads };
  const replace = new Set([
    ...removed,
    ...activity.map((item) => item.id),
    ...threads.map((item) => item.id),
  ]);
  return {
    me,
    subscriptionId,
    hasMore,
    activity: [...previous.activity.filter((item) => !replace.has(item.id)), ...activity].sort(
      compareActivity,
    ),
    threads: [...previous.threads.filter((item) => !replace.has(item.id)), ...threads].sort(
      compareThreads,
    ),
  };
}

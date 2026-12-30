import { pingStateValue, type PingStateEntries, type PingStateUpdate } from "./pingState.ts";
import * as Schema from "effect/Schema";

export const PingInboxInput = Schema.Struct({
  view: Schema.Literals(["activity", "threads"]),
  filter: Schema.optionalKey(Schema.Literals(["all", "mentions", "threads", "reactions", "apps"])),
  /** The bot keys the client's existing chat overview identifies, for the Apps filter. */
  bots: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type PingInboxInput = typeof PingInboxInput.Type;

/** An excerpt only. Opening it fetches the current message through chat. Times are epoch ms. */
const Message = Schema.Struct({
  id: Schema.String,
  groupId: Schema.String,
  author: Schema.String,
  text: Schema.String,
  at: Schema.Number,
  alsoToChannel: Schema.optionalKey(Schema.Boolean),
});

export const PingInbox = Schema.Struct({
  me: Schema.String,
  activity: Schema.Array(
    Schema.Struct({
      ...Message.fields,
      kind: Schema.Literals(["mention", "reaction", "reply", "invite"]),
      rootId: Schema.optionalKey(Schema.String),
      target: Schema.optionalKey(Schema.String),
      reaction: Schema.optionalKey(Schema.String),
      inThread: Schema.Boolean,
    }),
  ),
  threads: Schema.Array(
    Schema.Struct({
      ...Message.fields,
      replyCount: Schema.Number,
      unreadCount: Schema.Number,
      lastReplyAt: Schema.Number,
      replies: Schema.Array(Message),
    }),
  ),
});
export type PingInbox = typeof PingInbox.Type;
export type PingInboxEvent = PingInbox["activity"][number];
export type PingInboxThread = PingInbox["threads"][number];

export const PingInboxOlder = Schema.Struct({ subscriptionId: Schema.String });
export const PingInboxPatch = Schema.Struct({
  ...PingInbox.fields,
  ...PingInboxOlder.fields,
  hasMore: Schema.Boolean,
  removed: Schema.Array(Schema.String),
});
export type PingInboxPatch = typeof PingInboxPatch.Type;
export const inboxPageSize = (view: PingInboxInput["view"]) => (view === "threads" ? 40 : 50);
export const compareActivity = (a: PingInboxEvent, b: PingInboxEvent) =>
  b.at - a.at || a.id.localeCompare(b.id);
export const compareThreads = (a: PingInboxThread, b: PingInboxThread) =>
  Number(b.unreadCount > 0) - Number(a.unreadCount > 0) ||
  b.lastReplyAt - a.lastReplyAt ||
  a.id.localeCompare(b.id);

export function matchesActivity(
  item: PingInboxEvent,
  filter: PingInboxInput["filter"],
  bots: ReadonlySet<string>,
) {
  switch (filter) {
    case "mentions":
      return item.kind === "mention";
    case "threads":
      return item.inThread;
    case "reactions":
      return item.kind === "reaction";
    case "apps":
      return bots.has(item.author);
    default:
      return true;
  }
}

export function activityRead(
  entries: PingStateEntries<"activity">,
  item: { id: string; at: number },
) {
  return (
    pingStateValue(entries, item.id)?.read ??
    item.at <= (pingStateValue(entries, "prefs")?.readAt ?? -1)
  );
}

export function readAll(entries: PingStateEntries<"activity">, now: number): PingStateUpdate {
  return {
    doc: "activity",
    changes: [
      {
        id: "prefs",
        value: { readAt: Math.max(now, pingStateValue(entries, "prefs")?.readAt ?? 0) },
      },
      ...Object.values(entries)
        .filter((entry) => entry.value && "read" in entry.value && !entry.value.read)
        .map(({ id }) => ({ id, value: null })),
    ],
  };
}

/** Own replies and the two thread read marks apply to every reply. Channel reads apply to broadcasts only. */
export function unreadReplies<T extends { at: number; author: string; alsoToChannel?: boolean }>(
  replies: readonly T[],
  mine: ReadonlySet<string>,
  entries: PingStateEntries<"threads">,
  id: string,
  channelReadAt: number,
) {
  let readAt = Math.max(
    entries.prefs?.value?.readAt ?? 0,
    entries[id]?.value?.readAt ?? 0,
    entries["read:" + id]?.value?.readAt ?? 0,
  );
  for (const reply of replies) if (mine.has(reply.author)) readAt = Math.max(readAt, reply.at);
  return replies.filter(
    (reply) => reply.at > readAt && (!reply.alsoToChannel || reply.at > channelReadAt),
  );
}

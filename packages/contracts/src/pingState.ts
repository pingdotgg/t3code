import * as Schema from "effect/Schema";

import type { PingFeature, PingFeatures } from "./pingFeatures.ts";
import { MessagingDoNotDisturbFromStatus } from "./settings.ts";
import { TeamRelayAttachment, TeamRelayGroupMention } from "./teamRelayChat.ts";

/**
 * Ping state: what a person sets up for themselves in Ping (sections, saved items, drafts…),
 * synced between their own computers through the relay, encrypted. Each document is a map of
 * entries; the newest `updatedAt` wins per entry and a `null` value means it was removed.
 * Every time here is epoch milliseconds.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GroupId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const EventId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Millis = Schema.Number;

const PREFS = Schema.Literal("prefs");
/** An id a client or server makes up (a UUID, an event id); `prefs` is taken by the settings entry. */
const ItemId = Schema.String.check(Schema.isPattern(/^(?!prefs$)[A-Za-z0-9:._-]{1,200}$/));
/** A conversation as `teamRelayConversationKey` writes it. */
const ConversationKey = Schema.String.check(
  Schema.isPattern(/^(g:[a-z0-9_-]{1,64}|c:[0-9a-f]{64})$/),
);

// Sidebar

export const PingSidebarSort = Schema.Literals(["recent", "name", "priority"]);
export type PingSidebarSort = typeof PingSidebarSort.Type;
export const PingSidebarFilter = Schema.Literals(["all", "unread"]);
export type PingSidebarFilter = typeof PingSidebarFilter.Type;

/** `section:<id>`; the built-in sections are `section:channels`, `section:dms` and `section:starred`. */
export const PingSidebarSection = Schema.Struct({
  name: Schema.String,
  emoji: Schema.optionalKey(Schema.String),
  /** Sections sort by this number, lowest first; a fraction places one between two others. */
  order: Schema.Number,
  sort: Schema.optionalKey(PingSidebarSort),
  filter: Schema.optionalKey(PingSidebarFilter),
  /** `default` (or absent) follows the sidebar's own setting. */
  hideInactiveDays: Schema.optionalKey(
    Schema.Union([Schema.Number, Schema.Literals(["never", "default"])]),
  ),
  collapsed: Schema.optionalKey(Schema.Boolean),
});
export type PingSidebarSection = typeof PingSidebarSection.Type;

/*
 * What a person sets for one conversation, an entry for each thing, so that two computers changing
 * different things about it both keep their change.
 */
/**
 * `star:<conversation key>`; a starred conversation shows in Starred, whatever its place. A star or
 * place that was only imported gives way to the other once the person set that one.
 */
export const PingSidebarStar = Schema.Struct({ starred: Schema.Boolean });
/** `mute:<conversation key>` */
export const PingSidebarMute = Schema.Struct({ muted: Schema.Boolean });
/** `place:<conversation key>`; without a section, or in one that is gone, it is in its own list. */
export const PingSidebarPlace = Schema.Struct({ sectionId: Schema.optionalKey(Schema.String) });
/** `order:<conversation key>`; its place among the ones someone put in an order, lowest first. */
export const PingSidebarOrder = Schema.Struct({ order: Schema.Number });

export const PingSidebarPrefs = Schema.Struct({
  hideInactiveDays: Schema.Union([Schema.Number, Schema.Literal("never")]),
  /** Absent, each list keeps its own order: channels A to Z, direct messages newest first. */
  sort: Schema.optionalKey(PingSidebarSort),
  unreadOnly: Schema.Boolean,
  showMuted: Schema.Boolean,
});
export type PingSidebarPrefs = typeof PingSidebarPrefs.Type;

// Later, drafts and scheduled messages

export const PingLaterItem = Schema.Struct({
  /** Absent on a to-do of the person's own. */
  conversationKey: Schema.optionalKey(ConversationKey),
  eventId: Schema.optionalKey(EventId),
  text: Schema.optionalKey(Schema.String),
  state: Schema.Literals(["in_progress", "done", "archived"]),
  remindAt: Schema.optionalKey(Millis),
  /** The computer that delivered this reminder. Keep remindAt for Activity. */
  notifiedBy: Schema.optionalKey(Pubkey),
  createdAt: Millis,
});
export type PingLaterItem = typeof PingLaterItem.Type;

/** A mention of everyone in a conversation, or everyone there who is online. */
export const PingGroupMention = TeamRelayGroupMention;
export type PingGroupMention = TeamRelayGroupMention;

/** What a message carries besides its text and files, named as the `post` action names it. */
const PostOptions = {
  mentions: Schema.optionalKey(Schema.Array(Pubkey)),
  groupMention: Schema.optionalKey(PingGroupMention),
  /** The reply's direct parent, when it isn't the thread's first message. */
  replyTo: Schema.optionalKey(EventId),
  alsoToChannel: Schema.optionalKey(Schema.Boolean),
};

/** `<conversation key>`, or `<conversation key>:<root id>` for a reply in a thread. */
export const PingDraft = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(TeamRelayAttachment),
  ...PostOptions,
  updatedAt: Millis,
});
export type PingDraft = typeof PingDraft.Type;

export const PingScheduledMessage = Schema.Struct({
  groupId: GroupId,
  rootId: Schema.optionalKey(EventId),
  content: Schema.String,
  attachments: Schema.Array(TeamRelayAttachment),
  ...PostOptions,
  sendAt: Millis,
  /** The host stamps a short lease on each edit heartbeat. */
  holdUntil: Schema.optionalKey(Millis),
  /** A negative relay receipt allows cancellation until the next claim. */
  retryAt: Schema.optionalKey(Millis),
  /** Signing time stays fixed across the retry's changes to updatedAt. */
  signedAt: Schema.optionalKey(Millis),
  /** The computer that sends it: only the server with this key does, so two never both send. */
  hostKey: Pubkey,
  state: Schema.Literals(["pending", "sent", "failed"]),
  error: Schema.optionalKey(Schema.String),
  /** The sent message. */
  eventId: Schema.optionalKey(EventId),
});
export type PingScheduledMessage = typeof PingScheduledMessage.Type;

// Threads, notifications and activity

/** `<group id>:<root id>` */
export const PingThreadState = Schema.Struct({
  follow: Schema.optionalKey(Schema.Boolean),
  readAt: Schema.optionalKey(Millis),
});
export type PingThreadState = typeof PingThreadState.Type;

const ClockTime = Schema.String.check(Schema.isPattern(/^([01][0-9]|2[0-3]):[0-5][0-9]$/));

export const PingNotificationSchedule = Schema.Struct({
  /** Days notifications are on, 0 (Sunday) to 6. */
  days: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  /** `HH:MM` in `timeZone`. */
  from: ClockTime,
  to: ClockTime,
  /** IANA zone, e.g. America/Detroit. */
  timeZone: Schema.String,
});
export type PingNotificationSchedule = typeof PingNotificationSchedule.Type;

/*
 * What a person chose about being notified, an entry for each choice, so that computers changing
 * different ones all keep their change.
 */
export const PingNotificationPause = Schema.Struct({ until: Millis });
export const PingNotificationKeywords = Schema.Struct({ words: Schema.Array(Schema.String) });
/** Do Not Disturb and Away as this person's computers share them; each keeps its settings to it. */
export const PingDoNotDisturb = Schema.Struct({
  on: Schema.Boolean,
  /** Its end, which passes on every computer by itself: nobody writes that here. */
  fromStatus: Schema.NullOr(MessagingDoNotDisturbFromStatus),
});
export type PingDoNotDisturb = typeof PingDoNotDisturb.Type;
export const PingAway = Schema.Struct({ away: Schema.Boolean });

/** Everything up to `readAt` counts as read; one item's own entry overrides it. */
export const PingActivityPrefs = Schema.Struct({ readAt: Millis });
export type PingActivityPrefs = typeof PingActivityPrefs.Type;
export const PingActivityItem = Schema.Struct({ read: Schema.Boolean });
export type PingActivityItem = typeof PingActivityItem.Type;

// Documents

const change = <Id extends Schema.Top, Value extends Schema.Top>(id: Id, value: Value) =>
  Schema.Struct({
    id,
    value: Schema.NullOr(value),
    /**
     * The entry's `updatedAt` as the caller last saw it, or null for one that isn't there. When
     * it differs, nothing in the update is applied and it fails with `conflict`.
     */
    expectedUpdatedAt: Schema.optionalKey(Schema.NullOr(Millis)),
  });

const conversationChange = <Kind extends string, Value extends Schema.Top>(
  kind: Kind,
  value: Value,
) =>
  change(
    Schema.TemplateLiteral([`${kind}:`, Schema.String]).check(
      Schema.isPattern(new RegExp(`^${kind}:(g:[a-z0-9_-]{1,64}|c:[0-9a-f]{64})$`)),
    ),
    value,
  );

const Changes = {
  section: change(
    Schema.TemplateLiteral(["section:", Schema.String]).check(
      Schema.isPattern(/^section:[A-Za-z0-9_-]{1,64}$/),
    ),
    PingSidebarSection,
  ),
  star: conversationChange("star", PingSidebarStar),
  mute: conversationChange("mute", PingSidebarMute),
  place: conversationChange("place", PingSidebarPlace),
  order: conversationChange("order", PingSidebarOrder),
  sidebarPrefs: change(PREFS, PingSidebarPrefs),
  later: change(ItemId, PingLaterItem),
  draft: change(
    Schema.String.check(Schema.isPattern(/^(g:[a-z0-9_-]{1,64}|c:[0-9a-f]{64})(:[0-9a-f]{64})?$/)),
    PingDraft,
  ),
  scheduled: change(ItemId, PingScheduledMessage),
  thread: change(
    Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}:[0-9a-f]{64}$/)),
    PingThreadState,
  ),
  // Reading an imported thread must leave the imported follow at its original priority.
  threadRead: change(
    Schema.TemplateLiteral(["read:", Schema.String]).check(
      Schema.isPattern(/^read:[a-z0-9_-]{1,64}:[0-9a-f]{64}$/),
    ),
    PingActivityPrefs,
  ),
  schedule: change(Schema.Literal("schedule"), PingNotificationSchedule),
  pause: change(Schema.Literal("pause"), PingNotificationPause),
  keywords: change(Schema.Literal("keywords"), PingNotificationKeywords),
  doNotDisturb: change(Schema.Literal("dnd"), PingDoNotDisturb),
  away: change(Schema.Literal("away"), PingAway),
  readPrefs: change(PREFS, PingActivityPrefs),
  activityItem: change(ItemId, PingActivityItem),
};

const stamped = <Id extends Schema.Top, Value extends Schema.Top>(
  schema: Schema.Struct<{ readonly id: Id; readonly value: Value }>,
) => Schema.Struct({ id: schema.fields.id, value: schema.fields.value, updatedAt: Millis });

/** The flags that turn each document on, any one of them; without one the server refuses it. */
export const PING_STATE_DOCUMENT_FEATURES = {
  // Muted conversations are kept here too.
  sidebar: ["sidebar", "notifications"],
  later: ["later"],
  drafts: ["drafts"],
  scheduled: ["scheduledSend"],
  threads: ["threads"],
  notifications: ["notifications"],
  activity: ["activity"],
} as const satisfies Record<string, ReadonlyArray<PingFeature>>;
export type PingStateDocument = keyof typeof PING_STATE_DOCUMENT_FEATURES;

export const isPingStateDocumentOn = (features: PingFeatures, doc: PingStateDocument) =>
  PING_STATE_DOCUMENT_FEATURES[doc].some((feature) => features[feature]);

const updateOf = <Doc extends PingStateDocument, Change extends Schema.Top>(
  doc: Doc,
  changes: Change,
) =>
  Schema.Struct({
    doc: Schema.Literal(doc),
    changes: Schema.Array(changes),
    /** A first visit or device import always loses to an explicit change, even one yet to arrive. */
    import: Schema.optionalKey(Schema.Literal(true)),
  });

/** The `updatedAt` of what an `import` brought in: the lowest there is. */
export const PING_STATE_IMPORTED_AT = 1;

/** Changes to one document. The server stamps the time. */
export const PingStateUpdate = Schema.Union([
  updateOf(
    "sidebar",
    Schema.Union([
      Changes.section,
      Changes.star,
      Changes.mute,
      Changes.place,
      Changes.order,
      Changes.sidebarPrefs,
    ]),
  ),
  updateOf("later", Changes.later),
  updateOf(
    "drafts",
    Schema.Struct({
      ...Changes.draft.fields,
      /** Exact prior write whose acknowledgement was lost. */
      previousDraft: Schema.optionalKey(Schema.NullOr(PingDraft)),
    }),
  ),
  updateOf("scheduled", Changes.scheduled),
  updateOf("threads", Schema.Union([Changes.thread, Changes.threadRead, Changes.readPrefs])),
  updateOf(
    "notifications",
    Schema.Union([
      Changes.schedule,
      Changes.pause,
      Changes.keywords,
      Changes.doNotDisturb,
      Changes.away,
    ]),
  ),
  updateOf("activity", Schema.Union([Changes.readPrefs, Changes.activityItem])),
]);
export type PingStateUpdate = typeof PingStateUpdate.Type;

const entriesOf = <Doc extends PingStateDocument, Entry extends Schema.Top>(
  doc: Doc,
  entries: Entry,
) => Schema.Struct({ doc: Schema.Literal(doc), entries: Schema.Array(entries) });

/** One document's entries, removed ones included, so a reader can tell which side is newer. */
export const PingStateDocumentEntries = Schema.Union([
  entriesOf(
    "sidebar",
    Schema.Union([
      stamped(Changes.section),
      stamped(Changes.star),
      stamped(Changes.mute),
      stamped(Changes.place),
      stamped(Changes.order),
      stamped(Changes.sidebarPrefs),
    ]),
  ),
  entriesOf("later", stamped(Changes.later)),
  entriesOf("drafts", stamped(Changes.draft)),
  entriesOf("scheduled", stamped(Changes.scheduled)),
  entriesOf(
    "threads",
    Schema.Union([
      stamped(Changes.thread),
      stamped(Changes.threadRead),
      stamped(Changes.readPrefs),
    ]),
  ),
  entriesOf(
    "notifications",
    Schema.Union([
      stamped(Changes.schedule),
      stamped(Changes.pause),
      stamped(Changes.keywords),
      stamped(Changes.doNotDisturb),
      stamped(Changes.away),
    ]),
  ),
  entriesOf("activity", Schema.Union([stamped(Changes.readPrefs), stamped(Changes.activityItem)])),
]);
export type PingStateDocumentEntries = typeof PingStateDocumentEntries.Type;

/**
 * How this computer keeps up with the person's others. `offline`: the relay can't be reached, and
 * what shows is the last known. `unsupported`: the relay is too old, so nothing leaves this
 * computer.
 */
export const PingSyncStatus = Schema.Literals(["syncing", "offline", "unsupported"]);
export type PingSyncStatus = typeof PingSyncStatus.Type;

export const PingStateEvent = Schema.Union([
  /** Every document whose flag is on; replaces what the client had. */
  Schema.TaggedStruct("snapshot", {
    subscribedAt: Schema.optionalKey(Millis),
    sync: PingSyncStatus,
    docs: Schema.Array(PingStateDocumentEntries),
  }),
  Schema.TaggedStruct("changed", { docs: Schema.Array(PingStateDocumentEntries) }),
  Schema.TaggedStruct("sync", { sync: PingSyncStatus }),
]);
export type PingStateEvent = typeof PingStateEvent.Type;

export type PingStateChange<Doc extends PingStateDocument> = Extract<
  PingStateUpdate,
  { readonly doc: Doc }
>["changes"][number];
export type PingStateEntry<Doc extends PingStateDocument> = Extract<
  PingStateDocumentEntries,
  { readonly doc: Doc }
>["entries"][number];

/** A document's entries by id. */
export type PingStateEntries<Doc extends PingStateDocument> = Readonly<
  Record<string, PingStateEntry<Doc>>
>;

type ValueOf<Entry, Id extends string> = Entry extends {
  readonly id: infer EntryId;
  readonly value: infer Value;
}
  ? Id extends "prefs"
    ? EntryId extends "prefs"
      ? NonNullable<Value>
      : never
    : Id extends EntryId
      ? NonNullable<Value>
      : never
  : never;

/** What a document holds at `Id`: `PingStateValue<"sidebar", "prefs">` is `PingSidebarPrefs`. */
export type PingStateValue<Doc extends PingStateDocument, Id extends string> = ValueOf<
  PingStateEntry<Doc>,
  Id
>;

/** The value at `id`, or null when it was never set or was removed. Typed by the id's shape. */
export const pingStateValue = <
  Entry extends { readonly id: string; readonly value: unknown },
  Id extends string,
>(
  entries: Readonly<Record<string, Entry>>,
  id: Id,
): ValueOf<Entry, Id> | null =>
  // The entry schemas pair each id with its value's shape.
  (Object.hasOwn(entries, id) ? (entries[id]?.value ?? null) : null) as ValueOf<Entry, Id> | null;

import {
  teamRelayConversationKey,
  type TeamRelayChatAction,
  type TeamRelayChatChannel,
  type TeamRelayChatHistory,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayChatPerson,
  type TeamRelayConversation,
  type TeamRelayThreadActivityEntry,
} from "@t3tools/contracts/teamRelayChat";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayPersonCard } from "@t3tools/contracts/teamRelayPeople";
import {
  type TruSpherePushDevice,
  type TruSpherePushPlatform,
  type TruSpherePushPreferences,
} from "@t3tools/contracts/trusphere";
import type {
  MessagingConversationNotify,
  MessagingNotifications,
} from "@t3tools/contracts/settings";

import type { TeamRelayLiveState } from "./teamRelay.ts";
import { presenceByPerson } from "./teamRelayPresence.ts";
import { isTimelineActivity } from "./teamRelayThreadInvites.ts";

/**
 * Messaging presentation shared by both mobile apps: which conversations to list, what a
 * conversation or thread shows, and the actions a tap sends. No I/O; screens own the calls.
 */

export type MessagingTimelineItem =
  | { readonly kind: "message"; readonly id: string; readonly message: TeamRelayChatMessage }
  | {
      readonly kind: "activity";
      readonly id: string;
      readonly entry: TeamRelayThreadActivityEntry;
    };

const PUBKEY = /^[0-9a-f]{64}$/;
const GROUP_ID = /^[a-z0-9_-]{1,64}$/;

/** `g:<groupId>` or `c:<pubkey>`, as `teamRelayConversationKey` writes it. */
export function parseConversationKey(key: string | null | undefined): TeamRelayConversation | null {
  if (!key) return null;
  const value = key.slice(2);
  if (key.startsWith("g:") && GROUP_ID.test(value)) return { _tag: "group", groupId: value };
  if (key.startsWith("c:") && PUBKEY.test(value)) return { _tag: "confidential", peer: value };
  return null;
}

export function displayName(pubkey: string, people: ReadonlyArray<TeamRelayChatPerson>): string {
  return people.find((person) => person.pubkey === pubkey)?.displayName ?? pubkey.slice(0, 8);
}

/** People to start a conversation with or mention: one entry each, never this person. */
export function otherPeople(overview: Pick<TeamRelayChatOverview, "me" | "people">) {
  return overview.people.filter(
    (person) => person.pubkey !== overview.me && person.sameAs === undefined,
  );
}

function dmTitle(channel: TeamRelayChatChannel, overview: TeamRelayChatOverview): string {
  const names = channel.members
    .filter((member) => member !== overview.me)
    .map((member) => displayName(member, overview.people));
  return names.length > 0 ? names.join(", ") : channel.name;
}

export type MessagingSectionId = "channels" | "dms" | "confidential";

export interface MessagingConversationRow {
  readonly key: string;
  readonly conversation: TeamRelayConversation;
  readonly title: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  readonly lastActivityAt: number;
  readonly unreadCount: number;
  readonly mentionCount: number;
  /** Readable without joining: a public channel this person hasn't joined. */
  readonly joined: boolean;
  readonly archived: boolean;
  readonly person?: TeamRelayChatPerson | undefined;
  readonly lastMessage?: TeamRelayChatChannel["lastMessage"];
}

export interface MessagingSection {
  readonly id: MessagingSectionId;
  readonly rows: ReadonlyArray<MessagingConversationRow>;
}

/**
 * The conversation list: channels, DMs and confidential DMs, each newest first. Shared threads
 * are in the Threads list instead (see `sharedThreadRows`).
 * A live ping counts as activity, so a conversation moves up before the overview refreshes.
 * Empty sections are left out.
 */
export function messagingSections(
  overview: TeamRelayChatOverview,
  pings: Readonly<Record<string, number>> = {},
): ReadonlyArray<MessagingSection> {
  const row = (channel: TeamRelayChatChannel): MessagingConversationRow => {
    const conversation: TeamRelayConversation = { _tag: "group", groupId: channel.groupId };
    const key = teamRelayConversationKey(conversation);
    const peers = channel.kind === "dm" ? channel.members.filter((key) => key !== overview.me) : [];
    return {
      key,
      conversation,
      title: channel.kind === "dm" ? dmTitle(channel, overview) : channel.name,
      kind: channel.kind,
      person: peers.length === 1 ? overview.people.find((p) => p.pubkey === peers[0]) : undefined,
      lastMessage: channel.lastMessage,
      lastActivityAt: Math.max(channel.lastActivityAt, pings[key] ?? 0),
      unreadCount: channel.unreadCount ?? 0,
      mentionCount: channel.mentionCount ?? 0,
      joined: channel.member,
      archived: channel.archived === true,
    };
  };
  const newestFirst = (a: MessagingConversationRow, b: MessagingConversationRow) =>
    b.lastActivityAt - a.lastActivityAt || a.title.localeCompare(b.title);
  const byKind = (kinds: ReadonlyArray<TeamRelayChatChannel["kind"]>) =>
    overview.channels
      .filter((channel) => kinds.includes(channel.kind))
      .map(row)
      .sort(newestFirst);
  const confidential = overview.confidentialPeers
    .map((entry): MessagingConversationRow => {
      const conversation: TeamRelayConversation = { _tag: "confidential", peer: entry.peer };
      const key = teamRelayConversationKey(conversation);
      return {
        key,
        conversation,
        title: displayName(entry.peer, overview.people),
        person: overview.people.find((p) => p.pubkey === entry.peer),
        lastMessage: entry.lastMessage,
        kind: "confidential",
        lastActivityAt: Math.max(entry.lastActivityAt, pings[key] ?? 0),
        unreadCount: 0,
        mentionCount: 0,
        joined: true,
        archived: false,
      };
    })
    .sort(newestFirst);
  const sections: ReadonlyArray<MessagingSection> = [
    { id: "channels", rows: byKind(["public", "private"]) },
    { id: "dms", rows: byKind(["dm"]) },
    { id: "confidential", rows: confidential },
  ];
  return sections.filter((section) => section.rows.length > 0);
}

export function avatarColorIndex(key: string) {
  // FNV-1a plus a final mix: hex keys share long runs, which a plain ×31 hash folds together.
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1)
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x45d9f3b);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

export function initialsFor(name: string) {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return [...words[0]!].slice(0, 2).join("").toUpperCase();
  return `${[...words[0]!][0] ?? ""}${[...words.at(-1)!][0] ?? ""}`.toUpperCase();
}

/**
 * Avatars by message author: the TruSphere photo first (cards are signed links the server
 * refreshes), then the relay profile's, then initials. Device keys resolve to the person's main
 * key, so one person has one photo and colour everywhere. Builds its lookups once per call.
 */
export function messageAvatars(
  people: ReadonlyArray<TeamRelayChatPerson>,
  cards: ReadonlyArray<TeamRelayPersonCard> | undefined,
) {
  const byKey = new Map(people.map((person) => [person.pubkey, person]));
  const main = (pubkey: string) => byKey.get(pubkey)?.sameAs ?? pubkey;
  const pictures = new Map<string, string>();
  for (const person of people)
    if (person.picture && (person.sameAs === undefined || !pictures.has(person.sameAs)))
      pictures.set(main(person.pubkey), person.picture);
  for (const card of cards ?? [])
    if (card.avatarUrl) pictures.set(main(card.pubkey), card.avatarUrl);
  return (author: string) => {
    const key = main(author);
    const person = byKey.get(key) ?? byKey.get(author);
    return {
      initials: initialsFor(person?.displayName ?? author.slice(0, 8)),
      color: avatarColorIndex(key),
      picture: pictures.get(key),
      bot: person?.bot === true,
    };
  };
}

/** Messages from one person this close together share one avatar and name, Slack-style. */
const MESSAGE_RUN_SECONDS = 300;

/** Whether `message` opens a new run (shows avatar and name) after `previous`. */
export function startsMessageRun(
  previous: TeamRelayChatMessage | undefined,
  message: TeamRelayChatMessage,
  people: ReadonlyArray<TeamRelayChatPerson>,
) {
  if (!previous) return true;
  const main = (pubkey: string) =>
    people.find((person) => person.pubkey === pubkey)?.sameAs ?? pubkey;
  const gap = message.createdAt - previous.createdAt;
  return main(previous.author) !== main(message.author) || gap < 0 || gap > MESSAGE_RUN_SECONDS;
}

function pingAvatar(
  title: string,
  person: TeamRelayChatPerson | undefined,
  statuses: ReturnType<typeof presenceByPerson>,
  avatars: ReturnType<typeof messageAvatars>,
) {
  return {
    initials: initialsFor(title),
    color: avatarColorIndex(person?.pubkey ?? title),
    picture: person ? avatars(person.pubkey).picture : undefined,
    bot: person?.bot === true,
    online: !!person && !person.bot && statuses.get(person.pubkey) === "online",
  };
}

export function pingRecipients(
  overview: TeamRelayChatOverview,
  live: TeamRelayLiveState | null,
  now: number,
  query: string,
  cards?: ReadonlyArray<TeamRelayPersonCard>,
) {
  const statuses = presenceByPerson(overview.people, live?.presence, now);
  const avatars = messageAvatars(overview.people, cards);
  const recent = new Map<string, number>();
  for (const channel of overview.channels) {
    if (channel.kind !== "dm" || channel.archived || !channel.member) continue;
    const at = Math.max(channel.lastActivityAt, live?.pings["g:" + channel.groupId] ?? 0);
    for (const key of channel.members) recent.set(key, Math.max(recent.get(key) ?? 0, at));
  }
  const people = otherPeople(overview).map((person) => ({
    key: person.pubkey,
    title: person.displayName,
    avatar: pingAvatar(person.displayName, person, statuses, avatars),
    kind: "person" as const,
    botLabel: !person.bot
      ? null
      : person.botCanJoinChannels === true
        ? ("team" as const)
        : person.botCanJoinChannels === false
          ? ("own" as const)
          : ("bot" as const),
    at: recent.get(person.pubkey) ?? 0,
  }));
  const byName = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);
  const humans = people.filter((p) => !p.avatar.bot).sort((a, b) => b.at - a.at || byName(a, b));
  const frequent = humans.filter((p) => p.at > 0).slice(0, 5);
  const channels = overview.channels
    .filter((c) => c.member && !c.archived && (c.kind === "public" || c.kind === "private"))
    .map((c) => ({
      key: "g:" + c.groupId,
      title: c.name,
      avatar: pingAvatar(c.name, undefined, statuses, avatars),
      kind: "channel" as const,
      botLabel: null,
    }))
    .sort(byName);
  const groups = [
    { id: "frequent", rows: frequent },
    { id: "people", rows: humans.slice(frequent.length).sort(byName) },
    { id: "channels", rows: channels },
    { id: "bots", rows: people.filter((p) => p.avatar.bot).sort(byName) },
  ] as const;
  const needle = query.trim().toLowerCase();
  return groups.flatMap((group) => {
    const rows = group.rows.filter((row) =>
      (row.kind === "channel" ? "#" + row.title : row.title).toLowerCase().includes(needle),
    );
    return rows.length ? [{ id: group.id, rows }] : [];
  });
}

export type PingRecipient = ReturnType<typeof pingRecipients>[number]["rows"][number];

export function pingInbox(
  overview: TeamRelayChatOverview,
  live: TeamRelayLiveState | null,
  now: number,
  prefs: {
    readonly pinnedConversations: readonly string[];
    readonly notifyOverrides: Readonly<Record<string, MessagingConversationNotify>>;
  },
  query: string,
  you: string,
  attachment: string,
  cards?: ReadonlyArray<TeamRelayPersonCard>,
) {
  const avatars = messageAvatars(overview.people, cards);
  const needle = query.trim().toLowerCase();
  const sections = messagingSections(overview, live?.pings);
  const statuses = presenceByPerson(overview.people, live?.presence, now);
  const pinned = new Set(prefs.pinnedConversations);
  const rows = sections
    .flatMap((section) =>
      section.rows.map((row) => {
        const message = row.lastMessage;
        const prefix = !message
          ? ""
          : message.author === overview.me
            ? you
            : row.person
              ? ""
              : displayName(message.author, overview.people);
        const preview = message ? (prefix ? prefix + ": " : "") + (message.text || attachment) : "";
        const muted = prefs.notifyOverrides[row.key] === "nothing";
        return {
          ...row,
          section: section.id,
          muted,
          preview,
          avatar: pingAvatar(row.title, row.person, statuses, avatars),
          badge: row.mentionCount
            ? "@" + row.mentionCount
            : row.unreadCount
              ? String(row.unreadCount)
              : "",
          nameMatch: matchesPingName(row.title, needle, section.id),
        };
      }),
    )
    .filter((row) => row.nameMatch || row.preview.toLowerCase().includes(needle));
  const order = ["pinned", "dms", "channels", "confidential"] as const;
  return order.flatMap((id) => {
    const matches = rows
      .filter((row) => (pinned.has(row.key) ? "pinned" : row.section) === id)
      .sort(
        (a, b) => Number(b.nameMatch) - Number(a.nameMatch) || b.lastActivityAt - a.lastActivityAt,
      );
    return matches.length
      ? [
          {
            id,
            rows: matches,
            unread: matches.reduce((sum, row) => sum + (row.muted ? 0 : row.unreadCount), 0),
          },
        ]
      : [];
  });
}

export type PingRow = ReturnType<typeof pingInbox>[number]["rows"][number];

/**
 * History pages (any order) plus what arrived live, as one timeline. The live copy of a message
 * wins because it carries edits. A deleted message is hidden here, as for everyone else; the
 * relay keeps the original for the org's records.
 */
export function mergeConversation(
  pages: ReadonlyArray<TeamRelayChatHistory>,
  live: TeamRelayLiveState | null,
): ReadonlyArray<MessagingTimelineItem> {
  const messages = new Map<string, TeamRelayChatMessage>();
  const activity = new Map<string, TeamRelayThreadActivityEntry>();
  for (const page of pages) {
    for (const message of page.messages) messages.set(message.id, message);
    for (const entry of page.activity) activity.set(entry.id, entry);
  }
  for (const message of live?.messages ?? []) messages.set(message.id, message);
  for (const entry of live?.activity ?? []) activity.set(entry.id, entry);
  const items: MessagingTimelineItem[] = [];
  for (const message of messages.values())
    if (!live?.deleted.has(message.id)) items.push({ kind: "message", id: message.id, message });
  for (const entry of activity.values())
    if (isTimelineActivity(entry)) items.push({ kind: "activity", id: entry.id, entry });
  return items.sort((a, b) => itemCreatedAt(a) - itemCreatedAt(b) || a.id.localeCompare(b.id));
}

const itemCreatedAt = (item: MessagingTimelineItem) =>
  item.kind === "message" ? item.message.createdAt : item.entry.createdAt;

/** What the channel itself shows: thread replies stay in their thread unless also sent here. */
export function channelTimeline(
  items: ReadonlyArray<MessagingTimelineItem>,
): ReadonlyArray<MessagingTimelineItem> {
  return items.filter(
    (item) =>
      item.kind === "activity" ||
      item.message.rootId === undefined ||
      item.message.alsoToChannel === true,
  );
}

/** A thread: its first message, then every reply to it, oldest first. */
export function threadTimeline(
  items: ReadonlyArray<MessagingTimelineItem>,
  rootId: string,
): ReadonlyArray<TeamRelayChatMessage> {
  return items.flatMap((item) =>
    item.kind === "message" && (item.message.id === rootId || item.message.rootId === rootId)
      ? [item.message]
      : [],
  );
}

/**
 * Reply count for a thread's first message: the server's count, or the replies loaded so far
 * when it hasn't counted (older servers).
 */
export function threadReplyCount(
  items: ReadonlyArray<MessagingTimelineItem>,
  message: TeamRelayChatMessage,
): number {
  if (message.replyCount !== undefined) return message.replyCount;
  return items.filter((item) => item.kind === "message" && item.message.rootId === message.id)
    .length;
}

/** Tapping an emoji: takes back this person's own reaction, or adds one. */
export function reactionToggleAction(input: {
  readonly groupId: string;
  readonly message: TeamRelayChatMessage;
  readonly emoji: string;
  readonly clientOperationId: string;
}): TeamRelayChatAction {
  const mine = input.message.reactions?.find(
    (reaction) => reaction.emoji === input.emoji,
  )?.myEventId;
  return mine === undefined
    ? {
        _tag: "react",
        groupId: input.groupId,
        eventId: input.message.id,
        author: input.message.author,
        emoji: input.emoji,
        clientOperationId: input.clientOperationId,
      }
    : {
        _tag: "delete",
        groupId: input.groupId,
        eventId: mine,
        clientOperationId: input.clientOperationId,
      };
}

/**
 * People and bots named as `@Display Name` in a draft, longest name first so "@Ann Lee" wins
 * over "@Ann". Matching ignores case and needs a word boundary after the name.
 */
export function draftMentions(
  draft: string,
  overview: Pick<TeamRelayChatOverview, "me" | "people">,
  picked: ReadonlyArray<TeamRelayChatPerson> = [],
): ReadonlyArray<string> {
  if (!draft.includes("@")) return [];
  const lower = draft.toLowerCase();
  const found = new Set<string>();
  const claimed = new Set<number>();
  // An ambiguous name still consumes the whole mention. Only a picker choice resolves it.
  const names = new Map<string, string | null>();
  for (const person of otherPeople(overview)) {
    const name = person.displayName.trim().toLowerCase();
    if (name) names.set(name, names.has(name) ? null : person.pubkey);
  }
  for (const person of picked) names.set(person.displayName.toLowerCase(), person.pubkey);
  for (const [name, pubkey] of [...names].sort(([a], [b]) => b.length - a.length)) {
    const needle = `@${name}`;
    let at = lower.indexOf(needle);
    while (at !== -1) {
      const next = lower[at + needle.length];
      if (
        !claimed.has(at) &&
        (at === 0 || /\s/u.test(lower[at - 1]!)) &&
        (next === undefined || !/[\p{L}\p{N}_]/u.test(next))
      ) {
        claimed.add(at);
        if (pubkey !== null && name !== "here" && name !== "channel") found.add(pubkey);
      }
      at = lower.indexOf(needle, at + 1);
    }
  }
  return [...found];
}

/** The open `@` token at the end of a draft, for suggesting people to mention. */
export function mentionQuery(draft: string): string | null {
  const match = /(?:^|\s)@([^\s@]{0,40})$/u.exec(draft);
  return match ? (match[1] ?? "") : null;
}

/** Replaces the open `@` token with the picked name. */
export function completeMention(draft: string, name: string): string {
  return draft.replace(/@[^\s@]{0,40}$/u, `@${name} `);
}

/**
 * Moving the read cursor after opening a conversation: to the newest incoming message,
 * only forward, and never over a "mark unread from here" the person set until they read on.
 */
export function readCursorAction(input: {
  readonly conversation: TeamRelayConversation;
  readonly items: ReadonlyArray<MessagingTimelineItem>;
  readonly me: string;
  readonly channel: TeamRelayChatChannel | undefined;
}): TeamRelayChatAction | null {
  if (input.conversation._tag !== "group") return null;
  if (input.channel?.manualUnreadAfterEventId !== undefined) return null;
  let newest: TeamRelayChatMessage | undefined;
  for (const item of input.items) {
    if (
      item.kind !== "message" ||
      (item.message.author === input.me && !item.message.sentByWebhook)
    )
      continue;
    if (newest === undefined || item.message.createdAt >= newest.createdAt) newest = item.message;
  }
  if (newest === undefined || !PUBKEY.test(newest.id)) return null;
  const current = input.channel?.readCursor;
  if (current !== undefined && current.at >= newest.createdAt) return null;
  return {
    _tag: "setReadCursor",
    conversation: input.conversation,
    cursor: { eventId: newest.id, at: newest.createdAt },
  };
}

/** "Mark unread from here": the cursor moves to just before this message. */
export function markUnreadAction(input: {
  readonly conversation: TeamRelayConversation;
  readonly items: ReadonlyArray<MessagingTimelineItem>;
  readonly messageId: string;
}): TeamRelayChatAction {
  const messages = input.items.flatMap((item) => (item.kind === "message" ? [item.message] : []));
  const index = messages.findIndex((message) => message.id === input.messageId);
  const previous = index > 0 ? messages[index - 1] : undefined;
  return {
    _tag: "setReadCursor",
    conversation: input.conversation,
    cursor:
      previous === undefined || !PUBKEY.test(previous.id)
        ? null
        : { eventId: previous.id, at: previous.createdAt },
  };
}

/** A client id for one send, so a retry after an unknown outcome never posts twice. */
export function newClientOperationId(random: () => number = Math.random): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "m";
  for (let index = 0; index < 20; index += 1)
    id += alphabet[Math.floor(random() * alphabet.length)] ?? "0";
  return id;
}

/** Attachments over this go through a desktop: the action carries base64 over the socket. */
export const MESSAGING_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/** The in-app path for a conversation, optionally opened on one thread. */
function messagingConversationPath(input: {
  readonly environmentId: EnvironmentId | string;
  readonly conversationKey: string;
  readonly rootId?: string | undefined;
}): string {
  const base = `/messaging/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.conversationKey)}`;
  return input.rootId === undefined ? base : `${base}?thread=${encodeURIComponent(input.rootId)}`;
}

/**
 * Push data from the TruSphere relay is opaque: an environment, a conversation key and maybe a
 * thread, never message text. Returns the path to open, or null for a payload this build can't
 * route (the app then just opens).
 */
export function messagingPushPath(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  const environmentId = record.environmentId;
  const conversationKey = record.conversationKey;
  const rootId = record.rootId;
  if (typeof environmentId !== "string" || environmentId.length === 0) return null;
  if (typeof conversationKey !== "string" || parseConversationKey(conversationKey) === null)
    return null;
  return messagingConversationPath({
    environmentId,
    conversationKey,
    rootId: typeof rootId === "string" && PUBKEY.test(rootId) ? rootId : undefined,
  });
}

/**
 * What a new device registers with: previews show a generic line until the person chooses
 * otherwise, and confidential DMs are always generic on the relay's side.
 */
function defaultPushPreferences(timeZone: string): TruSpherePushPreferences {
  return {
    previewMode: "generic",
    dnd: { enabled: false, start: "22:00", end: "07:00", tz: timeZone },
    keywords: [],
  };
}

/** The `POST /push/devices` body for this phone on one relay. */
export function pushDeviceRegistration(input: {
  readonly platform: Extract<TruSpherePushPlatform, "apns" | "fcm">;
  readonly token: string;
  readonly deviceId: string;
  readonly relayUrl: string;
  readonly pubkey: string;
  readonly timeZone: string;
  readonly preferences?: TruSpherePushPreferences;
}): TruSpherePushDevice {
  return {
    platform: input.platform,
    token: input.token,
    deviceId: input.deviceId,
    relayUrl: input.relayUrl,
    pubkey: input.pubkey,
    preferences: input.preferences ?? defaultPushPreferences(input.timeZone),
  };
}

/** Why a new message notifies, the same reasons the TruSphere relay gives a phone push. */
export type MessagingNotifyReason = "dm" | "mention" | "thread_reply" | "channel";

/** A conversation's own choice, or its default: every message in DMs, mentions elsewhere. */
export function messagingConversationLevel(input: {
  readonly key: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  readonly global: MessagingNotifications;
  readonly overrides: Readonly<Record<string, MessagingConversationNotify>>;
}): MessagingConversationNotify {
  const chosen = input.overrides[input.key];
  if (chosen !== undefined) return chosen;
  if (input.kind === "dm" || input.kind === "confidential") return "all";
  return input.global === "all" ? "all" : "mentions";
}

/** Older than this when it arrives: a backlog after a reconnect, not something just sent. */
const STALE_NOTIFICATION_SECONDS = 5 * 60;

/**
 * Whether a new message from another conversation notifies, and why. Never this person's own
 * messages (any of their keys), their own shared thread's bot output echoed back, a message
 * already read on another device, a conversation they haven't joined, or a muted one.
 */
export function messagingNotifyReason(input: {
  readonly overview: Pick<TeamRelayChatOverview, "me" | "people" | "channels">;
  readonly key: string;
  readonly message: TeamRelayChatMessage;
  readonly inThread: boolean;
  /** The server's word that a mention of everyone reaches this person. */
  readonly groupMentioned?: boolean;
  readonly global: MessagingNotifications;
  readonly overrides: Readonly<Record<string, MessagingConversationNotify>>;
  /** Seconds since the epoch. */
  readonly now: number;
}): MessagingNotifyReason | null {
  const { overview, message } = input;
  if (input.global === "off") return null;
  const conversation = parseConversationKey(input.key);
  if (conversation === null) return null;
  const author = overview.people.find((person) => person.pubkey === message.author);
  if (message.author === overview.me || author?.sameAs === overview.me) return null;
  if (message.createdAt < input.now - STALE_NOTIFICATION_SECONDS) return null;
  let kind: MessagingConversationRow["kind"] = "confidential";
  if (conversation._tag === "group") {
    const channel = overview.channels.find((c) => c.groupId === conversation.groupId);
    if (channel === undefined || !channel.member || channel.archived === true) return null;
    if (channel.readCursor !== undefined && channel.readCursor.at >= message.createdAt) return null;
    // The person's own run, shared to the relay, posts as a bot: that is their own work echoed.
    if (channel.kind === "t3_thread" && channel.owner === true && author?.bot === true) return null;
    kind = channel.kind;
  }
  const level = messagingConversationLevel({
    key: input.key,
    kind,
    global: input.global,
    overrides: input.overrides,
  });
  if (level === "nothing") return null;
  if (level === "all" && (kind === "dm" || kind === "confidential")) return "dm";
  if (message.mentions?.includes(overview.me) === true || input.groupMentioned === true)
    return "mention";
  if (message.rootId !== undefined && input.inThread) return "thread_reply";
  return level === "all" ? "channel" : null;
}

/** What a notification says about attachments when a message has no text. */
export type MessagingAttachmentSummary = "image" | "video" | "audio" | "file" | "files";

/** The text a notification shows: the message, or what was attached when it has no text. */
export function messagingNotificationPreview(
  message: Pick<TeamRelayChatMessage, "content" | "attachments">,
):
  | { readonly _tag: "text"; readonly text: string }
  | { readonly _tag: "attachment"; readonly summary: MessagingAttachmentSummary } {
  const text = message.content.replace(/\s+/gu, " ").trim();
  if (text !== "")
    return { _tag: "text", text: text.length > 180 ? `${text.slice(0, 179)}…` : text };
  if (message.attachments.length > 1) return { _tag: "attachment", summary: "files" };
  const mime = message.attachments[0]?.mime ?? "";
  const summary = mime.startsWith("image/")
    ? "image"
    : mime.startsWith("video/")
      ? "video"
      : mime.startsWith("audio/")
        ? "audio"
        : "file";
  return { _tag: "attachment", summary };
}

export function matchesPingName(title: string, query: string, section: MessagingSectionId) {
  const prefix = section === "channels" ? "#" : "@";
  return (prefix + title).toLowerCase().includes(query.trim().toLowerCase());
}

/** The compact sidebar uses alphabetical channels and recent DMs. Never subscribe to history here. */
export function pingSidebarRows(
  overview: TeamRelayChatOverview,
  overrides: Readonly<Record<string, MessagingConversationNotify>>,
  selected: string | null,
  pings: Readonly<Record<string, number>> = {},
  /** The synced sidebar's mutes, which go before this device's own. */
  muted?: ReadonlyMap<string, boolean>,
) {
  return messagingSections(overview).flatMap((section) => {
    const rows = section.rows
      .filter((row) => (row.archived ? row.key === selected : row.joined))
      .map((row) => ({
        ...row,
        section: section.id,
        muted: muted?.get(row.key) ?? overrides[row.key] === "nothing",
        unreadCount: row.key === selected ? 0 : row.unreadCount,
        mentionCount: row.key === selected ? 0 : row.mentionCount,
        fresh: row.key !== selected && (pings[row.key] ?? 0) > row.lastActivityAt,
        // The overview may be older than the message that just came in.
        ...(muted
          ? { lastActivityAt: Math.max(row.lastActivityAt, pings[row.key] ?? 0) }
          : undefined),
      }));
    if (section.id === "channels") rows.sort((a, b) => a.title.localeCompare(b.title));
    return rows;
  });
}

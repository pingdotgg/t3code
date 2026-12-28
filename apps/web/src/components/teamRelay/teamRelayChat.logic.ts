import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import { draftMentions } from "@t3tools/client-runtime/state/team-relay-messaging";
import { isTimelineActivity } from "@t3tools/client-runtime/state/team-relay-thread-invites";
import {
  TEAM_RELAY_MAX_UPLOAD_BYTES,
  type TeamRelayChatChannel,
  type TeamRelayChatHistory,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayChatPerson,
  type TeamRelayConversation,
  type TeamRelayReadCursor,
  type TeamRelayThreadActivityEntry,
} from "@t3tools/contracts/teamRelayChat";

import { randomUUID } from "~/lib/utils";

export type TeamRelayTimelineItem =
  | {
      readonly kind: "message";
      readonly id: string;
      readonly message: TeamRelayChatMessage;
      /** Hidden from others by its author. The relay keeps the original for the org's records. */
      readonly removed: boolean;
    }
  | {
      readonly kind: "activity";
      readonly id: string;
      readonly entry: TeamRelayThreadActivityEntry;
    };
export type TeamRelayMessageItem = Extract<TeamRelayTimelineItem, { kind: "message" }>;

const PUBKEY = /^[0-9a-f]{64}$/;
const GROUP_ID = /^[a-z0-9_-]{1,64}$/;

/** The `c` search param: `g:<groupId>` or `c:<pubkey>`. */
export function parseConversationKey(key: string | undefined): TeamRelayConversation | null {
  if (!key) return null;
  const value = key.slice(2);
  if (key.startsWith("g:") && GROUP_ID.test(value)) return { _tag: "group", groupId: value };
  if (key.startsWith("c:") && PUBKEY.test(value)) return { _tag: "confidential", peer: value };
  return null;
}

/**
 * History pages (any order) plus what arrived live, as one timeline: the live copy of a message
 * wins (it carries edits), a deletion leaves a "removed" marker, and activity is shown once.
 */
export function mergeConversation(
  pages: ReadonlyArray<TeamRelayChatHistory>,
  live: TeamRelayLiveState | null,
): ReadonlyArray<TeamRelayTimelineItem> {
  const messages = new Map<string, TeamRelayChatMessage>();
  const activity = new Map<string, TeamRelayThreadActivityEntry>();
  for (const page of pages) {
    for (const message of page.messages) messages.set(message.id, message);
    for (const entry of page.activity) activity.set(entry.id, entry);
  }
  for (const message of live?.messages ?? []) messages.set(message.id, message);
  for (const entry of live?.activity ?? []) activity.set(entry.id, entry);
  const items: TeamRelayTimelineItem[] = [];
  for (const message of messages.values())
    items.push({
      kind: "message",
      id: message.id,
      message,
      removed: live?.deleted.has(message.id) === true,
    });
  for (const entry of activity.values())
    if (isTimelineActivity(entry)) items.push({ kind: "activity", id: entry.id, entry });
  return items.toSorted((a, b) => createdAt(a) - createdAt(b) || a.id.localeCompare(b.id));
}

export const createdAt = (item: TeamRelayTimelineItem) =>
  item.kind === "message" ? item.message.createdAt : item.entry.createdAt;

/** The channel stream: thread replies stay in their thread unless sent to the channel too. */
export function channelTimeline(items: ReadonlyArray<TeamRelayTimelineItem>) {
  return items.filter(
    (item) => item.kind !== "message" || !item.message.rootId || item.message.alsoToChannel,
  );
}

/** A thread's first message and its replies, oldest first. */
export function threadOf(items: ReadonlyArray<TeamRelayTimelineItem>, rootId: string) {
  let root: TeamRelayMessageItem | null = null;
  const replies: TeamRelayMessageItem[] = [];
  for (const item of items) {
    if (item.kind !== "message") continue;
    if (item.id === rootId) root = item;
    else if (item.message.rootId === rootId) replies.push(item);
  }
  return { root, replies };
}

/** The server's count, or the replies loaded here when it hasn't counted yet. */
export function replyCountOf(
  items: ReadonlyArray<TeamRelayTimelineItem>,
  message: { id: string; replyCount?: number },
) {
  let loaded = 0;
  for (const item of items)
    if (item.kind === "message" && item.message.rootId === message.id) loaded += 1;
  return Math.max(message.replyCount ?? 0, loaded);
}

/** Approval requests still waiting, newest state per request. */
export function pendingRequests(items: ReadonlyArray<TeamRelayTimelineItem>) {
  const latest = new Map<string, { requestId: string; kind: string; status: string }>();
  for (const item of items) {
    if (item.kind !== "activity" || item.entry.activity._tag !== "request") continue;
    latest.set(item.entry.activity.requestId, item.entry.activity);
  }
  return [...latest.values()].filter((request) => request.status === "pending");
}

/**
 * This person's open write windows on bots in this conversation, from the bots' notices: each
 * window's latest notice wins, and one past `expiresAt` (seconds) or ended is gone.
 */
export function activeWriteWindows(
  items: ReadonlyArray<TeamRelayTimelineItem>,
  me: string,
  nowSeconds: number,
) {
  const latest = new Map<string, NonNullable<TeamRelayChatMessage["writeWindow"]>>();
  for (const item of items) {
    const window = item.kind === "message" ? item.message.writeWindow : undefined;
    if (window !== undefined) latest.set(window.grantId, window);
  }
  return [...latest.values()].flatMap((window) =>
    window.ended !== true &&
    window.expiresAt !== undefined &&
    window.expiresAt > nowSeconds &&
    window.holders.includes(me)
      ? [{ groupId: window.groupId, grantId: window.grantId, expiresAt: window.expiresAt }]
      : [],
  );
}

export function displayName(pubkey: string, people: ReadonlyArray<TeamRelayChatPerson>) {
  return people.find((person) => person.pubkey === pubkey)?.displayName ?? pubkey.slice(0, 8);
}

/** People to start a conversation with: one entry each, never this person's own keys. */
export function otherPeople(overview: Pick<TeamRelayChatOverview, "me" | "people">) {
  return overview.people.filter(
    (person) => person.pubkey !== overview.me && person.sameAs === undefined,
  );
}

export function channelPeople(overview: Pick<TeamRelayChatOverview, "me" | "people">) {
  return otherPeople(overview).filter((person) => person.botCanJoinChannels !== false);
}

export function dmTitle(
  channel: Pick<TeamRelayChatChannel, "members">,
  overview: Pick<TeamRelayChatOverview, "me" | "people">,
) {
  return channel.members
    .filter((member) => member !== overview.me)
    .map((member) => displayName(member, overview.people))
    .join(", ");
}

export function channelTitle(
  channel: TeamRelayChatChannel,
  overview: Pick<TeamRelayChatOverview, "me" | "people">,
) {
  return channel.kind === "dm" ? dmTitle(channel, overview) || channel.name : channel.name;
}

/**
 * The `@word` being typed right before the caret, if any. A mention starts the text or follows
 * whitespace, so an email address never opens the picker.
 */
export function mentionAt(text: string, caret: number) {
  const match = /(^|\s)@([\p{L}\p{N}_.-]{0,32})$/u.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: caret - match[2]!.length - 1, query: match[2]! };
}

/** Who `@query` can mention: channel members first, then everyone else this person can see. */
export function mentionCandidates(
  query: string,
  overview: Pick<TeamRelayChatOverview, "me" | "people">,
  members: ReadonlyArray<string>,
  limit = 8,
) {
  const needle = query.toLowerCase();
  const memberSet = new Set(members);
  return channelPeople(overview)
    .filter((person) => person.displayName.toLowerCase().includes(needle))
    .toSorted((a, b) => {
      const rank = (person: TeamRelayChatPerson) =>
        (memberSet.has(person.pubkey) ? 0 : 2) +
        (person.displayName.toLowerCase().startsWith(needle) ? 0 : 1);
      return rank(a) - rank(b) || a.displayName.localeCompare(b.displayName);
    })
    .slice(0, limit);
}

/** Replaces the `@query` at `start..caret` with `@Name `, returning the new text and caret. */
export function applyMention(text: string, start: number, caret: number, name: string) {
  const inserted = `@${name} `;
  return {
    text: text.slice(0, start) + inserted + text.slice(caret),
    caret: start + inserted.length,
  };
}

/** Keep explicit people picks and resolve unambiguous typed bot names, including pasted drafts. */
export function mentionedPubkeys(
  text: string,
  picked: ReadonlyArray<TeamRelayChatPerson>,
  overview: Pick<TeamRelayChatOverview, "me" | "people">,
) {
  const matches = draftMentions(text, overview, picked);
  if (matches.length === 0) return [];
  return matches.filter((key) => {
    const person = overview.people.find((entry) => entry.pubkey === key);
    return person?.bot ? person.botCanJoinChannels !== false : picked.some((p) => p.pubkey === key);
  });
}

/** Splits text around each `@Name` of the mentioned people, for highlighting. */
export function splitMentions(
  content: string,
  mentions: ReadonlyArray<string> | undefined,
  people: ReadonlyArray<TeamRelayChatPerson>,
  /** The reader: a mention of them is marked `self`. */
  me?: string,
): ReadonlyArray<{
  readonly text: string;
  readonly mention: boolean;
  readonly start: number;
  readonly self?: true;
}> {
  const names = (mentions ?? [])
    .map((pubkey) => people.find((person) => person.pubkey === pubkey)?.displayName)
    .filter((name): name is string => name !== undefined && name.length > 0)
    .toSorted((a, b) => b.length - a.length);
  if (names.length === 0) return [{ text: content, mention: false, start: 0 }];
  const pattern = new RegExp(`(@(?:${names.map(escapeRegExp).join("|")}))`, "u");
  const myName =
    me === undefined || !mentions?.includes(me)
      ? undefined
      : people.find((person) => person.pubkey === me)?.displayName;
  let start = 0;
  return content
    .split(pattern)
    .filter((part) => part.length > 0)
    .map((part) => {
      const mention = part.startsWith("@") && pattern.test(part);
      const piece = {
        text: part,
        mention,
        start,
        ...(mention && myName !== undefined && part === `@${myName}`
          ? { self: true as const }
          : {}),
      };
      start += part.length;
      return piece;
    });
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What the list shows for a conversation: the server's counts when it sends them, otherwise a
 * dot when a ping arrived after the last activity this overview knows of.
 */
export function unreadOf(
  channel: Pick<TeamRelayChatChannel, "unreadCount" | "mentionCount" | "lastActivityAt">,
  ping: number | undefined,
  selected: boolean,
) {
  if (selected) return { count: 0, mentions: 0, dot: false };
  const count = channel.unreadCount ?? 0;
  const mentions = channel.mentionCount ?? 0;
  return { count, mentions, dot: count === 0 && (ping ?? 0) > channel.lastActivityAt };
}

/** The newest loaded message to mark read, when it's past the saved cursor. */
export function nextReadCursor(
  items: ReadonlyArray<TeamRelayTimelineItem>,
  current: TeamRelayReadCursor | undefined,
): TeamRelayReadCursor | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind !== "message") continue;
    if (current && (item.message.createdAt < current.at || item.id === current.eventId))
      return null;
    return { eventId: item.id, at: item.message.createdAt };
  }
  return null;
}

/** "Mark unread from here": the cursor just before this message, or null for the whole stream. */
export function cursorBefore(
  items: ReadonlyArray<TeamRelayTimelineItem>,
  messageId: string,
): TeamRelayReadCursor | null {
  let previous: TeamRelayReadCursor | null = null;
  for (const item of items) {
    if (item.kind !== "message") continue;
    if (item.id === messageId) return previous;
    previous = { eventId: item.id, at: item.message.createdAt };
  }
  return null;
}

/** Files the server refuses, so the browser doesn't read them first. */
export const fileTooLarge = (size: number) => size > TEAM_RELAY_MAX_UPLOAD_BYTES;
export const MAX_UPLOAD_MB = TEAM_RELAY_MAX_UPLOAD_BYTES / (1024 * 1024);

/**
 * A client operation id for one send. Reused while the same text is retried, so a send whose
 * outcome was unknown is never posted twice.
 */
export function operationIdFor(
  previous: { readonly key: string; readonly id: string } | null,
  key: string,
  make: () => string = () => randomUUID().replaceAll("-", ""),
) {
  return previous !== null && previous.key === key ? previous : { key, id: make() };
}

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "✅"] as const;

export async function readFileAsBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

export function saveBase64File(name: string, mime: string, dataBase64: string) {
  const binary = atob(dataBase64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

import type {
  MessagingConversationNotify,
  MessagingNotifications,
} from "@t3tools/contracts/settings";
import type {
  TeamRelayChatChannel,
  TeamRelayChatOverview,
  TeamRelayChatPerson,
  TeamRelayChatMessage,
} from "@t3tools/contracts/teamRelayChat";
import { MOBILE_IDENTITY } from "@t3tools/shared/installIdentity";
import * as Schema from "effect/Schema";
import { PingSections } from "./pingSidebar.ts";

import {
  displayName,
  messagingConversationLevel,
  otherPeople,
  parseConversationKey,
  type MessagingConversationRow,
} from "./teamRelayMessaging.ts";

/**
 * Shared pure logic for Ping conversation settings, quote-replies, forwarding, saved messages,
 * reminders, and message links. Used by both `apps/mobile` and `apps/mobile-nitro`.
 */

export type ForwardDestination =
  | {
      readonly _tag: "conversation";
      readonly channel: TeamRelayChatChannel;
      readonly title: string;
    }
  | { readonly _tag: "person"; readonly person: TeamRelayChatPerson };

export type ReminderPreset = "30m" | "1h" | "tomorrow";

export const SavedMessagingItem = Schema.Struct({
  messageId: Schema.String,
  conversationKey: Schema.String,
  author: Schema.String,
  excerpt: Schema.String,
  savedAt: Schema.Number,
});
export type SavedMessagingItem = typeof SavedMessagingItem.Type;

export const MessagingReminderItem = Schema.Struct({
  messageId: Schema.String,
  conversationKey: Schema.String,
  author: Schema.String,
  excerpt: Schema.String,
  remindAt: Schema.Number,
});
export type MessagingReminderItem = typeof MessagingReminderItem.Type;

export const MessagingConversationPrefs = Schema.Struct({
  sections: Schema.optionalKey(Schema.Record(Schema.String, PingSections)),
  notifyOverrides: Schema.Record(Schema.String, Schema.Literals(["all", "mentions", "nothing"])),
  pinnedConversations: Schema.Array(Schema.String),
  savedMessages: Schema.Array(SavedMessagingItem),
  reminders: Schema.Array(MessagingReminderItem),
});
export type MessagingConversationPrefs = typeof MessagingConversationPrefs.Type;

export const EMPTY_MESSAGING_PREFS: MessagingConversationPrefs = {
  notifyOverrides: {},
  pinnedConversations: [],
  savedMessages: [],
  reminders: [],
};

const MAX_QUOTE_CHARS = 140;

/** One-line excerpt of a message, stripping any earlier leading quote block. */
export function quoteExcerpt(content: string): string {
  const parsed = parseQuotedReply(content);
  const body = (parsed === null ? content : parsed.body).replace(/\s+/gu, " ").trim();
  if (body.length <= MAX_QUOTE_CHARS) return body;
  return `${body.slice(0, MAX_QUOTE_CHARS - 1)}…`;
}

/**
 * Formats an inline quote-reply in standard Markdown so every client (desktop, web, mobile)
 * renders it cleanly, and mobile clients parse it into a styled quoted-reply block.
 */
export function formatQuoteReply(
  author: string,
  originalContent: string,
  replyText: string,
): string {
  const cleanAuthor = author.replace(/[\r\n*]+/gu, " ").trim() || "Message";
  const excerpt = quoteExcerpt(originalContent) || "(attachment)";
  return `> **${cleanAuthor}**: ${excerpt}\n\n${replyText.trim()}`;
}

export interface ParsedQuotedReply {
  readonly author: string;
  readonly excerpt: string;
  readonly body: string;
}

const QUOTE_LINE_PATTERN = /^>\s+\*\*([^*\n]+)\*\*:\s*(.*)$/u;

/** Parses a leading quote-reply block produced by `formatQuoteReply`, or null for regular messages. */
export function parseQuotedReply(content: string): ParsedQuotedReply | null {
  const split = content.indexOf("\n\n");
  if (split === -1) return null;
  const header = content.slice(0, split);
  if (header.includes("\n")) return null;
  const match = QUOTE_LINE_PATTERN.exec(header);
  if (!match) return null;
  const author = (match[1] ?? "").trim();
  const excerpt = (match[2] ?? "").trim();
  const body = content.slice(split + 2);
  if (author.length === 0 || body.trim().length === 0) return null;
  return { author, excerpt, body };
}

/** Deep link for copying a Ping message link. */
export function messagingMessageLink(input: {
  readonly environmentId: string;
  readonly conversationKey: string;
  readonly messageId: string;
  readonly rootId?: string | null | undefined;
}): string {
  const base = `${MOBILE_IDENTITY.urlScheme}://messaging/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.conversationKey)}`;
  const params = new URLSearchParams({ message: input.messageId });
  if (input.rootId) params.set("thread", input.rootId);
  return `${base}?${params.toString()}`;
}

function channelDisplayTitle(
  channel: TeamRelayChatChannel,
  overview: TeamRelayChatOverview,
): string {
  if (channel.kind !== "dm") return channel.name;
  const names = channel.members
    .filter((member) => member !== overview.me)
    .map((member) => displayName(member, overview.people));
  return names.length > 0 ? names.join(", ") : channel.name;
}

/**
 * Conversations this person can forward a message to (joined, not archived, not a shared thread),
 * followed by people they have no 1:1 DM with yet (which starts one).
 */
export function forwardDestinations(
  overview: TeamRelayChatOverview,
  filter: string,
): ReadonlyArray<ForwardDestination> {
  const query = filter.trim().toLowerCase();
  const matches = (text: string) => query === "" || text.toLowerCase().includes(query);
  const conversations = overview.channels.flatMap((channel): ForwardDestination[] => {
    if (!channel.member || channel.archived === true || channel.kind === "t3_thread") return [];
    const title = channelDisplayTitle(channel, overview);
    return matches(title) ? [{ _tag: "conversation", channel, title }] : [];
  });
  const withDm = new Set(
    overview.channels.flatMap((channel) =>
      channel.kind === "dm" && channel.member && channel.members.length === 2
        ? channel.members.filter((member) => member !== overview.me)
        : [],
    ),
  );
  const people = otherPeople(overview).flatMap((person): ForwardDestination[] =>
    !withDm.has(person.pubkey) && matches(person.displayName) ? [{ _tag: "person", person }] : [],
  );
  return [...conversations, ...people];
}

/** Sets a conversation's notification level, omitting the key when it matches the default. */
export function withConversationNotifyLevel(
  prefs: MessagingConversationPrefs,
  input: {
    readonly key: string;
    readonly kind: TeamRelayChatChannel["kind"] | "confidential";
    readonly global: MessagingNotifications;
    readonly level: MessagingConversationNotify;
  },
): MessagingConversationPrefs {
  const fallback = messagingConversationLevel({
    key: input.key,
    kind: input.kind,
    global: input.global,
    overrides: {},
  });
  const rest = Object.fromEntries(
    Object.entries(prefs.notifyOverrides).filter(([key]) => key !== input.key),
  );
  return {
    ...prefs,
    notifyOverrides: input.level === fallback ? rest : { ...rest, [input.key]: input.level },
  };
}

/** Toggles mute ("nothing" vs conversation default). */
export function toggleConversationMute(
  prefs: MessagingConversationPrefs,
  input: {
    readonly key: string;
    readonly kind: TeamRelayChatChannel["kind"] | "confidential";
    readonly global: MessagingNotifications;
  },
): MessagingConversationPrefs {
  const current = messagingConversationLevel({
    key: input.key,
    kind: input.kind,
    global: input.global,
    overrides: prefs.notifyOverrides,
  });
  const fallback = messagingConversationLevel({
    key: input.key,
    kind: input.kind,
    global: input.global,
    overrides: {},
  });
  return withConversationNotifyLevel(prefs, {
    ...input,
    level: current === "nothing" ? fallback : "nothing",
  });
}

export function togglePinnedConversation(
  prefs: MessagingConversationPrefs,
  conversationKey: string,
): MessagingConversationPrefs {
  const exists = prefs.pinnedConversations.includes(conversationKey);
  return {
    ...prefs,
    pinnedConversations: exists
      ? prefs.pinnedConversations.filter((key) => key !== conversationKey)
      : [conversationKey, ...prefs.pinnedConversations],
  };
}

/**
 * What this phone keeps about a saved or reminded message. A confidential DM's text is end-to-end
 * encrypted, so its excerpt stays out of the saved file and out of the OS notification store.
 */
export function messageReference(input: {
  readonly message: TeamRelayChatMessage;
  readonly conversationKey: string;
  readonly overview: TeamRelayChatOverview;
}) {
  return {
    messageId: input.message.id,
    conversationKey: input.conversationKey,
    author: displayName(input.message.author, input.overview.people),
    excerpt:
      parseConversationKey(input.conversationKey)?._tag === "group"
        ? quoteExcerpt(input.message.content)
        : "",
  };
}

export function toggleSavedMessage(
  prefs: MessagingConversationPrefs,
  item: SavedMessagingItem,
): { readonly prefs: MessagingConversationPrefs; readonly saved: boolean } {
  const exists = prefs.savedMessages.some((entry) => entry.messageId === item.messageId);
  return {
    saved: !exists,
    prefs: {
      ...prefs,
      savedMessages: exists
        ? prefs.savedMessages.filter((entry) => entry.messageId !== item.messageId)
        : [item, ...prefs.savedMessages.slice(0, 199)],
    },
  };
}

export function addMessageReminder(
  prefs: MessagingConversationPrefs,
  reminder: MessagingReminderItem,
  nowMs: number,
): MessagingConversationPrefs {
  const without = prefs.reminders.filter(
    (entry) => entry.messageId !== reminder.messageId && entry.remindAt > nowMs,
  );
  return {
    ...prefs,
    reminders: [reminder, ...without.slice(0, 99)],
  };
}

/** Computes the reminder timestamp in ms for a preset relative to `nowMs`. */
export function reminderTargetTimestamp(preset: ReminderPreset, nowMs: number): number {
  if (preset === "30m") return nowMs + 30 * 60 * 1000;
  if (preset === "1h") return nowMs + 60 * 60 * 1000;
  // oxlint-disable-next-line effecttsgo/global-date -- tomorrow at 9 is the phone's local calendar; clients call this from React handlers.
  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return tomorrow.getTime();
}

/** Orders pinned rows ahead of unpinned rows while preserving each group's order. */
export function sortRowsWithPinned(
  rows: ReadonlyArray<MessagingConversationRow>,
  pinnedKeys: ReadonlyArray<string>,
): ReadonlyArray<MessagingConversationRow> {
  if (pinnedKeys.length === 0) return rows;
  const pinnedSet = new Set(pinnedKeys);
  const pinned: MessagingConversationRow[] = [];
  const rest: MessagingConversationRow[] = [];
  for (const row of rows) {
    if (pinnedSet.has(row.key)) pinned.push(row);
    else rest.push(row);
  }
  return [...pinned, ...rest];
}

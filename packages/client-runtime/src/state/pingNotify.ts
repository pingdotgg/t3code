import type {
  PingNotificationSchedule,
  PingStateChange,
  PingStateEntries,
} from "@t3tools/contracts/pingState";
import { pingStateValue } from "@t3tools/contracts/pingState";
import type {
  MessagingConversationNotify,
  MessagingNotifications,
} from "@t3tools/contracts/settings";
import type {
  TeamRelayChatChannel,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import {
  cleanPingKeywords,
  pingKeywordMatcher,
  type PingKeywordMatcher,
} from "@t3tools/shared/pingKeywords";
import * as DateTime from "effect/DateTime";

import {
  messagingConversationLevel,
  parseConversationKey,
  type MessagingConversationRow,
} from "./teamRelayMessaging.ts";

/**
 * Whether a Ping message notifies this person. Every client decides with `pingNotify`, so a
 * conversation, a pause or a keyword means the same on each of them.
 */

/** Why a message counts, the same reasons the TruSphere relay gives a phone push. */
export type PingNotifyReason = "dm" | "mention" | "keyword" | "thread_reply" | "channel";

export interface PingNotificationPrefs {
  readonly schedule?: PingNotificationSchedule;
  readonly pausedUntil?: number;
  readonly keywords: ReadonlyArray<string>;
}

/** What follows the person between their computers, while the `notifications` flag is on. */
export interface PingNotifySynced {
  /** Conversation key → muted or not, where the person said so. */
  readonly muted: ReadonlyMap<string, boolean>;
  readonly prefs: PingNotificationPrefs | null;
}

export interface PingNotifySettings {
  readonly global: MessagingNotifications;
  /** This device's own choice for a conversation. */
  readonly overrides: Readonly<Record<string, MessagingConversationNotify>>;
  readonly doNotDisturb: boolean;
  /**
   * Whether this device's own mutes went into the synced ones. Until they did, one of them stands
   * against a conversation that is unmuted there.
   */
  readonly mutesImported: boolean;
  /** Null while the flag is off: then a conversation set to "nothing" is all that mutes it. */
  readonly synced: PingNotifySynced | null;
}

export interface PingNotifyDecision {
  /** Why the message counts: towards the app's badge, and as a mention for the first three. */
  readonly reason: PingNotifyReason;
  /** Whether it also pops up and sounds now. */
  readonly alert: boolean;
}

/** A new message as the server tells of it. */
export interface PingIncomingMessage {
  readonly key: string;
  readonly message: TeamRelayChatMessage;
  /** This person started, replied in or follows its thread. */
  readonly inThread: boolean;
  /** The server's word that a mention of everyone reaches this person. */
  readonly groupMentioned?: boolean;
}

export function readPingNotificationPrefs(
  entries: PingStateEntries<"notifications">,
): PingNotificationPrefs {
  const schedule = pingStateValue(entries, "schedule");
  const pause = pingStateValue(entries, "pause");
  return {
    ...(schedule ? { schedule } : {}),
    ...(pause ? { pausedUntil: pause.until } : {}),
    keywords: pingStateValue(entries, "keywords")?.words ?? [],
  };
}

/** Only what the person changes, so nothing another computer changed meanwhile is undone. */
export const notificationPrefsChange = (patch: {
  /** `undefined` takes it away, as it does a pause. */
  readonly schedule?: PingNotificationSchedule | undefined;
  readonly pausedUntil?: number | undefined;
  readonly keywords?: ReadonlyArray<string>;
}): ReadonlyArray<PingStateChange<"notifications">> => [
  ...("schedule" in patch ? [{ id: "schedule" as const, value: patch.schedule ?? null }] : []),
  ...("pausedUntil" in patch
    ? [
        {
          id: "pause" as const,
          value: patch.pausedUntil === undefined ? null : { until: patch.pausedUntil },
        },
      ]
    : []),
  ...(patch.keywords
    ? [{ id: "keywords" as const, value: { words: cleanPingKeywords(patch.keywords) } }]
    : []),
];

/** Older than this when it arrives: a backlog after a reconnect, not something just sent. */
const STALE_NOTIFICATION_SECONDS = 5 * 60;

/** A conversation's level with the synced mute, which goes before this device's own once imported. */
export function pingConversationLevel(input: {
  readonly key: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  readonly global: MessagingNotifications;
  readonly overrides: Readonly<Record<string, MessagingConversationNotify>>;
  /** Undefined where nobody said, or nothing is synced. */
  readonly muted: boolean | undefined;
  readonly mutesImported: boolean;
}): MessagingConversationNotify {
  if (input.muted === true) return "nothing";
  const here = messagingConversationLevel(input);
  // Unmuted on another computer: back to the default, not to this device's old mute.
  return input.muted === false && input.mutesImported && here === "nothing"
    ? messagingConversationLevel({ ...input, overrides: {} })
    : here;
}

const levelOf = (
  key: string,
  kind: TeamRelayChatChannel["kind"] | "confidential",
  { global, overrides, mutesImported, synced }: PingNotifySettings,
) =>
  pingConversationLevel({
    key,
    kind,
    global,
    overrides,
    mutesImported,
    muted: synced?.muted.get(key),
  });

/**
 * Whether anything may pop up for this conversation now. A message that counts still has to pass
 * it, and so does someone asking this person to join a huddle there.
 */
export const pingMayAlert = (input: {
  readonly key: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  readonly settings: PingNotifySettings;
  /** Seconds since the epoch. */
  readonly now: number;
}) =>
  input.settings.global !== "off" &&
  !input.settings.doNotDisturb &&
  levelOf(input.key, input.kind, input.settings) !== "nothing" &&
  pingQuiet(input.settings.synced?.prefs ?? null, input.now * 1000) === null;

/**
 * Whether a new message in a conversation that isn't on screen counts, and whether it alerts.
 * Null for this person's own messages (any of their keys), their own shared thread's bot output
 * echoed back, a message already read on another device and a conversation they haven't joined.
 */
export function pingNotify(input: {
  readonly overview: Pick<TeamRelayChatOverview, "me" | "people" | "channels">;
  readonly event: PingIncomingMessage;
  readonly settings: PingNotifySettings;
  /** Seconds since the epoch. */
  readonly now: number;
}): PingNotifyDecision | null {
  const { overview, settings, now } = input;
  const { key, message, inThread, groupMentioned } = input.event;
  if (settings.global === "off") return null;
  const conversation = parseConversationKey(key);
  if (conversation === null) return null;
  const author = overview.people.find((person) => person.pubkey === message.author);
  if (message.author === overview.me || author?.sameAs === overview.me) return null;
  if (message.createdAt < now - STALE_NOTIFICATION_SECONDS) return null;
  let kind: MessagingConversationRow["kind"] = "confidential";
  if (conversation._tag === "group") {
    const channel = overview.channels.find((c) => c.groupId === conversation.groupId);
    if (channel === undefined || !channel.member || channel.archived === true) return null;
    if (channel.readCursor !== undefined && channel.readCursor.at >= message.createdAt) return null;
    // The person's own run, shared to the relay, posts as a bot: that is their own work echoed.
    if (channel.kind === "t3_thread" && channel.owner === true && author?.bot === true) return null;
    kind = channel.kind;
  }
  const { synced } = settings;
  const level = levelOf(key, kind, settings);
  const reason = ((): PingNotifyReason | null => {
    if (level === "nothing" && synced === null) return null;
    if (level === "all" && (kind === "dm" || kind === "confidential")) return "dm";
    if (message.mentions?.includes(overview.me) === true || groupMentioned === true)
      return "mention";
    if (
      kind !== "confidential" &&
      pingKeywordMatcher(synced?.prefs?.keywords ?? [])?.matches(message.content)
    )
      return "keyword";
    if (level === "nothing") return null;
    if (message.rootId !== undefined && inThread) return "thread_reply";
    return level === "all" ? "channel" : null;
  })();
  if (reason === null) return null;
  return { reason, alert: pingMayAlert({ key, kind, settings, now }) };
}

interface MessagePart {
  readonly text: string;
  readonly mention: boolean;
  readonly start: number;
  readonly self?: true;
}

/** Marks the person's keywords in a message's text as mentions of them, around the real ones. */
export const markPingKeywords = (
  parts: ReadonlyArray<MessagePart>,
  keywords: PingKeywordMatcher,
): ReadonlyArray<MessagePart> =>
  parts.flatMap((part) => {
    if (part.mention) return [part];
    const marked: MessagePart[] = [];
    let from = 0;
    const add = (to: number, isKeyword: boolean) => {
      if (to > from)
        marked.push({
          text: part.text.slice(from, to),
          mention: isKeyword,
          start: part.start + from,
          ...(isKeyword ? { self: true as const } : {}),
        });
      from = to;
    };
    for (const { start, end } of keywords.ranges(part.text)) {
      add(start, false);
      add(end, true);
    }
    add(part.text.length, false);
    return marked;
  });

// Pause and schedule

export type PingQuiet =
  | { readonly _tag: "paused"; readonly until: number }
  | { readonly _tag: "schedule" };

/** Why Ping keeps quiet for this person now, or null. `now` is epoch milliseconds. */
export function pingQuiet(prefs: PingNotificationPrefs | null, now: number): PingQuiet | null {
  if (prefs?.pausedUntil !== undefined && prefs.pausedUntil > now)
    return { _tag: "paused", until: prefs.pausedUntil };
  return prefs?.schedule && !isInPingSchedule(prefs.schedule, now) ? { _tag: "schedule" } : null;
}

const clocks = new Map<string, Intl.DateTimeFormat | null>();
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function clockIn(timeZone: string) {
  const held = clocks.get(timeZone);
  if (held !== undefined) return held;
  let clock: Intl.DateTimeFormat | null = null;
  try {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    // A zone this device doesn't know.
  }
  clocks.set(timeZone, clock);
  return clock;
}

/**
 * Whether notifications are on at `now` (epoch milliseconds). Hours past midnight belong to the
 * day they started on; the same time twice is the whole day.
 */
export function isInPingSchedule(schedule: PingNotificationSchedule, now: number): boolean {
  const clock = clockIn(schedule.timeZone);
  if (!clock) return true;
  const parts = Object.fromEntries(
    clock.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  const today = WEEKDAYS.indexOf(parts.weekday ?? "");
  const time = `${parts.hour}:${parts.minute}`;
  const { days, from, to } = schedule;
  if (from === to) return days.includes(today);
  if (from < to) return days.includes(today) && time >= from && time < to;
  return (days.includes(today) && time >= from) || (days.includes((today + 6) % 7) && time < to);
}

export type PingPausePreset = "30m" | "1h" | "2h" | "4h" | "tomorrow" | "monday";

/** When each preset ends; tomorrow and Monday mean 9 in the morning in this IANA zone. */
export function pingPausePresets(
  now: number,
  timeZone: string,
): ReadonlyArray<{ readonly id: PingPausePreset; readonly until: number }> {
  const minutes = (count: number) => now + count * 60_000;
  const today = DateTime.makeZonedUnsafe(now, { timeZone });
  const morning = (days: number) =>
    DateTime.toEpochMillis(
      DateTime.setParts(DateTime.add(today, { days }), {
        hour: 9,
        minute: 0,
        second: 0,
        millisecond: 0,
      }),
    );
  return [
    { id: "30m", until: minutes(30) },
    { id: "1h", until: minutes(60) },
    { id: "2h", until: minutes(120) },
    { id: "4h", until: minutes(240) },
    { id: "tomorrow", until: morning(1) },
    { id: "monday", until: morning((8 - DateTime.getPart(today, "weekDay")) % 7 || 7) },
  ];
}

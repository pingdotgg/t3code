/**
 * Presence, typing and read receipts on the wire, with no I/O. The kinds, timings and privacy
 * rules are in docs/operations/messaging-presence-and-receipts.md.
 */
import {
  TEAM_RELAY_STATUS_TEXT_MAX,
  type TeamRelayPersonStatus,
} from "@t3tools/contracts/teamRelayPeople";
import {
  type TeamRelayPresenceStatus,
  type TeamRelayReadCursor,
  type TeamRelayReadReceipt,
} from "@t3tools/contracts/teamRelayChat";

import { KIND, tagValue, type NostrDraft, type NostrEvent } from "./nostr.ts";

export const PRESENCE_HEARTBEAT_SECONDS = 60;
/** Two and a half heartbeats: one lost heartbeat never flickers someone offline. */
export const PRESENCE_EXPIRY_SECONDS = 150;
const PRESENCE_IDLE_SECONDS = 10 * 60;
export const TYPING_THROTTLE_SECONDS = 3;
export const TYPING_EXPIRY_SECONDS = 6;

const STATUSES: ReadonlySet<string> = new Set(["online", "away", "dnd", "offline"]);
const HEX64 = /^[0-9a-f]{64}$/;

export const presenceStatus = (input: {
  readonly dnd: boolean;
  /** Set away by hand: activity doesn't bring this person back online. */
  readonly away: boolean;
  readonly lastActiveAt: number | null;
  readonly now: number;
}): Exclude<TeamRelayPresenceStatus, "offline"> =>
  input.dnd
    ? "dnd"
    : !input.away &&
        input.lastActiveAt !== null &&
        input.now - input.lastActiveAt < PRESENCE_IDLE_SECONDS
      ? "online"
      : "away";

type Draft = Omit<NostrDraft, "created_at">;

export const presenceDraft = (status: TeamRelayPresenceStatus, now: number): Draft => ({
  kind: KIND.presence,
  tags: [
    ["status", status],
    ["expiration", String(now + PRESENCE_EXPIRY_SECONDS)],
  ],
  content: "",
});

export const typingDraft = (groupId: string, now: number): Draft => ({
  kind: KIND.typing,
  tags: [
    ["h", groupId],
    ["expiration", String(now + TYPING_EXPIRY_SECONDS)],
  ],
  content: "",
});

export const receiptDraft = (groupId: string, cursor: TeamRelayReadCursor): Draft => ({
  kind: KIND.readReceipt,
  tags: [
    ["d", groupId],
    ["h", groupId],
    ["e", cursor.eventId],
    ["at", String(cursor.at)],
  ],
  content: "",
});

/** The NIP-40 expiration, capped at `window` after arrival so a fast clock can't extend it. */
const expiresAt = (event: NostrEvent, receivedAt: number, window: number) => {
  const tag = Number(tagValue(event, "expiration"));
  return Math.min(Number.isFinite(tag) ? tag : receivedAt + window, receivedAt + window);
};

export const parsePresence = (event: NostrEvent, receivedAt: number) => {
  const status = tagValue(event, "status");
  if (event.kind !== KIND.presence || status === undefined || !STATUSES.has(status)) return null;
  if (status === "offline")
    return { pubkey: event.pubkey, status: "offline" as const, expiresAt: receivedAt };
  const until = expiresAt(event, receivedAt, PRESENCE_EXPIRY_SECONDS);
  return until > receivedAt
    ? { pubkey: event.pubkey, status: status as TeamRelayPresenceStatus, expiresAt: until }
    : null;
};

/** A typing event lasts its window from arrival; one already past its own expiration is dropped. */
export const parseTyping = (event: NostrEvent, receivedAt: number) => {
  const groupId = tagValue(event, "h");
  if (event.kind !== KIND.typing || groupId === undefined) return null;
  const tag = Number(tagValue(event, "expiration"));
  if (Number.isFinite(tag) && tag <= receivedAt) return null;
  return { pubkey: event.pubkey, groupId, expiresAt: receivedAt + TYPING_EXPIRY_SECONDS };
};

export const parseReceipt = (event: NostrEvent): TeamRelayReadReceipt | null => {
  const eventId = tagValue(event, "e");
  const at = Number(tagValue(event, "at"));
  if (event.kind !== KIND.readReceipt || !eventId || !HEX64.test(eventId) || !Number.isFinite(at))
    return null;
  return { pubkey: event.pubkey, eventId, at, readAt: event.created_at };
};

/** Each author's newest receipt (NIP-01 replaceable order). */
export const newestReceipts = (events: ReadonlyArray<NostrEvent>) => {
  const newest = new Map<string, NostrEvent>();
  for (const event of events) {
    const best = newest.get(event.pubkey);
    if (
      !best ||
      event.created_at > best.created_at ||
      (event.created_at === best.created_at && event.id < best.id)
    )
      newest.set(event.pubkey, event);
  }
  return [...newest.values()].flatMap((event) => parseReceipt(event) ?? []);
};

/** One `true` per key per window of `seconds`. */
export const makeThrottle = (seconds: number) => {
  const last = new Map<string, number>();
  return (key: string, now: number) => {
    const previous = last.get(key);
    if (previous !== undefined && now - previous < seconds) return false;
    last.set(key, now);
    return true;
  };
};

const STATUS_D = "general";

/** A NIP-38 status: text in content, emoji and Do Not Disturb as tags, expiry as NIP-40. */
export const statusDraft = (status: TeamRelayPersonStatus | null): Draft => {
  if (status === null) return { kind: KIND.userStatus, tags: [["d", STATUS_D]], content: "" };
  const expires = status.expiresAt === null ? Number.NaN : Date.parse(status.expiresAt);
  return {
    kind: KIND.userStatus,
    tags: [
      ["d", STATUS_D],
      ...(status.emoji ? [["emoji", status.emoji]] : []),
      ...(status.dnd ? [["dnd", "1"]] : []),
      ...(Number.isFinite(expires) ? [["expiration", String(Math.floor(expires / 1000))]] : []),
    ],
    content: status.text,
  };
};

/** `status: null` is a cleared or lapsed status; anything not a general status is `null`. */
export const parseStatus = (event: NostrEvent, now: number) => {
  if (event.kind !== KIND.userStatus || tagValue(event, "d") !== STATUS_D) return null;
  const emoji = tagValue(event, "emoji")?.slice(0, 32) || null;
  const expiration = Number(tagValue(event, "expiration"));
  const lapsed = Number.isFinite(expiration) && expiration <= now;
  const text = event.content.slice(0, TEAM_RELAY_STATUS_TEXT_MAX);
  const status: TeamRelayPersonStatus | null =
    lapsed || (text === "" && emoji === null)
      ? null
      : {
          emoji,
          text,
          expiresAt: Number.isFinite(expiration)
            ? // oxlint-disable-next-line effecttsgo/global-date -- a pure parser: the wire carries unix seconds, the contract an ISO time.
              new Date(expiration * 1000).toISOString()
            : null,
          dnd: tagValue(event, "dnd") === "1",
        };
  return { pubkey: event.pubkey, status, at: event.created_at };
};

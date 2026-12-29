import type {
  TeamRelayChatHistory,
  TeamRelayChatMessage,
  TeamRelayChatPerson,
  TeamRelayPresenceStatus,
  TeamRelayReadReceipt,
} from "@t3tools/contracts/teamRelayChat";

import type { TeamRelayLivePresence, TeamRelayLiveState } from "./teamRelay.ts";

/**
 * Presence, typing and read receipts as people see them, shared by web and mobile. No I/O; the
 * timings and rules are in docs/operations/messaging-presence-and-receipts.md.
 */

type People = ReadonlyArray<TeamRelayChatPerson>;

/** The key a person is known by on every device (`members` and `me` use it). */
const mainKey = (pubkey: string, people: People) =>
  people.find((person) => person.pubkey === pubkey)?.sameAs ?? pubkey;

const RANK: Record<TeamRelayPresenceStatus, number> = { offline: 0, away: 1, online: 2, dnd: 3 };

/**
 * A person's presence: the strongest live status across their keys (`dnd` over `online` over
 * `away`). Bots show online whenever known: their host answers while it runs.
 */
export function personPresence(
  pubkey: string,
  people: People,
  presence: Readonly<Record<string, TeamRelayLivePresence>> | undefined,
  now: number,
): TeamRelayPresenceStatus {
  const main = mainKey(pubkey, people);
  if (people.some((person) => person.bot && (person.pubkey === main || person.sameAs === main)))
    return "online";
  return presenceByPerson(people, presence, now).get(main) ?? "offline";
}

export function presenceByPerson(
  people: People,
  presence: TeamRelayLiveState["presence"],
  now: number,
) {
  const aliases = new Map(people.map((person) => [person.pubkey, person.sameAs]));
  const statuses = new Map<string, TeamRelayPresenceStatus>();
  for (const [key, entry] of Object.entries(presence ?? {})) {
    if (entry.until <= now) continue;
    const main = aliases.get(key) ?? key;
    if (RANK[entry.status] > RANK[statuses.get(main) ?? "offline"])
      statuses.set(main, entry.status);
  }
  return statuses;
}

/** Who is typing now, one main key per person, never this person, in the order they started. */
export function typingPeople(
  typing: Readonly<Record<string, number>> | undefined,
  people: People,
  me: string,
  now: number,
): ReadonlyArray<string> {
  const out: string[] = [];
  for (const [key, until] of Object.entries(typing ?? {})) {
    const main = mainKey(key, people);
    if (until > now && main !== me && !out.includes(main)) out.push(main);
  }
  return out;
}

/** The soonest typing expiry after `now`, so a view knows when to look again. */
export function nextTypingExpiry(
  typing: Readonly<Record<string, number>> | undefined,
  now: number,
): number | null {
  const pending = Object.values(typing ?? {}).filter((until) => until > now);
  return pending.length === 0 ? null : Math.min(...pending);
}

/** Receipts from the newest history page, with any that arrived live since. */
export function receiptsOf(
  pages: ReadonlyArray<TeamRelayChatHistory>,
  live: TeamRelayLiveState | null,
): ReadonlyArray<TeamRelayReadReceipt> {
  const byKey = new Map<string, TeamRelayReadReceipt>();
  for (const page of pages)
    for (const receipt of page.receipts ?? []) byKey.set(receipt.pubkey, receipt);
  for (const receipt of Object.values(live?.receipts ?? {})) {
    const known = byKey.get(receipt.pubkey);
    if (!known || receipt.readAt >= known.readAt) byKey.set(receipt.pubkey, receipt);
  }
  return [...byKey.values()];
}

export interface ReadReceiptSummary {
  /** This person's own last message, which the line goes under. */
  readonly messageId: string;
  /** Main keys of everyone else who has read it, in member order. */
  readonly seenBy: ReadonlyArray<string>;
  /** In a DM or group DM, every other member has read it; always false in a channel. */
  readonly everyone: boolean;
  /** When the last of them read it, in seconds. */
  readonly seenAt: number;
}

/**
 * What to show under this person's last message, or null when nobody has read it yet. A DM or
 * group DM (`dm`) says "Seen" once everyone has; a channel only counts readers.
 */
export function readReceiptSummary(input: {
  readonly messages: ReadonlyArray<TeamRelayChatMessage>;
  readonly receipts: ReadonlyArray<TeamRelayReadReceipt>;
  readonly me: string;
  readonly people: People;
  readonly members: ReadonlyArray<string>;
  readonly kind: "dm" | "channel";
}): ReadReceiptSummary | null {
  const { me, people } = input;
  let mine: TeamRelayChatMessage | undefined;
  for (const message of input.messages)
    if (mainKey(message.author, people) === me && (!mine || message.createdAt >= mine.createdAt))
      mine = message;
  if (!mine) return null;
  // Like the read cursor, a receipt reads everything at or before its message's second.
  const readAt = new Map<string, number>();
  for (const receipt of input.receipts) {
    const reader = mainKey(receipt.pubkey, people);
    if (reader === me || receipt.at < mine.createdAt) continue;
    readAt.set(reader, Math.max(readAt.get(reader) ?? 0, receipt.readAt));
  }
  if (readAt.size === 0) return null;
  const others = input.members.filter((member) => member !== me);
  const order = (key: string) => {
    const index = others.indexOf(key);
    return index === -1 ? others.length : index;
  };
  const seenBy = [...readAt.keys()].sort((a, b) => order(a) - order(b));
  return {
    messageId: mine.id,
    seenBy,
    // Channels only count: "everyone" in a busy channel would flip with every join.
    everyone:
      input.kind === "dm" && others.length > 0 && others.every((member) => readAt.has(member)),
    seenAt: Math.max(...readAt.values()),
  };
}

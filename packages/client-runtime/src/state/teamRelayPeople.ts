// oxlint-disable effecttsgo/global-date -- Status expiry, tenure and local time are calendar values in the viewer's zone, read with Intl.
import {
  liveTeamRelayStatus,
  type TeamRelayPersonCard,
  type TeamRelayPersonStatus,
} from "@t3tools/contracts/teamRelayPeople";
import { type TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";

import type { TeamRelayLiveStatus } from "./teamRelay.ts";

/**
 * People cards as people see them, shared by web and mobile: which status is current, local
 * time, tenure, and the status picker's clear-after choices. No I/O.
 */

type People = ReadonlyArray<TeamRelayChatPerson>;

const mainKey = (pubkey: string, people: People) =>
  people.find((person) => person.pubkey === pubkey)?.sameAs ?? pubkey;

/**
 * A person's custom status now: the newest the relay sent across their keys, else their card's.
 * A relay `null` is a status they cleared after the card was cached. Lapsed statuses read as none.
 */
export function personStatus(
  pubkey: string,
  people: People,
  card: Pick<TeamRelayPersonCard, "status"> | undefined,
  live: Readonly<Record<string, TeamRelayLiveStatus>> | undefined,
  now: number,
): TeamRelayPersonStatus | null {
  const main = mainKey(pubkey, people);
  let newest: TeamRelayLiveStatus | undefined;
  for (const [key, entry] of Object.entries(live ?? {}))
    if (mainKey(key, people) === main && (!newest || entry.at > newest.at)) newest = entry;
  return liveTeamRelayStatus(newest ? newest.status : card?.status, now);
}

/** The card for a person, looked up by any of their keys. */
export function cardFor(
  pubkey: string,
  people: People,
  cards: ReadonlyArray<TeamRelayPersonCard> | undefined,
): TeamRelayPersonCard | undefined {
  const main = mainKey(pubkey, people);
  return cards?.find((card) => card.pubkey === pubkey || mainKey(card.pubkey, people) === main);
}

/** One key per person who isn't a bot, for asking TruSphere about everyone on screen. */
export function cardKeys(people: People): ReadonlyArray<string> {
  const keys = new Set<string>();
  for (const person of people) if (!person.bot) keys.add(person.sameAs ?? person.pubkey);
  return [...keys].sort();
}

/** "5:45 PM" in `timeZone`, or null for a zone this runtime doesn't know. */
export function localTime(timeZone: string | null, now: number, locale?: string): string | null {
  if (!timeZone) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
    }).format(now);
  } catch {
    return null;
  }
}

/** Whole years and months since an ISO hire date, or null when it is missing or in the future. */
export function tenure(
  hireDate: string | null,
  now: Date,
): { readonly years: number; readonly months: number } | null {
  if (!hireDate) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(hireDate);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  let total = (now.getFullYear() - year) * 12 + (now.getMonth() + 1 - month);
  if (now.getDate() < day) total -= 1;
  if (total < 0) return null;
  return { years: Math.floor(total / 12), months: total % 12 };
}

/** The hire date as a local calendar date (no time zone shift). */
export function hireDateValue(hireDate: string | null): Date | null {
  const match = hireDate ? /^(\d{4})-(\d{2})-(\d{2})/.exec(hireDate) : null;
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

export const STATUS_CLEAR_AFTER = ["30m", "1h", "4h", "today", "week", "never"] as const;
export type StatusClearAfter = (typeof STATUS_CLEAR_AFTER)[number];

/** When a status set at `now` with `choice` lapses, as an ISO time; `never` is null. */
export function statusExpiry(choice: StatusClearAfter, now: Date): string | null {
  const at = new Date(now);
  switch (choice) {
    case "30m":
      return new Date(now.getTime() + 30 * 60_000).toISOString();
    case "1h":
      return new Date(now.getTime() + 60 * 60_000).toISOString();
    case "4h":
      return new Date(now.getTime() + 4 * 60 * 60_000).toISOString();
    case "today":
      at.setHours(23, 59, 59, 0);
      return at.toISOString();
    case "week":
      // The end of Sunday, local time.
      at.setDate(at.getDate() + ((7 - at.getDay()) % 7));
      at.setHours(23, 59, 59, 0);
      return at.toISOString();
    case "never":
      return null;
  }
}

/** Only https links are shown or saved. */
export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** One emoji, possibly with modifiers or joiners, as TruSphere requires; it has the final say. */
export function isSingleEmoji(value: string): boolean {
  const points = Array.from(value);
  return (
    points.length > 0 &&
    points.length <= 10 &&
    /\p{Extended_Pictographic}/u.test(value) &&
    /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f)+$/u.test(value)
  );
}

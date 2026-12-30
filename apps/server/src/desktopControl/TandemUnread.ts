/**
 * The words somebody still has to decide on, and those whose answer nobody could read. Pure; the
 * session keeps one. An approval waits for all of them.
 */
import { type Asked, type Basis, leastOf } from "./TandemReading.ts";

/** The newest version of an utterance with words that are worth a decision. */
export interface Waiting {
  readonly id: string;
  readonly text: string;
  readonly final: boolean;
  readonly typed: boolean;
  /** The session's count as those words came. */
  readonly rev: number;
  /** The first of its words that no answer has read. */
  readonly from: number;
}

export interface Missed {
  readonly rev: number;
  readonly from: number;
  /** A call has them in its recent words, so its next decision reads them. */
  readonly told: boolean;
}

export interface Unread {
  /** For the fallback to decide on. */
  readonly mac?: Waiting | undefined;
  /** For the cluster call to decide on. */
  readonly call?: Waiting | undefined;
  /** Nobody is deciding on these any more: their answer could not be read. */
  readonly missed?: Missed | undefined;
}

export const NOTHING_UNREAD: Unread = {};

/** The first word the next question has to hold, however long ago it was said. */
export const firstOf = ({ mac, call, missed }: Unread): number | undefined => {
  const froms = [mac, call, missed].flatMap((one) => (one === undefined ? [] : [one.from]));
  return froms.length === 0 ? undefined : Math.min(...froms);
};

/** An utterance moved on; `from` is its first new word, or null when none is worth a decision. */
export const heard = (
  unread: Unread,
  by: "mac" | "call",
  words: Omit<Waiting, "rev" | "from">,
  rev: number,
  from: number | null,
): Unread => {
  const { id, text, final, typed } = words;
  const before = unread[by];
  if (from !== null) {
    const next = { id, text, final, typed, rev, from: leastOf(before?.from ?? null, from) };
    return { ...unread, [by]: next };
  }
  return before?.id === id ? { ...unread, [by]: { ...before, text, final } } : unread;
};

/** What is left of it once an answer has read as far as `read`. */
const after = (one: Waiting | undefined, { heard: { rev }, words, changedFrom }: Basis) => {
  if (one === undefined || rev >= one.rev) return undefined;
  const to = Math.max(one.from, words);
  return { ...one, from: changedFrom === null ? to : Math.min(to, changedFrom) };
};

/** The fallback decided on a question that held every word from `from` on. */
export const readByFallback = (unread: Unread, read: Asked): Unread => ({
  ...unread,
  mac: unread.mac && read.from <= unread.mac.from ? after(unread.mac, read) : unread.mac,
  missed:
    unread.missed && read.from <= unread.missed.from && read.heard.rev >= unread.missed.rev
      ? undefined
      : unread.missed,
});

/** The call decided on its words, and on the recent ones it was given as it began. */
export const readByCall = (unread: Unread, read: Basis): Unread => ({
  ...unread,
  call: after(unread.call, read),
  missed: unread.missed?.told === true ? undefined : unread.missed,
});

/** The fallback's answer could not be read, so nobody is deciding on its words. */
export const unreadable = ({ mac, missed, ...others }: Unread): Unread => ({
  ...others,
  missed:
    mac === undefined
      ? missed
      : { rev: mac.rev, from: leastOf(missed?.from ?? null, mac.from), told: false },
});

export const toldToCall = (unread: Unread): Unread =>
  unread.missed === undefined ? unread : { ...unread, missed: { ...unread.missed, told: true } };

/** The call ended, so the fallback decides on what it left. */
export const leftByCall = ({ call, ...unread }: Unread): Unread =>
  call === undefined
    ? unread
    : { ...unread, mac: { ...call, from: leastOf(unread.mac?.from ?? null, call.from) } };

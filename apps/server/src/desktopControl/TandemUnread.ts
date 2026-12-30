/**
 * The words somebody still has to decide on, which an approval waits for, and those whose answer
 * nobody could read. Pure; the session keeps one.
 */
import { type Basis, leastOf } from "./TandemReading.ts";
import { keepFrom, type Kept, type Transcript } from "./TandemTranscript.ts";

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

/** Words whose answer nobody could read. One more question holds them, and then they are over. */
export interface Lost extends Kept {
  /** When the last of them was said. */
  readonly at: number;
  readonly asked: boolean;
}

export interface Unread {
  /** For the fallback to decide on. */
  readonly mac?: Waiting | undefined;
  /** For the cluster call to decide on. */
  readonly call?: Waiting | undefined;
  readonly lost?: Lost | undefined;
}

export const NOTHING_UNREAD: Unread = {};

/** The first word the next question has to hold, however long ago it was said. */
export const firstOf = ({ mac, call }: Unread): number | undefined => {
  const froms = [mac, call].flatMap((one) => (one === undefined ? [] : [one.from]));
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

/** Somebody decided on these words. */
export const read = (unread: Unread, by: "mac" | "call", basis: Basis): Unread => ({
  ...unread,
  [by]: after(unread[by], basis),
});

/** The fallback's answer could not be read, so nobody is deciding on its words. */
export const unreadable = ({ mac, ...others }: Unread, transcript: Transcript): Unread =>
  mac === undefined
    ? others
    : {
        ...others,
        lost: {
          // A call may have decided on what was spoken meanwhile.
          ...keepFrom(transcript, mac.from, (id) => !mac.typed || id.startsWith("typed:")),
          at: transcript.words.findLast(({ source }) => source === mac.id)?.at ?? 0,
          asked: false,
        },
      };

/** What the next question has to hold besides the last half minute. */
export const owed = ({ lost }: Unread) => (lost?.asked === false ? lost : undefined);

export const asked = (unread: Unread): Unread =>
  unread.lost === undefined ? unread : { ...unread, lost: { ...unread.lost, asked: true } };

/** The call ended, so the fallback decides on what it left. */
export const leftByCall = ({ call, ...unread }: Unread): Unread =>
  call === undefined
    ? unread
    : { ...unread, mac: { ...call, from: leastOf(unread.mac?.from ?? null, call.from) } };

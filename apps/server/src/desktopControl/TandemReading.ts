/**
 * How far each source of decisions has read the words, in the session's own count of them. A word
 * the session holds has one number from the start of the session on, whichever source heard it.
 */
import type {
  TandemHeard,
  TandemIrreversibleAction,
  TandemListeningState,
} from "@t3tools/contracts/tandemSession";

import type { HeardByCall } from "./TandemCallSource.ts";
import type { Answer } from "./TandemDecisionSource.ts";
import type { Knows } from "./TandemReplies.ts";
import { type Transcript, wordCount } from "./TandemTranscript.ts";

export interface Words {
  /** One utterance; the same id again rewrites it. Typed ones begin with `typed:`. */
  readonly id: string;
  /** All of it so far. */
  readonly text: string;
  readonly final: boolean;
  /** An early part of the request, for the pill's thread; the session hears it as it is said. */
  readonly draft?: boolean;
  /** Typed words are finished and never change. */
  readonly typed: boolean;
  /** How long ago the microphone last heard a voice, as speech recognition runs behind. */
  readonly quietMs?: number;
  /** This Mac's count of the utterance's versions; the call counts its own. */
  readonly rev?: number | undefined;
  /** Some of them were said before the TruSphere account changed, however late they were heard. */
  readonly otherAccount?: boolean | undefined;
  /** Set when the cluster call heard them, and so decides on them. */
  readonly call?: HeardByCall | undefined;
}

/** What a decision rests on, in the session's own count of words. */
export interface Basis {
  readonly heard: TandemHeard;
  readonly words: number;
  readonly typed: boolean;
  /** The first word that was rewritten since. */
  readonly changedFrom: number | null;
}

/** What the fallback was asked about. */
export interface Asked extends Basis {
  /**
   * What it was to decide on: everything heard, only typed words because the call decides on the
   * spoken ones, or only news.
   */
  readonly about: "all" | "typed" | "news";
  /** The last Stop before it. */
  readonly stoppedAt: number;
  /** Whether Tandem was awake then. */
  readonly listening: TandemListeningState;
  /** How many messages had been typed. */
  readonly typedCount: number;
  readonly knows: Knows;
}

/** Far more than change while the call makes one decision. */
export const CALL_VERSIONS = 200;

/** One version of the call's words. */
export interface CallWords extends Basis {
  readonly callId: string;
  readonly rev: number;
  /** Where in the call's audio its last word ends, and when that was in the session. */
  readonly audioMs: number;
  readonly endedAt: number;
  /** Tandem slept after it, and the helper keeps what is said then to itself. */
  readonly slept: boolean;
}

export interface MadeDecision {
  readonly id: string;
  /** How many words it had read. */
  readonly words: number;
  /** Where the words that could still change began, as it is asked again once they settle. */
  readonly rereads?: number | undefined;
  readonly byCall: boolean;
  readonly rewritten: boolean;
  /** It decided on all of them, where the fallback leaves the call's to the call. */
  readonly onAll: boolean;
}

/** News the call was told and may still have to decide on. */
export interface Handed {
  readonly line: string;
  readonly bubbleId: string;
  /** Somebody has to decide on it, as on a step that was refused. */
  readonly asks: boolean;
  readonly refused?: TandemIrreversibleAction | undefined;
}

/** What a call reads before its own first word: all that the session had heard. */
export const heardBefore = (
  callId: string,
  heard: TandemHeard,
  words: Transcript,
  slept: boolean,
): CallWords => ({
  callId,
  rev: 0,
  audioMs: 0,
  endedAt: heard.audioMs,
  heard,
  words: wordCount(words),
  typed: false,
  changedFrom: null,
  slept,
});

export const leastOf = (a: number | null, b: number) => (a === null ? b : Math.min(a, b));
export const reached = (words: number, from: number | null) => from !== null && from < words;

type FromCall = NonNullable<Answer["from"]>;

/** The version of the call's words a decision read, or the newest before it. */
export const readBy = (versions: ReadonlyArray<CallWords>, { callId, heard }: FromCall) => {
  const read = versions.findLast((one) => one.callId === callId && one.rev <= heard.rev);
  if (read === undefined) return undefined;
  const audioMs = Math.max(0, read.endedAt + heard.audioMs - read.audioMs);
  return { ...read, heard: { ...read.heard, tentative: heard.tentative, audioMs } };
};

/** The newest version is the last one before Tandem slept. */
export const dozeOff = (versions: ReadonlyArray<CallWords>) =>
  versions.map((one, index) => (index === versions.length - 1 ? { ...one, slept: true } : one));

/** An approval can't rest on the words from here on, as they changed or their end was lost. */
export const without = <A extends Basis>(one: A, from: number): A => ({
  ...one,
  changedFrom: leastOf(one.changedFrom, from),
});

/** The newest version of an utterance, by who counted it: a call and the Mac each count their own. */
export interface Counted {
  readonly by: string;
  readonly rev: number;
  /** Who counted it before, and is done with it. */
  readonly past: ReadonlyArray<string>;
}

type Numbered = Pick<Words, "rev"> & {
  readonly call?: { readonly callId: string; readonly rev: number } | undefined;
};

export const revOf = ({ rev, call }: Numbered) => call?.rev ?? rev;

/** How a version compares to the newest one so far, and which is the newest then. */
export const counted = (
  last: Counted | undefined,
  words: Numbered,
): readonly ["older" | "same" | "newer", Counted] => {
  const [by, rev] = [words.call?.callId ?? "mac", revOf(words) ?? 0];
  if (last === undefined) return ["newer", { by, rev, past: [] }];
  if (last.by !== by) {
    return last.past.includes(by)
      ? ["older", last]
      : ["newer", { by, rev, past: [...last.past, last.by] }];
  }
  return rev < last.rev ? ["older", last] : [rev === last.rev ? "same" : "newer", { ...last, rev }];
};

export interface Version {
  readonly key: string;
  readonly rev: number;
  readonly final: boolean;
}

/**
 * Whether these words are an old version of their utterance, and the newest versions with them. The
 * helper sends a version again until it is told of its arrival, by then perhaps an old one.
 */
export const takeVersion = (
  all: ReadonlyArray<Version>,
  words: Words,
  /** The pill's thread sorts out the versions it is given itself. */
  toThread: boolean,
): readonly [old: boolean, versions: ReadonlyArray<Version>] => {
  const rev = revOf(words);
  if (rev === undefined) return [false, all];
  const key = `${words.call?.callId ?? "mac"} ${words.id}`;
  const last = all.find((one) => one.key === key);
  if (last !== undefined && (rev < last.rev || (rev === last.rev && last.final))) {
    return [true, all];
  }
  if (toThread) return [false, all];
  const others = all.filter((one) => one !== last);
  return [false, [...others.slice(-50), { key, rev, final: words.final }]];
};

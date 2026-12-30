import type { TandemHeard } from "@t3tools/contracts/tandemSession";

/** How much of the talk an ask carries. */
const WINDOW_MS = 30_000;
/** A word is settled once this many updates in a row left it alone. */
const SETTLED_AFTER = 2;

interface Word {
  readonly text: string;
  readonly at: number;
  readonly unchanged: number;
  /** The utterance it belongs to. */
  readonly source: string;
}

/** The live words, in memory only. Indexes count every word since the session began. */
export interface Transcript {
  readonly rev: number;
  /** How many older words were let go. */
  readonly dropped: number;
  readonly words: ReadonlyArray<Word>;
}

export const EMPTY_TRANSCRIPT: Transcript = { rev: 0, dropped: 0, words: [] };

export interface Heard {
  readonly transcript: Transcript;
  /** The first word that changed or arrived, or null when nothing did. */
  readonly changedFrom: number | null;
  /** The words from `changedFrom` to the end of the utterance. */
  readonly fresh: ReadonlyArray<string>;
  /** The first of the older words that never settled, when a new utterance leaves them behind. */
  readonly cutFrom: number | null;
  /** The new words hold one that says the last ones were wrong. */
  readonly correction: boolean;
}

const CORRECTION = new Set(["no", "nope", "not", "wait", "actually", "instead", "sorry", "stop"]);
const bare = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, "");
/** A word without case or punctuation, which a later update may change freely. */
export const wordKey = (word: string) => bare(word) || word;
export const split = (text: string) => text.split(/\s+/).filter((word) => word !== "");

/** The first word of the utterance that word `index` is part of. */
const utteranceOf = ({ dropped, words }: Transcript, index = Infinity) => {
  const source = words[index - dropped]?.source;
  return source === undefined ? index : dropped + words.findIndex((one) => one.source === source);
};

/** Takes the whole text of one utterance as it stands now; later calls rewrite it. */
export const hear = (
  transcript: Transcript,
  input: {
    readonly id: string;
    readonly text: string;
    readonly final: boolean;
    readonly at: number;
    /** Typed words can arrive while an utterance is still being said. */
    readonly typed?: boolean;
    /** How many of its words can no longer change, from a source that says so. */
    readonly settled?: number | undefined;
    /** The utterance with this word stays, however old, as nobody has read it yet. */
    readonly keep?: number | undefined;
  },
): Heard => {
  const first = transcript.words.findIndex((word) => word.source === input.id);
  // Someone says one thing at a time, so the utterance before a new one is over, final or not.
  const begins = first === -1 && input.typed !== true;
  const open = begins ? transcript.words.findIndex((word) => word.unchanged < SETTLED_AFTER) : -1;
  const cutFrom = open === -1 ? null : transcript.dropped + open;
  const words = begins
    ? transcript.words.map((word) => ({ ...word, unchanged: SETTLED_AFTER }))
    : transcript.words;
  const begin = first === -1 ? words.length : first;
  const after = words.slice(begin).findIndex((word) => word.source !== input.id);
  const finish = after === -1 ? words.length : begin + after;
  const old = words.slice(begin, finish);
  const texts = split(input.text);
  let kept = 0;
  while (
    kept < old.length &&
    kept < texts.length &&
    bare(old[kept]?.text ?? "") === bare(texts[kept] ?? "")
  ) {
    kept += 1;
  }
  const changed = kept < old.length || kept < texts.length;
  const settled = input.final ? texts.length : input.settled;
  if (!changed && settled === undefined) {
    // An update with the same words still counts towards settling them.
    if (old.every((word) => word.unchanged >= SETTLED_AFTER)) {
      return { transcript, changedFrom: null, cutFrom, fresh: [], correction: false };
    }
  }
  const next = texts.map((text, index): Word => ({
    text,
    at: index < kept ? (old[index]?.at ?? input.at) : input.at,
    unchanged:
      settled !== undefined
        ? index < settled
          ? SETTLED_AFTER
          : 0
        : index < kept
          ? (old[index]?.unchanged ?? 0) + 1
          : 0,
    source: input.id,
  }));
  const all = [...words.slice(0, begin), ...next, ...words.slice(finish)];
  const newWords = texts.slice(kept);
  const keep = utteranceOf(transcript, input.keep);
  // Only words older than the window go, and never part of the utterance still being said.
  const stale = all.findIndex(
    (word, index) =>
      word.source === input.id ||
      word.at > input.at - WINDOW_MS ||
      transcript.dropped + index >= keep,
  );
  const drop = Math.max(0, stale);
  return {
    transcript: {
      rev: changed ? transcript.rev + 1 : transcript.rev,
      dropped: transcript.dropped + drop,
      words: all.slice(drop),
    },
    changedFrom: changed ? transcript.dropped + begin + kept : null,
    cutFrom,
    fresh: newWords,
    correction: newWords.some((word) => CORRECTION.has(bare(word))),
  };
};

export const wordCount = (transcript: Transcript) => transcript.dropped + transcript.words.length;

/** What a decision made on this transcript will have read. */
export const heardOf = (transcript: Transcript, startedAt: number): TandemHeard => {
  const open = transcript.words.findIndex((word) => word.unchanged < SETTLED_AFTER);
  return {
    rev: transcript.rev,
    settled: transcript.dropped + (open === -1 ? transcript.words.length : open),
    tentative: open !== -1,
    audioMs: Math.max(0, Math.round((transcript.words.at(-1)?.at ?? startedAt) - startedAt)),
  };
};

/**
 * Where these words end among the first `within` words, as said last: how many words that is, and
 * when the last of them was said.
 */
export const endOf = (transcript: Transcript, said: string, within: number) => {
  const wanted = split(said).map(bare).filter(Boolean);
  if (wanted.length === 0) return undefined;
  const words = transcript.words.slice(0, Math.max(0, within - transcript.dropped));
  for (let end = words.length; end >= wanted.length; end--) {
    const from = end - wanted.length;
    if (!wanted.every((word, index) => bare(words[from + index]?.text ?? "") === word)) continue;
    return { words: transcript.dropped + end, at: words[end - 1]?.at ?? 0 };
  }
  return undefined;
};

/**
 * The last half minute: words that can still change are split off, and so are those another source
 * decides on. The utterance with word `keep` is in it however old. Words before `since` are left out.
 */
export const recentWords = (
  transcript: Transcript,
  now: number,
  { since, keep }: { readonly since: number; readonly keep?: number | undefined },
  elsewhere: (index: number, source: string) => boolean = () => false,
) => {
  const kept = utteranceOf(transcript, keep);
  const inWindow = transcript.words.filter((word, position) => {
    const index = transcript.dropped + position;
    return (word.at > now - WINDOW_MS || index >= kept) && index >= since;
  });
  const first = wordCount(transcript) - inWindow.length;
  const others = inWindow.filter((word, index) => elsewhere(first + index, word.source));
  const recent = inWindow.filter((word) => !others.includes(word));
  const open = recent.findIndex((word) => word.unchanged < SETTLED_AFTER);
  const cut = open === -1 ? recent.length : open;
  const text = (words: ReadonlyArray<Word>) => words.map((word) => word.text).join(" ");
  return {
    settled: text(recent.slice(0, cut)),
    tentative: text(recent.slice(cut)),
    ...(others.length === 0 ? {} : { elsewhere: text(others) }),
  };
};

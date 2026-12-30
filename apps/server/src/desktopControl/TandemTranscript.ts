import type { TandemHeard } from "@t3tools/contracts/tandemSession";

import { spentAt, type Use } from "./TandemApprovalRecords.ts";

/** How much of the talk an ask carries. */
export const WINDOW_MS = 30_000;
/** A word is settled once this many updates in a row left it alone. */
const SETTLED_AFTER = 2;

interface Word {
  readonly text: string;
  readonly at: number;
  readonly unchanged: number;
  /** The utterance it belongs to. */
  readonly source: string;
  /** Whether the end of that was heard, or never will be. Left out while it goes on. */
  readonly end?: "heard" | "lost";
}

/** The live words, in memory only. Indexes count every word since the session began. */
export interface Transcript {
  readonly rev: number;
  /** How many older words were let go. */
  readonly dropped: number;
  readonly words: ReadonlyArray<Word>;
  /** Words before this one are only left for a question about them, and approve nothing else. */
  readonly past?: number;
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
const bare = (word: string) =>
  word
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[^\p{L}\p{N}']+/gu, "");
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
    /** So does the one with this word, but only for the question about it. */
    readonly asked?: number | undefined;
  },
): Heard => {
  const first = transcript.words.findIndex((word) => word.source === input.id);
  // Someone says one thing at a time, so the utterance before a new one is over, final or not.
  const begins = first === -1 && input.typed !== true;
  const open = begins ? transcript.words.findIndex((word) => word.unchanged < SETTLED_AFTER) : -1;
  const cutFrom = open === -1 ? null : transcript.dropped + open;
  const words = begins
    ? transcript.words.map((word): Word => ({
        ...word,
        unchanged: SETTLED_AFTER,
        end: word.end ?? "lost",
      }))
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
    // A word heard differently now was still said when it was first heard.
    at: old[index]?.at ?? input.at,
    unchanged:
      settled !== undefined
        ? index < settled
          ? SETTLED_AFTER
          : 0
        : index < kept
          ? (old[index]?.unchanged ?? 0) + 1
          : 0,
    source: input.id,
    ...(input.final ? { end: "heard" as const } : {}),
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
  const past = transcript.dropped + Math.max(0, stale);
  const dropped = Math.max(
    transcript.dropped,
    Math.min(past, utteranceOf(transcript, input.asked)),
  );
  return {
    transcript: {
      rev: changed ? transcript.rev + 1 : transcript.rev,
      dropped,
      words: all.slice(dropped - transcript.dropped),
      past: Math.max(past, transcript.past ?? 0),
    },
    changedFrom: changed ? transcript.dropped + begin + kept : null,
    cutFrom,
    fresh: newWords,
    correction: newWords.some((word) => CORRECTION.has(bare(word))),
  };
};

export const wordCount = (transcript: Transcript) => transcript.dropped + transcript.words.length;

/** How many of the first `within` words there are up to the last one that was said. */
export const saidTo = ({ dropped, words }: Transcript, within: number) =>
  dropped +
  words
    .slice(0, Math.max(0, within - dropped))
    .findLastIndex(({ source }) => !source.startsWith("typed:")) +
  1;

/** When the last word was said before the utterance that these first `within` words end in. */
export const saidBeforeLast = ({ dropped, words }: Transcript, within: number) => {
  const read = words.slice(0, Math.max(0, within - dropped));
  return read.findLast(({ source }) => source !== read.at(-1)?.source)?.at;
};

/** Without the words that are only left for a question. */
export const withoutPast = ({ past = 0, ...transcript }: Transcript): Transcript => ({
  ...transcript,
  dropped: Math.max(past, transcript.dropped),
  words: transcript.words.slice(Math.max(0, past - transcript.dropped)),
});

/** Lets go of every word without losing count. */
export const withoutWords = (transcript: Transcript): Transcript => ({
  ...transcript,
  dropped: wordCount(transcript),
  words: [],
});

/**
 * How many words there are up to the end of the utterance with word `index`: "open" while it goes
 * on, and "lost" when nobody heard how it ended.
 */
export const endOf = ({ dropped, words }: Transcript, index: number) => {
  const word = words[index - dropped];
  if (word === undefined) return "lost";
  if (word.end !== "heard") return word.end ?? "open";
  return dropped + words.findLastIndex(({ source }) => source === word.source) + 1;
};

/** All that was said from the start of the utterance with word `index` on. */
export const saidFrom = ({ dropped, words }: Transcript, index: number) => {
  const source = words[index - dropped]?.source;
  const first = words.findIndex((word) => word.source === source);
  return words
    .slice(first === -1 ? words.length : first)
    .filter((word) => !word.source.startsWith("typed:"))
    .map(({ text }) => text)
    .join(" ");
};

/** All of the utterance with word `index`. */
export const utteranceWith = ({ dropped, words }: Transcript, index: number) =>
  words
    .filter(({ source }) => source === words[index - dropped]?.source)
    .map(({ text }) => text)
    .join(" ");

/** Nobody will hear how the utterance that is still open ends. */
export const cutOff = (transcript: Transcript): Transcript => ({
  ...transcript,
  words: transcript.words.map((word) => ({ ...word, end: word.end ?? "lost" })),
});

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

/** A word as quotes are compared: a dash is none, and quotation marks don't matter. */
const quotable = (word: string) => bare(word).replace(/^'+|'+$/g, "");
const quotableIn = (text: string) => split(text).map(quotable).filter(Boolean);
const sourceOf = ({ source }: Word) => source;

const lastOf = (words: ReadonlyArray<Word>, said: string) => {
  const wanted = quotableIn(said);
  const spoken = words.flatMap(({ text }, index) => {
    const word = quotable(text);
    return word === "" ? [] : [{ word, index }];
  });
  for (let from = spoken.length - wanted.length; from >= 0; from--) {
    if (wanted.every((word, index) => spoken[from + index]?.word === word)) {
      return { from: spoken[from]!.index, end: spoken[from + wanted.length - 1]!.index + 1 };
    }
  }
  return undefined;
};

/** An utterance that went on after Stop: what had been heard of it, and how many words surely came since. */
export interface Cut {
  readonly before: string;
  readonly since: number;
}

/** The last Stop, with the utterances that go on after it. */
export interface Stop {
  readonly at: number;
  readonly cuts: ReadonlyMap<string, Cut>;
}

/** For approvals: a word that may have been said before Stop was. */
export const cutAt = (transcript: Transcript, { at, cuts }: Stop): Transcript => {
  const words = [...transcript.words];
  for (const [id, { since }] of cuts) {
    const ofIt = words.flatMap(({ source }, index) => (source === id ? [index] : []));
    for (const index of ofIt.slice(0, ofIt.length - since)) {
      const word = words[index]!;
      words[index] = { ...word, at: Math.min(word.at, at) };
    }
  }
  return { ...transcript, words };
};

/** The words an approval rests on. */
export interface Ground {
  /** Where they begin, if a quote was found, and where they end. */
  readonly from?: number;
  readonly words: number;
  /** When the first and the last of them were said. */
  readonly said: number;
  readonly at: number;
  /**
   * What tells a quote that was found from others: the utterances it is in and its text, since what
   * was said once can be heard twice.
   */
  readonly by?: ReadonlyArray<string>;
}

/**
 * What an approval rests on: `quote`, as said last among the first `within` words. Unless it
 * `mustQuote`, all of them do too, if none is older than Stop, `lostAt` or a use of the step. For a
 * quote, only a use on the same words counts; one that isn't found can be of older words, now gone.
 */
export const groundOf = (
  transcript: Transcript,
  quote: string | undefined,
  within: number,
  stoppedAt: number,
  uses: ReadonlyArray<Use>,
  now: number,
  lostAt = -Infinity,
  mustQuote = false,
): Ground | undefined => {
  const since = Math.max(stoppedAt, spentAt(uses));
  const after = Math.max(since, lostAt);
  const read = transcript.words.slice(0, Math.max(0, within - transcript.dropped));
  const quotes = quote !== undefined && quotableIn(quote).length > 0;
  const found = quotes ? lastOf(read, quote) : undefined;
  const said = found && read[found.from]?.at;
  if (found !== undefined && said !== undefined) {
    const quoted = read.slice(found.from, found.end);
    const same = quotableIn(quoted.map(({ text }) => text).join(" ")).join(" ");
    const by = [...new Set(quoted.map(sourceOf)), same];
    if (said > Math.max(stoppedAt, lostAt, spentAt(uses, by))) {
      const words = transcript.dropped + found.end;
      const from = transcript.dropped + found.from;
      return { from, words, said, at: quoted.at(-1)?.at ?? said, by };
    }
  }
  if (found === undefined && (mustQuote || (quotes && since > -Infinity))) return undefined;
  if (read.some(({ at }) => at <= after)) return undefined;
  const last = read.at(-1)?.at ?? now;
  return { words: within, said: last, at: last };
};

/** Words as they were, for when the transcript no longer has them. */
export interface Kept {
  readonly from: number;
  /** Without text where they don't count. */
  readonly words: ReadonlyArray<Pick<Word, "text" | "source">>;
}

/** What was said from word `from` on, by the utterances that count. */
export const keepFrom = (
  transcript: Transcript,
  from: number,
  counts: (source: string) => boolean,
): Kept => ({
  from,
  words: transcript.words
    .slice(Math.max(0, from - transcript.dropped))
    .map(({ text, source }) => ({ text: counts(source) ? text : "", source })),
});

/**
 * The last half minute: words that can still change are split off, and so are those another source
 * decides on. The utterance with word `keep` is in it however old, and so is `also`. What was said
 * before Stop is left out, and an utterance that went on after it is there whole, with `cut`.
 */
export const recentWords = (
  transcript: Transcript,
  now: number,
  {
    stop,
    keep,
    also,
  }: {
    readonly stop: Stop;
    readonly keep?: number | undefined;
    readonly also?: (Kept & { readonly at: number }) | undefined;
  },
  elsewhere: (index: number, source: string) => boolean = () => false,
) => {
  const kept = utteranceOf(transcript, keep);
  const isRecent = ({ at }: Word) => at > now - WINDOW_MS;
  const whole = new Set(
    transcript.words.filter((word) => stop.cuts.has(word.source) && isRecent(word)).map(sourceOf),
  );
  const inWindow = transcript.words
    .map((word, position) => ({ ...word, index: transcript.dropped + position }))
    .filter(
      (word) =>
        whole.has(word.source) ||
        ((isRecent(word) || word.index >= kept) &&
          (word.at > stop.at || stop.cuts.has(word.source))),
    );
  const first = inWindow[0]?.index ?? wordCount(transcript);
  const others = inWindow.filter(({ index, source }) => elsewhere(index, source));
  const recent = inWindow.filter((word) => !others.includes(word));
  const open = recent.findIndex((word) => word.unchanged < SETTLED_AFTER);
  const end = open === -1 ? recent.length : open;
  const text = (words: ReadonlyArray<Pick<Word, "text">>) =>
    words.map((word) => word.text).join(" ");
  const before = (also?.words ?? [])
    .slice(0, Math.max(0, first - (also?.from ?? 0)))
    .filter((word) => word.text !== "");
  const older = text(before);
  const shown = new Map<string, number>();
  for (const { source } of [...before, ...recent]) shown.set(source, (shown.get(source) ?? 0) + 1);
  const cut = [...stop.cuts].flatMap(([id, one]) =>
    inWindow.some(({ source }) => source === id) ? [{ id, before: one.before }] : [],
  );
  return {
    /** How many words of each utterance are there to be decided on. */
    shown,
    settled: `${older} ${text(recent.slice(0, end))}`.trim(),
    tentative: text(recent.slice(end)),
    ...(others.length === 0 ? {} : { elsewhere: text(others) }),
    ...(cut.length === 0 ? {} : { cut }),
    ...(also === undefined || older === ""
      ? {}
      : { unanswered: { text: older, secondsAgo: Math.round((now - also.at) / 1000) } }),
  };
};

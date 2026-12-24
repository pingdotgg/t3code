import type { SpeechSynthesisWord } from "@t3tools/contracts/readAloud";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import type { SpeechSpan } from "./localSynthesisWorker.ts";
import { MP3_ENCODER_DELAY_SAMPLES } from "./synthesisTimings.ts";
import { estimateWords, textWords } from "./wordAlignment.ts";

// A star before every word lets the alignment pass over speech the text does not spell, such as
// "twenty five" for "25". The text is given already romanized, as ASCII letters.
const ALIGNMENT_OPTIONS = { text_normalization: "pre_romanized", star_frequency: "segment" };
// Latin letters the aligner's alphabet writes as other letters; the rest only lose their marks.
const LATIN_SPELLINGS: Readonly<Record<string, string>> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ø: "o",
  đ: "d",
  ð: "d",
  þ: "th",
  ł: "l",
  ı: "i",
  ŋ: "ng",
  ħ: "h",
};

// A stretch whose audio is still arriving is aligned again after this much more of it.
const EARLY_STEP_SECONDS = 0.25;
// The least audio worth aligning early.
const EARLY_MINIMUM_SECONDS = 0.5;
// Slower than voices speak. Text aligned early must not reach past what the audio holds: words
// the audio has yet to speak are forced into it and push the spoken ones off their times.
const EARLY_CHARACTERS_PER_SECOND = 8;
// How much of the pace measured so far the text aligned early assumes, which leaves room for a pause.
const EARLY_PACE = 0.85;
// How far a word's times may move between two alignments that agree on it; the model hears in
// 20 ms frames.
const EARLY_AGREEMENT_SECONDS = 0.08;

/** Mono 16-bit PCM at `rate`, starting `startSeconds` into the reply's MP3, speaking `span`. */
export type AlignmentAudio = {
  readonly pcm: Int16Array;
  readonly rate: number;
  readonly startSeconds: number;
  readonly span: SpeechSpan;
  /**
   * The stretch's audio is still being made and plays as it arrives, so its words are timed as
   * they are spoken instead of when the stretch ends.
   */
  readonly streaming?: boolean;
};

/** Times one reply's words from its audio, a stretch of text at a time as the audio arrives. */
export type AlignmentSession = {
  /**
   * Returns the words timed since the last call: the rest of the stretch before `audio`'s, whose
   * audio is now complete, and the words of `audio`'s own stretch that are already settled.
   * `more` says later audio has arrived already, which is then the audio to time words early on.
   */
  readonly push: (
    audio: AlignmentAudio,
    more?: boolean,
  ) => Effect.Effect<ReadonlyArray<SpeechSynthesisWord>>;
  /** Times the words of the last stretch that are still untimed. */
  readonly finish: Effect.Effect<ReadonlyArray<SpeechSynthesisWord>>;
};

export class SpeechAligner extends Context.Service<
  SpeechAligner,
  {
    /** `undefined` until the word timing model is installed. */
    readonly session: (
      text: string,
      language: string,
    ) => Effect.Effect<AlignmentSession | undefined>;
  }
>()("t3/speech/SpeechAligner") {}

/**
 * A word as the aligner spells it: lowercase ASCII letters and apostrophes, or undefined when it
 * has letters outside the Latin script. Digits and symbols drop out, which can leave nothing.
 */
export function alignerSpelling(word: string) {
  let spelled = "";
  for (const character of word.toLowerCase().normalize("NFKD")) {
    if (/[a-z']/.test(character)) spelled += character;
    else if (LATIN_SPELLINGS[character]) spelled += LATIN_SPELLINGS[character];
    else if (/\p{M}/u.test(character)) continue;
    else if (/\p{L}/u.test(character)) return undefined;
  }
  return spelled;
}

/**
 * A stretch's `words`, timed from `aligned`: the aligner's times for the words it spelled, given
 * in order, and the rest spread between their timed neighbors.
 */
function timeSpanWords(
  text: string,
  words: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  spelled: ReadonlyArray<boolean>,
  aligned: ReadonlyArray<{ readonly startSeconds: number; readonly endSeconds: number }>,
  audio: { readonly startSeconds: number; readonly endSeconds: number },
): SpeechSynthesisWord[] {
  const out: SpeechSynthesisWord[] = [];
  let next = 0;
  let untimed: Array<{ readonly start: number; readonly end: number }> = [];
  let previousEnd = audio.startSeconds;
  const spread = (until: number) => {
    if (untimed.length) out.push(...estimateWords(text, untimed, previousEnd, until));
    untimed = [];
  };
  words.forEach((word, index) => {
    const timed = spelled[index] ? aligned[next++] : undefined;
    if (!timed) {
      untimed.push(word);
      return;
    }
    const startSeconds = audio.startSeconds + timed.startSeconds;
    spread(startSeconds);
    const endSeconds = audio.startSeconds + timed.endSeconds;
    out.push({ ...word, startSeconds, endSeconds });
    previousEnd = endSeconds;
  });
  spread(audio.endSeconds);
  return out;
}

/** One stretch of text and the audio that has arrived for the words not yet timed. */
type Stretch = {
  readonly span: SpeechSpan;
  readonly rate: number;
  /** Leading words already returned, which the next words timed leave out. */
  returned: number;
  parts: Int16Array[];
  samples: number;
  /** Where `parts` start in the reply's PCM. */
  startSeconds: number;
  words: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  spellings: ReadonlyArray<string | undefined>;
  /** `samples` at the last early alignment. */
  alignedSamples: number;
  /** The last early alignment's times for the leading spelled words, on the reply's clock. */
  previous: ReadonlyArray<{ readonly startSeconds: number; readonly endSeconds: number }>;
};

const make = Effect.gen(function* () {
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;

  const session = Effect.fn("SpeechAligner.session")(function* (text: string, language: string) {
    if ((yield* local.wordTiming)?.state !== "installed") return undefined;
    const code = language.toLowerCase().split("-")[0]!;
    // The romanized text carries no language of its own; the code is only recorded.
    const alignmentLanguage = code === "auto" ? "und" : code;
    let stretch: Stretch | undefined;
    let started = false;
    // The letters and seconds of the words timed early, which give the voice's pace.
    const paced = { characters: 0, seconds: 0 };

    const open = (audio: AlignmentAudio): Stretch => {
      const words = textWords(text.slice(audio.span.start, audio.span.end)).map((word) => ({
        start: audio.span.start + word.start,
        end: audio.span.start + word.end,
      }));
      return {
        span: audio.span,
        rate: audio.rate,
        returned: 0,
        parts: [],
        samples: 0,
        startSeconds: audio.startSeconds,
        words,
        spellings: words.map((word) => alignerSpelling(text.slice(word.start, word.end))),
        alignedSamples: 0,
        previous: [],
      };
    };

    /** Times the first `count` untimed words against all the audio held; [] when it fails. */
    const align = Effect.fnUntraced(function* (current: Stretch, count: number, early = false) {
      const transcript = current.spellings
        .slice(0, count)
        .filter((spelling) => !!spelling)
        .join(" ");
      if (!transcript) return [];
      const samples = new Float32Array(current.samples);
      let offset = 0;
      for (const part of current.parts) {
        for (let index = 0; index < part.length; index++)
          samples[offset + index] = part[index]! / 0x8000;
        offset += part.length;
      }
      return yield* local
        .align({
          audio: { samples, sampleRate: current.rate, channels: 1 },
          text: transcript,
          language: alignmentLanguage,
          options: ALIGNMENT_OPTIONS,
        })
        .pipe(
          // An early alignment that fails is tried again with more audio.
          Effect.catchCause((cause) =>
            (early ? Effect.void : Effect.logWarning("Word timing failed.", cause)).pipe(
              Effect.as([]),
            ),
          ),
        );
    });

    const audioStart = (current: Stretch) =>
      current.startSeconds + MP3_ENCODER_DELAY_SAMPLES / current.rate;

    /** Times every word still untimed, once the stretch's audio is complete. */
    const complete = Effect.fnUntraced(function* (current: Stretch) {
      const spelled = current.spellings.map((spelling) => !!spelling);
      const aligned = yield* align(current, current.words.length);
      // Without a time for every word it spelled, the words are spread over the audio instead.
      const timed = aligned.length === spelled.filter(Boolean).length;
      const startSeconds = audioStart(current);
      return timeSpanWords(
        text,
        current.words,
        timed ? spelled : spelled.map(() => false),
        timed ? aligned : [],
        { startSeconds, endSeconds: startSeconds + current.samples / current.rate },
      ).slice(current.returned);
    });

    /**
     * Times the words spoken so far while the stretch's audio still arrives, so they are known
     * before they play. Where the audio ends in the text is a guess from the voice's pace, so a
     * word counts only once two alignments of growing audio agree on it. Those words and their
     * audio then leave the stretch.
     */
    const early = Effect.fnUntraced(function* (current: Stretch) {
      if (
        current.samples < EARLY_MINIMUM_SECONDS * current.rate ||
        current.samples - current.alignedSamples < EARLY_STEP_SECONDS * current.rate
      )
        return [];
      const size = (index: number) =>
        (current.spellings[index]?.length ??
          current.words[index]!.end - current.words[index]!.start) + 1;
      let budget =
        (current.samples / current.rate) *
        Math.max(
          EARLY_CHARACTERS_PER_SECOND,
          paced.seconds ? (EARLY_PACE * paced.characters) / paced.seconds : 0,
        );
      let count = 0;
      while (count < current.words.length && (budget -= size(count)) >= 0) count++;
      current.alignedSamples = current.samples;
      const spelled = current.spellings.slice(0, count).map((spelling) => !!spelling);
      const aligned = yield* align(current, count, true);
      if (!aligned.length || aligned.length !== spelled.filter(Boolean).length) {
        current.previous = [];
        return [];
      }
      const startSeconds = audioStart(current);
      const times = aligned.map((word) => ({
        startSeconds: startSeconds + word.startSeconds,
        endSeconds: startSeconds + word.endSeconds,
      }));
      const { previous } = current;
      let agreed = 0;
      while (
        agreed < times.length &&
        previous[agreed] &&
        Math.abs(previous[agreed]!.startSeconds - times[agreed]!.startSeconds) <=
          EARLY_AGREEMENT_SECONDS &&
        Math.abs(previous[agreed]!.endSeconds - times[agreed]!.endSeconds) <=
          EARLY_AGREEMENT_SECONDS
      )
        agreed++;
      current.previous = times.slice(agreed);
      if (!agreed) return [];
      let settled = 0;
      for (let left = agreed; left > 0; settled++) if (spelled[settled]) left--;
      const words = timeSpanWords(
        text,
        current.words.slice(0, settled),
        spelled.slice(0, settled),
        aligned.slice(0, agreed),
        { startSeconds, endSeconds: times[agreed - 1]!.endSeconds },
      ).slice(current.returned);
      current.returned = 0;
      let cut = Math.min(
        current.samples,
        Math.max(0, Math.floor(aligned[agreed - 1]!.endSeconds * current.rate)),
      );
      for (let index = 0; index < settled; index++) paced.characters += size(index);
      paced.seconds += cut / current.rate;
      current.startSeconds += cut / current.rate;
      current.samples -= cut;
      current.alignedSamples = current.samples;
      while (cut > 0 && current.parts[0]) {
        const part = current.parts[0];
        if (part.length <= cut) current.parts.shift();
        else current.parts[0] = part.subarray(cut);
        cut -= Math.min(cut, part.length);
      }
      current.words = current.words.slice(settled);
      current.spellings = current.spellings.slice(settled);
      return words;
    });

    const push = Effect.fnUntraced(function* (audio: AlignmentAudio, more = false) {
      const done =
        stretch && (stretch.span.start !== audio.span.start || stretch.span.end !== audio.span.end)
          ? stretch
          : undefined;
      if (done) stretch = undefined;
      const current = (stretch ??= open(audio));
      current.parts.push(audio.pcm);
      current.samples += audio.pcm.length;
      const words = done ? yield* complete(done) : [];
      if (!audio.streaming) return words;
      if (!started && current.words[0]) {
        // The reply's audio opens on its first word, which is shown from the first sound on.
        const startSeconds = audioStart(current);
        current.returned = 1;
        words.push({
          ...current.words[0],
          startSeconds,
          endSeconds: startSeconds + current.samples / current.rate,
        });
      }
      started = true;
      return more ? words : [...words, ...(yield* early(current))];
    });

    const finish = Effect.suspend(() => {
      const done = stretch;
      stretch = undefined;
      return done ? complete(done) : Effect.succeed<SpeechSynthesisWord[]>([]);
    });

    return { push, finish } satisfies AlignmentSession;
  });

  return SpeechAligner.of({ session });
});

export const layer = Layer.effect(SpeechAligner, make);

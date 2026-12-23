import type { SpeechSynthesisWord } from "@t3tools/contracts/readAloud";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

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

/** Mono 16-bit PCM at `rate`, starting `startSeconds` into the reply's MP3, speaking `span`. */
export type AlignmentAudio = {
  readonly pcm: Int16Array;
  readonly rate: number;
  readonly startSeconds: number;
  readonly span: SpeechSpan;
};

/** Times one reply's words from its audio, a stretch of text at a time as the audio arrives. */
export type AlignmentSession = {
  /**
   * The words `audio` completes, in batches as each is timed: the first words of its own stretch
   * once enough of a long one is here, and the rest of the stretch before it.
   */
  readonly push: (audio: AlignmentAudio) => Stream.Stream<ReadonlyArray<SpeechSynthesisWord>>;
  /** Times the words of the last stretch. */
  readonly finish: Stream.Stream<ReadonlyArray<SpeechSynthesisWord>>;
};

// A cloud voice speaks up to 1,000 characters as one stretch, which would be timed only once all
// of it has arrived and been aligned. Its words are timed as its audio arrives instead: the audio
// not yet timed is aligned to about the text it should hold, and the words the aligner is sure
// of, clear of where that audio stops, are kept. The rest are timed again with more audio.

// The audio a stretch's first words are timed from, and what each later alignment waits for:
// short enough to stay ahead of the voice, long enough that little audio is aligned twice.
const WINDOW_FIRST_SECONDS = 1.5;
const WINDOW_STEP_SECONDS = 3;
const WINDOW_MAX_SECONDS = 10;
// The last words before the audio stops may be cut short or stretched over what follows.
const WINDOW_GUARD_SECONDS = 1;
const WINDOW_GUARD_WORDS = 2;
// How much text to give a voice not yet measured.
const TYPICAL_SECONDS_PER_CHARACTER = 1 / 15;
// The aligner's confidence is a log probability. Text the audio does not hold, as when numbers
// take longer to say than to write, lands where it is not spoken, at a few units below zero for
// word after word; a word that is spoken there rarely falls this low, and not with its neighbor.
const UNSURE_CONFIDENCE = -1.5;
// A word the aligner cannot spell, such as a number, is passed over as speech of any length, so
// a word after it can land anywhere with confidence, more so a short one such as "ms". Words
// after one are kept only as a run of this many, which holds them in place.
const ANCHOR_WORDS = 3;

type Stretch = {
  readonly span: SpeechSpan;
  readonly rate: number;
  readonly startSeconds: number;
  readonly words: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  readonly spellings: ReadonlyArray<string | undefined>;
  readonly parts: Int16Array[];
  samples: number;
  /** Words already timed, and the samples before the first word that is not. */
  timed: number;
  consumed: number;
  /** The samples that must be here before more words are timed ahead of the stretch's end. */
  due: number;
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
  words: ReturnType<typeof textWords>,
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

const make = Effect.gen(function* () {
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;

  const session = Effect.fn("SpeechAligner.session")(function* (text: string, language: string) {
    if ((yield* local.wordTiming)?.state !== "installed") return undefined;
    const code = language.toLowerCase().split("-")[0]!;
    // The romanized text carries no language of its own; the code is only recorded.
    const alignmentLanguage = code === "auto" ? "und" : code;
    let current: Stretch | undefined;

    /** Times the next `count` untimed words from the next `length` samples of untimed audio. */
    const timeWords = Effect.fnUntraced(function* (
      stretch: Stretch,
      count: number,
      length: number,
    ) {
      const samples = new Float32Array(length);
      let skip = stretch.consumed;
      let offset = 0;
      for (const part of stretch.parts) {
        if (offset === length) break;
        if (skip >= part.length) {
          skip -= part.length;
          continue;
        }
        for (let index = skip; index < part.length && offset < length; index++)
          samples[offset++] = part[index]! / 0x8000;
        skip = 0;
      }
      const startSeconds =
        stretch.startSeconds + (stretch.consumed + MP3_ENCODER_DELAY_SAMPLES) / stretch.rate;
      const bounds = { startSeconds, endSeconds: startSeconds + length / stretch.rate };
      const words = stretch.words.slice(stretch.timed, stretch.timed + count);
      const spellings = stretch.spellings.slice(stretch.timed, stretch.timed + count);
      const spelled = spellings.map((spelling) => !!spelling);
      const transcript = spellings.filter((spelling) => !!spelling).join(" ");
      const aligned = transcript
        ? yield* local
            .align({
              audio: { samples, sampleRate: stretch.rate, channels: 1 },
              text: transcript,
              language: alignmentLanguage,
              options: ALIGNMENT_OPTIONS,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Word timing failed.", cause).pipe(Effect.as([])),
              ),
            )
        : [];
      // Without a time for every word it spelled, the words are spread over the audio instead.
      const complete = aligned.length === spelled.filter(Boolean).length;
      return {
        complete,
        startSeconds,
        spelled,
        aligned,
        words: timeSpanWords(
          text,
          words,
          complete ? spelled : spelled.map(() => false),
          complete ? aligned : [],
          bounds,
        ),
      };
    });

    // Words whose audio is already here, a batch for each alignment, so the first words are out
    // before later ones are aligned.
    const windows = (stretch: Stretch): Stream.Stream<ReadonlyArray<SpeechSynthesisWord>> =>
      Stream.suspend(() => {
        const { rate, words, spellings, timed } = stretch;
        const untimed = stretch.samples - stretch.consumed;
        const first = words[timed];
        if (!first || stretch.samples < stretch.due || untimed < WINDOW_FIRST_SECONDS * rate)
          return Stream.empty;
        const length = Math.min(untimed, WINDOW_MAX_SECONDS * rate);
        const said = first.start - words[0]!.start;
        const secondsPerCharacter =
          stretch.consumed > 0 && said > 0
            ? stretch.consumed / rate / said
            : TYPICAL_SECONDS_PER_CHARACTER;
        const characters = length / rate / secondsPerCharacter;
        const beyond = words.findIndex(
          (word, index) => index > timed && word.end - first.start > characters,
        );
        const count = (beyond < 0 ? words.length : beyond) - timed;
        // Nothing the aligner can place, such as Chinese: the stretch's end spreads the words.
        if (!spellings.slice(timed, timed + count).some(Boolean)) {
          stretch.due = Infinity;
          return Stream.empty;
        }
        if (count <= WINDOW_GUARD_WORDS) {
          stretch.due = stretch.samples + WINDOW_FIRST_SECONDS * rate;
          return Stream.empty;
        }
        return Stream.fromEffect(
          timeWords(stretch, count, length).pipe(
            Effect.map((window) => {
              if (!window.complete) {
                stretch.due = Infinity;
                return [];
              }
              const limit = window.startSeconds + length / rate - WINDOW_GUARD_SECONDS;
              // Kept up to the last word the aligner placed surely and clear of the audio's end.
              // It is unsure where a word falls low together with the next one, or as the last
              // of the text; the word before that is dropped too, as it may have been pulled along.
              let keep = 0;
              let before = 0;
              let next = 0;
              let run = ANCHOR_WORDS;
              // The last words given are held back: with too little text for the audio, they are
              // the ones that land wrong.
              for (let index = 0; index < count - WINDOW_GUARD_WORDS; index++) {
                if (!window.spelled[index]) {
                  run = 0;
                  continue;
                }
                const unsure = (at: number) =>
                  window.aligned[at] === undefined ||
                  window.aligned[at].confidence < UNSURE_CONFIDENCE;
                if (unsure(next) && unsure(next + 1)) {
                  keep = before;
                  break;
                }
                if (window.words[index]!.endSeconds > limit) break;
                next++;
                if (++run < ANCHOR_WORDS) continue;
                before = keep;
                keep = index + 1;
              }
              const kept = window.words.slice(0, keep);
              const last = kept.at(-1);
              if (!last) {
                // Wait for more audio, unless this was all a window takes.
                stretch.due =
                  length < untimed ? Infinity : stretch.samples + WINDOW_FIRST_SECONDS * rate;
                return [];
              }
              const heard = Math.round((last.endSeconds - window.startSeconds) * rate);
              stretch.consumed += Math.min(Math.max(heard, 0), length);
              stretch.timed += kept.length;
              stretch.due = stretch.consumed + WINDOW_STEP_SECONDS * rate;
              return kept;
            }),
          ),
        ).pipe(Stream.concat(windows(stretch)));
      });

    const rest = (stretch: Stretch) =>
      windows(stretch).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.suspend(() =>
              timeWords(
                stretch,
                stretch.words.length - stretch.timed,
                stretch.samples - stretch.consumed,
              ),
            ).pipe(Effect.map(({ words }) => words)),
          ),
        ),
      );

    const push = (audio: AlignmentAudio) =>
      Stream.suspend(() => {
        const done =
          current &&
          (current.span.start !== audio.span.start || current.span.end !== audio.span.end)
            ? current
            : undefined;
        if (done) current = undefined;
        if (!current) {
          const words = textWords(text.slice(audio.span.start, audio.span.end)).map((word) => ({
            start: audio.span.start + word.start,
            end: audio.span.start + word.end,
          }));
          current = {
            span: audio.span,
            rate: audio.rate,
            startSeconds: audio.startSeconds,
            words,
            spellings: words.map((word) => alignerSpelling(text.slice(word.start, word.end))),
            parts: [],
            samples: 0,
            consumed: 0,
            timed: 0,
            due: 0,
          };
        }
        const stretch = current;
        stretch.parts.push(audio.pcm);
        stretch.samples += audio.pcm.length;
        return done ? Stream.concat(rest(done), windows(stretch)) : windows(stretch);
      });

    const finish = Stream.suspend(() => {
      const done = current;
      current = undefined;
      return done ? rest(done) : Stream.empty;
    });

    return { push, finish } satisfies AlignmentSession;
  });

  return SpeechAligner.of({ session });
});

export const layer = Layer.effect(SpeechAligner, make);

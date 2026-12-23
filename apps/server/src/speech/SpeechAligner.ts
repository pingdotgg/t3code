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
// of it has arrived and been aligned. A long stretch is timed a window of words at a time instead,
// from the audio that is sure to hold them. The guard words after a window are aligned with it
// and timed again with the next: they take the error where the audio and the text given end apart.
const FIRST_WINDOW_CHARACTERS = 40;
const WINDOW_CHARACTERS = 120;
const GUARD_CHARACTERS = 20;
// Until a window has measured the voice: slower than speech at the lowest speed setting.
const SLOWEST_SECONDS_PER_CHARACTER = 0.12;
const WINDOW_AUDIO_MARGIN = 1.25;

type Window = {
  /** Words the window times, then guard words, and the audio aligned to both. */
  readonly count: number;
  readonly guard: number;
  readonly samples: number;
};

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
  /** The next window; none once the words left are timed with the stretch's end. */
  window: Window | undefined;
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

    const windowOf = (stretch: Stretch): Window | undefined => {
      const { words, spellings, timed } = stretch;
      const first = words[timed];
      if (!first) return undefined;
      const size = timed === 0 ? FIRST_WINDOW_CHARACTERS : WINDOW_CHARACTERS;
      const last = words.findIndex(
        (word, index) => index >= timed && word.end - first.start >= size,
      );
      if (last < 0) return undefined;
      const guard = words.findIndex(
        (word, index) => index > last && word.end - words[last]!.end >= GUARD_CHARACTERS,
      );
      // Both need a word the aligner can place: the window to be timed, the guard to end it.
      if (
        guard < 0 ||
        !spellings.slice(timed, last + 1).some(Boolean) ||
        !spellings.slice(last + 1, guard + 1).some(Boolean)
      )
        return undefined;
      const said = first.start - words[0]!.start;
      const secondsPerCharacter =
        stretch.consumed > 0 && said > 0
          ? (stretch.consumed / stretch.rate / said) * WINDOW_AUDIO_MARGIN
          : SLOWEST_SECONDS_PER_CHARACTER;
      return {
        count: last + 1 - timed,
        guard: guard - last,
        samples: Math.ceil((words[guard]!.end - first.start) * secondsPerCharacter * stretch.rate),
      };
    };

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
        words: timeSpanWords(
          text,
          words,
          complete ? spelled : spelled.map(() => false),
          complete ? aligned : [],
          bounds,
        ),
      };
    });

    // The windows whose audio is already here, one batch of words each, so the first is out
    // before the later ones are aligned.
    const windows = (stretch: Stretch): Stream.Stream<ReadonlyArray<SpeechSynthesisWord>> =>
      Stream.suspend(() => {
        const window = stretch.window;
        if (!window || stretch.samples - stretch.consumed < window.samples) return Stream.empty;
        return Stream.fromEffect(
          timeWords(stretch, window.count + window.guard, window.samples).pipe(
            Effect.map(({ complete, startSeconds, words }) => {
              // The stretch's end times whatever a failed window leaves.
              if (!complete) {
                stretch.window = undefined;
                return [];
              }
              const timed = words.slice(0, window.count);
              const cut = Math.round((timed.at(-1)!.endSeconds - startSeconds) * stretch.rate);
              stretch.consumed += Math.min(Math.max(cut, 0), window.samples);
              stretch.timed += window.count;
              stretch.window = windowOf(stretch);
              return timed;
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
            window: undefined,
          };
          current.window = windowOf(current);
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

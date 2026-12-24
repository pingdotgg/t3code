import {
  type EnvironmentSpeechStatus,
  SpeechCorrectionCue,
  SpeechCustomWords,
  SpeechLanguage,
  type SpeechPostProcessingOptions,
  SpeechPostProcessingPromptSettings,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { effectiveSpeechLanguage, resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const withDefault = <A, E>(schema: Schema.Codec<A, E>, value: NoInfer<E>) =>
  schema.pipe(Schema.withDecodingDefault(Effect.succeed(value)));

const DictationPreferences = Schema.Struct({
  speechLanguage: withDefault(SpeechLanguage, "auto"),
  speechTranslateToEnglish: withDefault(Schema.Boolean, false),
  speechCustomWords: withDefault(SpeechCustomWords, []),
  speechSilenceFiltering: withDefault(Schema.Boolean, true),
  speechRemoveFillerWords: withDefault(Schema.Boolean, true),
  speechPostProcessingPrompt: withDefault(SpeechPostProcessingPromptSettings, {
    mode: "default",
    customInstructions: "",
  }),
  speechCorrectionWord: withDefault(SpeechCorrectionCue, ""),
});
type DictationPreferences = typeof DictationPreferences.Type;

/** How this phone dictates. Web keeps the same choices in its client settings. */
export const SpeechPreferences = Schema.Struct({
  ...DictationPreferences.fields,
  /** Cleanup sends the transcript and nearby draft text to a model, so it is off until chosen. */
  speechCleanup: withDefault(Schema.Boolean, false),
});
export type SpeechPreferences = typeof SpeechPreferences.Type;

const decodePreferences = Schema.decodeUnknownOption(SpeechPreferences);
export const DEFAULT_SPEECH_PREFERENCES = Schema.decodeSync(SpeechPreferences)({});

export const readSpeechPreferences = (saved: unknown): SpeechPreferences =>
  saved === undefined
    ? DEFAULT_SPEECH_PREFERENCES
    : Option.getOrElse(decodePreferences(saved), () => DEFAULT_SPEECH_PREFERENCES);

/** The language an environment's model hears, and the one its transcript is written in. */
export function speechLocales(
  status: Extract<EnvironmentSpeechStatus, { supported: true }>,
  options: Pick<SpeechTranscriptionOptions, "speechLanguage" | "speechTranslateToEnglish">,
) {
  const heard = status.languages
    ? effectiveSpeechLanguage(
        {
          languages: status.languages,
          supportsLanguageDetection: status.supportsLanguageDetection ?? false,
        },
        options.speechLanguage,
      )
    : "auto";
  const translated = status.supportsTranslation && options.speechTranslateToEnglish;
  return { heard, written: translated ? "en" : heard };
}

/** What travels with a recording and, when cleanup is on, with its transcript. */
export function resolveSpeechOptions(input: {
  readonly preferences: DictationPreferences;
  readonly projectWords: SpeechCustomWords;
  readonly projectName: string | null;
  readonly cleanup: boolean;
  /** False while the draft's environment can't run cleanup, so the cue stays an ordinary word. */
  readonly cleanupAvailable: boolean;
}): {
  readonly transcription: SpeechTranscriptionOptions;
  readonly cleanup: SpeechPostProcessingOptions | null;
} {
  const { preferences } = input;
  const cue = input.cleanup && input.cleanupAvailable ? preferences.speechCorrectionWord : "";
  const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
    personal: preferences.speechCustomWords,
    project: input.projectWords,
    hints: [cue, input.projectName ?? ""],
  });
  const correction = cue.trim() ? { speechCorrectionWord: cue } : {};
  return {
    transcription: {
      speechLanguage: preferences.speechLanguage,
      speechTranslateToEnglish: preferences.speechTranslateToEnglish,
      speechCustomWords,
      ...(speechHints.length > 0 ? { speechHints } : {}),
      speechRemoveFillerWords: preferences.speechRemoveFillerWords,
      ...correction,
      speechSilenceFiltering: preferences.speechSilenceFiltering,
    },
    cleanup: input.cleanup
      ? {
          speechCustomWords,
          speechPostProcessingPrompt: preferences.speechPostProcessingPrompt,
          ...correction,
        }
      : null,
  };
}

const MAX_TERMS = 100;
const MAX_ALIASES = 8;
const MAX_SPELLING_LENGTH = 50;

const normalizeTerm = (value: string) => value.replace(/\s+/g, " ").trim().normalize("NFC");
/** Two spellings are one word when this matches, as in `SpeechCustomWords`. */
const spellingKey = (value: string) => value.trim().normalize("NFC").toLocaleLowerCase();
const spellingsOf = (words: SpeechCustomWords) =>
  new Set(words.flatMap(({ term, aliases }) => [term, ...aliases].map(spellingKey)));

/** `words` with the terms in `draft`, split at commas and lines. Null when nothing can be added. */
export function addSpeechTerms(words: SpeechCustomWords, draft: string): SpeechCustomWords | null {
  const seen = spellingsOf(words);
  const terms = draft
    .split(/[,\n]/)
    .map(normalizeTerm)
    .filter((term) => {
      const key = term.toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return terms.length > 0 &&
    terms.every((term) => term.length <= MAX_SPELLING_LENGTH) &&
    words.length + terms.length <= MAX_TERMS
    ? [...words, ...terms.map((term) => ({ term, aliases: [] }))]
    : null;
}

export const canAddSpeechAlias = (entry: SpeechCustomWords[number]) =>
  entry.aliases.length < MAX_ALIASES;

/** `words` with `value` as a misspelling of `term`. Null when it can't be one. */
export function addSpeechAlias(
  words: SpeechCustomWords,
  term: string,
  value: string,
): SpeechCustomWords | null {
  const alias = normalizeTerm(value);
  const entry = words.find((candidate) => spellingKey(candidate.term) === spellingKey(term));
  if (
    !entry ||
    !canAddSpeechAlias(entry) ||
    !alias ||
    alias.length > MAX_SPELLING_LENGTH ||
    spellingsOf(words).has(alias.toLocaleLowerCase())
  )
    return null;
  return words.map((candidate) =>
    candidate === entry ? { ...entry, aliases: [...entry.aliases, alias] } : candidate,
  );
}

export const removeSpeechAlias = (words: SpeechCustomWords, term: string, alias: string) =>
  words.map((entry) =>
    spellingKey(entry.term) === spellingKey(term)
      ? {
          ...entry,
          aliases: entry.aliases.filter(
            (candidate) => spellingKey(candidate) !== spellingKey(alias),
          ),
        }
      : entry,
  );

export const removeSpeechTerm = (words: SpeechCustomWords, term: string) =>
  words.filter((entry) => spellingKey(entry.term) !== spellingKey(term));

/** A dictionary word on one or more environments. */
export interface SharedSpeechWord {
  readonly term: string;
  readonly aliases: ReadonlyArray<string>;
  /** How many of the environments have it. */
  readonly count: number;
}

/** Every word in any of `dictionaries`, each once, in the first spelling found. */
export function mergeSpeechWords(
  dictionaries: ReadonlyArray<SpeechCustomWords>,
): ReadonlyArray<SharedSpeechWord> {
  const merged = new Map<string, SharedSpeechWord>();
  for (const { term, aliases } of dictionaries.flat()) {
    const known = merged.get(spellingKey(term));
    const listed = new Set(known?.aliases.map(spellingKey));
    merged.set(spellingKey(term), {
      term: known?.term ?? term,
      aliases: [
        ...(known?.aliases ?? []),
        ...aliases.filter((alias) => !listed.has(spellingKey(alias))),
      ],
      count: (known?.count ?? 0) + 1,
    });
  }
  return [...merged.values()];
}

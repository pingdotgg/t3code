/** Shape kept in sync with tools/voice-server/src/vocabulary.ts. */
export type Vocabulary = {
  readonly prompt: string;
  /** Right spelling, then what whisper writes instead. */
  readonly corrections: Readonly<Record<string, ReadonlyArray<string>>>;
};

export type StoredVocabulary = Vocabulary & {
  readonly revision: number;
  readonly savedAt: number;
  readonly author: string;
};

/** Whisper reads at most 224 tokens of prompt; this leaves room for any language. */
export const MAX_PROMPT_CHARS = 1_500;
export const MAX_CORRECTIONS = 1_000;
const MAX_WORD_CHARS = 80;
const MAX_AUTHOR_CHARS = 60;

export const EMPTY: StoredVocabulary = {
  prompt: "",
  corrections: {},
  revision: 0,
  savedAt: 0,
  author: "",
};

const isWord = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= MAX_WORD_CHARS &&
  !/[\r\n]/.test(value);

/** Returns the vocabulary in its stored form, or the reason it is refused. */
export function parseVocabulary(value: unknown): Vocabulary | string {
  if (typeof value !== "object" || value === null) return "vocabulary must be an object";
  const { prompt, corrections } = value as Record<string, unknown>;
  if (typeof prompt !== "string" || prompt.length > MAX_PROMPT_CHARS)
    return `prompt must be a string of at most ${MAX_PROMPT_CHARS} characters`;
  if (typeof corrections !== "object" || corrections === null || Array.isArray(corrections))
    return "corrections must be an object";
  const entries = Object.entries(corrections);
  if (entries.length > MAX_CORRECTIONS) return `at most ${MAX_CORRECTIONS} corrections`;
  const clean: Record<string, string[]> = {};
  for (const [right, heard] of entries) {
    if (!isWord(right) || !Array.isArray(heard) || !heard.every(isWord))
      return `correction "${right}" must map a word to a list of words`;
    clean[right] = heard;
  }
  return { prompt, corrections: clean };
}

export const parseAuthor = (value: unknown): string =>
  typeof value === "string" ? value.trim().slice(0, MAX_AUTHOR_CHARS) : "";

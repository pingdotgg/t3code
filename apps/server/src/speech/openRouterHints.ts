const PROMPT_LIMIT = 800;
const PROMPT_PREFIX = "Expected vocabulary: ";
/** Azure rejects multilingual phrase lists over 3,200 characters in total. */
const AZURE_PHRASE_LIMIT = 3_200;

/** Keeps whole words and stops before the provider's character budget. */
function limitWords(words: readonly string[], maxCharacters: number, separator = 1) {
  const kept: string[] = [];
  let length = 0;
  for (const word of words) {
    const next = length + word.length + (kept.length > 0 ? separator : 0);
    if (next > maxCharacters) break;
    kept.push(word);
    length = next;
  }
  return kept;
}

// OpenRouter forwards only the matching provider's entry. Omit options entirely
// when the dictionary is empty and leave unsupported providers out.
export function openRouterHintOptions(words: readonly string[]) {
  if (words.length === 0) return undefined;
  const prompt =
    PROMPT_PREFIX + limitWords(words, PROMPT_LIMIT - PROMPT_PREFIX.length, 2).join(", ");
  return {
    azure: { phraseList: { phrases: limitWords(words, AZURE_PHRASE_LIMIT) } },
    "google-vertex": { custom_vocabulary: words },
    assemblyai: { keyterms_prompt: words },
    openai: { prompt },
    groq: { prompt },
    together: { prompt },
  };
}

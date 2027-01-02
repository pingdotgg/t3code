import * as Schema from "effect/Schema";

const KeytermParameters = Schema.Struct({
  supported_parameters: Schema.optionalKey(
    Schema.Struct({
      keyterms: Schema.optionalKey(Schema.Struct({ max_items: Schema.optionalKey(Schema.Number) })),
    }),
  ),
});
export const OpenRouterTranscriptionCatalog = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      endpoints: Schema.optionalKey(
        Schema.Array(Schema.Struct({ output_modalities: Schema.Array(KeytermParameters) })),
      ),
    }),
  ),
});

// OpenRouter rejects top-level keyterms with a 400 on a model that cannot use them, and any
// endpoint may serve the request, so a model qualifies only when every endpoint advertises them.
export function openRouterKeytermLimits(catalog: typeof OpenRouterTranscriptionCatalog.Type) {
  const limits = new Map<string, number>();
  for (const { id, endpoints = [] } of catalog.data) {
    const endpointLimits = endpoints.map(
      ({ output_modalities }) =>
        output_modalities.find(({ supported_parameters }) => supported_parameters?.keyterms)
          ?.supported_parameters?.keyterms,
    );
    if (endpointLimits.length === 0 || endpointLimits.some((limit) => !limit)) continue;
    limits.set(
      id,
      Math.min(...endpointLimits.map((limit) => limit?.max_items ?? Number.POSITIVE_INFINITY)),
    );
  }
  return limits;
}

const PROMPT_LIMIT = 800;
const PROMPT_PREFIX = "Expected vocabulary: ";
/** Azure rejects multilingual phrase lists over 3,200 characters in total. */
const AZURE_PHRASE_LIMIT = 3_200;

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

import type { EnvironmentSpeechModel, SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { speechModelMatchesSearch } from "@t3tools/client-runtime/speech-model-search";

export type SpeechModelSort = "accuracy" | "speed" | "size";

export interface SpeechModelFigures {
  /** Share of words it gets right in the chosen languages, 0 to 1. */
  readonly accuracy: number | null;
  /** How many times faster than speech it runs on the reference hardware. */
  readonly speed: number | null;
}

/** What a model scored on the reference benchmark. A figure is null when any part went unmeasured. */
export function speechModelFigures(
  model: EnvironmentSpeechModel,
  languages: readonly string[],
  tier: SpeechBenchmarkTier | undefined,
): SpeechModelFigures {
  const compared = languages.length > 0 ? languages : ["en"];
  const errors = compared.flatMap(
    (language) => model.benchmark?.accuracy[language]?.errorPercent ?? [],
  );
  const seconds = tier === undefined ? null : model.benchmark?.secondsPer30s[tier];
  // Recommendations weigh several languages by this same geometric mean.
  const error = Math.exp(
    errors.reduce((sum, value) => sum + Math.log(Math.max(value, 0.1)), 0) / errors.length,
  );
  return {
    accuracy: errors.length < compared.length ? null : Math.max(0, 1 - error / 100),
    speed: seconds ? 30 / seconds : null,
  };
}

/** The models that speak every chosen language and match the search, best first in one column. */
export function filterSpeechModels(
  models: readonly EnvironmentSpeechModel[],
  options: {
    readonly search: string;
    readonly locale: string;
    readonly languages: readonly string[];
    readonly sort: SpeechModelSort;
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  },
) {
  const score = (model: EnvironmentSpeechModel) => {
    if (options.sort === "size") return -model.size;
    const figures = speechModelFigures(model, options.languages, options.benchmarkTier);
    return figures[options.sort] ?? -1;
  };
  return models
    .filter(
      (model) =>
        options.languages.every((language) => model.languages.includes(language)) &&
        speechModelMatchesSearch(model, options.search, options.locale),
    )
    .toSorted((left, right) => score(right) - score(left));
}

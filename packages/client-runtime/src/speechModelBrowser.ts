import type { EnvironmentSpeechModel, SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { recommendSpeechModels, type SpeechRecommendationRole } from "@t3tools/shared/speech";
import { type M, msg, type Msg } from "gt-i18n";

import {
  compareLanguageLabels,
  speechLanguageLabel,
  speechModelMatchesSearch,
} from "./speechModelSearch.ts";

export type SpeechModelSort = "recommended" | "size" | "accuracy" | "speed";

const modelSortOrder = (model: EnvironmentSpeechModel) => {
  if (model.active) return 0;
  if (model.state === "installed") return 1;
  if (model.state === "downloading" || model.state === "verifying") return 2;
  return 3;
};

export function filterSpeechModels(
  models: readonly EnvironmentSpeechModel[],
  options: {
    readonly search: string;
    readonly locale: string;
    readonly languages: readonly string[];
    readonly downloadedOnly: boolean;
    readonly sort: SpeechModelSort;
    readonly accuracyLanguage: string;
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  },
  recommendations = recommendSpeechModels(models, options.languages, options.benchmarkTier),
) {
  const ranks = new Map([...recommendations.keys()].map((id, index) => [id, index]));
  const score = (model: EnvironmentSpeechModel) => {
    switch (options.sort) {
      case "size":
        return model.size;
      case "accuracy":
        return model.benchmark?.accuracy[options.accuracyLanguage]?.errorPercent ?? Infinity;
      case "speed":
        return options.benchmarkTier === undefined
          ? Infinity
          : (model.benchmark?.secondsPer30s[options.benchmarkTier] ?? Infinity);
      case "recommended":
        return modelSortOrder(model) * 4 + (ranks.get(model.id) ?? 3);
    }
  };
  return models
    .filter(
      (model) =>
        options.languages.every((language) => model.languages.includes(language)) &&
        (!options.downloadedOnly || model.state === "installed") &&
        speechModelMatchesSearch(model, options.search, options.locale),
    )
    .sort(
      (left, right) => score(left) - score(right) || modelSortOrder(left) - modelSortOrder(right),
    );
}

const commonLanguages = [
  "en",
  "zh",
  "hi",
  "es",
  "fr",
  "bn",
  "pt",
  "id",
  "ur",
  "ru",
  "de",
  "ja",
  "mr",
  "vi",
  "te",
  "sw",
  "ha",
  "tr",
  "tl",
  "ta",
  "jw",
  "ko",
  "am",
  "th",
  "it",
  "gu",
  "kn",
  "yo",
];

export function orderSpeechLanguages(
  languages: readonly string[],
  preferred: readonly string[],
  locale = "en",
) {
  const order = [...new Set([...preferred, ...commonLanguages])];
  const rank = new Map(order.map((code, index) => [code, index]));
  return [...languages].sort(
    (left, right) =>
      (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length) ||
      compareLanguageLabels(left, right, locale),
  );
}

export const SPEECH_MODEL_SORT_LABELS: Record<SpeechModelSort, string | Msg> = {
  recommended: msg("Recommended"),
  size: msg("Smallest"),
  accuracy: msg("Most accurate"),
  speed: msg("Fastest"),
};

export const SPEECH_RECOMMENDATION_LABELS: Record<SpeechRecommendationRole, string | Msg> = {
  recommended: msg("Recommended"),
  faster: msg({ context: "speech model badge, quicker than Recommended" })`Faster`,
  accurate: msg("More accurate"),
};

/** Explains the grade and seconds of `speechModelSummary`. */
export const speechSummaryHint = (tier: SpeechBenchmarkTier) =>
  msg`Grade, then seconds to transcribe 30 s on a reference ${{ hardware: tier === "cpu" ? "CPU" : "GPU" }}.`;

/** A phone's one line about a model: its grade in a language, its speed and its size. */
export function speechModelSummary(
  model: EnvironmentSpeechModel,
  input: {
    readonly language: string | null;
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
    readonly locale: string;
  },
  resolve: M,
): string {
  const { benchmark, languages, size } = model;
  const graded = [input.language, ...languages].find(
    (code) => code !== null && benchmark?.accuracy[code] !== undefined,
  );
  const grade = graded && benchmark?.accuracy[graded]?.grade;
  const language = speechLanguageLabel(graded ?? languages[0] ?? "", input.locale);
  const seconds = input.benchmarkTier && benchmark?.secondsPer30s[input.benchmarkTier];
  return [
    !grade
      ? language
      : graded === input.language
        ? resolve(msg({ context: "a speech model's accuracy" })`Grade ${{ grade }}`)
        : `${language} ${grade}`,
    ...(seconds == null
      ? []
      : [
          resolve(
            msg({
              context: "seconds, abbreviated",
            })`${{ seconds: Number(seconds.toPrecision(2)) }} s`,
          ),
        ]),
    formatBytes(size),
  ].join(" · ");
}

/** What deleting a downloaded model does, for the question asked first. */
export function speechModelRemovalMessage(
  model: EnvironmentSpeechModel,
  input: {
    readonly environment: string;
    /** Without it the environment doesn't say which file a linked model is. */
    readonly canReadFiles: boolean;
  },
  resolve: M,
): string {
  const { environment } = input;
  if (!input.canReadFiles)
    return resolve(
      msg`This removes the model from ${{ environment }}. If it’s linked, the original file stays on disk.`,
    );
  return model.linkedFrom
    ? resolve(
        msg`${{ environment }} will stop using ${{ path: model.linkedFrom }}. The file stays on disk.`,
      )
    : resolve(
        msg`${{ environment }} will free ${{ size: formatBytes(model.size) }} and need to download it again to use it.`,
      );
}

/** The models a phone lists: one language, or null for all of them. */
export function browseSpeechModels(
  models: ReadonlyArray<EnvironmentSpeechModel>,
  input: {
    readonly search: string;
    readonly locale: string;
    readonly language: string | null;
    readonly downloadedOnly: boolean;
    readonly sort: SpeechModelSort;
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  },
) {
  const languages = input.language === null ? [] : [input.language];
  const recommendations = recommendSpeechModels(models, languages, input.benchmarkTier);
  return {
    recommendations,
    models: filterSpeechModels(
      models,
      { ...input, languages, accuracyLanguage: input.language ?? "en" },
      recommendations,
    ),
  };
}

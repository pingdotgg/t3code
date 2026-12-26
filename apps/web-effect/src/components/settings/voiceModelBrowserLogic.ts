import type { SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { speechModelMatchesSearch } from "@t3tools/client-runtime/speech-model-search";
import { foldSearchText } from "@t3tools/shared/path";
import { recommendSpeechModels } from "@t3tools/shared/speech";

import type { CoreSpeechModel } from "../../domain/settings/CoreSettingsDomain.ts";

// Ports of apps/web's speechModelBrowser.ts, and the ordering and labels of
// SpeechModelComparison.tsx and SpeechLanguageSelect.tsx.

export type SpeechModelSort = "recommended" | "size" | "accuracy" | "speed";
export const SPEECH_MODEL_SORTS: ReadonlyArray<SpeechModelSort> = [
  "recommended",
  "size",
  "accuracy",
  "speed",
];

const languageNamesByLocale = new Map<string, Intl.DisplayNames>();

/** A language's name in the UI's locale, or its code when the runtime doesn't know it. */
export function languageLabel(code: string, locale = "en"): string {
  let names = languageNamesByLocale.get(locale);
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames([locale], { type: "language" });
    } catch {
      return code;
    }
    languageNamesByLocale.set(locale, names);
  }
  try {
    return names.of(code) ?? code;
  } catch {
    return code;
  }
}

const compareLanguageLabels = (left: string, right: string, locale: string) =>
  languageLabel(left, locale).localeCompare(languageLabel(right, locale), locale);

const COMMON_LANGUAGES = [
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

/** The user's languages first, then the most spoken ones, then the rest by name. */
export function orderSpeechLanguages(
  languages: ReadonlyArray<string>,
  preferred: ReadonlyArray<string>,
  locale = "en",
): ReadonlyArray<string> {
  const order = [...new Set([...preferred, ...COMMON_LANGUAGES])];
  const rank = new Map(order.map((code, index) => [code, index]));
  return languages.toSorted(
    (left, right) =>
      (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length) ||
      compareLanguageLabels(left, right, locale),
  );
}

/** The languages whose code or name in the UI locale holds the search, accents optional. */
export function searchSpeechLanguages(
  languages: ReadonlyArray<string>,
  search: string,
  locale = "en",
): ReadonlyArray<string> {
  const needle = foldSearchText(search.trim());
  if (!needle) return languages;
  return languages.filter(
    (code) =>
      code.toLowerCase().includes(needle) ||
      foldSearchText(languageLabel(code, locale)).includes(needle),
  );
}

const modelSortOrder = (model: CoreSpeechModel) => {
  if (model.active) return 0;
  if (model.state === "installed") return 1;
  if (model.state === "downloading" || model.state === "verifying") return 2;
  return 3;
};

export function filterSpeechModels(
  models: ReadonlyArray<CoreSpeechModel>,
  options: {
    readonly search: string;
    readonly languages: ReadonlyArray<string>;
    readonly downloadedOnly: boolean;
    readonly sort: SpeechModelSort;
    readonly accuracyLanguage: string;
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
    readonly locale: string;
  },
  recommendations = recommendSpeechModels(models, options.languages, options.benchmarkTier),
): ReadonlyArray<CoreSpeechModel> {
  const ranks = new Map([...recommendations.keys()].map((id, index) => [id, index]));
  const score = (model: CoreSpeechModel) => {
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
    .toSorted(
      (left, right) => score(left) - score(right) || modelSortOrder(left) - modelSortOrder(right),
    );
}

/** apps/web's formatSize: whole megabytes, in the locale's digits without grouping. */
export const formatModelSize = (bytes: number, locale: string) =>
  `${Math.round(bytes / 1024 / 1024).toLocaleString(locale, { useGrouping: false })} MB`;

/**
 * The languages the browser starts on: the first preferred language some model supports, as
 * apps/web's SpeechModelBrowser, until the user picks.
 */
export function defaultSpeechLanguages(
  models: ReadonlyArray<CoreSpeechModel>,
  preferred: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const supported = new Set(models.flatMap((model) => model.languages));
  const first = preferred.find((code) => supported.has(code));
  return first === undefined ? [] : [first];
}

/** A benchmark figure in the app language's decimals, as apps/web's SpeechModelComparison. */
export const formatBenchmarkNumber = (value: number, locale: string) =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);

import type { EnvironmentSpeechModel } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { filterSpeechModels } from "./speechModelBrowser";

const model: EnvironmentSpeechModel = {
  id: "active",
  name: "Active",
  description: "Local transcription",
  size: 300,
  languages: ["en", "fr"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active: true,
  state: "installed",
};
const models: readonly EnvironmentSpeechModel[] = [
  model,
  {
    ...model,
    id: "small",
    name: "Small",
    size: 100,
    active: false,
    state: "downloadable",
    recommended: true,
    benchmark: {
      accuracy: {
        en: { grade: "A", errorPercent: 3.8 },
        fr: { grade: "B", errorPercent: 7 },
      },
      secondsPer30s: { accelerated: 2, cpu: 1 },
    },
  },
  {
    ...model,
    id: "fast",
    name: "Fast",
    size: 200,
    active: false,
    benchmark: {
      accuracy: {
        en: { grade: "A", errorPercent: 3.2 },
        fr: { grade: "B", errorPercent: 9 },
      },
      secondsPer30s: { accelerated: 1, cpu: 3 },
    },
  },
  {
    ...model,
    id: "pending",
    name: "Pending",
    size: 400,
    active: false,
    state: "verifying",
    languages: ["en"],
    benchmark: { accuracy: {}, secondsPer30s: { accelerated: null, cpu: null } },
  },
];

it("combines text, all selected languages, and completed downloads without retaining the active model", () => {
  const options = {
    search: "  LOCAL  ",
    languages: ["en", "fr"],
    downloadedOnly: true,
    sort: "size",
    accuracyLanguage: "en",
    benchmarkTier: "accelerated",
  } as const;
  expect(filterSpeechModels(models, options).map((entry) => entry.id)).toEqual(["fast", "active"]);
  expect(
    filterSpeechModels(models, { ...options, search: "fast" }).map((entry) => entry.id),
  ).toEqual(["fast"]);
  expect(filterSpeechModels(models, { ...options, search: "small" })).toEqual([]);
});

it("matches ASCII and Turkish dotted I queries under a Turkish locale", () => {
  const catalog: readonly EnvironmentSpeechModel[] = [
    { ...model, id: "whisper", name: "Whisper Tiny", description: "Multilingual transcription" },
    { ...model, id: "sense", name: "SenseVoice Small", description: "Fast Italian recognition" },
  ];
  const base = {
    languages: [],
    downloadedOnly: false,
    sort: "size",
    accuracyLanguage: "en",
    benchmarkTier: "accelerated",
  } as const;
  const toLocaleLowerCase = String.prototype.toLocaleLowerCase;
  String.prototype.toLocaleLowerCase = function () {
    return toLocaleLowerCase.call(this, "tr");
  };
  try {
    for (const search of ["italian", "ITALIAN", "İtalian"]) {
      expect(filterSpeechModels(catalog, { ...base, search }).map((entry) => entry.id)).toEqual([
        "sense",
      ]);
    }
    for (const search of ["WHISPER", "WHİSPER"]) {
      expect(filterSpeechModels(catalog, { ...base, search }).map((entry) => entry.id)).toEqual([
        "whisper",
      ]);
    }
  } finally {
    String.prototype.toLocaleLowerCase = toLocaleLowerCase;
  }
});

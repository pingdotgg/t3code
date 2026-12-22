import { assert, describe, it } from "@effect/vitest";

import type { CoreSpeechModel } from "../../domain/settings/CoreSettingsDomain.ts";
import { filterSpeechModels } from "./voiceModelBrowserLogic.ts";

// The cases of apps/web's speechModelBrowser.test.ts and SpeechModelComparison.test.ts.

const model: CoreSpeechModel = {
  id: "active",
  name: "Active",
  description: "Local transcription",
  size: 300,
  languages: ["en", "fr"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsTranslation: false,
  supportsLanguageDetection: true,
  active: true,
  state: "installed",
  downloaded: null,
};
const models: ReadonlyArray<CoreSpeechModel> = [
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
      accuracy: { en: { grade: "A", errorPercent: 3.8 }, fr: { grade: "B", errorPercent: 7 } },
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
      accuracy: { en: { grade: "A", errorPercent: 3.2 }, fr: { grade: "B", errorPercent: 9 } },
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

describe("Voice model browser, as apps/web's", () => {
  it("matches a supported language by its name in the UI locale (#61221)", () => {
    const options = {
      languages: [],
      downloadedOnly: false,
      sort: "size",
      accuracyLanguage: "en",
      benchmarkTier: "accelerated",
    } as const;
    const french = models.filter((entry) => entry.languages.includes("fr"));
    const english = [{ ...model, languages: ["en"] }];
    assert.lengthOf(
      filterSpeechModels(models, { ...options, search: "French", locale: "en" }),
      french.length,
    );
    assert.lengthOf(
      filterSpeechModels(models, { ...options, search: "français", locale: "fr" }),
      french.length,
    );
    assert.deepStrictEqual(
      filterSpeechModels(english, { ...options, search: "French", locale: "en" }),
      [],
    );
  });
});

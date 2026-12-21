import { assert, describe, it } from "@effect/vitest";

import type { CoreSpeechModel } from "../../domain/settings/CoreSettingsDomain.ts";
import {
  filterSpeechModels,
  formatBenchmarkNumber,
  formatModelSize,
  orderSpeechLanguages,
  searchSpeechLanguages,
} from "./voiceModelBrowserLogic.ts";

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

const ids = (list: ReadonlyArray<CoreSpeechModel>) => list.map((entry) => entry.id);

describe("Voice model browser, as apps/web's", () => {
  it("sorts by each order with missing benchmarks last", () => {
    const cases = [
      ["recommended", "en", ["active", "fast", "pending", "small"]],
      ["size", "en", ["small", "fast", "active", "pending"]],
      ["speed", "en", ["fast", "small", "active", "pending"]],
      ["accuracy", "en", ["fast", "small", "active", "pending"]],
      ["accuracy", "fr", ["small", "fast", "active", "pending"]],
    ] as const;
    for (const [sort, accuracyLanguage, expected] of cases) {
      const sorted = filterSpeechModels(models, {
        search: "",
        languages: [],
        downloadedOnly: false,
        sort,
        accuracyLanguage,
        benchmarkTier: "accelerated",
        locale: "en",
      });
      assert.deepStrictEqual(ids(sorted), [...expected], `${sort} in ${accuracyLanguage}`);
    }
  });

  it("combines text, every selected language and completed downloads", () => {
    const options = {
      search: "  LOCAL  ",
      languages: ["en", "fr"],
      downloadedOnly: true,
      sort: "size",
      accuracyLanguage: "en",
      benchmarkTier: "accelerated",
      locale: "en",
    } as const;
    assert.deepStrictEqual(ids(filterSpeechModels(models, options)), ["fast", "active"]);
    assert.deepStrictEqual(ids(filterSpeechModels(models, { ...options, search: "small" })), []);
  });

  it("matches ASCII and Turkish capital I queries", () => {
    const italian = [{ ...model, description: "Fast Italian recognition" }];
    const options = {
      languages: [],
      downloadedOnly: false,
      sort: "size",
      accuracyLanguage: "en",
      benchmarkTier: "accelerated",
      locale: "en",
    } as const;
    for (const search of ["ITALIAN", "İtalian"]) {
      assert.deepStrictEqual(ids(filterSpeechModels(italian, { ...options, search })), ["active"]);
    }
  });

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

  it("orders languages by preference, then common, then name in the UI locale", () => {
    assert.deepStrictEqual(orderSpeechLanguages(["fo", "fil", "fi"], [], "sv"), [
      "fil",
      "fi",
      "fo",
    ]);
    assert.deepStrictEqual(orderSpeechLanguages(["de", "en", "fr"], ["fr"]), ["fr", "en", "de"]);
  });

  it("finds French with decomposed accents in the language search", () => {
    assert.deepStrictEqual(searchSpeechLanguages(["de", "en", "fr"], "français", "fr"), ["fr"]);
    assert.deepStrictEqual(searchSpeechLanguages(["de", "fr"], " ", "fr"), ["de", "fr"]);
    assert.deepStrictEqual(searchSpeechLanguages(["de", "en", "fr"], "francais", "fr"), ["fr"]);
  });
});

describe("formatBenchmarkNumber", () => {
  it("uses the app language's decimal separator", () => {
    assert.strictEqual(formatBenchmarkNumber(1.256, "de"), "1,26");
    assert.strictEqual(formatBenchmarkNumber(4.5, "en"), "4.5");
  });
});

describe("formatModelSize", () => {
  it("writes whole megabytes in the app language's digits, ungrouped", () => {
    assert.strictEqual(formatModelSize(1536 * 1024 * 1024, "en"), "1536 MB");
    assert.strictEqual(formatModelSize(75 * 1024 * 1024, "ar-EG"), "٧٥ MB");
  });
});

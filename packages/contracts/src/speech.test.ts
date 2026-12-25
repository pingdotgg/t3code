import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { CloudSpeechModelId, EnvironmentSpeechModel } from "./speech.ts";
const decodeModel = Schema.decodeUnknownSync(EnvironmentSpeechModel);
const encodeModel = Schema.encodeSync(EnvironmentSpeechModel);

it.each([
  "fish-audio/transcribe-2-pro:free",
  "google/gemini-3.5-transcribe",
  "openai/whisper:batch",
])("accepts the exact cloud speech model %s", (model) => {
  expect(Schema.is(CloudSpeechModelId)(model)).toBe(true);
});

it.each([
  "openrouter/auto",
  "openai/whisper:nitro",
  "openai/whisper:floor",
  "openai/whisper:",
  "openai/whisper:free:batch",
  "whisper",
])("rejects the cloud speech model shortcut or malformed ID %s", (model) => {
  expect(Schema.is(CloudSpeechModelId)(model)).toBe(false);
});

it.each([
  { wire: { secondsPer30s: 2.1, cpuSecondsPer30s: 5 }, expected: { cpu: 5, accelerated: 2.1 } },
])("keeps speech benchmark $wire compatible with old and new clients", ({ wire, expected }) => {
  const model = {
    id: "test",
    name: "Test",
    description: "",
    size: 100,
    languages: ["en"],
    accuracy: 0,
    speed: 0,
    benchmark: { accuracy: { en: { grade: "A-", errorPercent: 4 } }, ...wire },
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: false,
    supportsTranslation: false,
    active: true,
    state: "installed",
  };
  const decoded = decodeModel(model);
  expect(decoded.benchmark).toEqual({
    accuracy: model.benchmark.accuracy,
    secondsPer30s: expected,
  });
  const encoded = encodeModel(decoded);
  const legacyBenchmark = Schema.Struct({ secondsPer30s: Schema.NullOr(Schema.Finite) });
  expect(Schema.decodeUnknownSync(legacyBenchmark)(encoded.benchmark)).toEqual({
    secondsPer30s: expected.accelerated,
  });
  expect(decodeModel(encoded)).toEqual(decoded);
  for (const secondsPer30s of ["2.1", { cpu: 5 }, Number.NaN]) {
    expect(() =>
      decodeModel({
        ...model,
        benchmark: { ...model.benchmark, secondsPer30s },
      }),
    ).toThrow();
  }
});

import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { CloudSpeechModelId, EnvironmentSpeechModel } from "./speech.ts";
const decodeModel = Schema.decodeUnknownSync(EnvironmentSpeechModel);
const encodeModel = Schema.encodeSync(EnvironmentSpeechModel);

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

const decodeCloudModelId = Schema.decodeUnknownExit(CloudSpeechModelId);

it.each([
  ["fish-audio/transcribe-2-pro:free", true],
  ["google/gemini-3.5-transcribe", true],
  ["x-ai/grok-stt-2.0", true],
  ["openrouter/auto", false],
  ["openai/whisper:nitro", false],
  ["openai/whisper:", false],
  ["openai/whisper:free:free", false],
  ["whisper:free", false],
])("validates OpenRouter transcription model id %s", (id, valid) => {
  expect(decodeCloudModelId(id)._tag === "Success").toBe(valid);
});

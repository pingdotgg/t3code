import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { customSpeechTranscriptionsUrl, EnvironmentSpeechModel } from "./speech.ts";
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

it.each([
  ["https://api.example.com/v1", "https://api.example.com/v1/audio/transcriptions"],
  ["https://api.example.com/v1/", "https://api.example.com/v1/audio/transcriptions"],
  ["https://api.groq.com/openai/v1", "https://api.groq.com/openai/v1/audio/transcriptions"],
  ["https://api.example.com/v1beta", "https://api.example.com/v1beta/audio/transcriptions"],
  ["HTTPS://api.example.com", "https://api.example.com/audio/transcriptions"],
  ["http://[::1]:8080/v1", "http://[::1]:8080/v1/audio/transcriptions"],
  // Any other path is the exact URL to post to.
  [
    "https://api.example.com/v1/audio/transcriptions",
    "https://api.example.com/v1/audio/transcriptions",
  ],
  ["https://api.sarvam.ai/v2/dictate", "https://api.sarvam.ai/v2/dictate"],
  ["https://stt.example.com/transcribe/", "https://stt.example.com/transcribe"],
  ["", null],
  ["ftp://host/v1", null],
  ["https://host/v1?key=secret", null],
])("posts custom endpoint %s audio to %s", (value, expected) => {
  expect(customSpeechTranscriptionsUrl(value)).toBe(expected);
});

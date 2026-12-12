import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { CloudSpeechError, EnvironmentSpeechModel } from "./speech.ts";

const encodeCloudError = Schema.encodeSync(CloudSpeechError);
const decodeCloudError = Schema.decodeUnknownSync(CloudSpeechError);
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

it("shows fixed zero-retention copy for the refusal and round-trips it", () => {
  const plain = new CloudSpeechError({ provider: "openrouter", reason: "rejected-key" });
  const refused = new CloudSpeechError({
    provider: "openrouter",
    reason: "rejected-key",
    refusal: "zero-retention-unavailable",
  });
  expect(plain.message).toContain("rejected this API key");
  expect(refused.message).toContain(
    "OpenRouter couldn’t route this model with zero data retention",
  );
  const encoded = encodeCloudError(refused);
  expect(encoded).toEqual({
    _tag: "CloudSpeechError",
    provider: "openrouter",
    reason: "rejected-key",
    refusal: "zero-retention-unavailable",
  });
  expect(decodeCloudError(encoded).message).toBe(refused.message);
  // An error from an older server has no refusal and still decodes.
  expect(encodeCloudError(plain)).not.toHaveProperty("refusal");
  expect(
    decodeCloudError({ _tag: "CloudSpeechError", provider: "openrouter", reason: "rejected-key" })
      .message,
  ).toBe(plain.message);
});

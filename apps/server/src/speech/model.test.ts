import { expect, it } from "vite-plus/test";

import catalog from "./catalog.json" with { type: "json" };
import { DEFAULT_SPEECH_MODEL_ID, getSpeechModel, SPEECH_MODELS } from "./model.ts";

it("offers the full eligible catalog through one canonical registry", () => {
  const ids = new Set(SPEECH_MODELS.map((model) => model.id));
  expect(ids).toEqual(new Set(catalog.models.map((model) => model.id)));
  expect(ids.size).toBe(SPEECH_MODELS.length);
  expect(new Set(SPEECH_MODELS.map((model) => model.filename)).size).toBe(SPEECH_MODELS.length);
  expect(getSpeechModel(DEFAULT_SPEECH_MODEL_ID)).toBeDefined();
  for (const id of ["parakeet-ultra", "orukeet", "granite-speech-5.0-470m-turboctc"]) {
    expect(getSpeechModel(`handy-computer/${id}-gguf`)).toBeDefined();
  }
  for (const id of [
    "canary-1b",
    "granite-speech-5.0-470m-turboctc-nc",
    "lang-id-voxlingua107-ecapa",
    "silero-vad-v6.2",
    "diar_streaming_sortformer_4spk-v2.1",
  ]) {
    expect(getSpeechModel(`handy-computer/${id}-gguf`)).toBeUndefined();
  }
});

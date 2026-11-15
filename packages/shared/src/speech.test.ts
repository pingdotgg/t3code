import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, SPEECH_MAX_OPTIONS_BYTES } from "@t2code/contracts/speech";
import { SpeechTranscriptionOptions } from "@t2code/contracts";
import { Schema } from "effect";

import { chooseSetupSpeechModel, m4aRecordingName, type SelectableAudioModel, voiceMessageDuration, recommendSpeechModels, decodeSpeechPcmRequest, encodeSpeechPcm16, encodeSpeechPcmRequest, resolveSpeechVocabulary } from "./speech.ts";

describe("speech PCM request framing", () => {
  it("round-trips options and unaligned PCM without changing audio bytes", () => {
    const pcm = new Uint8Array(new Float32Array([0.25, -0.5]).buffer);
    const options = { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "fr" };
    const body = encodeSpeechPcmRequest(pcm, options);
    const pool = new Uint8Array(body.length + 3);
    pool.set(body, 3);
    expect(decodeSpeechPcmRequest(pool.subarray(3))).toEqual({ pcm, options });
  });

  it("rounds and clamps Float32 to the PCM16 the live stream sends", () => {
    const pcm16 = encodeSpeechPcm16(new Float32Array([0.5, -1, 2]));
    expect([...new Int16Array(pcm16.buffer)]).toEqual([16384, -32768, 32767]);
  });

  it("accepts recordings from clients that predate silence filtering", () => {
    const metadata = new TextEncoder().encode(
      JSON.stringify({
        speechLanguage: "fr",
        speechTranslateToEnglish: false,
        speechCustomWords: [],
        speechRemoveFillerWords: false,
      }),
    );
    const body = new Uint8Array(4 + metadata.length + 4);
    new DataView(body.buffer).setUint32(0, metadata.length, true);
    body.set(metadata, 4);
    expect(decodeSpeechPcmRequest(body).options).toEqual({
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      speechLanguage: "fr",
      speechRemoveFillerWords: false,
      speechSilenceFiltering: true,
    });
  });

  it("widens 16-bit PCM, which a server that reads only Float32 rejects as oversized options", () => {
    const s16le = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
    const body = encodeSpeechPcmRequest({ s16le }, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
    expect(new DataView(body.buffer).getUint32(0, true)).toBeGreaterThan(SPEECH_MAX_OPTIONS_BYTES);
    // The samples start on an even byte in one of these frames and an odd byte in the other.
    const pool = new Uint8Array(body.length + 1);
    pool.set(body, 1);
    for (const frame of [body, pool.subarray(1)]) {
      expect(decodeSpeechPcmRequest(frame).pcm).toEqual(
        new Uint8Array(new Float32Array([0, 0.5, -1]).buffer),
      );
    }
    expect(() => decodeSpeechPcmRequest(body.subarray(0, -1))).toThrow(
      "Invalid 16-bit PCM audio length.",
    );
  });

  it("rejects truncated frames, oversized option lengths and missing audio", () => {
    expect(() => decodeSpeechPcmRequest(new Uint8Array(3))).toThrow();
    const oversized = new Uint8Array(5);
    new DataView(oversized.buffer).setUint32(0, SPEECH_MAX_OPTIONS_BYTES + 1, true);
    expect(() => decodeSpeechPcmRequest(oversized)).toThrow();
    expect(() =>
      decodeSpeechPcmRequest(
        encodeSpeechPcmRequest(new Uint8Array(), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
      ),
    ).toThrow();
  });
});

describe("resolveSpeechVocabulary", () => {
  it("prefers project spellings and keeps hints out of the dictionary", () => {
    const personal = Array.from({ length: 100 }, (_, index) => ({
      term: `word${index}`,
      aliases: index === 0 ? ["Effect"] : [],
    }));
    const resolved = resolveSpeechVocabulary({
      personal,
      project: [{ term: "effect", aliases: ["a fact"] }],
      hints: ["  T2   Code ", "word1", "", "x".repeat(51), "t2 code"],
    });
    expect(resolved.speechHints).toEqual(["T2 Code"]);
    expect(resolved.speechCustomWords).toHaveLength(100);
    expect(resolved.speechCustomWords.slice(0, 2)).toEqual([
      { term: "effect", aliases: ["a fact"] },
      { term: "word0", aliases: [] },
    ]);
    expect(resolved.speechCustomWords.at(-1)?.term).toBe("word98");
  });
});

describe("chooseSetupSpeechModel", () => {
  const model = (
    id: string,
    languages: string[],
    supportsLanguageDetection: boolean,
    recommended: boolean,
  ) => ({
    id,
    languages,
    supportsLanguageDetection,
    recommended,
    benchmark: {
      accuracy: Object.fromEntries(
        languages.map((language) => [language, { errorPercent: recommended ? 4 : 10 }]),
      ),
      secondsPer30s: { accelerated: 2, cpu: 3 },
    },
  });
  const catalog = [
    model("unrecommended", ["en", "de", "es"], true, false),
    model("english", ["en"], false, true),
    model("fixed", ["en", "de"], false, true),
    model("detecting", ["en", "de", "fr"], true, true),
  ];

  it.each([
    [
      "keeps the selected English model for an English speaker",
      "english",
      "auto",
      ["en"],
      { id: "english", language: "en" },
    ],
    [
      "skips models that would transcribe English instead of German",
      "english",
      "auto",
      ["de", "en"],
      { id: "detecting", language: "de" },
    ],
    [
      "accepts a model without detection for a chosen language",
      "english",
      "de",
      ["en"],
      { id: "fixed", language: "de" },
    ],
    [
      "keeps a selected model that transcribes the language",
      "unrecommended",
      "auto",
      ["de"],
      { id: "unrecommended", language: "de" },
    ],
    [
      "moves on to the next preferred language a model transcribes",
      "english",
      "auto",
      ["ja", "fr"],
      { id: "detecting", language: "fr" },
    ],
    [
      "falls back to a model that is not recommended",
      "english",
      "auto",
      ["es"],
      { id: "unrecommended", language: "es" },
    ],
    ["offers nothing when no model transcribes the language", "english", "auto", ["ja"], undefined],
    [
      "offers the selected model without a language recommendation when Auto has no preferences",
      "fixed",
      "auto",
      [],
      { id: "fixed", language: null },
    ],
    [
      "does not guess another model when Auto has no preferences or selection",
      "gone",
      "auto",
      [],
      undefined,
    ],
  ] as const)("%s", (_, selectedModelId, intent, preferred, expected) => {
    const choice = chooseSetupSpeechModel(catalog, {
      selectedModelId,
      intent,
      preferred,
      benchmarkTier: "accelerated",
    });
    expect(choice && { id: choice.model.id, language: choice.language }).toEqual(expected);
  });

  it("keeps suitable selections and preference order, and falls back safely without measurements", () => {
    const best = {
      ...catalog[0]!,
      benchmark: {
        accuracy: { de: { errorPercent: 1 } },
        secondsPer30s: { accelerated: 1, cpu: 2 },
      },
    };
    expect(
      chooseSetupSpeechModel([...catalog, { ...best, id: "best" }], {
        benchmarkTier: "accelerated",
        selectedModelId: "gone",
        intent: "auto",
        preferred: ["de", "en"],
      }),
    ).toMatchObject({ model: { id: "best" }, language: "de", recommended: true });
    expect(
      chooseSetupSpeechModel([...catalog, { ...best, id: "best" }], {
        benchmarkTier: "accelerated",
        selectedModelId: "detecting",
        intent: "auto",
        preferred: ["de", "en"],
      }),
    ).toMatchObject({ model: { id: "detecting" }, language: "de", recommended: false });
    const unmeasured = catalog.map(({ benchmark: _benchmark, ...model }) => model);
    expect(
      chooseSetupSpeechModel(unmeasured, {
        benchmarkTier: "accelerated",
        selectedModelId: "gone",
        intent: "auto",
        preferred: ["de", "en"],
      }),
    ).toMatchObject({ model: { id: "unrecommended" }, language: "de", recommended: false });
    expect(
      chooseSetupSpeechModel([], {
        benchmarkTier: "accelerated",
        selectedModelId: "gone",
        intent: "auto",
        preferred: [],
      }),
    ).toBeUndefined();
  });
});

describe("recommendSpeechModels", () => {
  const model = (
    id: string,
    errors: Record<string, number>,
    wait: number | null,
    cpu: number | null,
  ) => ({
    id,
    languages: Object.keys(errors),
    benchmark: {
      accuracy: Object.fromEntries(
        Object.entries(errors).map(([language, errorPercent]) => [language, { errorPercent }]),
      ),
      secondsPer30s: { accelerated: wait, cpu },
    },
  });
  const models = [
    model("balanced", { en: 4, de: 16 }, 2, 7),
    model("fast", { en: 7, de: 7 }, 1, 3),
    model("accurate", { en: 2, de: 2 }, 8, 20),
    model("incomplete", { en: 1 }, 1, 1),
  ];

  it("balances all requested languages and assigns each model its first role", () => {
    expect([...recommendSpeechModels(models.slice(0, 3), ["en"], "accelerated")]).toEqual([
      ["balanced", "recommended"],
      ["fast", "faster"],
      ["accurate", "accurate"],
    ]);
    expect([...recommendSpeechModels(models, ["en", "de", "de"], "accelerated")]).toEqual([
      ["fast", "recommended"],
      ["accurate", "accurate"],
    ]);
    expect([...recommendSpeechModels(models.slice(0, 3), ["en"], "cpu")]).toEqual([
      ["fast", "recommended"],
      ["balanced", "accurate"],
    ]);
    expect([...recommendSpeechModels(models, ["en", "de"], "cpu")]).toEqual([
      ["fast", "recommended"],
    ]);
  });

  it("weighs the worst language, small waits and streaming like the catalog methodology", () => {
    const pick = (
      candidates: (ReturnType<typeof model> & { supportsStreaming?: boolean })[],
      languages = ["en"],
    ) =>
      [...recommendSpeechModels(candidates, languages, "accelerated")].find(
        ([, role]) => role === "recommended",
      )?.[0];
    expect(
      pick(
        [model("uneven", { en: 2, de: 18 }, 1, 1), model("even", { en: 7, de: 7 }, 1, 1)],
        ["en", "de"],
      ),
    ).toBe("even");
    expect(pick([model("slower", { en: 4 }, 3, 3), model("quicker", { en: 4.4 }, 1, 1)])).toBe(
      "quicker",
    );
    expect(
      pick([
        model("batch", { en: 4.9 }, 1, 1),
        { ...model("streaming", { en: 5 }, 1, 1), supportsStreaming: true },
      ]),
    ).toBe("streaming");
    expect(pick([model("within", { en: 3 }, 9, 9), model("beyond", { en: 1 }, 11, 11)])).toBe(
      "within",
    );
  });
});

it("keeps a voice draft playable when switching from Codex to a WAV-only agent", () => {
  const name = (mode: string, models: SelectableAudioModel[]) =>
    m4aRecordingName("clip.m4a", "codex", 51408, 1734300000000, { voiceM4a: mode }, models);
  const codex = { driver: "codex", supportsAudioInput: true };
  // An ACP registry agent that has not started yet has not reported audio support.
  const unstartedAcp = { driver: "acpRegistry" };
  expect(name("passthrough", [codex, unstartedAcp])).toBeNull();
  expect(
    name("passthrough", [codex, { driver: "antigravity" }, { driver: "claudeAgent" }]),
  ).toMatch(/\.m4a$/);
  const recording = name("decode", [codex, unstartedAcp]);
  expect(voiceMessageDuration({ name: recording!, mimeType: "audio/mp4", sizeBytes: 436537 })).toBe(
    51.408,
  );
});

it("marks compressed dictation separately from both PCM encodings", () => {
  const bytes = new Uint8Array([3, 2, 1]);
  const body = encodeSpeechPcmRequest({ m4a: bytes }, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);
  const metadataBytes = body.byteLength - 4 - bytes.byteLength;
  expect(new DataView(body.buffer).getUint32(0, true)).toBe(0x4000_0000 + metadataBytes);
  expect(body.subarray(4 + metadataBytes)).toEqual(bytes);
  expect(() => decodeSpeechPcmRequest(body)).toThrow();
});

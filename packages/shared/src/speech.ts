import {
  SPEECH_MAX_OPTIONS_BYTES,
  type SpeechCustomWords,
  type SpeechAudioEncoding,
  type SpeechBenchmarkTier,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import recommendationPolicy from "./speechRecommendationPolicy.json" with { type: "json" };

const decodeOptions = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechTranscriptionOptions));
const encodeOptions = Schema.encodeSync(Schema.fromJsonString(SpeechTranscriptionOptions));

export type SpeechRecommendationRole = "recommended" | "faster" | "accurate";
type RecommendationModel = {
  readonly id: string;
  readonly languages: readonly string[];
  readonly supportsStreaming?: boolean;
  readonly benchmark?: {
    readonly accuracy: Readonly<Record<string, { readonly errorPercent: number }>>;
    readonly secondsPer30s: {
      readonly cpu?: number | null;
      readonly accelerated: number | null;
    };
  };
};

/** Reference accuracy/speed picks; no preference or incomplete measurements get no badge. */
export function recommendSpeechModels(
  models: readonly RecommendationModel[],
  languages: readonly string[],
  tier: SpeechBenchmarkTier | undefined,
) {
  const wanted = [...new Set(languages)];
  const roles = new Map<string, SpeechRecommendationRole>();
  if (wanted.length === 0 || tier === undefined) return roles;
  const policy = recommendationPolicy;
  const scored = models.flatMap((model) => {
    if (!wanted.every((language) => model.languages.includes(language))) return [];
    const errors = wanted.map((language) => model.benchmark?.accuracy[language]?.errorPercent);
    const wait = model.benchmark?.secondsPer30s[tier];
    if (
      wait == null ||
      !Number.isFinite(wait) ||
      wait < 0 ||
      errors.some((error) => error === undefined || !Number.isFinite(error) || error < 0)
    )
      return [];
    const measured = errors as number[];
    const error = Math.exp(
      measured.reduce((sum, value) => sum + Math.log(value), 0) / measured.length,
    );
    const worst = Math.max(...measured);
    // A model three times as fast may make speedTradeErrorShare more errors.
    const blended = (1 - policy.worstLanguageWeight) * error + policy.worstLanguageWeight * worst;
    const accuracy = model.supportsStreaming
      ? blended * (1 - policy.streamingErrorDiscount)
      : blended;
    const speedWeight = Math.log(1 / (1 - policy.speedTradeErrorShare)) / Math.log(3);
    return [
      {
        id: model.id,
        error,
        worst,
        wait,
        cost:
          Math.log(accuracy + policy.errorOffsetPercent) +
          speedWeight * Math.log(Math.max(wait, policy.instantWaitSeconds)),
      },
    ];
  });
  if (scored.length === 0) return roles;
  const useful = scored.filter((model) => model.worst < policy.maxLanguageErrorPercent);
  const pool = useful.length ? useful : scored;
  const lowest = (items: typeof scored, score: (item: (typeof scored)[number]) => number) =>
    items.reduce<(typeof scored)[number] | undefined>(
      (best, item) => (best === undefined || score(item) < score(best) ? item : best),
      undefined,
    );
  const withinBudget = pool.filter((model) => model.wait <= policy.overallMaxWaitSeconds);
  const withinAccurateBudget = pool.filter((model) => model.wait <= policy.accurateMaxWaitSeconds);
  // Past the overall budget the score decides within the Accurate budget, then the quickest wins.
  const best = (
    useful.length
      ? (lowest(withinBudget, (model) => model.cost) ??
        lowest(withinAccurateBudget, (model) => model.cost) ??
        lowest(pool, (model) => model.wait + model.error / 1000))
      : lowest(pool, (model) => model.worst + model.error / 1000)
  )!;
  const quicker = pool.filter((model) => model.wait < best.wait);
  const fast = useful.length
    ? (lowest(
        quicker.filter((model) => model.wait <= policy.fastMaxWaitSeconds),
        (model) => model.error,
      ) ?? lowest(quicker, (model) => model.wait + model.error / 1000))
    : undefined;
  const accurate = useful.length
    ? lowest(
        pool.filter(
          (model) => model.error < best.error && model.wait <= policy.accurateMaxWaitSeconds,
        ),
        (model) => model.error,
      )
    : undefined;
  for (const [model, role] of [
    [best, "recommended"],
    [fast, "faster"],
    [accurate, "accurate"],
  ] as const) {
    if (model && !roles.has(model.id)) roles.set(model.id, role);
  }
  return roles;
}

// Only offer explicit hints understood by all cloud APIs; other languages can still be detected.
export const cloudSpeechLanguages = {
  supportsLanguageDetection: true,
  languages:
    "ar bg ca cs da de el en es fa fi fr hi hr hu id it ja ko mk ms nl pl pt ro ru sk sv th tr uk ur vi zh".split(
      " ",
    ),
};

/** Resolve the language the model can produce from the requested language. */
export function effectiveSpeechLanguage(
  model: { readonly languages: readonly string[]; readonly supportsLanguageDetection: boolean },
  intent: string,
): string {
  if (model.languages.length === 1) return model.languages[0]!;
  if (intent !== "auto" && model.languages.includes(intent)) return intent;
  if (model.supportsLanguageDetection) return "auto";
  return model.languages.find((language) => language === "en") ?? model.languages[0] ?? "auto";
}

/** The final byte count can arrive before the download finishes writing to disk. */
export function speechModelDownloadPercent(downloaded: number, size: number) {
  return Math.min(99, Math.floor((downloaded * 100) / size));
}

/**
 * The model first-run setup offers: the selected one, else the benchmark pick, else any that the
 * server would really transcribe the person's language with. Without a language hint,
 * offer only the selected model, without a recommendation.
 */
export function chooseSetupSpeechModel<
  Model extends RecommendationModel & {
    readonly supportsLanguageDetection: boolean;
  },
>(
  models: readonly Model[],
  input: {
    readonly selectedModelId: string;
    readonly intent: string;
    readonly preferred: readonly string[];
    readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  },
) {
  if (input.intent === "auto" && input.preferred.length === 0) {
    const model = models.find(({ id }) => id === input.selectedModelId);
    return model && { model, language: null, recommended: false };
  }
  for (const language of input.intent === "auto" ? input.preferred : [input.intent]) {
    const capable = models.filter((model) => {
      const effective = effectiveSpeechLanguage(model, input.intent);
      return effective === language || (effective === "auto" && model.languages.includes(language));
    });
    const recommendedId = recommendSpeechModels(capable, [language], input.benchmarkTier)
      .keys()
      .next().value;
    const model =
      capable.find(({ id }) => id === input.selectedModelId) ??
      capable.find(({ id }) => id === recommendedId) ??
      capable[0];
    if (model) return { model, language, recommended: model.id === recommendedId };
  }
  return undefined;
}

const vocabularyKey = (value: string) => value.trim().normalize("NFC").toLocaleLowerCase();

/**
 * Project spellings win over personal ones. Hint terms, such as the project name or the
 * correction cue, only steer recognition, so they travel apart from the dictionary.
 */
export function resolveSpeechVocabulary(input: {
  readonly personal: SpeechCustomWords;
  readonly project: SpeechCustomWords;
  readonly hints?: ReadonlyArray<string>;
}): { readonly speechCustomWords: SpeechCustomWords; readonly speechHints: string[] } {
  const seen = new Set<string>();
  const speechCustomWords = [...input.project, ...input.personal]
    .flatMap(({ term, aliases }) => {
      if (seen.has(vocabularyKey(term))) return [];
      seen.add(vocabularyKey(term));
      const uniqueAliases = aliases.filter((alias) => {
        if (seen.has(vocabularyKey(alias))) return false;
        seen.add(vocabularyKey(alias));
        return true;
      });
      return [{ term, aliases: uniqueAliases }];
    })
    .slice(0, 100);
  const known = new Set(
    speechCustomWords.flatMap(({ term, aliases }) => [term, ...aliases].map(vocabularyKey)),
  );
  // A hint that is already a dictionary entry keeps that entry and its aliases in place.
  const speechHints = (input.hints ?? []).flatMap((hint) => {
    const term = hint.replace(/\s+/g, " ").trim();
    if (term.length === 0 || term.length > 50 || known.has(vocabularyKey(term))) return [];
    known.add(vocabularyKey(term));
    return [term];
  });
  return { speechCustomWords, speechHints };
}

/** Rounds Float32 samples to the 16-bit PCM a live stream sends, halving its bytes. */
export function encodeSpeechPcm16(pcm: Float32Array): Uint8Array<ArrayBuffer> {
  const samples = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const sample = Math.max(-1, Math.min(1, pcm[i]!));
    samples[i] = Math.round(sample < 0 ? sample * 32768 : sample * 32767);
  }
  return new Uint8Array(samples.buffer);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

// Big-endian ASCII chunk tags for RIFF/WAVE headers, avoiding per-WAV TextEncoder allocations.
const WAV_TAG_RIFF = 0x52494646;
const WAV_TAG_WAVE = 0x57415645;
const WAV_TAG_FMT = 0x666d7420;
const WAV_TAG_DATA = 0x64617461;

/** Encodes the recorder's 16 kHz mono samples as PCM16 WAV. */
export function encodeSpeechWav(samples: Float32Array | { readonly s16le: Uint8Array }) {
  const pcm = samples instanceof Float32Array ? encodeSpeechPcm16(samples) : samples.s16le;
  const buffer = new ArrayBuffer(44 + pcm.byteLength);
  const view = new DataView(buffer);
  view.setUint32(0, WAV_TAG_RIFF, false);
  view.setUint32(4, buffer.byteLength - 8, true);
  view.setUint32(8, WAV_TAG_WAVE, false);
  view.setUint32(12, WAV_TAG_FMT, false);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, WAV_TAG_DATA, false);
  view.setUint32(40, buffer.byteLength - 44, true);
  new Uint8Array(buffer, 44).set(pcm);
  return new Uint8Array(buffer);
}

const M4A_MAX_DURATION_MS = 1_000_000_000;
const M4A_STOP_OVERHEAD_RATIO = 0.05;
const M4A_STOP_FIXED_HEADROOM_BYTES = 16 * 1024;

/** Whole 16 kHz mono PCM16 samples a recorder WAV of at most `maxBytes` can hold after its header. */
export function speechWavSampleBudget(maxBytes: number): number {
  return Math.max(0, Math.floor((maxBytes - 44) / 2));
}

/**
 * Whether `durationMillis` (or live `sizeBytes` for compressed M4A) has filled a raw recording
 * of at most `maxBytes`.
 */
export function speechRecordingFull(
  maxBytes: number,
  durationMillis: number,
  m4a?: {
    readonly bytesPerSecond: number;
    readonly sizeBytes?: number | null | undefined;
  },
): boolean {
  if (!m4a) return durationMillis * 16 >= speechWavSampleBudget(maxBytes);
  if (durationMillis >= M4A_MAX_DURATION_MS - 1_000) return true;
  // Reserve room for MP4 finalization (moov atom) and audio buffered while stopping.
  const budget = Math.max(
    0,
    maxBytes - Math.ceil(maxBytes * M4A_STOP_OVERHEAD_RATIO) - M4A_STOP_FIXED_HEADROOM_BYTES,
  );
  if (m4a.sizeBytes != null && m4a.sizeBytes >= budget) return true;
  return (durationMillis / 1_000) * m4a.bytesPerSecond >= budget;
}

export function voiceM4aMode(capabilities: object | undefined) {
  const mode = capabilities && "voiceM4a" in capabilities ? capabilities.voiceM4a : undefined;
  return mode === "decode" || mode === "passthrough" ? mode : undefined;
}

const acceptsM4a = (driver: string | undefined) => driver === "codex" || driver === "antigravity";

export interface SelectableAudioModel {
  readonly driver: string;
  readonly supportsAudioInput?: boolean | undefined;
}

// ACP registry agents report audio support only after their session starts.
const needsWav = (model: SelectableAudioModel) =>
  (model.supportsAudioInput === true || model.driver === "acpRegistry") &&
  !acceptsM4a(model.driver);

/** Whether a `.m4a` recording can stay compressed instead of decoding to WAV. */
export function canKeepM4aRecording(
  path: string,
  driver: string | undefined,
  capabilities?: object,
  selectableModels: readonly SelectableAudioModel[] = [],
): boolean {
  return (
    path.endsWith(".m4a") &&
    (voiceM4aMode(capabilities) === "decode" ||
      (acceptsM4a(driver) && !selectableModels.some(needsWav)))
  );
}

// The attachment can upload before the user switches agents. Without host conversion,
// keep it playable by every selectable audio model.
export function m4aRecordingName(
  path: string,
  driver: string | undefined,
  durationMillis: number | undefined,
  createdAt: number,
  capabilities?: object,
  selectableModels: readonly SelectableAudioModel[] = [],
) {
  if (!canKeepM4aRecording(path, driver, capabilities, selectableModels)) return null;
  const ms = Math.round(durationMillis ?? 0);
  return Number.isSafeInteger(ms) && ms > 0 && ms < M4A_MAX_DURATION_MS
    ? `recording-${createdAt}-${ms}ms.m4a`
    : null;
}

/** M4A is variable-rate. Recorder WAVs have a 44-byte header and 32,000 bytes per second. */
export function voiceMessageDuration(file: {
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly sizeBytes: number;
}): number | null {
  if (file.name.endsWith(".m4a")) {
    if (file.sizeBytes <= 0 || (file.mimeType && file.mimeType !== "audio/mp4")) return null;
    const match = /^recording-\d{13}-([1-9]\d{0,8})ms\.m4a$/.exec(file.name);
    return match ? Number(match[1]) / 1_000 : null;
  }
  if (
    (file.mimeType && file.mimeType !== "audio/wav") ||
    !/^(?:Voice(?: [1-9]\d*)?|recording-\d{13})\.wav$/.test(file.name) ||
    file.sizeBytes <= 44 ||
    file.sizeBytes % 2 !== 0
  )
    return null;
  return (file.sizeBytes - 44) / 32_000;
}

/** 16 kHz mono PCM: Float32 bytes, or the 16-bit samples a phone records. */
export type SpeechPcm = Uint8Array | { readonly s16le: Uint8Array };

/** Widens 16-bit little-endian samples to the Float32 bytes speech models read. */
export function speechPcm16ToFloat32(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.byteLength % 2 !== 0) throw new Error("Invalid 16-bit PCM audio length.");
  // Samples that start on an odd byte are copied, because a typed array view must be aligned.
  const aligned = bytes.byteOffset % 2 === 0 ? bytes : Uint8Array.from(bytes);
  const samples = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 2);
  const pcm = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) pcm[i] = samples[i]! / 32768;
  return new Uint8Array(pcm.buffer);
}

export type SpeechUpload = SpeechPcm | { readonly m4a: Uint8Array };
const M4A_FLAG = 0x4000_0000;
const PCM16_FLAG = 0x8000_0000;

/**
 * The high bits of the JSON length mark PCM16 or M4A. Older hosts reject unknown encodings
 * as oversized metadata instead of interpreting compressed data as samples.
 */
export function encodeSpeechPcmRequest(
  pcm: SpeechUpload,
  options: SpeechTranscriptionOptions,
): Uint8Array<ArrayBuffer> {
  const metadata = textEncoder.encode(encodeOptions(options));
  if (metadata.byteLength > SPEECH_MAX_OPTIONS_BYTES)
    throw new Error("Speech options are too large.");
  const flag = "m4a" in pcm ? M4A_FLAG : "s16le" in pcm ? PCM16_FLAG : 0;
  const audio = "m4a" in pcm ? pcm.m4a : "s16le" in pcm ? pcm.s16le : pcm;
  const body = new Uint8Array(4 + metadata.byteLength + audio.byteLength);
  new DataView(body.buffer).setUint32(0, metadata.byteLength + flag, true);
  body.set(metadata, 4);
  body.set(audio, 4 + metadata.byteLength);
  return body;
}

/** Splits the framed request without widening PCM16, so WAV/PCM16 consumers avoid extra copies. */
export function decodeSpeechUpload(body: Uint8Array) {
  if (body.byteLength < 4) throw new Error("Missing speech options.");
  const header = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
  const pcm16 = header >= PCM16_FLAG;
  const m4a = !pcm16 && header >= 0x4000_0000;
  const length = header - (pcm16 ? PCM16_FLAG : m4a ? 0x4000_0000 : 0);
  if (length > SPEECH_MAX_OPTIONS_BYTES || 4 + length >= body.byteLength)
    throw new Error("Invalid speech options length.");
  const options = decodeOptions(textDecoder.decode(body.subarray(4, 4 + length)));
  const audio = body.subarray(4 + length);
  if (pcm16 && audio.byteLength % 2 !== 0) throw new Error("Invalid 16-bit PCM audio length.");
  const encoding: SpeechAudioEncoding | "m4a" = m4a ? "m4a" : pcm16 ? "pcm16" : "float32";
  return { audio, encoding, options };
}

/** Returns Float32 PCM for an uncompressed request. */
export function decodeSpeechPcmRequest(body: Uint8Array) {
  const { audio, encoding, options } = decodeSpeechUpload(body);
  if (encoding === "m4a") throw new Error("Expected PCM audio.");
  return { pcm: encoding === "pcm16" ? speechPcm16ToFloat32(audio) : audio, options };
}

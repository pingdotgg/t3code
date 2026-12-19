import {
  SpeechSynthesisError,
  type CloudSpeechSynthesisProvider,
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import {
  CloudSpeechApiKey,
  CloudSpeechError,
  CloudSpeechModel,
  CloudSpeechModelId,
  SettingsSecretValue,
  isSecretReference,
  parseVertexSpeechCredential,
  type SecretReference,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  type SpeechStreamText,
  type VertexSpeechLocation,
  EnvironmentSpeechTranscriptionResult,
  type SpeechAudioEncoding,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { splitReadAloudSpans } from "@t3tools/shared/read-aloud";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  encodeSpeechPcm16,
  encodeSpeechWav,
} from "@t3tools/shared/speech";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import { isEncodableFormat, MAX_SYNTHESIS_BYTES, streamingMp3Encoder } from "./synthesisAudio.ts";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";
import { alignedWords, mp3Duration, type CharacterAlignment } from "./synthesisTimings.ts";

const isSynthesisError = Schema.is(SpeechSynthesisError);

const readSynthesisBody = Effect.fn("CloudSpeech.readSynthesisBody")(function* (
  response: HttpClientResponse.HttpClientResponse,
  provider: SpeechSynthesisProvider,
  limit: number,
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const unavailable = (cause?: unknown) =>
    isSynthesisError(cause)
      ? cause
      : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > limit) return Effect.fail(unavailable());
      chunks.push(chunk);
      return Effect.void;
    }),
    Effect.mapError(unavailable),
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});

const decodeXaiSynthesisCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ voices: Schema.Array(Schema.Struct({ voice_id: Schema.String })) }),
  ),
);

const decodeOpenRouterSynthesisCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optionalKey(Schema.String),
          supported_voices: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
        }),
      ),
    }),
  ),
);

const decodeElevenLabsModels = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        model_id: Schema.String,
        name: Schema.optionalKey(Schema.String),
        can_do_text_to_speech: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
);

// `alignment` follows the request text; `normalized_alignment` follows ElevenLabs' rewrite of it.
const decodeElevenLabsTimedChunk = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      audio_base64: Schema.NullOr(Schema.String),
      alignment: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            characters: Schema.Array(Schema.String),
            character_start_times_seconds: Schema.Array(Schema.Finite),
            character_end_times_seconds: Schema.Array(Schema.Finite),
          }),
        ),
      ),
    }),
  ),
);

const decodeElevenLabsVoices = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      voices: Schema.Array(Schema.Struct({ voice_id: Schema.String, name: Schema.String })),
    }),
  ),
);

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
  elevenlabs: { url: "https://api.elevenlabs.io/v1/speech-to-text", model: "scribe_v3" },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent",
    model: "gemini-transcribe-1",
  },
};
const VERTEX_TOKEN_TTL_MS = 50 * 60_000;
const GEMINI_LIVE_MODEL = "gemini-transcribe-live-1";
const GEMINI_LIVE_API_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const vertexTranscribeUrl = (project: string, location: VertexSpeechLocation) =>
  `https://aiplatform.${location}.rep.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${endpoints.gemini.model}:generateContent`;
const vertexLiveTranscribeUrl = (location: VertexSpeechLocation) =>
  `wss://aiplatform.${location}.rep.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`;
const vertexLiveModelResource = (project: string, location: VertexSpeechLocation) =>
  `projects/${project}/locations/${location}/publishers/google/models/${GEMINI_LIVE_MODEL}`;

export type CloudSpeechStream = {
  readonly feed: (
    pcm: Uint8Array,
  ) => Effect.Effect<
    { readonly revision: number; readonly text: SpeechStreamText | null },
    CloudSpeechError | SpeechInvalidAudioError
  >;
  readonly finish: Effect.Effect<string, CloudSpeechError>;
};

export type CloudSpeechStreamWire = {
  readonly audioEncoding: SpeechAudioEncoding;
  readonly partialText: boolean;
};

type LiveSocketFactory = (url: string, headers: Readonly<Record<string, string>>) => WebSocket;

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const sendLiveJson = (socket: WebSocket, payload: unknown) => {
  socket.send(encodeJsonString(payload));
};

export const CloudSpeechLiveSocket = Context.Reference<LiveSocketFactory>(
  "t3/speech/CloudSpeechLiveSocket",
  {
    defaultValue: () => (url, headers) => new WebSocket(url, { headers } as unknown as string[]),
  },
);
const GeminiTranscriptionResult = Schema.Struct({
  candidates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        content: Schema.optionalKey(
          Schema.Struct({
            parts: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  text: Schema.optionalKey(Schema.String),
                  audioTranscription: Schema.optionalKey(
                    Schema.Struct({
                      text: Schema.optionalKey(Schema.String),
                    }),
                  ),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  ),
});
const extractGeminiTranscript = (result: typeof GeminiTranscriptionResult.Type) =>
  (result.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.audioTranscription?.text ?? part.text ?? "")
    .filter(Boolean)
    .join(" ");
const ELEVENLABS_API = "https://api.elevenlabs.io";
// Library voices list every verified language, up to about 28 KB each, so 100 can pass 1 MiB.
const MAX_ELEVENLABS_CATALOG_BYTES = 4 * 1024 * 1024;
const ELEVENLABS_DEFAULT_MODEL = "eleven_multilingual_v2";
// George, a premade voice every account has, as in ElevenLabs' own examples.
const ELEVENLABS_DEFAULT_VOICE = "JBFqnCBsd6RMkjVDRZzb";
// ElevenLabs and Gemini API keys use provider-specific headers rather than Bearer auth.
const authorize = (provider: CloudSpeechProvider, key: string) =>
  provider === "elevenlabs"
    ? HttpClientRequest.setHeader("xi-api-key", key)
    : provider === "gemini"
      ? HttpClientRequest.setHeader("x-goog-api-key", key)
      : HttpClientRequest.bearerToken(Redacted.make(key));
const OPENROUTER_CATALOG_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});

const OPENROUTER_DEFAULT_SYNTHESIS_MODEL = "qwen/qwen-audio-3.0-tts-flash";

function synthesisErrorReason(status: number): SpeechSynthesisError["reason"] {
  return status === 401 || status === 403
    ? "rejected-key"
    : status === 429
      ? "rate-limit"
      : "unavailable";
}

type SynthesisBackend = {
  catalog: Omit<SpeechSynthesisCatalog, "models" | "error">;
  models: Effect.Effect<
    { models: SpeechSynthesisCatalog["models"] },
    SpeechSynthesisError | ServerSettingsError
  >;
  request: (
    input: SpeechSynthesisRequest,
  ) => Effect.Effect<
    HttpClientRequest.HttpClientRequest,
    SpeechSynthesisError | ServerSettingsError
  >;
  /** Raw PCM responses are encoded to MP3 here; MP3 responses stream through unchanged. */
  pcmFormat?: (
    response: HttpClientResponse.HttpClientResponse,
    input: SpeechSynthesisRequest,
  ) => { readonly rate: number; readonly channels: number } | undefined;
  errorReason: (status: number) => SpeechSynthesisError["reason"];
  /** Responses that interleave audio with timings for each character of the request text. */
  alignedAudio?: (
    response: HttpClientResponse.HttpClientResponse,
  ) => Stream.Stream<
    { readonly audio: Uint8Array; readonly alignment: CharacterAlignment | null },
    unknown
  >;
};

/**
 * MP3 audio, the words of the request text that the audio so far speaks, or the mono PCM that
 * MP3 was encoded from, starting `startSeconds` into the stream, for timing words it lacks.
 */
export type SpeechSynthesisPart =
  | Uint8Array
  | { readonly words: ReadonlyArray<SpeechSynthesisWord> }
  | {
      readonly pcm: Int16Array;
      readonly rate: number;
      readonly startSeconds: number;
      /** The request text this audio speaks, which word timing aligns it to. */
      readonly span: { readonly start: number; readonly end: number };
    };

// gpt-4o-mini-tts accepts 2,000 tokens, which Chinese or Japanese reaches near 2,000 characters,
// and OpenRouter's Seed Audio accepts 3,000 characters. Pieces stream back to back, so small is cheap.
const CLOUD_SYNTHESIS_TEXT_LIMIT = 1000;
const XAI_SPEECH_RATE = 24_000;
const SYNTHESIS_STALL_TIMEOUT = "30 seconds";

function elevenLabsAudioBody(
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model_id", endpoints.elevenlabs.model);
  if (language !== "auto") form.set("language_code", language);
  // Scribe accepts key terms of up to 50 characters and five words.
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
    (term) => term.length <= 50 && term.split(/\s+/).length <= 5,
  )) {
    form.append("keyterms", term);
  }
  form.set("tag_audio_events", "false");
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function audioBody(
  provider: "openai" | "xai",
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
    provider === "openai" ? (term) => !/[<>\r\n]/.test(term) : undefined,
  )) {
    form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
  }
  if (provider === "xai") {
    if (language !== "auto") form.set("format", "true");
    form.set(
      "filler_words",
      String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
    );
    if (!options.speechSilenceFiltering) form.set("vad_threshold", "0");
  }
  // xAI ignores options that follow the file part.
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function openRouterBody(model: string, audio: ArrayBuffer, language: string) {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
}

function geminiBody(audio: ArrayBuffer, language: string, options: SpeechTranscriptionOptions) {
  const vocabulary = speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  );
  // SMART mode strips fillers and formats punctuation unless a correction cue needs verbatim speech.
  const mode =
    options.speechRemoveFillerWords && !options.speechCorrectionWord ? "SMART" : "VERBATIM";
  const audioTranscriptionConfig: {
    mode: "SMART" | "VERBATIM";
    languageCodes?: ReadonlyArray<string>;
    customVocabulary?: ReadonlyArray<string>;
  } = { mode };
  if (language !== "auto") audioTranscriptionConfig.languageCodes = [language];
  if (vocabulary.length > 0) audioTranscriptionConfig.customVocabulary = vocabulary;
  return HttpClientRequest.bodyJsonUnsafe({
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: "audio/wav",
              data: Buffer.from(audio).toString("base64"),
            },
          },
        ],
      },
    ],
    generationConfig: {
      audioTranscriptionConfig,
    },
  });
}

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly synthesisModels: (
      provider: CloudSpeechSynthesisProvider,
    ) => Effect.Effect<SpeechSynthesisCatalog, SpeechSynthesisError | ServerSettingsError>;
    /** MP3 that streams through as the provider produces it, with word timings where it has them. */
    readonly stream: (
      provider: CloudSpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError | ServerSettingsError>;
    readonly configured: (
      warm?: CloudSpeechProvider,
    ) => Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
      encoding?: SpeechAudioEncoding,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
    readonly startStream: (
      provider: CloudSpeechProvider,
      options: SpeechTranscriptionOptions,
      wire?: CloudSpeechStreamWire,
    ) => Effect.Effect<CloudSpeechStream, CloudSpeechError | ServerSettingsError, Scope.Scope>;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const scope = yield* Effect.scope;
    let vertexTokenCache: { readonly token: string; readonly expiresAt: number } | null = null;
    let vertexTokenInFlight: Deferred.Deferred<string, CloudSpeechError> | null = null;
    // A token Vertex rejected must not linger in the cache until its TTL expires.
    const evictVertexToken = (token: string) => {
      if (vertexTokenCache?.token === token) vertexTokenCache = null;
    };
    const fetchVertexAccessToken = Effect.fn("CloudSpeech.fetchVertexAccessToken")(function* (
      forceRefresh = false,
    ) {
      if (Option.isNone(spawner)) {
        return yield* new CloudSpeechError({
          provider: "gemini",
          reason: "unreadable-key",
          cause: new Error("ChildProcessSpawner is unavailable for Vertex AI ADC."),
        });
      }
      const now = yield* Clock.currentTimeMillis;
      if (!forceRefresh && vertexTokenCache && vertexTokenCache.expiresAt > now) {
        return { token: vertexTokenCache.token, fromCache: true } as const;
      }
      if (!forceRefresh && vertexTokenInFlight) {
        const token = yield* Deferred.await(vertexTokenInFlight);
        return { token, fromCache: false } as const;
      }
      const inFlight = yield* Deferred.make<string, CloudSpeechError>();
      vertexTokenInFlight = inFlight;
      const fetched = yield* Effect.scoped(
        Effect.gen(function* () {
          const spawnEnv = {
            env: {
              CLOUDSDK_CORE_DISABLE_PROMPTS: "1",
              CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK: "1",
            },
            extendEnv: true,
          } as const;
          // Resolve Windows .cmd launchers such as gcloud.cmd before spawning.
          const resolved = yield* resolveSpawnCommand(
            "gcloud",
            ["auth", "application-default", "print-access-token"],
            spawnEnv,
          );
          const handle = yield* spawner.value.spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              shell: resolved.shell,
              ...spawnEnv,
              stdin: "ignore",
              stderr: "pipe",
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
              handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
        }),
      ).pipe(
        Effect.timeout("30 seconds"),
        Effect.mapError(
          (cause) => new CloudSpeechError({ provider: "gemini", reason: "unreadable-key", cause }),
        ),
        Effect.flatMap((result) => {
          if (result.exitCode !== 0 || !result.stdout || /\s/.test(result.stdout)) {
            return Effect.fail(
              new CloudSpeechError({
                provider: "gemini",
                reason: "unreadable-key",
                cause: new Error(
                  result.stderr.slice(0, 500) ||
                    `gcloud auth application-default print-access-token exited ${result.exitCode}`,
                ),
              }),
            );
          }
          return Effect.succeed(result.stdout);
        }),
        Effect.onInterrupt(() =>
          Effect.suspend(() => {
            if (vertexTokenInFlight === inFlight) vertexTokenInFlight = null;
            return Deferred.fail(
              inFlight,
              new CloudSpeechError({
                provider: "gemini",
                reason: "unreadable-key",
                cause: new Error("Vertex AI token fetch was interrupted."),
              }),
            );
          }),
        ),
        Effect.exit,
      );
      if (vertexTokenInFlight === inFlight) vertexTokenInFlight = null;
      if (Exit.isFailure(fetched)) {
        yield* Deferred.done(inFlight, fetched);
        return yield* Effect.failCause(fetched.cause);
      }
      const refreshedAt = yield* Clock.currentTimeMillis;
      vertexTokenCache = { token: fetched.value, expiresAt: refreshedAt + VERTEX_TOKEN_TTL_MS };
      yield* Deferred.succeed(inFlight, fetched.value);
      return { token: fetched.value, fromCache: false } as const;
    });
    const credentials = settings.getSettings.pipe(
      Effect.map((value) => value.cloudSpeechCredentials),
    );
    const resolveKey = Effect.fn("CloudSpeech.resolveKey")(function* <E>(
      source: SettingsSecretValue | undefined,
      failure: (reason: "missing-key" | "unreadable-key", cause?: unknown) => E,
    ) {
      if (!source) return yield* Effect.fail(failure("missing-key"));
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      const key = yield* requireSettingsSecret(resolver, source).pipe(
        Effect.mapError((cause) => failure("unreadable-key", cause)),
      );
      if (!isApiKey(key)) return yield* Effect.fail(failure("unreadable-key"));
      return key;
    });
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
    const fetchCatalog = Effect.fn("CloudSpeech.catalog")(function* () {
      const unavailable = () =>
        new CloudSpeechError({ provider: "openrouter", reason: "unavailable" });
      const response = yield* execute(HttpClientRequest.get(OPENROUTER_CATALOG_URL)).pipe(
        Effect.mapError(unavailable),
      );
      if (response.status < 200 || response.status >= 300) return yield* unavailable();
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(unavailable),
      );
      return data.flatMap(({ id, name }) =>
        isModelId(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    // The catalog is public, so the cache holds no credential or consent state.
    const models = yield* Effect.cachedWithTTL(
      fetchCatalog().pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new CloudSpeechError({ provider: "openrouter", reason: "unavailable" })),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const configured = Effect.fn("CloudSpeech.configured")(function* (warm?: CloudSpeechProvider) {
      const { openai, xai, openrouter, elevenlabs, gemini } = yield* credentials;
      const keys: CloudSpeechKeys = {
        openai: Boolean(openai),
        xai: Boolean(xai),
        openrouter: Boolean(openrouter),
        elevenlabs: Boolean(elevenlabs),
        gemini: Boolean(gemini),
      };
      // Warm the public ZDR catalog while the user records so stopping does not wait on a cold fetch.
      if (warm === "openrouter" && keys.openrouter) {
        yield* models.pipe(Effect.ignore, Effect.forkIn(scope));
      }
      if (warm === "gemini" && typeof gemini === "string" && gemini.startsWith("vertex:")) {
        yield* fetchVertexAccessToken().pipe(Effect.ignore, Effect.forkIn(scope));
      }
      return keys;
    });
    const loadSynthesisModels = Effect.fn("CloudSpeech.synthesisModels")(
      function* (provider: CloudSpeechSynthesisProvider) {
        if (provider === "xai" || provider === "elevenlabs") {
          const source = (yield* credentials)[provider];
          const key = yield* resolveKey(
            source,
            (reason, cause) => new SpeechSynthesisError({ provider, reason, cause }),
          );
          const current = (yield* credentials)[provider];
          if (!source || !current || !sameCredential(source, current))
            return yield* new SpeechSynthesisError({ provider, reason: "key-changed" });
          const unavailable = (cause?: unknown) =>
            isSynthesisError(cause)
              ? cause
              : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
          const get = Effect.fn("CloudSpeech.catalogRequest")(function* (url: string) {
            const response = yield* execute(
              HttpClientRequest.get(url).pipe(authorize(provider, key)),
            ).pipe(Effect.mapError(unavailable));
            if (response.status !== 200)
              return yield* new SpeechSynthesisError({
                provider,
                reason: synthesisErrorReason(response.status),
              });
            return new TextDecoder().decode(
              yield* readSynthesisBody(response, provider, MAX_ELEVENLABS_CATALOG_BYTES),
            );
          });
          if (provider === "elevenlabs") {
            const [models, { voices }] = yield* Effect.all([
              get(`${ELEVENLABS_API}/v1/models`).pipe(
                Effect.flatMap(decodeElevenLabsModels),
                Effect.mapError(unavailable),
              ),
              get(`${ELEVENLABS_API}/v2/voices?page_size=100`).pipe(
                Effect.flatMap(decodeElevenLabsVoices),
                Effect.mapError(unavailable),
              ),
            ]);
            const voiceIds = voices.map((voice) => voice.voice_id);
            const voiceNames = Object.fromEntries(
              voices.map((voice) => [voice.voice_id, voice.name]),
            );
            return {
              models: models
                .filter((model) => model.can_do_text_to_speech !== false)
                .map((model) => ({
                  id: model.model_id,
                  name: model.name || model.model_id,
                  voices: voiceIds,
                  voiceNames,
                })),
            };
          }
          const response = yield* execute(
            HttpClientRequest.get("https://api.x.ai/v1/tts/voices").pipe(
              HttpClientRequest.bearerToken(Redacted.make(key)),
            ),
          ).pipe(Effect.mapError(unavailable));
          if (response.status !== 200) return yield* unavailable();
          const catalog = yield* decodeXaiSynthesisCatalog(
            new TextDecoder().decode(yield* readSynthesisBody(response, provider, 1024 * 1024)),
          ).pipe(Effect.mapError(unavailable));
          return {
            models: [
              {
                id: "grok-tts",
                name: "Grok TTS",
                voices: catalog.voices.map((voice) => voice.voice_id),
              },
            ],
          };
        }
        const unavailable = (cause?: unknown) =>
          isSynthesisError(cause)
            ? cause
            : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
        const response = yield* execute(
          HttpClientRequest.get("https://openrouter.ai/api/v1/models?output_modalities=speech"),
        ).pipe(Effect.mapError(unavailable));
        if (response.status !== 200) return yield* unavailable();
        const catalog = yield* decodeOpenRouterSynthesisCatalog(
          new TextDecoder().decode(yield* readSynthesisBody(response, provider, 1024 * 1024)),
        ).pipe(Effect.mapError(unavailable));
        return {
          models: catalog.data.map((model) => ({
            id: model.id,
            name: model.name || model.id,
            voices: model.supported_voices ?? [],
          })),
        };
      },
      (effect, provider) =>
        effect.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(1024 * 1024)),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail(new SpeechSynthesisError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    const openRouterSpeechModels = yield* Effect.cachedWithTTL(
      loadSynthesisModels("openrouter"),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const synthesisBackends = {
      xai: {
        catalog: {
          defaultModel: "grok-tts",
          apiKeyProvider: "xai",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          speedAppliedByProvider: true,
        },
        models: loadSynthesisModels("xai"),
        request: (input) =>
          Effect.succeed(
            HttpClientRequest.post("https://api.x.ai/v1/tts").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                text: input.text,
                voice_id: input.voice || "eve",
                language: input.language,
                speed: input.speed,
                // PCM, so the words can be timed from it; encoded to MP3 here.
                output_format: { codec: "pcm", sample_rate: XAI_SPEECH_RATE },
              }),
            ),
          ),
        pcmFormat: () => ({ rate: XAI_SPEECH_RATE, channels: 1 }),
        errorReason: synthesisErrorReason,
      },
      openrouter: {
        catalog: {
          defaultModel: "",
          apiKeyProvider: "openrouter",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          speedAppliedByProvider: false,
        },
        models: openRouterSpeechModels,
        request: Effect.fn("CloudSpeech.openRouterSpeechRequest")(function* (
          input: SpeechSynthesisRequest,
        ) {
          if (!input.model)
            return yield* new SpeechSynthesisError({
              provider: "openrouter",
              reason: "model-unavailable",
            });
          const voice =
            input.voice ||
            (yield* openRouterSpeechModels).models.find((model) => model.id === input.model)
              ?.voices[0];
          return HttpClientRequest.post("https://openrouter.ai/api/v1/audio/speech").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              input: input.text,
              model: input.model,
              ...(voice ? { voice } : {}),
              // Raw audio for every model, so the environment can time each word; the
              // response's content type names its rate.
              response_format: "pcm",
            }),
          );
        }),
        pcmFormat: (response) => {
          const contentType = response.headers["content-type"] ?? "";
          // A model that answers with encoded audio anyway plays as it is, without word timings.
          if (!/^audio\/(?:pcm|l16)\b/i.test(contentType)) return undefined;
          const rate = Number(/(?:^|;)\s*rate\s*=([^;]*)/i.exec(contentType)?.[1] ?? "24000");
          const channels = Number(/(?:^|;)\s*channels\s*=([^;]*)/i.exec(contentType)?.[1] ?? "1");
          return { rate, channels };
        },
        errorReason: synthesisErrorReason,
      },
      elevenlabs: {
        catalog: {
          defaultModel: ELEVENLABS_DEFAULT_MODEL,
          apiKeyProvider: "elevenlabs",
          supportsModelSelection: true,
          supportsVoiceSelection: true,
          // Eleven v4 has no speed setting, so players speed up every model alike.
          speedAppliedByProvider: false,
          wordTimings: "provider",
        },
        models: loadSynthesisModels("elevenlabs"),
        request: (input) =>
          Effect.succeed(
            HttpClientRequest.post(
              `${ELEVENLABS_API}/v1/text-to-speech/${encodeURIComponent(
                input.voice || ELEVENLABS_DEFAULT_VOICE,
              )}/stream/with-timestamps?output_format=mp3_44100_64`,
            ).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                text: input.text,
                model_id: input.model || ELEVENLABS_DEFAULT_MODEL,
              }),
            ),
          ),
        errorReason: synthesisErrorReason,
        // One JSON object per line; the alignment of a chunk arrives with or before its audio.
        alignedAudio: (response) =>
          response.stream.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter((line) => line.trim() !== ""),
            Stream.mapEffect((line) => decodeElevenLabsTimedChunk(line)),
            Stream.map((chunk) => ({
              audio: chunk.audio_base64
                ? Buffer.from(chunk.audio_base64, "base64")
                : new Uint8Array(0),
              alignment: chunk.alignment ?? null,
            })),
          ),
      },
    } satisfies Record<CloudSpeechSynthesisProvider, SynthesisBackend>;
    const synthesisModels = Effect.fn("CloudSpeech.synthesisCatalog")(function* (
      provider: CloudSpeechSynthesisProvider,
    ) {
      const backend = synthesisBackends[provider];
      return yield* backend.models.pipe(
        Effect.map(({ models }) => ({
          ...backend.catalog,
          defaultModel:
            provider === "openrouter" &&
            models.some((model) => model.id === OPENROUTER_DEFAULT_SYNTHESIS_MODEL)
              ? OPENROUTER_DEFAULT_SYNTHESIS_MODEL
              : backend.catalog.defaultModel || models[0]?.id || "",
          models,
        })),
        Effect.catchTags({
          SpeechSynthesisError: (error) =>
            Effect.succeed({ ...backend.catalog, models: [], error: error.message }),
        }),
      );
    });
    const synthesizePiece = Effect.fn("CloudSpeech.synthesizePiece")(
      function* (provider: CloudSpeechSynthesisProvider, input: SpeechSynthesisRequest) {
        const unavailable = (cause?: unknown) =>
          isSynthesisError(cause)
            ? cause
            : new SpeechSynthesisError({ provider, reason: "unavailable", cause });
        const source = (yield* credentials)[provider];
        const backend: SynthesisBackend = synthesisBackends[provider];
        const synthesisRequest = yield* backend.request(input);
        // Resolved per piece and after building, which may fetch a catalog, so the key sent is
        // never older than the vault's state at send time.
        const key = yield* resolveKey(
          source,
          (reason, cause) => new SpeechSynthesisError({ provider, reason, cause }),
        );
        const current = (yield* credentials)[provider];
        if (!current || !source || !sameCredential(source, current))
          return yield* new SpeechSynthesisError({ provider, reason: "key-changed" });
        const response = yield* execute(synthesisRequest.pipe(authorize(provider, key))).pipe(
          Effect.mapError(unavailable),
        );
        if (response.status < 200 || response.status >= 300)
          return yield* new SpeechSynthesisError({
            provider,
            reason: backend.errorReason(response.status),
          });
        const format = backend.pcmFormat?.(response, input);
        let size = 0;
        const limited = <A extends Uint8Array>(chunks: Stream.Stream<A, unknown>) =>
          chunks.pipe(
            Stream.mapError(unavailable),
            Stream.mapEffect((chunk) =>
              (size += chunk.byteLength) > MAX_SYNTHESIS_BYTES
                ? Effect.fail(unavailable())
                : Effect.succeed(chunk),
            ),
            // The request timeout ends at the headers; a body that stalls must fail too.
            Stream.timeoutOrElse({
              duration: SYNTHESIS_STALL_TIMEOUT,
              orElse: () => Stream.fail(unavailable()),
            }),
          );
        if (format) {
          if (!isEncodableFormat(format.rate, format.channels)) return yield* unavailable();
          // Encoded as it arrives, so reading starts with the first chunk, not the whole reply.
          const encoder = yield* Effect.promise(() =>
            streamingMp3Encoder(format.rate, format.channels),
          );
          let seconds = 0;
          return limited(response.stream).pipe(
            Stream.flatMap((chunk) => {
              const { pcm, mp3 } = encoder.push(chunk);
              const parts: SpeechSynthesisPart[] = [];
              if (pcm.length) {
                parts.push({
                  pcm,
                  rate: format.rate,
                  startSeconds: seconds,
                  span: { start: 0, end: input.text.length },
                });
                seconds += pcm.length / format.rate;
              }
              if (mp3.length) parts.push(mp3);
              return Stream.fromIterable(parts);
            }),
            Stream.concat(
              Stream.suspend(() => {
                const tail = encoder.flush();
                return Stream.fromIterable<SpeechSynthesisPart>(tail.length ? [tail] : []);
              }),
            ),
          );
        }
        const words = alignedWords(input.text);
        const parts: Stream.Stream<SpeechSynthesisPart, unknown> = backend.alignedAudio
          ? backend.alignedAudio(response).pipe(
              Stream.flatMap(({ audio, alignment }) => {
                const spoken = alignment ? words.push(alignment) : [];
                return Stream.fromIterable<SpeechSynthesisPart>(
                  spoken.length ? [{ words: spoken }, audio] : [audio],
                );
              }),
              Stream.concat(
                Stream.suspend(() => {
                  const last = words.end();
                  return Stream.fromIterable<SpeechSynthesisPart>(
                    last.length ? [{ words: last }] : [],
                  );
                }),
              ),
            )
          : response.stream;
        return parts.pipe(
          Stream.mapError(unavailable),
          Stream.mapEffect((part) =>
            part instanceof Uint8Array && (size += part.byteLength) > MAX_SYNTHESIS_BYTES
              ? Effect.fail(unavailable())
              : Effect.succeed(part),
          ),
          // The request timeout ends at the headers; a body that stalls must fail too.
          Stream.timeoutOrElse({
            duration: SYNTHESIS_STALL_TIMEOUT,
            orElse: () => Stream.fail(unavailable()),
          }),
        );
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () =>
              Effect.fail(new SpeechSynthesisError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    // Pieces play back to back as one stream; each is requested once the last one ends. A piece's
    // words move to its place in the request text and to where its audio starts.
    const stream = (provider: CloudSpeechSynthesisProvider, request: SpeechSynthesisRequest) =>
      Stream.suspend(() => {
        let elapsed = 0;
        return Stream.fromIterable(
          splitReadAloudSpans(request.text, CLOUD_SYNTHESIS_TEXT_LIMIT),
        ).pipe(
          // Some providers return audio only once a whole piece is spoken, so the next piece is
          // requested while this one plays.
          Stream.mapEffect(
            (span) =>
              synthesizePiece(provider, { ...request, text: span.text }).pipe(
                Effect.map((parts) => ({ span, parts })),
              ),
            { concurrency: 2 },
          ),
          Stream.flatMap(({ span, parts }) =>
            Stream.suspend(() => {
              const offset = elapsed;
              const duration = mp3Duration();
              return parts.pipe(
                Stream.map((part): SpeechSynthesisPart => {
                  if (part instanceof Uint8Array) {
                    duration.push(part);
                    return part;
                  }
                  if ("pcm" in part)
                    return {
                      ...part,
                      startSeconds: part.startSeconds + offset,
                      span: {
                        start: part.span.start + span.start,
                        end: part.span.end + span.start,
                      },
                    };
                  return {
                    words: part.words.map((word) => ({
                      start: word.start + span.start,
                      end: word.end + span.start,
                      startSeconds: word.startSeconds + offset,
                      endSeconds: word.endSeconds + offset,
                    })),
                  };
                }),
                Stream.onEnd(
                  Effect.sync(() => {
                    elapsed = offset + duration.seconds;
                  }),
                ),
              );
            }),
          ),
          Stream.withSpan("CloudSpeech.stream"),
        );
      });
    const setKey = Effect.fn("CloudSpeech.setKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) {
      if (provider === "gemini") vertexTokenCache = null;
      yield* settings.updateSettings({
        cloudSpeechCredentials: {
          [provider]: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
        },
      });
    });
    const transcribe = Effect.fn("CloudSpeech.transcribe")(
      function* (
        provider: CloudSpeechProvider,
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        model?: string,
        encoding: SpeechAudioEncoding = "float32",
      ) {
        const source = (yield* credentials)[provider];
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // PCM16 goes straight into the WAV container without a Float32 widening round-trip.
        const wavInput = yield* Effect.try({
          try: (): Float32Array | { readonly s16le: Uint8Array } => {
            if (encoding === "pcm16") {
              if (pcm.byteLength === 0 || pcm.byteLength % Int16Array.BYTES_PER_ELEMENT !== 0)
                throw new Error("Invalid PCM16 audio.");
              return { s16le: pcm };
            }
            return decodeSpeechPcm(pcm);
          },
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
        if (provider === "openrouter" && !(yield* models).some((entry) => entry.id === model))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        const key = yield* resolveKey(
          source,
          (reason, cause) => new CloudSpeechError({ provider, reason, cause }),
        );
        const audio = encodeSpeechWav(wavInput).buffer;
        const vertex =
          provider === "gemini" && key.startsWith("vertex:")
            ? parseVertexSpeechCredential(key)
            : null;
        if (provider === "gemini" && key.startsWith("vertex:") && !vertex) {
          return yield* new CloudSpeechError({
            provider: "gemini",
            reason: "unreadable-key",
            cause: new Error("Invalid Vertex AI project or location."),
          });
        }
        const vertexAuth = vertex ? yield* fetchVertexAccessToken() : null;
        const buildRequest = (accessToken?: string) =>
          vertex
            ? HttpClientRequest.post(vertexTranscribeUrl(vertex.project, vertex.location)).pipe(
                HttpClientRequest.bearerToken(Redacted.make(accessToken ?? vertexAuth!.token)),
                geminiBody(audio, language, options),
              )
            : HttpClientRequest.post(endpoints[provider].url).pipe(
                authorize(provider, key),
                provider === "openrouter"
                  ? openRouterBody(model!, audio, language)
                  : provider === "elevenlabs"
                    ? elevenLabsAudioBody(audio, language, options)
                    : provider === "gemini"
                      ? geminiBody(audio, language, options)
                      : audioBody(provider, audio, language, options),
              );
        const unavailable = (cause: unknown) =>
          new CloudSpeechError({ provider, reason: "unavailable", cause });
        // A catalog fetch or vault lookup may have outlived the credential it started with.
        const current = (yield* credentials)[provider];
        if (!source || !current || !sameCredential(source, current))
          return yield* new CloudSpeechError({
            provider,
            reason: current ? "key-changed" : "missing-key",
          });
        let response = yield* execute(buildRequest()).pipe(Effect.mapError(unavailable));
        if (vertex && vertexAuth?.fromCache && response.status === 401) {
          evictVertexToken(vertexAuth.token);
          const refreshExit = yield* Effect.exit(fetchVertexAccessToken(true));
          if (Exit.isFailure(refreshExit)) {
            // The upload was already attempted; keep the original rejection rather
            // than reporting an unreadable key that claims no audio was sent.
            return { rejected: response, reason: "rejected-key" } as const;
          }
          const refreshed = refreshExit.value;
          const currentAfterRefresh = (yield* credentials)[provider];
          if (!currentAfterRefresh || !sameCredential(source, currentAfterRefresh))
            return yield* new CloudSpeechError({
              provider,
              reason: currentAfterRefresh ? "key-changed" : "missing-key",
            });
          response = yield* execute(buildRequest(refreshed.token)).pipe(
            Effect.mapError(unavailable),
          );
        }
        // The error body is read after the deadline below, so it cannot cost the reason.
        if (response.status < 200 || response.status >= 300)
          return {
            rejected: response,
            reason:
              response.status === 429
                ? "rate-limit"
                : [401, 402, 403].includes(response.status)
                  ? "rejected-key"
                  : response.status === 404 && provider === "openrouter"
                    ? "model-unavailable"
                    : "unavailable",
          } as const;
        const text =
          provider === "gemini"
            ? extractGeminiTranscript(
                yield* HttpClientResponse.schemaBodyJson(GeminiTranscriptionResult)(response).pipe(
                  Effect.mapError(unavailable),
                ),
              )
            : (yield* HttpClientResponse.schemaBodyJson(EnvironmentSpeechTranscriptionResult)(
                response,
              ).pipe(Effect.mapError(unavailable))).text;
        const corrected = applySpeechAliases(text, options.speechCustomWords);
        return (
          options.speechRemoveFillerWords
            ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
            : corrected
        ).trim();
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
          Effect.filterOrElse(
            (result) => typeof result === "string",
            ({ rejected, reason }) =>
              rejected.text.pipe(
                Effect.timeout("2 seconds"),
                Effect.orElseSucceed(() => ""),
                Effect.flatMap((body) =>
                  Effect.fail(
                    new CloudSpeechError({
                      provider,
                      reason,
                      cause: new Error(`HTTP ${rejected.status}: ${body.slice(0, 2000)}`),
                    }),
                  ),
                ),
              ),
          ),
        ),
    );
    const startStream = Effect.fn("CloudSpeech.startStream")(function* (
      provider: CloudSpeechProvider,
      options: SpeechTranscriptionOptions,
      wire: CloudSpeechStreamWire = { audioEncoding: "float32", partialText: true },
    ) {
      if (provider !== "gemini") {
        return yield* new CloudSpeechError({ provider, reason: "unavailable" });
      }
      const source = (yield* credentials).gemini;
      if (!source)
        return yield* new CloudSpeechError({ provider: "gemini", reason: "missing-key" });
      const key = yield* resolveKey(
        source,
        (reason, cause) => new CloudSpeechError({ provider: "gemini", reason, cause }),
      );
      const vertex = key.startsWith("vertex:") ? parseVertexSpeechCredential(key) : null;
      if (key.startsWith("vertex:") && !vertex) {
        return yield* new CloudSpeechError({
          provider: "gemini",
          reason: "unreadable-key",
          cause: new Error("Invalid Vertex AI project or location."),
        });
      }
      const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
      const vocabulary = speechRecognitionWords(
        options.speechHints,
        options.speechCustomWords.map(({ term }) => term),
      );
      const mode =
        options.speechRemoveFillerWords && !options.speechCorrectionWord ? "SMART" : "VERBATIM";
      const createSocket = yield* CloudSpeechLiveSocket;

      // Untraced: runs inside CloudSpeech.startStream's span.
      const openSession = Effect.fnUntraced(function* (forceRefreshToken: boolean) {
        const vertexAuth = vertex ? yield* fetchVertexAccessToken(forceRefreshToken) : null;
        // Re-verify the stored credential after any vault or gcloud lookup before opening the socket.
        const current = (yield* credentials).gemini;
        if (!current || !sameCredential(source, current)) {
          return yield* new CloudSpeechError({
            provider: "gemini",
            reason: current ? "key-changed" : "missing-key",
          });
        }
        const url = vertex ? vertexLiveTranscribeUrl(vertex.location) : GEMINI_LIVE_API_URL;
        const headers: Record<string, string> = vertex
          ? { Authorization: `Bearer ${vertexAuth!.token}` }
          : { "x-goog-api-key": key };
        const modelResource = vertex
          ? vertexLiveModelResource(vertex.project, vertex.location)
          : `models/${GEMINI_LIVE_MODEL}`;

        const ready = yield* Deferred.make<void, CloudSpeechError>();
        const finalized = yield* Deferred.make<void, CloudSpeechError>();
        let socketError: CloudSpeechError | null = null;
        let committed = "";
        let tentative = "";
        let revision = 0;
        let fedAudio = false;
        let finishing = false;
        let isReady = false;
        let finalizedReceived = false;

        const socket = createSocket(url, headers);
        const closeSocket = () => {
          try {
            if (
              socket.readyState === WebSocket.OPEN ||
              socket.readyState === WebSocket.CONNECTING
            ) {
              socket.close(1000);
            }
          } catch {
            // Socket may already be closed.
          }
        };
        yield* Effect.addFinalizer(() => Effect.sync(closeSocket));

        const failAll = (reason: CloudSpeechError["reason"], cause?: unknown) => {
          const error = new CloudSpeechError({ provider: "gemini", reason, cause });
          socketError ??= error;
          Deferred.doneUnsafe(ready, Exit.fail(error));
          Deferred.doneUnsafe(finalized, Exit.fail(error));
        };

        socket.addEventListener("open", () => {
          const audioTranscriptionConfig: {
            mode: "SMART" | "VERBATIM";
            languageCodes?: ReadonlyArray<string>;
            customVocabulary?: ReadonlyArray<string>;
          } = { mode };
          if (language !== "auto") audioTranscriptionConfig.languageCodes = [language];
          if (vocabulary.length > 0) audioTranscriptionConfig.customVocabulary = vocabulary;
          // Push-to-talk dictation owns turn boundaries via activityStart/activityEnd in both modes.
          sendLiveJson(socket, {
            setup: {
              model: modelResource,
              generationConfig: { responseModalities: ["TEXT"] },
              realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
              inputAudioTranscription: audioTranscriptionConfig,
            },
          });
        });

        const handleMessageText = (rawText: string) => {
          let parsed: {
            readonly setupComplete?: unknown;
            readonly voiceActivity?: { readonly type?: string };
            readonly serverContent?: {
              readonly interimInputTranscription?: { readonly text?: string };
              readonly inputTranscription?: { readonly text?: string };
              readonly turnComplete?: boolean;
              readonly generationComplete?: boolean;
            };
          };
          try {
            parsed = JSON.parse(rawText) as typeof parsed;
          } catch {
            return;
          }
          if (parsed.setupComplete !== undefined && !isReady) {
            isReady = true;
            sendLiveJson(socket, { realtimeInput: { activityStart: {} } });
            Deferred.doneUnsafe(ready, Exit.succeed(undefined));
            return;
          }
          const sc = parsed.serverContent;
          if (sc) {
            if (sc.interimInputTranscription?.text !== undefined) {
              tentative = sc.interimInputTranscription.text.trim();
            }
            if (sc.inputTranscription !== undefined) {
              const segment = (sc.inputTranscription.text ?? "").trim();
              if (mode === "SMART") {
                committed = segment;
              } else if (segment) {
                committed = committed ? `${committed} ${segment}` : segment;
              }
              tentative = "";
            }
          }
          if (
            finishing &&
            (sc?.turnComplete ||
              sc?.generationComplete ||
              parsed.voiceActivity?.type === "ACTIVITY_END")
          ) {
            finalizedReceived = true;
            Deferred.doneUnsafe(finalized, Exit.succeed(undefined));
          }
        };

        socket.addEventListener("message", (event) => {
          if (typeof event.data === "string") {
            handleMessageText(event.data);
          } else if (event.data instanceof Blob) {
            void event.data
              .text()
              .then(handleMessageText)
              .catch(() => undefined);
          } else if (event.data instanceof ArrayBuffer) {
            handleMessageText(new TextDecoder().decode(event.data));
          }
        });

        socket.addEventListener("error", () => {
          failAll("unavailable", new Error("Gemini Live WebSocket error."));
        });

        socket.addEventListener("close", (event) => {
          const reasonText = event.reason || `WebSocket closed (${event.code})`;
          if (!isReady) {
            const authRejected =
              event.code === 1008 || /unauth|permission|api key|401|403/i.test(reasonText);
            if (authRejected && vertexAuth?.fromCache) evictVertexToken(vertexAuth.token);
            failAll(authRejected ? "rejected-key" : "unavailable", new Error(reasonText));
            return;
          }
          if (finishing) {
            if (finalizedReceived) {
              Deferred.doneUnsafe(finalized, Exit.succeed(undefined));
            } else {
              failAll("unavailable", new Error(reasonText));
            }
          } else if (event.code !== 1000) {
            failAll("unavailable", new Error(reasonText));
          }
        });

        const readyExit = yield* Deferred.await(ready).pipe(
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () =>
              Effect.fail(
                new CloudSpeechError({
                  provider: "gemini",
                  reason: "unavailable",
                  cause: new Error("Timed out waiting for Gemini Live setupComplete."),
                }),
              ),
          }),
          Effect.exit,
        );
        if (Exit.isFailure(readyExit)) {
          closeSocket();
          return {
            failed: readyExit,
            fromCache: vertexAuth?.fromCache === true,
          } as const;
        }

        return {
          fromCache: false,
          closeSocket,
          stream: {
            // Untraced: called on every 100 ms audio frame.
            feed: Effect.fnUntraced(function* (pcm: Uint8Array) {
              if (socketError) return yield* socketError;
              const pcm16 = yield* Effect.try({
                try: (): Uint8Array => {
                  if (wire.audioEncoding === "pcm16") {
                    if (
                      pcm.byteLength === 0 ||
                      pcm.byteLength % Int16Array.BYTES_PER_ELEMENT !== 0
                    ) {
                      throw new Error("Invalid PCM16 audio.");
                    }
                    return pcm;
                  }
                  return encodeSpeechPcm16(decodeSpeechPcm(pcm));
                },
                catch: () =>
                  new SpeechInvalidAudioError({
                    byteLength: pcm.byteLength,
                    message: "Invalid PCM audio.",
                  }),
              });
              if (socket.readyState !== WebSocket.OPEN) {
                return yield* new CloudSpeechError({
                  provider: "gemini",
                  reason: "unavailable",
                  cause: new Error("Gemini Live WebSocket is not open."),
                });
              }
              fedAudio = true;
              sendLiveJson(socket, {
                realtimeInput: {
                  audio: {
                    mimeType: "audio/pcm;rate=16000",
                    data: Buffer.from(pcm16).toString("base64"),
                  },
                },
              });
              revision += 1;
              return {
                revision,
                text: wire.partialText ? { committed, tentative } : null,
              };
            }),
            finish: Effect.gen(function* () {
              if (!fedAudio) {
                closeSocket();
                return "";
              }
              if (socketError) return yield* socketError;
              if (socket.readyState !== WebSocket.OPEN) {
                return yield* new CloudSpeechError({
                  provider: "gemini",
                  reason: "unavailable",
                  cause: new Error("Gemini Live WebSocket closed before finishing."),
                });
              }
              finishing = true;
              sendLiveJson(socket, { realtimeInput: { activityEnd: {} } });
              yield* Effect.ensuring(
                Deferred.await(finalized).pipe(
                  Effect.timeoutOrElse({
                    duration: "15 seconds",
                    orElse: () =>
                      Effect.fail(
                        new CloudSpeechError({
                          provider: "gemini",
                          reason: "unavailable",
                          cause: new Error("Timed out waiting for Gemini Live final transcript."),
                        }),
                      ),
                  }),
                ),
                Effect.sync(closeSocket),
              );
              const corrected = applySpeechAliases(committed, options.speechCustomWords);
              return (
                options.speechRemoveFillerWords && mode === "VERBATIM"
                  ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
                  : corrected
              ).trim();
            }),
          } satisfies CloudSpeechStream,
        } as const;
      });

      let opened = yield* openSession(false);
      if ("failed" in opened && vertex && opened.fromCache) {
        opened = yield* openSession(true);
      }
      if ("failed" in opened) {
        return yield* Effect.failCause(opened.failed.cause);
      }
      return opened.stream;
    });
    return CloudSpeech.of({
      configured,
      models,
      setKey,
      transcribe,
      startStream,
      synthesisModels,
      stream,
    });
  }),
);

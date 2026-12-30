import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type EnvironmentSpeechModel,
} from "@t3tools/contracts/speech";
import { encodeSpeechPcmRequest, speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { errorI18nMessage } from "../errors/translatable.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  downloadSpeechSynthesisModel,
  finishOpenRouterSignIn,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  getSpeechSynthesisModels,
  installEnvironmentSpeechModel,
  isSpeechModelBusyError,
  linkEnvironmentSpeechModels,
  requireCloudSpeechKey,
  speechModelDownloadErrorDetail,
  startSpeechSynthesis,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
} from "./environment.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    connectionId: "connection-1",
  }),
};

const model = (
  state: EnvironmentSpeechModel["state"],
  active: boolean,
): EnvironmentSpeechModel => ({
  id: "voxtral-mini",
  name: "Voxtral Mini",
  description: "",
  size: 1,
  languages: ["en"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active,
  state,
});

describe("installEnvironmentSpeechModel", () => {
  it.effect.each([
    {
      name: "selects the model once its download finishes",
      downloaded: model("installed", false),
      selects: true,
    },
  ])("$name", ({ downloaded, selects }) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const client = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        const answer = path.endsWith("/select") ? model("installed", true) : downloaded;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ models: [answer] })),
        );
      });

      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      expect(paths).toEqual([
        "/api/voice/models/download",
        ...(selects ? ["/api/voice/models/select"] : []),
      ]);
      expect(models[0]?.active).toBe(selects || downloaded.active);
    }),
  );
});

const SPEECH_TARGET = new PrimaryConnectionTarget({
  environmentId: "environment-speech" as never,
  label: "Speech",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const SPEECH_PREPARED: PreparedConnection = {
  environmentId: SPEECH_TARGET.environmentId,
  label: SPEECH_TARGET.label,
  httpBaseUrl: SPEECH_TARGET.httpBaseUrl,
  socketUrl: SPEECH_TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: SPEECH_TARGET,
};

const start = (response: Response) =>
  startSpeechSynthesis(SPEECH_PREPARED, "local", {
    text: "Hello",
    model: "",
    voice: "",
    speed: 1,
    language: "en",
  }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(() => Promise.resolve(response))));

describe("startSpeechSynthesis", () => {
  it.effect("returns the environment's stream URL and token for the started synthesis", () =>
    Effect.gen(function* () {
      expect(yield* start(Response.json({ token: "stream-token" }))).toEqual({
        url: "https://environment.example.test/api/voice/synthesis/audio?token=stream-token",
        token: "stream-token",
      });
    }),
  );

  it.effect("fails with the environment's speech error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        start(
          Response.json(
            { _tag: "SpeechSynthesisError", provider: "local", reason: "missing-model" },
            { status: 422 },
          ),
        ),
      );
      expect(error._tag).toBe("SpeechSynthesisError");
      expect(error.message).toBe("Download a local speech model in Settings → Voice.");
    }),
  );
});

describe("isSpeechModelBusyError", () => {
  it.effect.each([
    { reason: "speech_busy", busy: true },
    { reason: "invalid_command", busy: false },
  ])("is $busy when a model download is refused with $reason", ({ reason, busy }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        downloadSpeechSynthesisModel(SPEECH_PREPARED, "kokoro").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentRequestInvalidError",
                    code: "invalid_request",
                    reason,
                    traceId: "trace-1",
                  },
                  { status: 400 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(isSpeechModelBusyError(error)).toBe(busy);
    }),
  );
});

describe("linkEnvironmentSpeechModels", () => {
  it.effect("says when no file at the path matches a supported model", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        linkEnvironmentSpeechModels(SPEECH_PREPARED, "/models/other.gguf").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentRequestInvalidError",
                    code: "invalid_request",
                    reason: "speech_model_unmatched",
                    traceId: "trace-1",
                  },
                  { status: 400 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(errorI18nMessage(error)).toEqual([
        "No file at that path matches a supported model variant that is not installed yet.",
      ]);
    }),
  );
});

describe("transcribeEnvironmentPcm", () => {
  const s16le = new Uint8Array(new Int16Array([16384, -32768]).buffer);
  it.effect.each([
    { name: "uploads 16-bit PCM as recorded to a server that reads it", voicePcm16: true },
    { name: "widens 16-bit PCM to Float32 for an older server", voicePcm16: false },
  ])("$name", ({ voicePcm16 }) =>
    Effect.gen(function* () {
      let body: ArrayBuffer | undefined;
      yield* transcribeEnvironmentPcm(
        {
          ...SPEECH_PREPARED,
          descriptor: {
            environmentId: SPEECH_PREPARED.environmentId,
            label: "Speech",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true, voicePcm16 },
          },
        },
        { s16le },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(
        Effect.provide(
          RpcHttp.layerRemoteHttpClient(async (input, init) => {
            body = await new Request(input, init).arrayBuffer();
            return Response.json({ text: "hello" });
          }),
        ),
      );
      expect(new Uint8Array(body!)).toEqual(
        encodeSpeechPcmRequest(
          voicePcm16 ? { s16le } : speechPcm16ToFloat32(s16le),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        ),
      );
    }),
  );
});

describe("finishOpenRouterSignIn", () => {
  it.effect("fails with the environment's sign-in error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        finishOpenRouterSignIn(SPEECH_PREPARED, "state", "code").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  { _tag: "OpenRouterSignInError", reason: "rejected" },
                  { status: 422 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("OpenRouterSignInError");
      expect(error.message).toBe("OpenRouter didn’t accept this sign-in. Sign in again.");
    }),
  );
});

describe("requireCloudSpeechKey", () => {
  it.effect("asks the server to warm the OpenRouter catalog only when starting OpenRouter", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const httpLayer = RpcHttp.layerRemoteHttpClient((input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        urls.push(`${url.pathname}${url.search}`);
        return Promise.resolve(
          Response.json({ openai: true, xai: false, openrouter: true, elevenlabs: false }),
        );
      });

      yield* getCloudSpeechKeys(SPEECH_PREPARED).pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(SPEECH_PREPARED, "openai").pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(SPEECH_PREPARED, "openrouter").pipe(Effect.provide(httpLayer));

      expect(urls).toEqual([
        "/api/voice/cloud/keys",
        "/api/voice/cloud/keys",
        "/api/voice/cloud/keys?warm=openrouter",
      ]);
    }),
  );
});

describe("speechModelDownloadErrorDetail", () => {
  it.effect("reads the server-supplied detail from an EnvironmentInternalError", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        downloadSpeechSynthesisModel(SPEECH_PREPARED, "kokoro-82m").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentInternalError",
                    code: "internal_error",
                    reason: "internal_error",
                    detail: "The model download server answered with HTTP 503.",
                    traceId: "trace-1",
                  },
                  { status: 500 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(speechModelDownloadErrorDetail(error)).toBe(
        "The model download server answered with HTTP 503.",
      );
      expect(error.message).toBe("The model download server answered with HTTP 503.");
    }),
  );
});

describe("voice catalog and cloud transcription errors", () => {
  it.effect(
    "preserves SpeechSynthesisError from getSpeechSynthesisModels without URL wrapper",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          getSpeechSynthesisModels(SPEECH_PREPARED, "xai").pipe(
            Effect.provide(
              RpcHttp.layerRemoteHttpClient(() =>
                Promise.resolve(
                  Response.json(
                    { _tag: "SpeechSynthesisError", provider: "xai", reason: "missing-key" },
                    { status: 422 },
                  ),
                ),
              ),
            ),
          ),
        );
        expect(error._tag).toBe("SpeechSynthesisError");
        expect(error.message).toBe("Add your Grok TTS API key in Settings → Voice.");
      }),
  );

  it.effect("preserves CloudSpeechError from getCloudSpeechModels without URL wrapper", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        getCloudSpeechModels(SPEECH_PREPARED).pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  { _tag: "CloudSpeechError", provider: "openrouter", reason: "rate-limit" },
                  { status: 422 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("CloudSpeechError");
      expect(error.message).toBe(
        "OpenRouter reached a usage limit. Check the account's quota or try again later.",
      );
    }),
  );

  it.effect(
    "maps unwrapped CloudSpeechError from transcribeCloudPcm into VoiceTranscriptionError",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          transcribeCloudPcm(
            SPEECH_PREPARED,
            "openrouter",
            { s16le: new Uint8Array(new Int16Array([16384, -32768]).buffer) },
            DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            () => true,
          ).pipe(
            Effect.provide(
              RpcHttp.layerRemoteHttpClient(() =>
                Promise.resolve(
                  Response.json(
                    { _tag: "CloudSpeechError", provider: "openrouter", reason: "rejected-key" },
                    { status: 422 },
                  ),
                ),
              ),
            ),
          ),
        );
        expect(error._tag).toBe("VoiceTranscriptionError");
        expect(error.message).toBe(
          "OpenRouter rejected this API key. Check its permissions and billing in Settings → Voice.",
        );
      }),
  );
});

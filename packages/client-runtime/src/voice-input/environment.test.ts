import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentId,
  type EnvironmentSpeechModel,
} from "@t3tools/contracts";
import { encodeSpeechPcmRequest, speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { errorI18nMessage } from "../errors/translatable.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  downloadEnvironmentSpeechModel,
  getCloudSpeechKeys,
  getEnvironmentSpeechStreamUrl,
  installEnvironmentSpeechModel,
  linkEnvironmentSpeechModels,
  requireCloudSpeechKey,
  speechModelDownloadErrorDetail,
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
      name: "keeps the current model after a cancelled download",
      downloaded: model("downloadable", false),
      selects: false,
    },
    {
      name: "selects the model once its download finishes",
      downloaded: model("installed", false),
      selects: true,
    },
    {
      name: "leaves a model already in use alone",
      downloaded: model("installed", true),
      selects: false,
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

  it.effect("keeps the current model when cancellation leaves the weights installed", () =>
    Effect.gen(function* () {
      const downloaded = model("installed", false);
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              new URL(request.url).pathname.endsWith("/select")
                ? { models: [model("installed", true)] }
                : { models: [downloaded], cancelled: true },
            ),
          ),
        ),
      );
      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(models).toEqual([downloaded]);
    }),
  );

  it.effect("preserves /e/:endpointKey prefixes in the speech stream websocket URL", () =>
    Effect.gen(function* () {
      const requestedUrls: Array<string> = [];
      const client = HttpClient.make((request) => {
        requestedUrls.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              ticket: "voice-ticket",
              expiresAt: "2026-06-01T00:05:00.000Z",
            }),
          ),
        );
      });
      const relayPrepared: PreparedConnection = {
        ...PREPARED,
        httpBaseUrl: "https://relay.example.com/e/env-1234567890abcdef",
        socketUrl: "wss://relay.example.com/e/env-1234567890abcdef/ws",
      };
      const streamUrl = yield* getEnvironmentSpeechStreamUrl(relayPrepared).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(requestedUrls).toEqual([
        "https://relay.example.com/e/env-1234567890abcdef/api/auth/websocket-ticket/media",
      ]);
      expect(streamUrl).toBe(
        "wss://relay.example.com/e/env-1234567890abcdef/ws/voice?wsTicket=voice-ticket",
      );
    }),
  );
});

describe("linkEnvironmentSpeechModels", () => {
  it.effect("says when no file at the path matches a supported model", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        linkEnvironmentSpeechModels(PREPARED, "/models/other.gguf").pipe(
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
          ...PREPARED,
          descriptor: {
            environmentId: PREPARED.environmentId,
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

describe("requireCloudSpeechKey", () => {
  it.effect("asks the server to warm the OpenRouter catalog only when starting OpenRouter", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const httpLayer = RpcHttp.layerRemoteHttpClient((input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        urls.push(`${url.pathname}${url.search}`);
        return Promise.resolve(Response.json({ openai: true, xai: false, openrouter: true }));
      });

      yield* getCloudSpeechKeys(PREPARED).pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(PREPARED, "openai").pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(PREPARED, "openrouter").pipe(Effect.provide(httpLayer));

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
        downloadEnvironmentSpeechModel(PREPARED, "voxtral-mini").pipe(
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

import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import {
  VoiceBridgeError,
  VoiceLiveSessionId,
  type VoiceLiveStartSessionInput,
  type VoiceLiveStartSessionResult,
} from "@t3tools/contracts/voiceBridge";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceBridge from "./VoiceBridge.ts";
import type { VoiceFrontendAdapter } from "./VoiceFrontend.ts";

const OPENAI_LIVE_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
const DEFAULT_LIVE_MODEL = "gpt-live-1.2";
const DEFAULT_BACKEND_MODEL = "gpt-5.4-mini";
const DEFAULT_VOICE = "marin";
const UPSTREAM_REQUEST_TIMEOUT = "30 seconds";

const isApiKey = Schema.is(CloudSpeechApiKey);
const isVoiceBridgeError = Schema.is(VoiceBridgeError);

const UpstreamLiveSessionCreated = Schema.Struct({
  session: Schema.Struct({ id: VoiceLiveSessionId }),
  transport: Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    sdp: Schema.String,
  }),
});

export class GptLiveBroker extends Context.Service<
  GptLiveBroker,
  VoiceFrontendAdapter<VoiceLiveStartSessionInput, VoiceLiveStartSessionResult>
>()("t3/voice/GptLiveBroker") {}

const make = Effect.gen(function* () {
  const bridge = yield* VoiceBridge.VoiceBridge;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  // Apply one request timeout at the shared HTTP client boundary so stalled OpenAI calls never hang.
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.transform((effect) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeoutOrElse({
          duration: UPSTREAM_REQUEST_TIMEOUT,
          orElse: () => Effect.fail(new VoiceBridgeError({ reason: "upstream-unavailable" })),
        }),
      ),
    ),
  );

  const resolveOpenAiKey = Effect.fn("GptLiveBroker.resolveOpenAiKey")(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError((cause) => new VoiceBridgeError({ reason: "internal", cause })),
    );
    if (!settings.voiceLiveEnabled) {
      return yield* new VoiceBridgeError({ reason: "disabled" });
    }
    const source = settings.cloudSpeechCredentials.openai;
    if (!source) {
      return yield* new VoiceBridgeError({ reason: "missing-key" });
    }
    if (isSecretReference(source)) {
      yield* secretResolver.invalidate([source]);
    }
    const key = yield* requireSettingsSecret(secretResolver, source).pipe(
      Effect.mapError((cause) => new VoiceBridgeError({ reason: "unreadable-key", cause })),
    );
    if (!isApiKey(key)) {
      return yield* new VoiceBridgeError({ reason: "unreadable-key" });
    }
    return key;
  });

  const startSession = Effect.fn("GptLiveBroker.startSession")(function* (
    input: VoiceLiveStartSessionInput,
    ownerSessionId: AuthSessionId,
  ) {
    const apiKey = yield* resolveOpenAiKey();
    const preview = yield* bridge.previewSnapshot(input.activeProjectId ?? null);
    const promptContext = bridge.buildPromptContext(preview);

    const request = HttpClientRequest.post(OPENAI_LIVE_SESSIONS_URL).pipe(
      HttpClientRequest.bearerToken(Redacted.make(apiKey)),
      HttpClientRequest.bodyJsonUnsafe({
        session: {
          model: input.liveModel ?? DEFAULT_LIVE_MODEL,
          instructions: promptContext.liveInstructions,
          audio: { output: { voice: input.voice ?? DEFAULT_VOICE } },
          delegation: {
            type: "responses",
            responses: {
              model: input.backendModel ?? DEFAULT_BACKEND_MODEL,
              instructions: promptContext.backendInstructions,
              tools: promptContext.tools,
              tool_choice: "auto",
              parallel_tool_calls: false,
            },
          },
        },
        transport: {
          type: "webrtc",
          sdp: input.offerSdp,
        },
      }),
    );

    const response = yield* http
      .execute(request)
      .pipe(
        Effect.mapError((cause) =>
          isVoiceBridgeError(cause)
            ? cause
            : new VoiceBridgeError({ reason: "upstream-unavailable", cause }),
        ),
      );

    if (response.status === 401 || response.status === 403) {
      return yield* new VoiceBridgeError({ reason: "rejected-key" });
    }
    if (response.status === 429) {
      return yield* new VoiceBridgeError({ reason: "upstream-unavailable" });
    }
    if (response.status >= 400 && response.status < 500) {
      return yield* new VoiceBridgeError({ reason: "invalid-request" });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new VoiceBridgeError({ reason: "upstream-unavailable" });
    }

    const created = yield* HttpClientResponse.schemaBodyJson(UpstreamLiveSessionCreated)(
      response,
    ).pipe(
      Effect.mapError((cause) => new VoiceBridgeError({ reason: "upstream-unavailable", cause })),
    );
    const answerSdp = created.transport.sdp;
    if (answerSdp.trim().length === 0) {
      return yield* new VoiceBridgeError({ reason: "upstream-unavailable" });
    }

    const snapshot = yield* bridge.openSession({
      sessionId: created.session.id,
      ownerSessionId,
      frontendKind: "gpt-live",
      activeProjectId: input.activeProjectId ?? null,
    });

    return {
      sessionId: created.session.id,
      frontendKind: "gpt-live",
      answerSdp,
      snapshot,
    } satisfies VoiceLiveStartSessionResult;
  });

  const closeSession = Effect.fn("GptLiveBroker.closeSession")(function* (
    sessionId: VoiceLiveSessionId,
    ownerSessionId: AuthSessionId,
    reason?: string,
  ) {
    return yield* bridge.closeSession(sessionId, ownerSessionId, reason);
  });

  return GptLiveBroker.of({
    kind: "gpt-live",
    startSession,
    closeSession,
  });
});

export const layer = Layer.effect(GptLiveBroker, make);

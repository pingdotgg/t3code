import {
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
} from "@t3tools/contracts/environmentHttp";
import {
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  SPEECH_SYNTHESIS_AUDIO_PATH,
  SpeechSynthesisError,
} from "@t3tools/contracts/readAloud";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import {
  CloudSpeechError,
  OpenRouterSignInError,
  SPEECH_STREAM_PATH,
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  type EnvironmentSpeechModelDownload,
  type SpeechAcceleration,
  type SpeechModelUnloadTimeout,
  type SpeechTranscriptionOptions,
  type SpeechPostProcessingOptions,
} from "@t3tools/contracts/speech";
import {
  encodeSpeechPcmRequest,
  speechPcm16ToFloat32,
  type SpeechUpload,
} from "@t3tools/shared/speech";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { translatableError } from "../errors/translatable.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "../rpc/http.ts";
import { subscribe } from "../rpc/client.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { VoiceTranscriptionError } from "./transcription.ts";

const INFERENCE_OR_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const isCloudSpeechError = Schema.is(CloudSpeechError);
const isSpeechSynthesisError = Schema.is(SpeechSynthesisError);
const isOpenRouterSignInError = Schema.is(OpenRouterSignInError);
type EnvironmentApiClient<G extends "voice" | "auth"> = Effect.Success<
  ReturnType<typeof makeEnvironmentHttpApiGroupClient<G>>
>;

const request = Effect.fn("clientRuntime.voiceInput.environmentRequest")(function* <
  A,
  E,
  G extends "voice" | "auth",
>(input: {
  readonly group: G;
  readonly prepared: PreparedConnection;
  readonly method: "GET" | "POST" | "DELETE";
  readonly timeoutMs?: number;
  readonly canSend?: () => boolean;
  readonly path: (urls: ReturnType<typeof makeEnvironmentHttpApiUrlBuilder>[G]) => string;
  readonly run: (input: {
    readonly client: EnvironmentApiClient<G>;
    readonly headers: { readonly authorization?: string; readonly dpop?: string };
  }) => Effect.Effect<A, E>;
}) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    group: input.group,
    prepared: input.prepared,
    signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
    method: input.method,
    url: input.path,
    timeoutMs: input.timeoutMs ?? 30_000,
    // Audio and credentials never follow a redirect to another host.
    requestInit: { redirect: "error" },
    request: (args) =>
      Effect.suspend(() => (input.canSend?.() === false ? Effect.interrupt : input.run(args))),
  });
});

export const getEnvironmentSpeechStatus = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.status(),
    run: ({ client, headers }) => client.status({ headers }),
  });

const readCloudSpeechKeys = (prepared: PreparedConnection, warm?: CloudSpeechProvider) => {
  const query = warm === undefined ? {} : { warm };
  return request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.cloudKeys({ query }),
    run: ({ client, headers }) => client.cloudKeys({ headers, query }),
  });
};

export const getCloudSpeechKeys = (prepared: PreparedConnection) => readCloudSpeechKeys(prepared);

export const getCloudSpeechModels = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.cloudModels(),
    run: ({ client, headers }) => client.cloudModels({ headers }),
  });

export const requireCloudSpeechKey = (
  prepared: PreparedConnection,
  provider: CloudSpeechProvider,
) =>
  readCloudSpeechKeys(prepared, provider === "openrouter" ? "openrouter" : undefined).pipe(
    Effect.flatMap((keys) =>
      keys[provider]
        ? Effect.void
        : Effect.fail(
            new VoiceTranscriptionError({
              code: "unavailable",
              message: new CloudSpeechError({ provider, reason: "missing-key" }).message,
            }),
          ),
    ),
  );

export const setCloudSpeechKey = (
  prepared: PreparedConnection,
  provider: CloudSpeechProvider,
  key: SettingsSecretValue | null,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.setCloudKey({ params: { provider } }),
    run: ({ client, headers }) =>
      client.setCloudKey({
        headers,
        params: { provider },
        payload: { key: typeof key === "string" ? Redacted.make(key) : key },
      }),
  });

/**
 * Starts signing in with OpenRouter on the environment, which creates and saves its key. OpenRouter
 * returns to the environment when it can reach it (https, or this machine); otherwise it shows a
 * code to finish with `finishOpenRouterSignIn`, and `pasteCode` is set.
 */
export const startOpenRouterSignIn = (prepared: PreparedConnection) => {
  let callbackUrl: string | null = null;
  return request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => {
      const callback = new URL(urls.openRouterCallback());
      callbackUrl =
        callback.protocol === "https:" || callback.hostname === "localhost"
          ? callback.toString()
          : null;
      return urls.startOpenRouterSignIn();
    },
    run: ({ client, headers }) =>
      client.startOpenRouterSignIn({ headers, payload: { callbackUrl } }),
  }).pipe(Effect.map((signIn) => ({ ...signIn, pasteCode: callbackUrl === null })));
};

/** Finishes an OpenRouter sign-in with the code OpenRouter showed. */
export const finishOpenRouterSignIn = (prepared: PreparedConnection, state: string, code: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.finishOpenRouterSignIn(),
    run: ({ client, headers }) =>
      client.finishOpenRouterSignIn({ headers, payload: { state, code } }),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isOpenRouterSignInError(error.cause)
        ? error.cause
        : error,
    ),
  );

/** Where a started OpenRouter sign-in stands, such as signed in or expired. */
export const getOpenRouterSignInStatus = (prepared: PreparedConnection, state: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.openRouterSignInStatus(),
    run: ({ client, headers }) => client.openRouterSignInStatus({ headers, payload: { state } }),
  });

// Older servers read only Float32, so 16-bit PCM is widened for them before upload.
const uploadableAudio = (prepared: PreparedConnection, pcm: SpeechUpload) =>
  "s16le" in pcm && prepared.descriptor?.capabilities.voicePcm16 !== true
    ? speechPcm16ToFloat32(pcm.s16le)
    : pcm;

/**
 * Runs an upload while following how much of it the environment has received. Its socket and
 * the upload are separate connections, so losing the first only stops the progress.
 */
const withUploadProgress = Effect.fn("clientRuntime.voiceInput.withUploadProgress")(function* <
  A,
  E,
  R,
>(
  prepared: PreparedConnection,
  onProgress: ((share: number) => void) | undefined,
  upload: (query: { readonly uploadId?: string }) => Effect.Effect<A, E, R>,
) {
  const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
  if (
    !onProgress ||
    Option.isNone(registry) ||
    prepared.descriptor?.capabilities.voiceUploadProgress !== true
  )
    return yield* upload({});
  const uploadId = `${yield* Random.nextInt}${yield* Random.nextInt}`;
  onProgress(0);
  const follow = registry.value
    .followStream(prepared.environmentId, subscribe(WS_METHODS.voiceSubscribeUpload, { uploadId }))
    .pipe(
      Stream.takeUntil((share) => share >= 1),
      Stream.runForEach((share) => Effect.sync(() => onProgress(share))),
      Effect.ignoreCause,
      Effect.andThen(Effect.never),
    );
  return yield* Effect.raceFirst(upload({ uploadId }), follow);
});

export const transcribeCloudPcm = (
  prepared: PreparedConnection,
  provider: CloudSpeechProvider,
  pcm: SpeechUpload,
  options: SpeechTranscriptionOptions,
  canSend: () => boolean,
  model?: CloudSpeechModelId,
  onUploadProgress?: (share: number) => void,
) =>
  withUploadProgress(prepared, onUploadProgress, (upload) => {
    const query = model === undefined ? upload : { ...upload, model };
    return request({
      group: "voice",
      prepared,
      method: "POST",
      canSend,
      timeoutMs: 130_000,
      path: (urls) => urls.transcribeCloud({ params: { provider }, query }),
      run: ({ client, headers }) =>
        client.transcribeCloud({
          headers,
          params: { provider },
          query,
          payload: encodeSpeechPcmRequest(uploadableAudio(prepared, pcm), options),
        }),
    });
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isCloudSpeechError(error.cause)
        ? new VoiceTranscriptionError({
            code: "transcription-failed",
            message: error.cause.message,
          })
        : error,
    ),
  );

export const getEnvironmentSpeechStreamUrl = (prepared: PreparedConnection) => {
  let endpoint = prepared.httpBaseUrl;
  return request({
    group: "auth",
    prepared,
    method: "POST",
    path: (urls) => {
      endpoint = urls.webSocketTicketFor({ params: { use: "media" } });
      return endpoint;
    },
    run: ({ client, headers }) => client.webSocketTicketFor({ headers, params: { use: "media" } }),
  }).pipe(
    Effect.map(({ ticket }) => {
      const url = new URL(SPEECH_STREAM_PATH, endpoint);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("wsTicket", Redacted.value(ticket));
      return url.toString();
    }),
  );
};

export const getEnvironmentSpeechModels = (
  prepared: PreparedConnection,
  includeBenchmarks = false,
) => {
  const query = includeBenchmarks ? { benchmarks: "1" as const } : {};
  return request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.models({ query }),
    run: ({ client, headers }) => client.models({ headers, query }),
  });
};

export const downloadEnvironmentSpeechModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.downloadModel(),
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.downloadModel({ headers, payload: { modelId } }),
  });

export const selectEnvironmentSpeechModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.selectModel(),
    run: ({ client, headers }) => {
      prewarms.delete(prepared);
      return client.selectModel({ headers, payload: { modelId } });
    },
  });

export function getSpeechModelDownloadOutcome(
  download: EnvironmentSpeechModelDownload,
  modelId: string,
) {
  if (download.cancelled) return "incomplete";
  const model = download.models.find(({ id }) => id === modelId);
  if (model?.state !== "installed") return "incomplete";
  return model.active ? "already-selected" : "needs-selection";
}

/** Downloads a model and makes it the environment's transcription model on completion. */
export const installEnvironmentSpeechModel = Effect.fn(
  "clientRuntime.voiceInput.installEnvironmentSpeechModel",
)(function* (prepared: PreparedConnection, modelId: string) {
  const downloaded = yield* downloadEnvironmentSpeechModel(prepared, modelId);
  if (getSpeechModelDownloadOutcome(downloaded, modelId) !== "needs-selection") return downloaded;
  return yield* selectEnvironmentSpeechModel(prepared, modelId);
});

export const cancelEnvironmentSpeechModelDownload = (
  prepared: PreparedConnection,
  modelId: string,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.cancelModelDownload(),
    run: ({ client, headers }) => client.cancelModelDownload({ headers, payload: { modelId } }),
  });

export const transcribeEnvironmentPcm = (
  prepared: PreparedConnection,
  pcm: SpeechUpload,
  options: SpeechTranscriptionOptions,
  canSend: () => boolean,
  onUploadProgress?: (share: number) => void,
) =>
  withUploadProgress(prepared, onUploadProgress, (query) =>
    request({
      group: "voice",
      prepared,
      method: "POST",
      path: (urls) => urls.transcribe({ query }),
      canSend,
      timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
      run: ({ client, headers }) =>
        client.transcribe({
          headers,
          query,
          payload: encodeSpeechPcmRequest(uploadableAudio(prepared, pcm), options),
        }),
    }),
  );

/** Sends the transcript and draft context to a provider on `prepared`; a separate opt-in. */
export const postProcessEnvironmentTranscript = (
  prepared: PreparedConnection,
  transcript: string,
  draft: {
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  },
  options: SpeechPostProcessingOptions,
  canSend: () => boolean,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.postProcess(),
    canSend,
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) =>
      client.postProcess({ headers, payload: { transcript, draft, options } }),
  });

export const updateEnvironmentSpeechAcceleration = (
  prepared: PreparedConnection,
  acceleration: SpeechAcceleration,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.updateAcceleration(),
    run: ({ client, headers }) => client.updateAcceleration({ headers, payload: { acceleration } }),
  });

export const updateEnvironmentSpeechModelUnloadTimeout = (
  prepared: PreparedConnection,
  timeout: SpeechModelUnloadTimeout,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.updateModelUnloadTimeout(),
    run: ({ client, headers }) => {
      prewarms.delete(prepared);
      return client.updateModelUnloadTimeout({ headers, payload: { timeout } });
    },
  });

export const linkEnvironmentSpeechModels = (prepared: PreparedConnection, path: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.linkModels(),
    // Hashing several multi-gigabyte files takes longer than an ordinary request.
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.linkModels({ headers, payload: { path } }),
  }).pipe(
    Effect.mapError((error) =>
      isEnvironmentRequestInvalidError(error) && error.reason === "speech_model_unmatched"
        ? translatableError(
            msg(
              "No file at that path matches a supported model variant that is not installed yet.",
            ),
          )
        : error,
    ),
  );

export const removeEnvironmentSpeechModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.removeModel(),
    run: ({ client, headers }) => {
      prewarms.delete(prepared);
      return client.removeModel({ headers, payload: { modelId } });
    },
  });

const prewarmEnvironmentSpeechModel = Effect.fn(
  "clientRuntime.voiceInput.prewarmEnvironmentSpeechModel",
)(function* (prepared: PreparedConnection, canSend: () => boolean) {
  const status = yield* getEnvironmentSpeechStatus(prepared);
  // An exclusive preparation would reject a recording started while the model loads.
  if (!status.supported || !status.supportsConcurrentPreparation) return true;
  if (status.modelUnloadTimeout === "immediately" || status.state === "missing-model") return false;
  yield* request({
    group: "voice",
    prepared,
    canSend,
    method: "POST",
    timeoutMs: 2 * 60_000,
    path: (urls) => urls.prepareModel(),
    run: ({ client, headers }) => client.prepareModel({ headers }),
  });
  return true;
});

const PREWARM_INTERVAL_MS = 2 * 60_000;
const prewarms = new WeakMap<PreparedConnection, { readonly startedAt: number }>();

/** Loads the destination's model before a recording, at most once per interval. Never throws. */
export function prewarmEnvironmentSpeech(
  prepared: PreparedConnection,
  run: (effect: ReturnType<typeof prewarmEnvironmentSpeechModel>) => Promise<unknown>,
  canSend: () => boolean,
) {
  if (!canSend()) return;
  const startedAt = performance.now();
  const previous = prewarms.get(prepared);
  if (previous && startedAt - previous.startedAt < PREWARM_INTERVAL_MS) return;
  const attempt = { startedAt };
  prewarms.set(prepared, attempt);
  const isCurrent = () => prewarms.get(prepared) === attempt;
  void run(prewarmEnvironmentSpeechModel(prepared, () => isCurrent() && canSend()))
    .then(
      (settled) => settled === true,
      () => false,
    )
    .then((settled) => {
      if (!settled && isCurrent()) prewarms.delete(prepared);
    });
}

export const unloadEnvironmentSpeechModel = (prepared: PreparedConnection) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.unloadModel(),
    run: ({ client, headers }) => {
      // A hover still waiting for status or credentials must not undo this unload.
      prewarms.delete(prepared);
      return client.unloadModel({ headers });
    },
  });

export const getSpeechSynthesisModels = (
  prepared: PreparedConnection,
  provider: SpeechSynthesisProvider,
) =>
  request({
    group: "voice",
    prepared,
    method: "GET",
    path: (urls) => urls.synthesisModels({ params: { provider } }),
    run: ({ client, headers }) => client.synthesisModels({ headers, params: { provider } }),
  });

/** Starts synthesis and resolves, once audio exists, with the URL of its live MP3 stream and its token. */
export const startSpeechSynthesis = (
  prepared: PreparedConnection,
  provider: SpeechSynthesisProvider,
  payload: SpeechSynthesisRequest,
) => {
  let endpoint = prepared.httpBaseUrl;
  return request({
    group: "voice",
    prepared,
    method: "POST",
    timeoutMs: 130_000,
    path: (urls) => {
      endpoint = urls.startSynthesis({ params: { provider } });
      return endpoint;
    },
    run: ({ client, headers }) => client.startSynthesis({ headers, params: { provider }, payload }),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "RemoteEnvironmentAuthFetchError" && isSpeechSynthesisError(error.cause)
        ? error.cause
        : error,
    ),
    Effect.map(({ token }) => {
      const url = new URL(SPEECH_SYNTHESIS_AUDIO_PATH, endpoint);
      url.searchParams.set("token", token);
      return { url: url.toString(), token };
    }),
  );
};

/**
 * Word timings of a started synthesis after the first `after`, and its loudness after the first
 * `levelsAfter` levels when given; the environment holds the request until there are some.
 */
export const getSpeechSynthesisTimings = (
  prepared: PreparedConnection,
  token: string,
  after: number,
  levelsAfter?: number,
) => {
  const payload = levelsAfter === undefined ? { token, after } : { token, after, levelsAfter };
  return request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.synthesisTimings(),
    run: ({ client, headers }) => client.synthesisTimings({ headers, payload }),
  });
};

/** Words for formulas, read by the environment for clients that cannot run Speech Rule Engine. */
export const speakSpeechMath = (
  prepared: PreparedConnection,
  formulas: ReadonlyArray<{ readonly tex: string; readonly display: boolean }>,
  language: string,
) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.speakMath(),
    run: ({ client, headers }) =>
      client.speakMath({
        headers,
        payload: { formulas: formulas.map(({ tex, display }) => ({ tex, display })), language },
      }),
  });

/** Loads the environment's local model ahead of playback; an empty model is its default. */
export const prepareSpeechSynthesis = (prepared: PreparedConnection, model: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.prepareSynthesisModel(),
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.prepareSynthesisModel({ headers, payload: { model } }),
  });

/** The environment refused because another model's download, link or removal is running. */
export const isSpeechModelBusyError = (error: unknown) =>
  isEnvironmentRequestInvalidError(error) && error.reason === "speech_busy";

/** A server-supplied reason a model download failed, when safe to show directly. */
export const speechModelDownloadErrorDetail = (error: unknown) => {
  const detail = isEnvironmentInternalError(error) ? error.detail?.trim() : undefined;
  return detail || undefined;
};

export const downloadSpeechSynthesisModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.downloadSynthesisModel(),
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.downloadSynthesisModel({ headers, payload: { modelId } }),
  });

export const cancelSpeechSynthesisModelDownload = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.cancelSynthesisModel(),
    run: ({ client, headers }) => client.cancelSynthesisModel({ headers, payload: { modelId } }),
  });

export const linkSpeechSynthesisModels = (prepared: PreparedConnection, path: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.linkSynthesisModels(),
    // Hashing the model, then fetching the runtime, takes longer than an ordinary request.
    timeoutMs: INFERENCE_OR_DOWNLOAD_TIMEOUT_MS,
    run: ({ client, headers }) => client.linkSynthesisModels({ headers, payload: { path } }),
  });

export const removeSpeechSynthesisModel = (prepared: PreparedConnection, modelId: string) =>
  request({
    group: "voice",
    prepared,
    method: "POST",
    path: (urls) => urls.removeSynthesisModel(),
    run: ({ client, headers }) => client.removeSynthesisModel({ headers, payload: { modelId } }),
  });

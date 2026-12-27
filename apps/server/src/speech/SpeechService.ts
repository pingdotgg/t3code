import {
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechModelDownload,
  type EnvironmentSpeechStatus,
  type SpeechAcceleration,
  type SpeechAudioEncoding,
  type SpeechModelUnloadTimeout,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { makeVoiceDecoder } from "@t3tools/shared/m4a";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import {
  makeSpeechTextCorrector,
  normalizeSpeechCustomWords,
  speechRecognitionWords,
} from "./customWords.ts";
import * as SpeechCleanupTagger from "./cleanup/CleanupTagger.ts";
import {
  findIdRepair,
  onlyDropsHesitations,
  restoreRepeatedDigit,
  speechParts,
} from "./cleanup/spokenRepairs.ts";
import { makeLivePreview } from "./cleanup/livePreview.ts";
import { FINAL_BUDGET_MS } from "./cleanup/runtime.ts";
import { capitalizePronoun, removeSpeechFillerWords } from "./fillerWords.ts";
import {
  DEFAULT_SPEECH_MODEL_ID,
  effectiveSpeechLanguage,
  getSpeechModel,
  SPEECH_MODELS,
  type SpeechModel,
} from "./model.ts";
import { listNativeSpeechGpuDevices, loadNativeSpeechModel } from "./native.ts";
import { nativeSpeechLanguage } from "./nativeLanguage.ts";
import { SILERO_VAD } from "./silero.ts";
import { isSpeechPlatformSupported } from "./platform.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

const PREPARED_MODEL_IDLE_MS = 5 * 60_000;

export class SpeechInvalidAudioError extends Schema.TaggedError<SpeechInvalidAudioError>()(
  "SpeechInvalidAudioError",
  { byteLength: Schema.Number, message: Schema.String },
) {}

const isPcm16Length = Schema.is(
  Schema.Number.check(Schema.isGreaterThan(0), Schema.isMultipleOf(Int16Array.BYTES_PER_ELEMENT)),
);

export function decodeSpeechPcm(
  pcmBytes: Uint8Array,
  encoding: SpeechAudioEncoding = "float32",
): Float32Array {
  if (encoding === "pcm16") {
    if (!isPcm16Length(pcmBytes.byteLength))
      throw new SpeechInvalidAudioError({
        byteLength: pcmBytes.byteLength,
        message: "audio must be 16 kHz mono PCM16",
      });
    return new Float32Array(speechPcm16ToFloat32(pcmBytes).buffer);
  }
  if (pcmBytes.byteLength === 0 || pcmBytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
    throw new SpeechInvalidAudioError({
      byteLength: pcmBytes.byteLength,
      message: "audio must be 16 kHz mono Float32 PCM",
    });
  }
  // WebSocket frames can be pooled Node Buffers whose backing storage is larger
  // than the frame. Avoid copying when the view already owns its exact ArrayBuffer.
  const pcm =
    pcmBytes.byteOffset === 0 && pcmBytes.byteLength === pcmBytes.buffer.byteLength
      ? new Float32Array(pcmBytes.buffer)
      : new Float32Array(
          pcmBytes.buffer.slice(pcmBytes.byteOffset, pcmBytes.byteOffset + pcmBytes.byteLength),
        );
  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i]!;
    if (!Number.isFinite(sample) || sample < -1 || sample > 1) {
      throw new SpeechInvalidAudioError({
        byteLength: pcmBytes.byteLength,
        message: "audio contains an invalid PCM sample",
      });
    }
  }
  return pcm;
}

export class SpeechOperationError extends Schema.TaggedError<SpeechOperationError>()(
  "SpeechOperationError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Environment speech ${this.operation} failed.`;
  }
}

export class SpeechUnsupportedPlatformError extends Schema.TaggedError<SpeechUnsupportedPlatformError>()(
  "SpeechUnsupportedPlatformError",
  { platform: Schema.String, architecture: Schema.String },
) {}

export class SpeechBusyError extends Schema.TaggedError<SpeechBusyError>()("SpeechBusyError", {
  operation: Schema.String,
}) {}

export class SpeechModelNotFoundError extends Schema.TaggedError<SpeechModelNotFoundError>()(
  "SpeechModelNotFoundError",
  { modelId: Schema.String },
) {}

export class SpeechModelUnmatchedError extends Schema.TaggedError<SpeechModelUnmatchedError>()(
  "SpeechModelUnmatchedError",
  { source: Schema.String },
) {
  override get message(): string {
    return "No file at that path matches a speech model that is not installed yet.";
  }
}

export class SpeechDownloadCancelledError extends Schema.TaggedError<SpeechDownloadCancelledError>()(
  "SpeechDownloadCancelledError",
  { modelId: Schema.String },
) {}

export type SpeechError =
  | SpeechOperationError
  | SpeechInvalidAudioError
  | SpeechUnsupportedPlatformError
  | SpeechModelNotFoundError
  | SpeechModelUnmatchedError
  | SpeechDownloadCancelledError
  | SpeechBusyError;

const isSpeechError = Schema.is(
  Schema.Union([
    SpeechInvalidAudioError,
    SpeechUnsupportedPlatformError,
    SpeechBusyError,
    SpeechModelNotFoundError,
    SpeechModelUnmatchedError,
    SpeechDownloadCancelledError,
    SpeechOperationError,
  ]),
);

type LoadedModel = Awaited<ReturnType<typeof loadNativeSpeechModel>>;
type SpeechModels = { readonly models: ReadonlyArray<EnvironmentSpeechModel> };

export type SpeechStream = {
  readonly feed: (
    pcm: Uint8Array,
  ) => Effect.Effect<Awaited<ReturnType<LoadedModel["feed"]>>, SpeechError>;
  readonly finish: Effect.Effect<string, SpeechError>;
};

export type SpeechStreamWire = {
  readonly audioEncoding: SpeechAudioEncoding;
  readonly partialText: boolean;
};
const DEFAULT_STREAM_WIRE: SpeechStreamWire = { audioEncoding: "float32", partialText: true };

export const NativeSpeechRuntime = Context.Reference<{
  readonly loadNativeSpeechModel: typeof loadNativeSpeechModel;
  readonly listNativeSpeechGpuDevices: typeof listNativeSpeechGpuDevices;
}>("t3/speech/NativeSpeechRuntime", {
  defaultValue: () => ({
    loadNativeSpeechModel,
    listNativeSpeechGpuDevices,
  }),
});

export class SpeechService extends Context.Service<
  SpeechService,
  {
    readonly status: Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly models: (includeBenchmarks: boolean) => Effect.Effect<SpeechModels, SpeechError>;
    readonly downloadModel: (
      modelId: string,
    ) => Effect.Effect<Required<EnvironmentSpeechModelDownload>, SpeechError>;
    readonly selectModel: (modelId: string) => Effect.Effect<SpeechModels, SpeechError>;
    readonly cancelDownload: (modelId: string) => Effect.Effect<SpeechModels, SpeechError>;
    readonly removeModel: (modelId: string) => Effect.Effect<SpeechModels, SpeechError>;
    /** Uses catalog model files already on this machine, from a file or folder path. */
    readonly linkModels: (source: string) => Effect.Effect<SpeechModels, SpeechError>;
    readonly prepareModel: Effect.Effect<void, SpeechError>;
    readonly unloadModel: () => Effect.Effect<void, SpeechError>;
    readonly transcribe: (
      audioBytes: Uint8Array,
      options: SpeechTranscriptionOptions,
      encoding?: SpeechAudioEncoding | "m4a",
    ) => Effect.Effect<string, SpeechError>;
    readonly startStream: (
      options: SpeechTranscriptionOptions,
      wire?: SpeechStreamWire,
    ) => Effect.Effect<SpeechStream, SpeechError, Scope.Scope>;
    readonly updateAcceleration: (
      acceleration: SpeechAcceleration,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
    readonly updateModelUnloadTimeout: (
      timeout: SpeechModelUnloadTimeout,
    ) => Effect.Effect<EnvironmentSpeechStatus, SpeechError>;
  }
>()("t3/speech/SpeechService") {}

const countCue = (text: string, cue: string) => {
  if (!cue) return 0;
  const words = cue.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${words.join("\\s+")}(?![\\p{L}\\p{N}_])`, "giu");
  return text.match(pattern)?.length ?? 0;
};

const UNLOAD_MILLISECONDS: Record<Exclude<SpeechModelUnloadTimeout, "never">, number> = {
  immediately: 0,
  min_2: 2 * 60_000,
  min_5: 5 * 60_000,
  min_10: 10 * 60_000,
  min_15: 15 * 60_000,
  hour_1: 60 * 60_000,
};

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const store = yield* SpeechModelStore.SpeechModelStore;
  const cleanupTagger = yield* SpeechCleanupTagger.SpeechCleanupTagger;
  const nativeRuntime = yield* NativeSpeechRuntime;
  const decodeVoice = yield* makeVoiceDecoder;
  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const libc = platform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const unsupportedReason = isSpeechPlatformSupported(platform, architecture, libc)
    ? null
    : `voice transcription is not available on ${platform}-${architecture}`;

  let model: LoadedModel | undefined;
  let loadedModelId: string | undefined;
  let loadedAcceleration: string | undefined;
  let autoCpuModel: string | undefined;
  let loading: Promise<LoadedModel> | undefined;
  const discoverGpuDevices = yield* Effect.tryPromise({
    try: () => nativeRuntime.listNativeSpeechGpuDevices(),
    catch: (cause) => new SpeechOperationError({ operation: "discover GPU devices", cause }),
  }).pipe(Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Duration.infinity : "1 minute")));
  let downloading:
    | {
        modelId: string;
        downloaded: number;
        verifying: boolean;
        fiber: Deferred.Deferred<Fiber.Fiber<string, SpeechError>>;
      }
    | undefined;
  let activeTranscriptions = 0;
  // One native request at a time; the slot is a promise so unload waits for it.
  let activeOperation: Promise<unknown> | undefined;
  let closing = false;
  // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Cached native workers must also stop on service shutdown.
  let lifetime = new AbortController();
  let unloadTimeout: SpeechModelUnloadTimeout = "min_15";

  // Deadlines are absolute: the consumer fiber registers its sleep a few scheduler
  // hops after the request, so a relative delay would drift.
  const unloadRequests = yield* Queue.sliding<{ deadline: number } | null>(1);
  const clearUnloadTimer = () => Queue.offerUnsafe(unloadRequests, null);
  const scheduleUnload = (minimumDelayMs = 0) => {
    clearUnloadTimer();
    if (!model || closing || unloadTimeout === "never") return;
    Queue.offerUnsafe(unloadRequests, {
      deadline: now() + Math.max(minimumDelayMs, UNLOAD_MILLISECONDS[unloadTimeout]),
    });
  };

  const forgetModel = (target: LoadedModel) => {
    if (model !== target) return;
    model = undefined;
    loadedModelId = undefined;
    loadedAcceleration = undefined;
  };
  const disposeModel = async () => {
    const target = model;
    if (!target) return;
    forgetModel(target);
    await target.dispose();
  };
  const unloadModel = () => {
    lifetime.abort();
    lifetime = new AbortController();
    return disposeModel();
  };
  // Stops the isolated process without waiting for native work to settle.
  const dropModel = (target: LoadedModel) => {
    forgetModel(target);
    void Promise.resolve()
      .then(() => target.dispose())
      .catch(() => undefined);
  };

  // Auto placement may land on a GPU the native engine cannot actually run; one retry on
  // this host's CPU recovers it. A GPU the person chose, and CPU itself, report the error.
  const canRetryOnCpu = (acceleration: SpeechAcceleration, loaded: LoadedModel) =>
    acceleration === "auto" && loaded.backend.toLowerCase() !== "cpu";

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closing = true;
      clearUnloadTimer();
      lifetime.abort();
      await disposeModel();
    }).pipe(Effect.andThen(cleanupTagger.release)),
  );

  yield* Stream.fromQueue(unloadRequests).pipe(
    Stream.switchMap((request) =>
      request === null
        ? Stream.empty
        : Stream.fromEffect(
            Effect.gen(function* () {
              yield* Effect.sleep(Math.max(0, request.deadline - now()));
              if (closing) return;
              if (activeOperation || activeTranscriptions || loading) {
                scheduleUnload(1000);
                return;
              }
              yield* Effect.promise(() => disposeModel().catch(() => undefined)).pipe(
                Effect.andThen(cleanupTagger.release),
                Effect.uninterruptible,
              );
            }),
          ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );

  type SettingsSnapshot = Effect.Success<
    ServerSettings.ServerSettingsService["Service"]["getSettings"]
  >;

  const selectedModel = (settings: SettingsSnapshot): SpeechModel =>
    getSpeechModel(settings.speechModelId) ?? getSpeechModel(DEFAULT_SPEECH_MODEL_ID)!;

  let silenceRetryAt = 0;
  const acquireSilenceModel = Effect.fn("SpeechService.acquireSilenceModel")(function* (
    purpose: "installation" | "recording",
  ) {
    if (purpose === "recording" && now() < silenceRetryAt) return undefined;
    // A model download already fetches Silero; avoid racing on the shared .part file.
    if (purpose === "recording" && downloading) return yield* store.installedPath(SILERO_VAD);
    const path = yield* store.download(SILERO_VAD).pipe(
      Effect.timeout(purpose === "recording" ? "15 seconds" : "2 minutes"),
      Effect.orElseSucceed(() => undefined),
    );
    if (path !== undefined) {
      silenceRetryAt = 0;
      return path;
    }
    silenceRetryAt = now() + 10 * 60_000;
    yield* Effect.logWarning("Silero unavailable; using raw audio with bounded ASR processing.");
  });

  // Publish the reservation before forking: a cached transfer can finish before forkIn returns.
  const downloadFiber = Effect.fn("SpeechService.downloadFiber")(function* (modelId: string) {
    const definition = getSpeechModel(modelId);
    if (!definition) return yield* new SpeechModelNotFoundError({ modelId });
    if (closing || (downloading ? downloading.modelId !== modelId : activeOperation))
      return yield* new SpeechBusyError({ operation: "model download" });
    if (downloading) return yield* Deferred.await(downloading.fiber);
    const transfer = {
      modelId,
      downloaded: 0,
      verifying: false,
      fiber: Deferred.makeUnsafe<Fiber.Fiber<string, SpeechError>>(),
    };
    downloading = transfer;
    const fiber = yield* store
      .download(definition, {
        onProgress: (downloaded) => {
          transfer.downloaded = downloaded;
          transfer.verifying = false;
        },
        onVerificationStart: () => {
          transfer.verifying = true;
        },
      })
      .pipe(
        (modelDownload) =>
          Effect.all([modelDownload, acquireSilenceModel("installation")], { concurrency: 2 }),
        Effect.map(([modelPath]) => modelPath),
        Effect.mapError((cause) => speechError("model download", cause)),
        Effect.forkIn(scope),
      );
    fiber.addObserver(() => {
      if (downloading !== transfer) return;
      downloading = undefined;
      scheduleUnload();
    });
    yield* Deferred.succeed(transfer.fiber, fiber);
    return fiber;
  }, Effect.uninterruptible);

  const download = Effect.fn("SpeechService.download")(function* (modelId: string) {
    const exit = yield* Fiber.await(yield* downloadFiber(modelId));
    if (Exit.isSuccess(exit)) return exit.value;
    return yield* Cause.hasInterruptsOnly(exit.cause)
      ? new SpeechDownloadCancelledError({ modelId })
      : Effect.failCause(exit.cause);
  });

  const installedModelPath = (definition: SpeechModel) =>
    store.installedPath(definition).pipe(
      Effect.filterOrFail(
        (modelPath) => modelPath !== undefined,
        () => new SpeechModelNotFoundError({ modelId: definition.id }),
      ),
    );

  const loadModel = async (
    modelPath: string,
    definition: SpeechModel,
    signal = lifetime.signal,
    requestedAcceleration = "auto",
    vadPath?: string,
    prewarmTimeout?: SpeechModelUnloadTimeout,
  ) => {
    const acceleration =
      requestedAcceleration === "auto" && autoCpuModel === definition.id
        ? "cpu"
        : requestedAcceleration;
    const scheduleAfterLoad = () =>
      scheduleUnload(
        prewarmTimeout === "immediately" &&
          unloadTimeout === "immediately" &&
          !activeOperation &&
          !activeTranscriptions
          ? PREPARED_MODEL_IDLE_MS
          : 0,
      );
    // A prewarm may be loading another model or acceleration; wait for it, then check again.
    for (let pending = loading; pending; pending = loading) await pending.catch(() => undefined);
    signal.throwIfAborted();
    if (model && loadedModelId === definition.id && loadedAcceleration === acceleration) {
      scheduleAfterLoad();
      return model;
    }
    // A prewarm holds no busy slot, so it must not replace the worker a recording is using.
    if (prewarmTimeout !== undefined && (closing || activeOperation))
      throw new SpeechBusyError({ operation: "model preparation" });
    // No await before `loading = pending`: a caller that arrives during disposal joins this load.
    const pending = disposeModel()
      .then(() => {
        signal.throwIfAborted();
        return nativeRuntime.loadNativeSpeechModel(
          modelPath,
          signal,
          undefined,
          acceleration,
          vadPath,
        );
      })
      .then(async (loaded) => {
        if (closing || signal.aborted) {
          await loaded.dispose();
          signal.throwIfAborted();
          throw new SpeechBusyError({ operation: "model preparation" });
        }
        model = loaded;
        loadedModelId = definition.id;
        loadedAcceleration = acceleration;
        scheduleAfterLoad();
        return loaded;
      });
    const release = () => {
      if (loading === pending) loading = undefined;
    };
    loading = pending;
    signal.addEventListener("abort", release, { once: true });
    try {
      return await pending;
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  };

  const speechError = (operation: string, cause: unknown): SpeechError =>
    isSpeechError(cause) ? cause : new SpeechOperationError({ operation, cause });

  const attempt = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => speechError(operation, cause) });

  // A failed load or discarded stream can also leave no model to start the idle timer.
  const releaseIfUnloaded = Effect.suspend(() => (model ? Effect.void : cleanupTagger.release));

  // The busy slot is released by a finalizer, so interrupting the fiber frees it at
  // once instead of waiting for native work that may never settle.
  const exclusive = <A, E, R>(
    operation: string,
    effect: Effect.Effect<A, E, R>,
    blockedByDownload = () => Boolean(downloading),
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend<A, E | SpeechBusyError, R>(() => {
        if (closing || activeOperation || blockedByDownload())
          return Effect.fail(new SpeechBusyError({ operation }));
        const gate = Promise.withResolvers<void>();
        activeOperation = gate.promise;
        return restore(effect).pipe(
          Effect.ensuring(releaseIfUnloaded),
          Effect.ensuring(
            Effect.sync(() => {
              if (activeOperation === gate.promise) activeOperation = undefined;
              scheduleUnload();
              gate.resolve();
            }),
          ),
        );
      }),
    );

  const readSettings = (operation: string) =>
    serverSettings.getSettings.pipe(
      Effect.tap((settings) =>
        Effect.sync(() => {
          if (settings.speechModelId !== autoCpuModel || settings.speechAcceleration !== "auto")
            autoCpuModel = undefined;
          if (unloadTimeout !== settings.speechModelUnloadTimeout) {
            unloadTimeout = settings.speechModelUnloadTimeout;
            scheduleUnload();
          }
        }),
      ),
      Effect.mapError((cause) => new SpeechOperationError({ operation, cause })),
    );

  const writeSettings = (
    operation: string,
    patch: Parameters<ServerSettings.ServerSettingsService["Service"]["updateSettings"]>[0],
  ) =>
    serverSettings
      .updateSettings(patch)
      .pipe(Effect.mapError((cause) => new SpeechOperationError({ operation, cause })));

  const currentStatus = Effect.fn("SpeechService.currentStatus")(function* (
    settings: SettingsSnapshot,
  ): Effect.fn.Return<EnvironmentSpeechStatus> {
    if (unsupportedReason) return { supported: false, reason: unsupportedReason };
    const definition = selectedModel(settings);
    const ready = yield* store.isReady(definition);
    const gpuDevices = yield* discoverGpuDevices.pipe(Effect.orElseSucceed(() => []));
    const autoUsesCpu =
      gpuDevices.length === 0 ||
      autoCpuModel === definition.id ||
      (loadedModelId === definition.id &&
        loadedAcceleration === "auto" &&
        model?.backend.toLowerCase() === "cpu");
    return {
      supported: true,
      state: activeTranscriptions > 0 ? "transcribing" : ready ? "ready" : "missing-model",
      modelId: definition.id,
      model: definition.name,
      size: definition.size,
      supportsStreaming: definition.supportsStreaming,
      supportsBufferedStreaming: true,
      supportsModelLinking: true,
      supportsStreamPcm16: true,
      supportsConcurrentPreparation: true,
      supportsTranslation: definition.supportsTranslation,
      languages: definition.languages,
      supportsLanguageDetection: definition.supportsLanguageDetection,
      acceleration: settings.speechAcceleration,
      benchmarkTier:
        settings.speechAcceleration === "cpu" ||
        (settings.speechAcceleration === "auto" && autoUsesCpu)
          ? "cpu"
          : "accelerated",
      modelUnloadTimeout: settings.speechModelUnloadTimeout,
      modelLoadState: activeOperation || loading ? "busy" : model ? "loaded" : "unloaded",
      gpuDevices,
    };
  });

  const listModels = Effect.fn("SpeechService.listModels")(function* (
    settings: SettingsSnapshot,
    includeBenchmarks: boolean,
  ): Effect.fn.Return<SpeechModels> {
    const selected = selectedModel(settings);
    const models = yield* Effect.forEach(
      SPEECH_MODELS,
      (definition) =>
        Effect.all([store.isReady(definition), store.linkedFrom(definition)]).pipe(
          Effect.map(([ready, linkedFrom]): EnvironmentSpeechModel => {
            const operation = downloading?.modelId === definition.id ? downloading : undefined;
            return {
              id: definition.id,
              name: definition.name,
              description: definition.description,
              size: definition.size,
              languages: definition.languages,
              accuracy: definition.accuracy,
              speed: definition.speed,
              ...(includeBenchmarks ? { benchmark: definition.benchmark } : {}),
              recommended: definition.recommended,
              supportsStreaming: definition.supportsStreaming,
              supportsLanguageDetection: definition.supportsLanguageDetection,
              supportsTranslation: definition.supportsTranslation,
              active: ready && selected.id === definition.id,
              state: operation
                ? operation.verifying
                  ? "verifying"
                  : "downloading"
                : ready
                  ? "installed"
                  : "downloadable",
              ...(operation ? { downloaded: operation.downloaded } : {}),
              ...(ready && linkedFrom ? { linkedFrom } : {}),
            };
          }),
        ),
      { concurrency: "unbounded" },
    );
    return { models };
  });

  const freshStatus = (operation: string) =>
    readSettings(operation).pipe(Effect.flatMap(currentStatus));
  const readModels = (includeBenchmarks: boolean) =>
    readSettings("model listing").pipe(
      Effect.flatMap((settings) => listModels(settings, includeBenchmarks)),
    );
  const modelsEffect = readModels(false);

  const requireSupported = Effect.suspend(() =>
    unsupportedReason
      ? Effect.fail(new SpeechUnsupportedPlatformError({ platform, architecture }))
      : Effect.void,
  );

  // English goes through the cleanup tagger when it is installed and answers in time; anything
  // else keeps the word-list filler removal. A live update never waits for the tagger to load.
  const cleanEnglish = Effect.fnUntraced(function* (
    heard: string,
    // Every part of a final text shares one deadline; a live update has none.
    input: { modelId: string; cue: string; terms: ReadonlyArray<string>; deadline?: number },
  ) {
    const text = capitalizePronoun(heard);
    const { cue, terms, deadline } = input;
    const asr = /parakeet/i.test(input.modelId) ? "parakeet" : "qwen3";
    // The correction cue is kept for the separately consented cleanup pass.
    const parts = countCue(text, cue) > 0 ? [{ text, literal: false }] : speechParts(text, terms);
    const cleaned: string[] = [];
    let complete = true;
    for (const part of parts) {
      const result = yield* cleanupTagger.clean({
        text: part.text,
        asr,
        terms,
        ...(deadline === undefined ? {} : { deadline }),
      });
      if (result === undefined) complete = false;
      if (part.literal)
        cleaned.push(
          result !== undefined && onlyDropsHesitations(part.text, result) ? result : part.text,
        );
      else if (result !== undefined && countCue(result, cue) === countCue(part.text, cue))
        cleaned.push(result);
      else cleaned.push(removeSpeechFillerWords(part.text, "en", cue));
    }
    const joined = cleaned
      .map((part) => part.trim())
      .filter(Boolean)
      .join(" ");
    return { text: joined, complete };
  });

  const finalizeTranscript = Effect.fn("SpeechService.finalizeTranscript")(function* (
    text: string,
    options: SpeechTranscriptionOptions,
    language: string | undefined,
    modelId: string,
    terms: ReadonlyArray<string>,
  ) {
    if (!options.speechRemoveFillerWords) return text.trim();
    const cue = options.speechCorrectionWord?.trim() ?? "";
    if (language?.split(/[-_]/, 1)[0]?.toLowerCase() === "en")
      return (yield* cleanEnglish(text, {
        modelId,
        cue,
        terms: [...(options.speechHints ?? []), ...terms, cue],
        deadline: now() + FINAL_BUDGET_MS,
      })).text;
    return removeSpeechFillerWords(text, language, options.speechCorrectionWord).trim();
  });

  // Prewarm: loads the selected model and Silero when installed. It holds no busy slot, so a
  // recording that starts meanwhile joins the same load instead of failing or loading twice.
  const prepareModel = Effect.gen(function* () {
    // Selection invalidates the old load before it saves the new model id.
    if (activeOperation) return yield* new SpeechBusyError({ operation: "model preparation" });
    const { signal } = lifetime;
    const settings = yield* readSettings("model preparation");
    yield* requireSupported;
    const definition = selectedModel(settings);
    if (closing || downloading?.modelId === definition.id) return;
    const modelPath = yield* installedModelPath(definition);
    const vadPath = yield* store.installedPath(SILERO_VAD);
    // The load and its deadline run in the service scope: a client that leaves must not abort a
    // load a recording may be waiting on, and a stalled load must still end.
    // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- The load outlives the request fiber by design.
    const stall = new AbortController();
    const load = yield* attempt("model preparation", () =>
      loadModel(
        modelPath,
        definition,
        AbortSignal.any([stall.signal, signal]),
        settings.speechAcceleration,
        vadPath,
        settings.speechModelUnloadTimeout,
      ),
    ).pipe(
      Effect.timeoutOrElse({
        duration: "2 minutes",
        orElse: () =>
          Effect.sync(() => stall.abort()).pipe(
            Effect.andThen(
              Effect.fail(
                new SpeechOperationError({
                  operation: "model preparation",
                  cause: new Cause.TimeoutError(),
                }),
              ),
            ),
          ),
      }),
      Effect.onError(() => (activeOperation ? Effect.void : releaseIfUnloaded)),
      Effect.forkIn(scope),
    );
    yield* Fiber.join(load).pipe(
      Effect.catchIf(
        () => signal.aborted,
        () => Effect.void,
      ),
    );
  }).pipe(Effect.withSpan("SpeechService.prepareModel"));

  const silenceModelPath = Effect.fn("SpeechService.silenceModelPath")(function* (
    loaded: LoadedModel,
    options: SpeechTranscriptionOptions,
    nativeStreaming: boolean,
  ) {
    if (!options.speechSilenceFiltering && (nativeStreaming || loaded.supportsLongForm))
      return undefined;
    return yield* acquireSilenceModel("recording");
  });

  const transcribe: SpeechService["Service"]["transcribe"] = Effect.fn("SpeechService.transcribe")(
    function* (audioBytes, options, encoding = "float32") {
      const settings = yield* readSettings("transcription");
      return yield* exclusive(
        "transcription",
        Effect.gen(function* () {
          yield* requireSupported;
          const definition = selectedModel(settings);
          const [modelPath, installedVadPath] = yield* Effect.all(
            [installedModelPath(definition), store.installedPath(SILERO_VAD)],
            { concurrency: "unbounded" },
          );
          // Bound decoded PCM16 to the same duration as a 1 GiB Float32 upload.
          const samples =
            encoding === "m4a"
              ? yield* decodeVoice(audioBytes, 512 * 1024 * 1024)
              : Option.some(audioBytes);
          if (Option.isNone(samples))
            return yield* new SpeechInvalidAudioError({
              byteLength: audioBytes.byteLength,
              message: "Invalid M4A audio.",
            });
          const pcm = yield* Effect.try({
            try: () => decodeSpeechPcm(samples.value, encoding === "m4a" ? "pcm16" : encoding),
            catch: (cause) => speechError("transcription", cause),
          });
          if (pcm.length === 0) return "";
          activeTranscriptions += 1;
          return yield* Effect.gen(function* () {
            const language = effectiveSpeechLanguage(definition, options.speechLanguage);
            const translateToEnglish =
              options.speechTranslateToEnglish &&
              definition.supportsTranslation &&
              language !== "en";
            const loaded = yield* Effect.tryPromise({
              try: (signal) =>
                loadModel(
                  modelPath,
                  definition,
                  AbortSignal.any([signal, lifetime.signal]),
                  settings.speechAcceleration,
                  installedVadPath,
                ),
              catch: (cause) => speechError("model preparation", cause),
            });
            const vadPath = yield* silenceModelPath(loaded, options, false);
            const customWords = normalizeSpeechCustomWords(options.speechCustomWords).terms;
            const recognitionWords = speechRecognitionWords(options.speechHints, customWords);
            // The vocabulary capability guarantees plain transcription, not translation.
            const vocabularyFor = (inference: LoadedModel) =>
              inference.supportsVocabulary && !translateToEnglish ? recognitionWords : [];
            const transcribeWith = (inference: LoadedModel) =>
              Effect.tryPromise({
                try: (signal) => {
                  // Interruption kills the isolated process; the next request reloads the model.
                  signal.addEventListener("abort", () => dropModel(inference), { once: true });
                  const hint = nativeSpeechLanguage(inference.languages, language);
                  return inference.transcribe(
                    pcm,
                    {
                      timestamps: "none",
                      ...(hint ? { language: hint } : {}),
                      ...(translateToEnglish
                        ? { task: "translate" as const, targetLanguage: "en" as const }
                        : {}),
                      ...(vocabularyFor(inference).length > 0
                        ? { vocabulary: recognitionWords }
                        : {}),
                    },
                    options.speechSilenceFiltering,
                    vadPath,
                  );
                },
                catch: (cause) => {
                  dropModel(inference);
                  return speechError("inference", cause);
                },
              });
            let inference = loaded;
            const result = yield* transcribeWith(loaded).pipe(
              Effect.catch((error) => {
                if (!canRetryOnCpu(settings.speechAcceleration, loaded)) return Effect.fail(error);
                return Effect.tryPromise({
                  try: (signal) =>
                    loadModel(
                      modelPath,
                      definition,
                      AbortSignal.any([signal, lifetime.signal]),
                      "cpu",
                    ),
                  catch: (cause) => speechError("model preparation", cause),
                }).pipe(
                  Effect.flatMap((cpu) => {
                    autoCpuModel = definition.id;
                    inference = cpu;
                    return transcribeWith(cpu);
                  }),
                );
              }),
            );
            const correct = makeSpeechTextCorrector(
              vocabularyFor(inference).length > 0 ? [] : customWords,
              options.speechCustomWords,
            );
            return yield* finalizeTranscript(
              correct(result.text),
              options,
              translateToEnglish ? "en" : language === "auto" ? undefined : language,
              definition.id,
              customWords,
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                activeTranscriptions -= 1;
              }),
            ),
          );
        }),
        () => downloading?.modelId === selectedModel(settings).id,
      );
    },
  );

  // Stream setup shares the public startStream span.
  const openStream = Effect.fnUntraced(function* (
    options: SpeechTranscriptionOptions,
    wire: SpeechStreamWire,
  ) {
    const operation = "streaming transcription";
    yield* requireSupported;
    const released = Promise.withResolvers<void>();
    // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Stream cancellation must abort native work independently of the caller fiber.
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);
    let finished = false;
    let finalBy: number | undefined;
    let closed = false;
    let started = false;
    let loaded: LoadedModel | undefined;
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (closing || activeOperation) return Effect.fail(new SpeechBusyError({ operation }));
        activeOperation = released.promise;
        activeTranscriptions += 1;
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          activeTranscriptions -= 1;
          if (activeOperation === released.promise) activeOperation = undefined;
          scheduleUnload();
          released.resolve();
        }),
    );
    yield* Effect.addFinalizer(() => releaseIfUnloaded);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        closed = true;
        if (!finished) {
          const dispose = Effect.promise(async () => {
            controller.abort();
            if (loaded) {
              forgetModel(loaded);
              await loaded.dispose();
            }
          });
          if (loaded && started) {
            yield* attempt("reset stream", () => loaded!.reset()).pipe(
              Effect.timeout("2500 millis"),
              Effect.catch(() => dispose),
            );
          } else {
            yield* dispose;
          }
        }
      }),
    );
    const settings = yield* readSettings(operation);
    const definition = selectedModel(settings);
    if (downloading?.modelId === definition.id) return yield* new SpeechBusyError({ operation });
    const language = effectiveSpeechLanguage(definition, options.speechLanguage);
    const customWords = normalizeSpeechCustomWords(options.speechCustomWords).terms;
    const recognitionWords = speechRecognitionWords(options.speechHints, customWords);
    let correct: (text: string) => string = (text) => text;
    const [modelPath, installedVadPath] = yield* Effect.all(
      [installedModelPath(definition), store.installedPath(SILERO_VAD)],
      { concurrency: "unbounded" },
    );
    let streamModel = yield* attempt(operation, () =>
      loadModel(modelPath, definition, signal, settings.speechAcceleration, installedVadPath),
    );
    loaded = streamModel;
    const vadPath = yield* silenceModelPath(streamModel, options, streamModel.supportsStreaming);
    let translateToEnglish = false;
    // Native streaming decoders ignore vocabulary, so a stream with dictionary terms decodes
    // the finished recording once more the way a batch transcription would. Hints alone
    // (sent with nearly every recording) are not worth a second decode.
    const finalPass = () =>
      streamModel.supportsStreaming &&
      !streamModel.rehears &&
      streamModel.supportsVocabulary &&
      customWords.length > 0;
    const finalVadPath = finalPass()
      ? yield* silenceModelPath(streamModel, options, false)
      : undefined;
    let nativeOptions: Parameters<LoadedModel["begin"]>[0] = { timestamps: "none" };
    const beginStream = async () => {
      translateToEnglish =
        options.speechTranslateToEnglish &&
        !streamModel.supportsStreaming &&
        streamModel.supportsTranslation &&
        language !== "en";
      const vocabulary =
        streamModel.supportsVocabulary && !translateToEnglish && recognitionWords.length
          ? recognitionWords
          : undefined;
      const hint = nativeSpeechLanguage(streamModel.languages, language);
      nativeOptions = {
        timestamps: "none",
        ...(hint ? { language: hint } : {}),
        ...(translateToEnglish ? { task: "translate", targetLanguage: "en" } : {}),
        ...(vocabulary ? { vocabulary } : {}),
      };
      await streamModel.begin(nativeOptions, options.speechSilenceFiltering, vadPath);
      // Live rehearing already has the phrase's context. Matching by sound as well would rewrite
      // everyday words, such as "like" for the term "lakh", so only listed spellings change.
      const bySound = vocabulary || streamModel.rehears ? [] : customWords;
      correct = makeSpeechTextCorrector(bySound, options.speechCustomWords);
      started = true;
    };
    // For short English dictations keep at most 20 s (1.22 MiB of 16 kHz PCM)
    // available for an ID check. Dictionary and CPU fallback retention are independent.
    let canCheckId =
      streamModel.supportsStreaming &&
      !streamModel.rehears &&
      /parakeet/i.test(definition.id) &&
      language === "en" &&
      options.speechRemoveFillerWords &&
      !customWords.length;
    let sampleCount = 0;
    const received: Float32Array[] = [];
    let retriedOnCpu = false;
    const shouldRetainForRetry = () =>
      !retriedOnCpu && canRetryOnCpu(settings.speechAcceleration, streamModel);
    const recoverOnCpu = async (cause: unknown) => {
      started = false;
      if (closed || signal.aborted || retriedOnCpu) throw cause;
      if (!canRetryOnCpu(settings.speechAcceleration, streamModel)) throw cause;
      retriedOnCpu = true;
      forgetModel(streamModel);
      await streamModel.dispose();
      if (closed || signal.aborted) throw cause;
      streamModel = await loadModel(modelPath, definition, signal, "cpu", installedVadPath);
      autoCpuModel = definition.id;
      loaded = streamModel;
      await beginStream();
      let update: Awaited<ReturnType<LoadedModel["feed"]>> | undefined;
      const replay =
        finalPass() || canCheckId ? [...received] : received.splice(0, received.length);
      for (const chunk of replay) {
        if (closed || signal.aborted) throw new Error("Speech stream is closed.");
        update = await streamModel.feed(chunk);
      }
      return update;
    };
    yield* attempt(operation, async () => {
      try {
        await beginStream();
      } catch (cause) {
        await recoverOnCpu(cause);
      }
    });
    if (options.speechRemoveFillerWords && language?.split(/[-_]/, 1)[0]?.toLowerCase() === "en") {
      yield* cleanupTagger.prepare;
    }
    const cue = options.speechCorrectionWord?.trim() ?? "";
    const preview =
      options.speechRemoveFillerWords && language === "en"
        ? makeLivePreview((text) =>
            cleanEnglish(text, {
              modelId: definition.id,
              cue,
              terms: [...(options.speechHints ?? []), ...customWords, cue],
              ...(finalBy === undefined ? {} : { deadline: finalBy }),
            }),
          )
        : undefined;
    let busy = false;
    // Client revisions stay monotonic across a native restart, whose own counter resets.
    let revisionBase = 0;
    let lastNativeRevision = 0;
    let lastRawCommitted = "";
    let lastCorrectedCommitted = "";
    const run = <A>(work: () => Promise<A>) =>
      attempt(operation, async () => {
        if (busy || finished || closed || !started || signal.aborted)
          throw new Error("Speech stream is not ready.");
        busy = true;
        try {
          return await work();
        } finally {
          busy = false;
        }
      });
    return {
      feed: (bytes: Uint8Array) =>
        run(async () => {
          if (bytes.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES)
            throw new SpeechInvalidAudioError({
              byteLength: bytes.byteLength,
              message: "Speech stream audio limit exceeded.",
            });
          const pcm = decodeSpeechPcm(bytes, wire.audioEncoding);
          sampleCount += pcm.length;
          if (canCheckId && sampleCount > 20 * 16_000) {
            canCheckId = false;
            if (!finalPass() && !shouldRetainForRetry()) received.length = 0;
          }
          if (finalPass() || canCheckId || shouldRetainForRetry()) received.push(pcm);
          let update: Awaited<ReturnType<LoadedModel["feed"]>> | undefined;
          try {
            update = await streamModel.feed(pcm);
          } catch (cause) {
            update = await recoverOnCpu(cause);
            revisionBase += lastNativeRevision;
            lastNativeRevision = 0;
            lastRawCommitted = "";
            lastCorrectedCommitted = "";
          }
          if (update) lastNativeRevision = update.revision;
          if (wire.partialText && update?.text) {
            if (update.text.committed !== lastRawCommitted) {
              lastRawCommitted = update.text.committed;
              lastCorrectedCommitted = correct(update.text.committed);
            }
          }
          const revision = revisionBase + (update?.revision ?? lastNativeRevision);
          if (!wire.partialText || !update?.text) return { revision, text: null };
          return {
            revision,
            text: {
              committed: lastCorrectedCommitted,
              tentative: correct(update.text.tentative),
            },
          };
        }).pipe(
          Effect.filterOrElse(
            ({ text }) => !preview || !text || countCue(text.committed + text.tentative, cue) > 0,
            (update) =>
              preview!.update(update.text!).pipe(Effect.map((text) => ({ ...update, text }))),
          ),
        ),
      finish: run(async () => {
        let text: string;
        try {
          text = await streamModel.finish().catch(async (cause: unknown) => {
            await recoverOnCpu(cause);
            if (closed || signal.aborted) throw cause;
            return streamModel.finish();
          });
        } catch (cause) {
          started = false;
          throw cause;
        }
        const id =
          canCheckId &&
          received.length &&
          !countCue(text, options.speechCorrectionWord?.trim() ?? "")
            ? findIdRepair(text)
            : undefined;
        if (text && (finalPass() || id)) {
          const recording = new Float32Array(
            received.reduce((sum, chunk) => sum + chunk.length, 0),
          );
          let offset = 0;
          for (const chunk of received.splice(0, received.length)) {
            recording.set(chunk, offset);
            offset += chunk.length;
          }
          const inference = streamModel;
          text = await inference
            .transcribe(
              recording,
              nativeOptions,
              options.speechSilenceFiltering,
              // A CPU fallback can turn the final pass on after the recording opened.
              id ? vadPath : (finalVadPath ?? vadPath),
            )
            .then(
              (result) => (id ? restoreRepeatedDigit(text, id, result.text) : result.text || text),
              () => {
                // The streamed text stands; a model that failed a run is not reused.
                dropModel(inference);
                return text;
              },
            );
        }
        received.length = 0;
        finished = true;
        finalBy = now() + FINAL_BUDGET_MS;
        return correct(text);
      }).pipe(
        Effect.flatMap((text) =>
          preview
            ? preview.finish(text)
            : finalizeTranscript(
                text,
                options,
                translateToEnglish ? "en" : language === "auto" ? undefined : language,
                definition.id,
                customWords,
              ),
        ),
      ),
    };
  });

  return SpeechService.of({
    status: freshStatus("status"),
    models: readModels,
    prepareModel,
    unloadModel: Effect.fn("SpeechService.unloadModel")(() =>
      exclusive(
        "model unload",
        requireSupported.pipe(
          Effect.andThen(attempt("model unload", unloadModel)),
          Effect.uninterruptible,
        ),
        () => false,
      ),
    ),
    transcribe,
    startStream: Effect.fn("SpeechService.startStream")(function* (
      options,
      wire = DEFAULT_STREAM_WIRE,
    ) {
      const session = yield* Scope.fork(yield* Effect.scope);
      return yield* openStream(options, wire).pipe(
        Scope.provide(session),
        Effect.onError((cause) => Scope.close(session, Exit.failCause(cause))),
      );
    }),
    downloadModel: Effect.fn("SpeechService.downloadModel")(function* (modelId) {
      yield* requireSupported;
      const cancelled = yield* download(modelId).pipe(
        Effect.as(false),
        Effect.catchTags({ SpeechDownloadCancelledError: () => Effect.succeed(true) }),
      );
      return { ...(yield* modelsEffect), cancelled };
    }),
    selectModel: Effect.fn("SpeechService.selectModel")((modelId) =>
      exclusive(
        "model selection",
        Effect.gen(function* () {
          const definition = getSpeechModel(modelId);
          if (!definition || !(yield* store.isReady(definition)))
            return yield* new SpeechModelNotFoundError({ modelId });
          yield* attempt("model selection", unloadModel);
          yield* writeSettings("model selection", { speechModelId: modelId });
        }),
        () => downloading?.modelId === modelId,
      ).pipe(Effect.andThen(modelsEffect)),
    ),
    cancelDownload: Effect.fn("SpeechService.cancelDownload")((modelId) =>
      Effect.suspend(() =>
        downloading?.modelId === modelId
          ? Deferred.await(downloading.fiber).pipe(Effect.flatMap(Fiber.interrupt))
          : Effect.void,
      ).pipe(Effect.andThen(modelsEffect)),
    ),
    removeModel: Effect.fn("SpeechService.removeModel")((modelId) =>
      exclusive(
        "model removal",
        Effect.gen(function* () {
          const settings = yield* readSettings("model removal");
          const definition = getSpeechModel(modelId);
          if (!definition) return yield* new SpeechModelNotFoundError({ modelId });
          yield* attempt("model removal", async () => {
            await loading?.catch(() => undefined);
            if (loadedModelId === modelId) await disposeModel();
          });
          yield* store
            .remove(definition)
            .pipe(Effect.mapError((cause) => speechError("model removal", cause)));
          if (selectedModel(settings).id !== modelId) return;
          const candidates = yield* Effect.forEach(
            SPEECH_MODELS.filter((candidate) => candidate.id !== modelId),
            (candidate) =>
              store.isReady(candidate).pipe(Effect.map((ready) => ({ candidate, ready }))),
            { concurrency: "unbounded" },
          );
          const replacement = candidates.find(({ ready }) => ready)?.candidate;
          if (replacement) yield* writeSettings("model removal", { speechModelId: replacement.id });
        }),
      ).pipe(Effect.andThen(modelsEffect)),
    ),
    linkModels: Effect.fn("SpeechService.linkModels")(function* (source) {
      yield* requireSupported;
      const settings = yield* readSettings("model linking");
      const linked = yield* exclusive(
        "model linking",
        store
          .link(SPEECH_MODELS, source)
          .pipe(Effect.mapError((cause) => speechError("model linking", cause))),
      );
      const first = linked[0]?.id;
      if (first === undefined) return yield* new SpeechModelUnmatchedError({ source });
      if (!(yield* store.isReady(selectedModel(settings))))
        yield* writeSettings("model linking", { speechModelId: first });
      return yield* modelsEffect;
    }),
    updateAcceleration: Effect.fn("SpeechService.updateAcceleration")((acceleration) =>
      writeSettings("acceleration update", { speechAcceleration: acceleration }).pipe(
        Effect.andThen(freshStatus("acceleration update")),
      ),
    ),
    updateModelUnloadTimeout: Effect.fn("SpeechService.updateModelUnloadTimeout")((timeout) =>
      writeSettings("model unload timeout update", { speechModelUnloadTimeout: timeout }).pipe(
        Effect.andThen(freshStatus("model unload timeout update")),
      ),
    ),
  });
});

export const layer = Layer.effect(SpeechService, make);

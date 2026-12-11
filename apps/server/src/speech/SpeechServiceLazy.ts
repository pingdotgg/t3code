import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import type * as SpeechServiceLive from "./SpeechServiceLive.ts";
import { SpeechOperationError, SpeechService } from "./SpeechServiceTag.ts";

type SpeechServiceLiveEnv = Layer.Services<typeof SpeechServiceLive.layerLive>;

let liveModulePromise: Promise<typeof SpeechServiceLive> | undefined;
const loadSpeechServiceLive = (): Promise<typeof SpeechServiceLive> =>
  (liveModulePromise ??= import("./SpeechServiceLive.ts").catch((error) => {
    liveModulePromise = undefined;
    throw error;
  }));

export const layer: Layer.Layer<SpeechService, never, SpeechServiceLiveEnv> = Layer.effect(
  SpeechService,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const services = yield* Effect.context<SpeechServiceLiveEnv>();
    const mutex = yield* Semaphore.make(1);
    let cached: SpeechService["Service"] | undefined;

    const load: Effect.Effect<SpeechService["Service"], SpeechOperationError> = mutex.withPermits(
      1,
    )(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (cached !== undefined) return cached;
          const mod = yield* Effect.tryPromise({
            try: loadSpeechServiceLive,
            catch: (cause) => new SpeechOperationError({ operation: "load speech service", cause }),
          });
          const built = yield* Layer.buildWithScope(mod.layerLive, scope).pipe(
            Effect.provideContext(services),
          );
          cached = Context.get(built, SpeechService);
          return cached;
        }),
      ),
    );

    return SpeechService.of({
      status: Effect.flatMap(load, (service) => service.status),
      models: Effect.fn("SpeechService.models")(function* (includeBenchmarks) {
        return yield* (yield* load).models(includeBenchmarks);
      }),
      downloadModel: Effect.fn("SpeechService.downloadModel")(function* (modelId) {
        return yield* (yield* load).downloadModel(modelId);
      }),
      selectModel: Effect.fn("SpeechService.selectModel")(function* (modelId) {
        return yield* (yield* load).selectModel(modelId);
      }),
      cancelDownload: Effect.fn("SpeechService.cancelDownload")(function* (modelId) {
        return yield* (yield* load).cancelDownload(modelId);
      }),
      removeModel: Effect.fn("SpeechService.removeModel")(function* (modelId) {
        return yield* (yield* load).removeModel(modelId);
      }),
      linkModels: Effect.fn("SpeechService.linkModels")(function* (source) {
        return yield* (yield* load).linkModels(source);
      }),
      prepareModel: Effect.flatMap(load, (service) => service.prepareModel),
      unloadModel: Effect.fn("SpeechService.unloadModel")(function* () {
        if (cached === undefined) return;
        return yield* cached.unloadModel();
      }),
      transcribe: Effect.fn("SpeechService.transcribe")(function* (pcmBytes, options) {
        return yield* (yield* load).transcribe(pcmBytes, options);
      }),
      startStream: Effect.fn("SpeechService.startStream")(function* (options) {
        return yield* (yield* load).startStream(options);
      }),
      updateAcceleration: Effect.fn("SpeechService.updateAcceleration")(function* (acceleration) {
        return yield* (yield* load).updateAcceleration(acceleration);
      }),
      updateModelUnloadTimeout: Effect.fn("SpeechService.updateModelUnloadTimeout")(
        function* (timeout) {
          return yield* (yield* load).updateModelUnloadTimeout(timeout);
        },
      ),
    });
  }),
);

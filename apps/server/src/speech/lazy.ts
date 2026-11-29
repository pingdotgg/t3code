import * as Stream from "effect/Stream";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RcRef from "effect/RcRef";
import { SpeechService } from "./SpeechServiceContract.ts";
import { CloudSpeech } from "./CloudSpeechContract.ts";
import { SpeechPostProcessing } from "./SpeechPostProcessingContract.ts";

// Untraced proxies preserve the implementation methods' existing operation spans.
export const layerSpeechService = Layer.effect(
  SpeechService,
  Effect.gen(function* () {
    const ref = yield* RcRef.make({
      acquire: Effect.gen(function* () {
        const speech = yield* Effect.promise(() => import("./SpeechService.ts"));
        const store = yield* Effect.promise(() => import("./SpeechModelStore.ts"));
        return Context.get(
          yield* Layer.build(speech.layer.pipe(Layer.provide(store.layer))),
          SpeechService,
        );
      }),
      idleTimeToLive: Infinity,
    });
    // Keep initialized resources until the server scope closes.
    const ensure = RcRef.get(ref).pipe(Effect.scoped);
    return SpeechService.of({
      status: ensure.pipe(Effect.flatMap((service) => service.status)),
      prepareModel: ensure.pipe(Effect.flatMap((service) => service.prepareModel)),
      models: Effect.fnUntraced(function* (includeBenchmarks) {
        return yield* (yield* ensure).models(includeBenchmarks);
      }),
      downloadModel: Effect.fnUntraced(function* (modelId) {
        return yield* (yield* ensure).downloadModel(modelId);
      }),
      selectModel: Effect.fnUntraced(function* (modelId) {
        return yield* (yield* ensure).selectModel(modelId);
      }),
      cancelDownload: Effect.fnUntraced(function* (modelId) {
        return yield* (yield* ensure).cancelDownload(modelId);
      }),
      removeModel: Effect.fnUntraced(function* (modelId) {
        return yield* (yield* ensure).removeModel(modelId);
      }),
      linkModels: Effect.fnUntraced(function* (source) {
        return yield* (yield* ensure).linkModels(source);
      }),
      unloadModel: Effect.fnUntraced(function* () {
        return yield* (yield* ensure).unloadModel();
      }),
      transcribe: Effect.fnUntraced(function* (pcm, options) {
        return yield* (yield* ensure).transcribe(pcm, options);
      }),
      startStream: Effect.fnUntraced(function* (options) {
        return yield* (yield* ensure).startStream(options);
      }),
      updateAcceleration: Effect.fnUntraced(function* (acceleration) {
        return yield* (yield* ensure).updateAcceleration(acceleration);
      }),
      updateModelUnloadTimeout: Effect.fnUntraced(function* (timeout) {
        return yield* (yield* ensure).updateModelUnloadTimeout(timeout);
      }),
    });
  }),
);

export const layerCloudSpeech = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const ref = yield* RcRef.make({
      acquire: Effect.gen(function* () {
        const cloud = yield* Effect.promise(() => import("./CloudSpeech.ts"));
        return Context.get(yield* Layer.build(cloud.layer), CloudSpeech);
      }),
      idleTimeToLive: Infinity,
    });
    // Keep initialized resources until the server scope closes.
    const ensure = RcRef.get(ref).pipe(Effect.scoped);
    return CloudSpeech.of({
      synthesisModels: Effect.fnUntraced(function* (provider) {
        return yield* (yield* ensure).synthesisModels(provider);
      }),
      stream: (provider, request) =>
        Stream.unwrap(ensure.pipe(Effect.map((service) => service.stream(provider, request)))),
      configured: ensure.pipe(Effect.flatMap((service) => service.configured)),
      models: ensure.pipe(Effect.flatMap((service) => service.models)),
      setKey: Effect.fnUntraced(function* (provider, key) {
        return yield* (yield* ensure).setKey(provider, key);
      }),
      transcribe: Effect.fnUntraced(function* (provider, pcm, options, model) {
        return yield* (yield* ensure).transcribe(provider, pcm, options, model);
      }),
    });
  }),
);

export const layerSpeechPostProcessing = Layer.effect(
  SpeechPostProcessing,
  Effect.gen(function* () {
    const ref = yield* RcRef.make({
      acquire: Effect.gen(function* () {
        const processing = yield* Effect.promise(() => import("./postProcessing.ts"));
        return Context.get(yield* Layer.build(processing.layer), SpeechPostProcessing);
      }),
      idleTimeToLive: Infinity,
    });
    // Keep initialized resources until the server scope closes.
    const ensure = RcRef.get(ref).pipe(Effect.scoped);
    return SpeechPostProcessing.of({
      process: Effect.fnUntraced(function* (input) {
        return yield* (yield* ensure).process(input);
      }),
    });
  }),
);

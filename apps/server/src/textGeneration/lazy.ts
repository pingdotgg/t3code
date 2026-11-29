import * as Scope from "effect/Scope";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";

import * as LazyResource from "../LazyResource.ts";
import { TextGeneration, TextGenerators } from "./TextGenerationDefinition.ts";

/** Text generation pulls in every provider-specific prompt and transport only when called. */
export const layer = Layer.fromBuildMemo((memoMap, scope) =>
  Effect.gen(function* () {
    const { get: getContext } = yield* LazyResource.make(
      Effect.gen(function* () {
        const live = yield* Effect.promise(() => import("./TextGeneration.ts"));
        const scope = yield* Effect.scope;
        return yield* Layer.buildWithMemoMap(live.layer, memoMap, scope).pipe(Effect.orDie);
      }),
    );
    const get = Effect.map(getContext, (context) => Context.get(context, TextGeneration));
    const generators = Effect.map(getContext, (context) => Context.get(context, TextGenerators));
    const generation = TextGeneration.of({
      generateCommitMessage: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.generateCommitMessage(...args));
      }),
      generatePrContent: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.generatePrContent(...args));
      }),
      generateBranchName: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.generateBranchName(...args));
      }),
      generateThreadTitle: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.generateThreadTitle(...args));
      }),
      generateReviewGuide: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.generateReviewGuide(...args));
      }),
      generateTranscriptionPostProcessing: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) =>
          service.generateTranscriptionPostProcessing(...args),
        );
      }),
    });
    return Context.make(TextGeneration, generation).pipe(
      Context.add(
        TextGenerators,
        TextGenerators.of({
          runner: Effect.fnUntraced(function* (...args) {
            return yield* Effect.flatMap(generators, (service) => service.runner(...args));
          }),
          listModels: Effect.fnUntraced(function* (...args) {
            return yield* Effect.flatMap(generators, (service) => service.listModels(...args));
          }),
        }),
      ),
    );
  }).pipe(Effect.provideService(Scope.Scope, scope)),
);

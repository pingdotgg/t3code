import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import type { TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as LazyResource from "../LazyResource.ts";

/** Provider status can be hydrated without importing its prompt and text-generation implementation. */
export const make = Effect.fn("Provider.lazyTextGeneration.make")(function* <
  E extends TextGenerationError,
  R,
>(initialize: Effect.Effect<ProviderTextGeneration, E, R>) {
  const { get } = yield* LazyResource.make(initialize);
  return {
    generateTranscriptionPostProcessing: Effect.fnUntraced(function* (...args) {
      return yield* Effect.flatMap(get, (service) =>
        service.generateTranscriptionPostProcessing(...args),
      );
    }),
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
  } satisfies ProviderTextGeneration;
});

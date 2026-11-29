import * as Effect from "effect/Effect";
import * as Cache from "./Cache.ts";

export const batchSize = 256;

export const run = Effect.fn("TaskCache.cleanup")(function* () {
  const cache = yield* Cache.Cache;
  // Probe one batch first so idle minute crons do not burn 3x D1 queries;
  // when a full batch is claimed, drain two more concurrently under D1's 1,000-query limit.
  const firstClaimed = yield* cache.cleanup;
  if (typeof firstClaimed === "number" && firstClaimed < batchSize) return;
  yield* Effect.all([cache.cleanup, cache.cleanup], {
    concurrency: 2,
    discard: true,
  });
});

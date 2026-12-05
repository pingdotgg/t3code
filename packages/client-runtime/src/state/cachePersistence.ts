import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import * as Persistence from "../platform/persistence.ts";

// Do not debounce upstream: its consumer can retain an older snapshot during a save.
export const runCachePersistence = Effect.fn("runCachePersistence")(function* <A, E, R>(
  queue: Queue.Queue<A>,
  persist: (value: A) => Effect.Effect<void, E, R>,
) {
  const firstSaveDelay = yield* Persistence.FirstCacheSaveDelay;
  let next = yield* Queue.take(queue);
  yield* Effect.sleep(firstSaveDelay);
  next = Option.getOrElse(yield* Queue.poll(queue), () => next);
  while (true) {
    yield* persist(next);
    yield* Effect.sleep("10 seconds");
    next = yield* Queue.take(queue);
  }
});

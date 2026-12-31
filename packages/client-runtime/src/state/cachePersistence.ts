import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

/**
 * For caches every environment saves once it is live. At launch those saves all encode at the same
 * time, right when the first screen draws and slower environments still connect.
 */
export const SAVE_AFTER_LAUNCH = "4 seconds";

// Do not debounce upstream: its consumer can retain an older snapshot during a save.
export const runCachePersistence = Effect.fn("runCachePersistence")(function* <A, E, R>(
  queue: Queue.Queue<A>,
  persist: (value: A) => Effect.Effect<void, E, R>,
  interval: Duration.Input = "10 seconds",
  firstAfter: Duration.Input = "500 millis",
) {
  let next = yield* Queue.take(queue);
  yield* Effect.sleep(firstAfter);
  next = Option.getOrElse(yield* Queue.poll(queue), () => next);
  while (true) {
    yield* persist(next);
    yield* Effect.sleep(interval);
    next = yield* Queue.take(queue);
  }
});

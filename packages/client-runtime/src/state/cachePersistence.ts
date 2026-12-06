import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

// Do not debounce upstream: its consumer can retain an older snapshot during a save.
export const runCachePersistence = Effect.fn("runCachePersistence")(function* <A, E, R>(
  queue: Queue.Queue<A>,
  persist: (value: A) => Effect.Effect<void, E, R>,
  options?: {
    readonly isCurrent?: (value: A) => boolean;
  },
) {
  const isCurrent = options?.isCurrent ?? (() => true);
  let next: A | undefined = yield* Queue.take(queue);
  yield* Effect.sleep("500 millis");
  next = Option.getOrElse(yield* Queue.poll(queue), () => next);
  while (true) {
    let persisted = false;
    if (next !== undefined && isCurrent(next)) {
      yield* persist(next);
      persisted = true;
    }
    next = undefined;
    if (persisted) {
      yield* Effect.sleep("10 seconds");
    }
    next = yield* Queue.take(queue);
  }
});

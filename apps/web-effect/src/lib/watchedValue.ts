import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** A value set synchronously (from a DOM callback or a finalizer) that streams to its watchers. */
export interface WatchedValue<A> {
  readonly get: () => A;
  readonly set: (next: A) => void;
  /** The current value, then each change. */
  readonly changes: Stream.Stream<A>;
}

export function watchedValue<A>(initial: A): WatchedValue<A> {
  let current = initial;
  const listeners = new Set<(value: A) => void>();
  return {
    get: () => current,
    set: (next) => {
      current = next;
      for (const listener of listeners) listener(next);
    },
    changes: Stream.callback<A>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (value: A) => Queue.offerUnsafe(queue, value);
          listeners.add(listener);
          Queue.offerUnsafe(queue, current);
          return listener;
        }),
        (listener) => Effect.sync(() => listeners.delete(listener)),
      ),
    ),
  };
}

import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const listeners = new Set<() => void>();

/**
 * Checks every connection as a return to the app does. For work that needs one now: Android thaws
 * a frozen app for a background task without an app state change, and a send may be waiting.
 */
export function wakeBackgroundConnections(): void {
  for (const listener of listeners) listener();
}

export const backgroundWakeups: Stream.Stream<"application-active-probe"> = Stream.callback(
  (queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = () => void Queue.offerUnsafe(queue, "application-active-probe");
        listeners.add(listener);
        return listener;
      }),
      (listener) => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid),
);

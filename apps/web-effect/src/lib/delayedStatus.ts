import {
  delayedStatusDeadline,
  type DelayedStatusState,
  shownDelayedStatus,
  stepDelayedStatus,
} from "@t3tools/client-runtime/delayed-status";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

// One stream follows one subject, so the state machine's key never changes.
const KEY = "";

/**
 * apps/web useDelayedStatus over a stream: a status shows only once it has held for a moment,
 * then stays shown for a minimum time, so a quick sync never flashes a line.
 */
export const delayedStatus = <A, E, R>(
  source: Stream.Stream<A | null, E, R>,
): Stream.Stream<A | null, E, R> =>
  Stream.unwrap(
    Effect.map(Ref.make<DelayedStatusState<A> | null>(null), (state) => {
      const step = (value: A | null): Stream.Stream<A | null> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const previous = yield* Ref.get(state);
            const deadline = previous === null ? null : delayedStatusDeadline(previous);
            const next = stepDelayedStatus(
              previous,
              { key: KEY, value, deadlinePassed: deadline !== null && deadline <= now },
              () => now,
            );
            yield* Ref.set(state, next);
            const shown = Stream.succeed(shownDelayedStatus(next, KEY));
            const nextDeadline = delayedStatusDeadline(next);
            return nextDeadline === null || nextDeadline <= now
              ? shown
              : Stream.concat(
                  shown,
                  Stream.unwrap(Effect.as(Effect.sleep(nextDeadline - now), step(value))),
                );
          }),
        );
      return source.pipe(Stream.switchMap(step), Stream.changes);
    }),
  );

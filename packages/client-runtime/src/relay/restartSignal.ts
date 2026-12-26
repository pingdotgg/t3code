import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** Starts running requests over, for ones a suspension may have lost. Callers keep waiting. */
export const makeRestartSignal = () => {
  let current = Deferred.makeUnsafe<void>();
  return {
    restart: Effect.suspend(() => {
      const fired = current;
      current = Deferred.makeUnsafe<void>();
      return Deferred.succeed(fired, undefined).pipe(Effect.asVoid);
    }),
    // Untraced: the request has its own span.
    restartable: Effect.fnUntraced(function* <A, E, R>(request: Effect.Effect<A, E, R>) {
      while (true) {
        const result = yield* Effect.raceFirst(
          Effect.asSome(request),
          Deferred.await(current).pipe(Effect.as(Option.none<A>())),
        );
        if (Option.isSome(result)) return result.value;
      }
    }),
  };
};

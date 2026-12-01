import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * One run of `lookup(key)` per key, however many read it: each reader gets the latest value,
 * then each new one, and fails as the run did. The run stops `idleTimeToLive` after its last
 * reader leaves; a failed run stays failed until then, as a failed atom stays until dropped.
 */
export const make = Effect.fn("SharedSubscriptions.make")(function* <K, A, E, R>(options: {
  readonly lookup: (key: K) => Stream.Stream<A, E, R>;
  readonly idleTimeToLive: Duration.Input;
}) {
  const runs = yield* RcMap.make({
    lookup: Effect.fn("SharedSubscriptions.run")(function* (key: K) {
      const latest = yield* SubscriptionRef.make(Option.none<Exit.Exit<A, E>>());
      yield* options.lookup(key).pipe(
        Stream.runForEach((value) => SubscriptionRef.set(latest, Option.some(Exit.succeed(value)))),
        Effect.catchCause((cause) =>
          SubscriptionRef.set(latest, Option.some(Exit.failCause(cause))),
        ),
        Effect.forkScoped,
      );
      return latest;
    }),
    idleTimeToLive: options.idleTimeToLive,
  });
  return (key: K) =>
    Stream.unwrap(Effect.map(RcMap.get(runs, key), SubscriptionRef.changes)).pipe(
      Stream.filterMap((latest) =>
        Option.match(latest, { onNone: () => Result.failVoid, onSome: Result.succeed }),
      ),
      Stream.mapEffect((exit) => exit),
    );
});

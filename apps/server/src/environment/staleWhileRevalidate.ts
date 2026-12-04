import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";

const REFRESH_TIMEOUT = Duration.seconds(30);

type Entry<A> =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Scanning"; readonly scan: Deferred.Deferred<A> }
  | {
      readonly _tag: "Ready";
      readonly value: A;
      readonly expiresAtNanos: bigint;
      readonly refresh: Deferred.Deferred<void> | undefined;
    };

// Shared scans survive caller cancellation; monotonic TTL bounds cache age.
// Warm reads return stale data while a scope-owned, bounded refresh runs;
// `settled` waits for that refresh, so a caller served stale data can follow up.
export const makeStaleWhileRevalidate = Effect.fn("StaleWhileRevalidate.make")(function* <A>(
  discover: Effect.Effect<A>,
  ttl: Duration.Input,
) {
  const ttlNanos = Duration.toNanosUnsafe(Duration.fromInputUnsafe(ttl));
  const scope = yield* Effect.scope;
  const state = yield* Ref.make<Entry<A>>({ _tag: "Empty" });

  const settle = Effect.fn("StaleWhileRevalidate.settle")(function* (exit: Exit.Exit<A>) {
    const now = yield* Clock.monotonicTimeNanos;
    const previous = yield* Ref.getAndUpdate(state, (entry): Entry<A> =>
      Exit.isSuccess(exit)
        ? {
            _tag: "Ready",
            value: exit.value,
            expiresAtNanos: now + ttlNanos,
            refresh: undefined,
          }
        : entry._tag === "Ready"
          ? { ...entry, refresh: undefined }
          : { _tag: "Empty" },
    );
    if (previous._tag === "Ready" && previous.refresh !== undefined) {
      yield* Deferred.succeed(previous.refresh, undefined);
    }
  });
  const fork = (scan: Effect.Effect<unknown>) =>
    scan.pipe(Effect.ignoreCause({ log: true }), Effect.interruptible, Effect.forkIn(scope));
  const firstScan = (scan: Deferred.Deferred<A>) =>
    fork(
      discover.pipe(
        Effect.onExit((exit) => settle(exit).pipe(Effect.andThen(Deferred.done(scan, exit)))),
      ),
    );
  const refresh = fork(discover.pipe(Effect.onExit(settle), Effect.timeoutOption(REFRESH_TIMEOUT)));

  const read = Effect.gen(function* () {
    const now = yield* Clock.monotonicTimeNanos;
    // Claiming a scan and starting it are one uninterruptible step: a caller
    // interrupted between them would leave a claimed scan that never runs.
    const result = yield* Ref.modify(
      state,
      (entry): readonly [readonly [Effect.Effect<unknown>, Effect.Effect<A>], Entry<A>] => {
        switch (entry._tag) {
          case "Empty": {
            const scan = Deferred.makeUnsafe<A>();
            return [[firstScan(scan), Deferred.await(scan)], { _tag: "Scanning", scan }];
          }
          case "Scanning":
            return [[Effect.void, Deferred.await(entry.scan)], entry];
          case "Ready":
            return entry.refresh !== undefined || entry.expiresAtNanos > now
              ? [[Effect.void, Effect.succeed(entry.value)], entry]
              : [
                  [refresh, Effect.succeed(entry.value)],
                  { ...entry, refresh: Deferred.makeUnsafe<void>() },
                ];
        }
      },
    ).pipe(
      Effect.flatMap(([start, result]) => Effect.as(start, result)),
      Effect.uninterruptible,
    );
    return yield* result;
  });

  const settled = Effect.gen(function* () {
    const entry = yield* Ref.get(state);
    if (entry._tag !== "Ready" || entry.refresh === undefined) return yield* read;
    yield* Deferred.await(entry.refresh);
    const next = yield* Ref.get(state);
    return next._tag === "Ready" ? next.value : entry.value;
  });

  return { read, settled };
});

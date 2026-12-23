import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

const CALM_AFTER_MILLIS = 10_000;

type LoadKind = "list" | "thread";

/** What the user waits for: threads they opened, and thread lists that catch up. */
export class ForegroundLoads extends Context.Service<
  ForegroundLoads,
  {
    readonly report: (kind: LoadKind, key: string, loading: boolean) => Effect.Effect<void>;
    /**
     * Runs one background download at a time, once nothing has loaded for a while. None when an
     * opened thread needed the connection first and stopped it.
     */
    readonly whenCalm: <A, E, R>(
      download: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E, R>;
  }
>()("@t3tools/client-runtime/state/foregroundLoads") {}

const make = Effect.gen(function* () {
  const loading = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set());
  const turn = yield* Semaphore.make(1);
  const threadPrefix = "thread:" satisfies `${LoadKind}:`;
  // A phone that slept through the wait ends it the moment the user returns, when every connection
  // is busy, so a wait that took too long by the clock starts over.
  const stayCalm = Effect.gen(function* () {
    for (;;) {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Effect.sleep(CALM_AFTER_MILLIS);
      if ((yield* Clock.currentTimeMillis) - startedAt < 2 * CALM_AFTER_MILLIS) return;
    }
  });
  const calm = SubscriptionRef.changes(loading).pipe(
    Stream.map((keys) => keys.size === 0),
    Stream.changes,
    Stream.switchMap((quiet) => (quiet ? Stream.fromEffect(stayCalm) : Stream.never)),
    Stream.runHead,
  );
  const threadOpened = SubscriptionRef.changes(loading).pipe(
    Stream.filter((keys) => [...keys].some((key) => key.startsWith(threadPrefix))),
    Stream.runHead,
  );
  return ForegroundLoads.of({
    report: Effect.fnUntraced(function* (kind, key, isLoading) {
      yield* SubscriptionRef.update(loading, (keys) => {
        const entry = `${kind}:${key}`;
        if (keys.has(entry) === isLoading) return keys;
        const next = new Set(keys);
        if (isLoading) next.add(entry);
        else next.delete(entry);
        return next;
      });
    }),
    whenCalm: Effect.fnUntraced(function* <A, E, R>(download: Effect.Effect<A, E, R>) {
      yield* calm;
      return yield* Effect.raceFirst(
        Effect.asSome(download),
        Effect.andThen(threadOpened, Effect.succeedNone),
      );
    }, turn.withPermit),
  });
});

export const layer = Layer.effect(ForegroundLoads, make);

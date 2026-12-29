import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ConnectionWakeups from "../connection/wakeups.ts";

const CALM_AFTER_MILLIS = 10_000;
// Listed like a load, because a closed app holds downloads back in the same way.
const APP_CLOSED = "app:closed";

type LoadKind = "list" | "thread";

/** What the user waits for: threads they opened, and thread lists that catch up. */
export class ForegroundLoads extends Context.Service<
  ForegroundLoads,
  {
    readonly report: (kind: LoadKind, key: string, loading: boolean) => Effect.Effect<void>;
    /**
     * Runs one background download at a time, once nothing has loaded for a while and only while the
     * app is open. None when closing the app stopped it, or an opened thread that needs the connection.
     */
    readonly whenCalm: <A, E, R>(
      download: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E, R>;
    /** Emits when the app is opened, and at once if it is open. */
    readonly openings: Stream.Stream<void>;
  }
>()("@t3tools/client-runtime/state/foregroundLoads") {}

const make = Effect.gen(function* () {
  const { appState } = yield* ConnectionWakeups.ConnectionWakeups;
  // A phone lets a closed app run on for seconds, and wakes it now and then for up to an hour.
  const isClosed = () => appState?.current() === "background";
  const loading = yield* SubscriptionRef.make<ReadonlySet<string>>(
    new Set(isClosed() ? [APP_CLOSED] : []),
  );
  // An open thread reports with every streamed update, so a report that changes nothing wakes nobody.
  const setLoading = (entry: string, isLoading: boolean) =>
    SubscriptionRef.updateSome(loading, (keys) => {
      if (keys.has(entry) === isLoading) return Option.none();
      const next = new Set(keys);
      if (isLoading) next.add(entry);
      else next.delete(entry);
      return Option.some(next);
    });
  if (appState !== undefined) {
    yield* Stream.callback<boolean>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          appState.onChange((state) => Queue.offerUnsafe(queue, state === "background")),
        ),
        (stop) => Effect.sync(stop),
      ).pipe(Effect.andThen(Effect.sync(() => Queue.offerUnsafe(queue, isClosed())))),
    ).pipe(
      Stream.runForEach((closed) => setLoading(APP_CLOSED, closed)),
      Effect.forkScoped,
    );
  }
  const turn = yield* Semaphore.make(1);
  const threadPrefix = "thread:" satisfies `${LoadKind}:`;
  // A phone that slept through the wait ends it the moment the user returns, when every connection
  // is busy, so a wait that took too long by the clock starts over.
  const stayCalm = Effect.gen(function* () {
    for (;;) {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Effect.sleep(CALM_AFTER_MILLIS);
      const waited = (yield* Clock.currentTimeMillis) - startedAt;
      if (waited < 2 * CALM_AFTER_MILLIS && !isClosed()) return;
    }
  });
  const calm = SubscriptionRef.changes(loading).pipe(
    Stream.map((keys) => keys.size === 0),
    Stream.changes,
    Stream.switchMap((quiet) => (quiet ? Stream.fromEffect(stayCalm) : Stream.never)),
    Stream.runHead,
  );
  const threadOpenedOrAppClosed = SubscriptionRef.changes(loading).pipe(
    Stream.filter((keys) =>
      [...keys].some((key) => key === APP_CLOSED || key.startsWith(threadPrefix)),
    ),
    Stream.runHead,
  );
  return ForegroundLoads.of({
    report: Effect.fnUntraced(function* (kind, key, isLoading) {
      yield* setLoading(`${kind}:${key}`, isLoading);
    }),
    whenCalm: Effect.fnUntraced(function* <A, E, R>(download: Effect.Effect<A, E, R>) {
      yield* calm;
      return yield* Effect.raceFirst(
        Effect.asSome(download),
        Effect.andThen(threadOpenedOrAppClosed, Effect.succeedNone),
      );
    }, turn.withPermit),
    openings: SubscriptionRef.changes(loading).pipe(
      Stream.map((keys) => !keys.has(APP_CLOSED)),
      Stream.changes,
      Stream.filter((isOpen) => isOpen),
      Stream.map(() => undefined),
    ),
  });
});

export const layer = Layer.effect(ForegroundLoads, make);

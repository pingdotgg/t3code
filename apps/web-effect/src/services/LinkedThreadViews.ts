import { keepLinkedThreadView, type LinkedThreadView } from "@t3tools/client-runtime/linked-thread";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RcMap from "effect/RcMap";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * What each linked thread's view last showed, by thread and the environment that reads it
 * (client-runtime's `lastThreadView`). App-wide, so it outlives the environment services a read
 * runs in: a view stays while something shows or reads it, and five minutes after.
 */
export class LinkedThreadViews extends Context.Service<
  LinkedThreadViews,
  {
    /** The kept view of `key`, then each change, kept for as long as the stream runs. */
    readonly changes: (key: string) => Stream.Stream<LinkedThreadView | null>;
    /** Runs `read` on from the kept view of `key`, keeping each view it shows. */
    readonly follow: <E>(
      key: string,
      read: (previous: LinkedThreadView | null) => Stream.Stream<LinkedThreadView, E>,
    ) => Stream.Stream<LinkedThreadView, E>;
  }
>()("@t3tools/web-effect/services/LinkedThreadViews") {}

// apps/web's lastThreadView idle TTL.
const KEPT_FOR = "5 minutes";

export const layer = Layer.effect(
  LinkedThreadViews,
  Effect.gen(function* () {
    const views = yield* RcMap.make({
      lookup: () => SubscriptionRef.make<LinkedThreadView | null>(null),
      idleTimeToLive: KEPT_FOR,
    });
    return LinkedThreadViews.of({
      changes: (key) => Stream.unwrap(Effect.map(RcMap.get(views, key), SubscriptionRef.changes)),
      follow: (key, read) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const kept = yield* RcMap.get(views, key);
            const previous = yield* SubscriptionRef.get(kept);
            return read(previous).pipe(
              Stream.mapEffect((view) =>
                Effect.flatMap(SubscriptionRef.get(kept), (last) => {
                  const next = keepLinkedThreadView(last, view);
                  return Effect.as(SubscriptionRef.set(kept, next), next);
                }),
              ),
            );
          }),
        ),
    });
  }),
);

/** The key a linked thread's view is kept under. */
export const linkedThreadViewKey = (target: {
  readonly environmentId: string;
  readonly linkedEnvironmentId: string;
  readonly threadId: string;
}) => JSON.stringify([target.environmentId, target.linkedEnvironmentId, target.threadId]);

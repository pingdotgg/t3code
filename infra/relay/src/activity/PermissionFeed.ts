import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as RelayConfiguration from "../Config.ts";
import * as ActivityObjects from "./ActivityObjects.ts";
import * as PermissionOutbox from "./PermissionOutbox.ts";

const COPIES_PER_READ = 50;
// Accounts beyond this many mean the activity Worker is in trouble, not single objects.
const MAX_WAITING = 100;
const DELIVERY_BUDGET_MS = 6_000;

const copiesShadows = RelayConfiguration.RelayConfiguration.pipe(
  Effect.map(({ activityShadowPercent = 0 }) => activityShadowPercent > 0),
);

/**
 * Brings account objects up to date, then proves which ones are. `failed` holds the accounts that
 * have to wait until every other one had its turn, so broken objects can't hold up the rest.
 */
export const deliverRound = Effect.fn("relay.permission_feed.round")(function* (
  failed: Set<string>,
) {
  const outbox = yield* PermissionOutbox.PermissionOutbox;
  const objects = yield* ActivityObjects.ActivityObjects;
  const shadows = yield* copiesShadows;
  const startedAt = yield* Clock.currentTimeMillis;
  let delivered = 0;
  while (true) {
    const pending = yield* outbox.pendingCopies({
      limit: COPIES_PER_READ,
      shadows,
      except: failed,
    });
    const applied = yield* Effect.forEach(
      pending,
      ({ userId, copy }) =>
        // Counts as failed until it succeeds, also when the round runs out of time first.
        Effect.sync(() => failed.add(userId)).pipe(
          Effect.andThen(objects.applyCopy({ userId, copy })),
          Effect.timeout("3 seconds"),
          Effect.flatMap(({ generation }) => outbox.markDelivered({ userId, generation })),
          Effect.tap(() => Effect.sync(() => failed.delete(userId))),
          Effect.as(1),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not update an account's activity object", { cause }).pipe(
              Effect.as(0),
            ),
          ),
        ),
      { concurrency: 10 },
    );
    delivered += applied.reduce<number>((sum, count) => sum + count, 0);
    if (pending.length < COPIES_PER_READ) {
      failed.clear();
      break;
    }
    if ((yield* Clock.currentTimeMillis) - startedAt >= DELIVERY_BUDGET_MS) break;
  }

  // The time comes first: a change that commits after it is not part of what this proves.
  const provenAt = yield* Clock.currentTimeMillis;
  const waiting = yield* outbox.pendingAccounts({ limit: MAX_WAITING + 1, shadows });
  yield* Effect.annotateCurrentSpan({
    "relay.permission_feed.delivered": delivered,
    "relay.permission_feed.waiting": waiting.length,
  });
  if (waiting.length > MAX_WAITING) {
    yield* Effect.logWarning("Too many activity objects are behind to prove the rest are current");
    return;
  }
  const previous = yield* objects.advanceWatermark({ provenAt, waiting });
  if (previous !== null) {
    yield* Effect.annotateCurrentSpan({
      "relay.permission_feed.gap_ms": provenAt - previous.provenAt,
    });
  }
});

/**
 * Cron runs at most once a minute, so each run repeats the round until the next one is due. With no
 * copied account there is nothing to deliver or prove.
 */
export const deliverForOneMinute = Effect.gen(function* () {
  const { hasCopies } = yield* PermissionOutbox.PermissionOutbox;
  if (!(yield* hasCopies({ shadows: yield* copiesShadows }))) return;
  const failed = new Set<string>();
  yield* deliverRound(failed).pipe(
    Effect.timeout("9 seconds"),
    Effect.catchCause((cause) => Effect.logWarning("Activity permission feed failed", { cause })),
    Effect.repeat(Schedule.fixed("10 seconds").pipe(Schedule.upTo({ times: 5 }))),
  );
}).pipe(
  Effect.catch((error) =>
    Effect.logWarning("Could not read the activity permission outbox", { error }),
  ),
);

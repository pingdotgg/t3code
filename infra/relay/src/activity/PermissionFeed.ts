import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as RelayConfiguration from "../Config.ts";
import * as ActivityObjects from "./ActivityObjects.ts";
import * as PermissionOutbox from "./PermissionOutbox.ts";

const COPIES_PER_READ = 50;
// Accounts beyond this many mean the activity Worker is in trouble, not single objects.
const MAX_WAITING = 100;
// Fewer than MAX_WAITING, or a round of accounts moving back would stop the watermark for everyone.
const MOVES_PER_ROUND = 50;
const DELIVERY_BUDGET_MS = 6_000;

// Presence needs the links of every account that uses it, whatever the shadow's share.
const copiesShadows = RelayConfiguration.RelayConfiguration.pipe(
  Effect.map(
    ({ activityShadowPercent = 0, presenceEnabled = false }) =>
      activityShadowPercent > 0 || presenceEnabled,
  ),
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
  const { activityObjectsPercent = 0 } = yield* RelayConfiguration.RelayConfiguration;
  const shadows = yield* copiesShadows;
  const startedAt = yield* Clock.currentTimeMillis;
  const moved = yield* outbox.moveAccounts({
    percent: activityObjectsPercent,
    limit: MOVES_PER_ROUND,
  });
  yield* Effect.annotateCurrentSpan({
    "relay.permission_feed.activated": moved.activated,
    "relay.permission_feed.returned": moved.returned,
  });
  let delivered = 0;
  // An account that is moving back stays pending until its object is done, so it is asked once.
  const asked = new Set<string>();
  while (true) {
    const pending = yield* outbox.pendingCopies({
      limit: COPIES_PER_READ,
      shadows,
      except: new Set([...failed, ...asked]),
    });
    const applied = yield* Effect.forEach(
      pending,
      ({ userId, copy }) =>
        // Counts as failed until it succeeds, also when the round runs out of time first.
        Effect.sync(() => {
          asked.add(userId);
          failed.add(userId);
        }).pipe(
          Effect.andThen(objects.applyCopy({ userId, copy })),
          Effect.timeout("3 seconds"),
          // For some minutes after a deploy, an object can still run code that hands nothing back.
          Effect.flatMap(({ generation, handedBack }) =>
            outbox.markDelivered({ userId, generation }).pipe(
              Effect.andThen(
                handedBack === undefined || handedBack === null
                  ? Effect.void
                  : outbox
                      .takeBack({ userId, generation, state: handedBack })
                      // Rolled back and repeated, so a slow one can't delay everyone's proof.
                      .pipe(Effect.timeout("3 seconds")),
              ),
            ),
          ),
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
  const waiting = yield* outbox.waitingAccounts({ limit: MAX_WAITING + 1 });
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

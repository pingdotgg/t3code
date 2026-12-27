import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as ActivityObjects from "./ActivityObjects.ts";
import * as PermissionOutbox from "./PermissionOutbox.ts";

const COPIES_PER_READ = 50;
// Accounts beyond this many mean the activity Worker is in trouble, not single objects.
const MAX_WAITING = 100;
const DELIVERY_BUDGET_MS = 6_000;

/** Brings account objects up to date, then proves which ones are. */
export const deliverRound = Effect.gen(function* () {
  const outbox = yield* PermissionOutbox.PermissionOutbox;
  const objects = yield* ActivityObjects.ActivityObjects;
  const startedAt = yield* Clock.currentTimeMillis;
  let delivered = 0;
  while (true) {
    const pending = yield* outbox.pendingCopies({ limit: COPIES_PER_READ });
    const applied = yield* Effect.forEach(
      pending,
      ({ userId, copy }) =>
        objects.applyCopy({ userId, copy }).pipe(
          Effect.timeout("3 seconds"),
          Effect.flatMap((generation) => outbox.markDelivered({ userId, generation })),
          Effect.as(1),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not update an account's activity object", { cause }).pipe(
              Effect.as(0),
            ),
          ),
        ),
      { concurrency: 10 },
    );
    const progress = applied.reduce<number>((sum, count) => sum + count, 0);
    delivered += progress;
    const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
    if (pending.length < COPIES_PER_READ || progress === 0 || elapsed >= DELIVERY_BUDGET_MS) break;
  }

  // The time comes first: a change that commits after it is not part of what this proves.
  const provenAt = yield* Clock.currentTimeMillis;
  const waiting = yield* outbox.pendingAccounts({ limit: MAX_WAITING + 1 });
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
}).pipe(Effect.withSpan("relay.permission_feed.round"));

const deliverRoundOrLog = deliverRound.pipe(
  Effect.timeout("9 seconds"),
  Effect.catchCause((cause) => Effect.logWarning("Activity permission feed failed", { cause })),
);

/** One round, only if an account is waiting for it. */
export const deliverLeftovers = PermissionOutbox.PermissionOutbox.pipe(
  Effect.flatMap((outbox) => outbox.pendingAccounts({ limit: 1 })),
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not read the activity permission outbox", { cause }).pipe(
      Effect.as<ReadonlyArray<string>>([]),
    ),
  ),
  Effect.flatMap((waiting) => (waiting.length > 0 ? deliverRoundOrLog : Effect.void)),
);

/** Cron runs at most once a minute, so each run repeats the round until the next one is due. */
export const deliverForOneMinute = deliverRoundOrLog.pipe(
  Effect.repeat(Schedule.fixed("10 seconds").pipe(Schedule.upTo({ times: 5 }))),
  Effect.asVoid,
);

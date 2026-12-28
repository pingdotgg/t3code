import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { DeliveryTargetsForUser } from "../agentActivity/LiveActivities.ts";
import * as RelayConfiguration from "../Config.ts";
import { rolloutPlace } from "./accountCopy.ts";
import * as ActivityObjects from "./ActivityObjects.ts";
import * as PermissionOutbox from "./PermissionOutbox.ts";
import { describeDecision } from "./shadowPublish.ts";

const OBSERVE_TIMEOUT = "5 seconds";

/** Runs work after the response, for as long as the platform keeps the request alive. */
export class ActivityBackground extends Context.Service<
  ActivityBackground,
  { readonly run: (work: Effect.Effect<void>) => Effect.Effect<void> }
>()("t3code-relay/activity/ActivityShadow/ActivityBackground") {}

export interface HandledPublish {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly threadId: string;
  readonly state: RelayAgentActivityState | null;
  readonly proofJti: string;
  readonly nowMs: number;
  readonly users: ReadonlyArray<
    DeliveryTargetsForUser & { readonly aggregate: RelayAgentActivityAggregateState | null }
  >;
}

/**
 * Repeats what Postgres handled on the accounts' activity objects and reports where they disagree.
 * It never fails or delays the work it repeats.
 */
export class ActivityShadow extends Context.Service<
  ActivityShadow,
  {
    readonly observePublish: (publish: HandledPublish) => Effect.Effect<void>;
    /** Sends changed devices to the accounts' objects. */
    readonly devicesChanged: (userIds: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("t3code-relay/activity/ActivityShadow") {}

const make = Effect.gen(function* () {
  const { activityShadowPercent = 0 } = yield* RelayConfiguration.RelayConfiguration;
  const objects = yield* ActivityObjects.ActivityObjects;
  const outbox = yield* PermissionOutbox.PermissionOutbox;
  const background = yield* ActivityBackground;
  const covers = (userId: string) => rolloutPlace(userId) < activityShadowPercent;

  const observeForUser = Effect.fn("relay.activity_shadow.observe_publish")(function* (
    { users: _users, ...publish }: HandledPublish,
    { deliveryUser, targets, aggregate }: HandledPublish["users"][number],
  ) {
    const { userId, notificationsEnabled, liveActivitiesEnabled } = deliveryUser;
    const comparison = yield* objects.observePublish({
      userId,
      observation: {
        ...publish,
        notificationsEnabled,
        liveActivitiesEnabled,
        targets: targets.map((target) => ({
          device: target,
          decision: describeDecision({
            target,
            platform: target.platform,
            aggregate,
            state: notificationsEnabled ? publish.state : null,
            nowMs: publish.nowMs,
          }),
        })),
      },
    });
    const differences = comparison.status === "compared" ? comparison.differences : [];
    yield* Effect.annotateCurrentSpan({
      "relay.environment_id": publish.environmentId,
      "relay.activity_shadow.status": comparison.status,
      "relay.activity_shadow.matches": comparison.status === "compared" && differences.length === 0,
      "relay.activity_shadow.differences": differences.join(", "),
    });
    if (comparison.status === "not_copied") yield* outbox.enroll({ userId });
  });

  const inBackground = <E>(name: string, work: Effect.Effect<void, E>) =>
    background.run(
      work.pipe(
        Effect.timeout(OBSERVE_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logWarning(`Activity shadow: ${name} failed`, { cause }),
        ),
      ),
    );

  return ActivityShadow.of({
    observePublish: Effect.fnUntraced(function* (publish) {
      const users = publish.users.filter(({ deliveryUser }) => covers(deliveryUser.userId));
      if (users.length === 0) return;
      yield* inBackground(
        "observing a publish",
        Effect.forEach(users, (user) => observeForUser(publish, user), { discard: true }),
      );
    }),
    devicesChanged: Effect.fnUntraced(function* (userIds) {
      if (userIds.length === 0) return;
      // Also while the shadow is off, or accounts copied earlier would hold old devices later.
      yield* inBackground("recording a device change", outbox.recordDeviceChange({ userIds }));
    }),
  });
});

export const layer = Layer.effect(ActivityShadow, make);

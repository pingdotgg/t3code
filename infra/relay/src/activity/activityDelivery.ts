import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { DeviceCopy } from "./accountCopy.ts";
import * as ActivityAccountStore from "./ActivityAccountStore.ts";
import * as ActivityDeliveryStore from "./ActivityDeliveryStore.ts";

const STALE_COPY_RETRY_MS = 5_000;

/** What one send did to the phone. `token_dead` also means nothing arrived. */
export type SendResult = ActivityDeliveryStore.SendOutcome | "token_dead";

export interface PushSender<R = never> {
  readonly sendCard: (input: {
    readonly device: DeviceCopy;
    readonly aggregate: RelayAgentActivityAggregateState | null;
    readonly alerts: ReadonlyArray<ActivityDeliveryStore.PlannedAlert>;
  }) => Effect.Effect<SendResult, never, R>;
  readonly sendNotification: (input: {
    readonly device: DeviceCopy;
    readonly alert: ActivityDeliveryStore.PlannedAlert;
  }) => Effect.Effect<SendResult, never, R>;
  /** Whether this account still owns the token, asked right before each send. */
  readonly ownsToken: (input: {
    readonly device: DeviceCopy;
    readonly kind: "push" | "activity";
  }) => Effect.Effect<boolean, never, R>;
}

const tokenKindOf = (
  device: DeviceCopy,
  plan: Exclude<ActivityDeliveryStore.Plan, { readonly kind: "none" }>,
) => (plan.kind === "card" && device.platform === "ios" ? "activity" : "push");

const deliverToDevice = Effect.fn("activityDelivery.deliverToDevice")(function* <R>(
  deviceId: string,
  sender: PushSender<R>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* ActivityDeliveryStore.recoverInterruptedSend(deviceId);
  const device = (yield* ActivityAccountStore.devices).find(
    (candidate) => candidate.device_id === deviceId,
  );
  if (device === undefined) return yield* ActivityDeliveryStore.forgetDevice(deviceId);
  const plan = yield* sql.withTransaction(ActivityDeliveryStore.plan(device));
  yield* Effect.annotateCurrentSpan({
    "relay.mobile.device_id": deviceId,
    "relay.delivery.plan": plan.kind,
  });
  if (plan.kind === "none") {
    return yield* ActivityDeliveryStore.lookAgainAt(deviceId, plan.lookAgainAt);
  }

  const alerts = plan.kind === "card" ? plan.alerts : [plan.alert];
  const leaseUntil = yield* ActivityDeliveryStore.claimSend(deviceId, alerts);
  const kind = tokenKindOf(device, plan);
  const result = !(yield* sender.ownsToken({ device, kind }))
    ? "token_dead"
    : plan.kind === "card"
      ? yield* sender.sendCard({ device, aggregate: plan.aggregate, alerts: plan.alerts })
      : yield* sender.sendNotification({ device, alert: plan.alert });
  yield* Effect.annotateCurrentSpan({
    "relay.delivery.result": result,
    "relay.delivery.alerts": alerts.length,
  });
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const ended = plan.kind === "card" && plan.aggregate === null && device.platform === "ios";
      if (result === "token_dead" || (result === "sent" && ended)) {
        yield* ActivityAccountStore.dropToken({
          deviceId,
          kind,
          sentTo: kind === "activity" ? device.activity_push_token : device.push_token,
        });
      }
      yield* ActivityDeliveryStore.finishSend({
        deviceId,
        plan,
        // Without its token the card is gone, and any alert it carried goes out as a notification.
        outcome: result === "token_dead" ? "refused" : result,
        leaseUntil,
      });
    }),
  );
});

/** Sends everything that is due. Call only from the alarm, which never overlaps with itself. */
export const deliverDue = Effect.fn("activityDelivery.deliverDue")(function* <E, R, R2>(input: {
  readonly sender: PushSender<R>;
  readonly copyIsFresh: Effect.Effect<boolean, E, R2>;
}) {
  for (const deviceId of yield* ActivityDeliveryStore.dueDevices) {
    if (yield* input.copyIsFresh) {
      yield* deliverToDevice(deviceId, input.sender);
      continue;
    }
    yield* Effect.annotateCurrentSpan({ "relay.delivery.copy_stale": true });
    yield* ActivityDeliveryStore.lookAgainAt(
      deviceId,
      (yield* Clock.currentTimeMillis) + STALE_COPY_RETRY_MS,
    );
  }
});

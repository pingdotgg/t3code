import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { DeviceCopy } from "./accountCopy.ts";
import * as ActivityAccountStore from "./ActivityAccountStore.ts";
import * as ActivityDeliveryStore from "./ActivityDeliveryStore.ts";

/** After a copy that is too old, or a failure that says nothing about the phone. */
const TRY_AGAIN_MS = 5_000;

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

/** Only from a transaction. Null when there is nothing to send to the device now. */
const nextSend = Effect.fnUntraced(function* (deviceId: string) {
  const { mode } = yield* ActivityAccountStore.account;
  const device = (yield* ActivityAccountStore.devices).find(
    (candidate) => candidate.device_id === deviceId,
  );
  if (device === undefined || (mode !== "active" && mode !== "returning")) {
    yield* ActivityDeliveryStore.forgetDevice(deviceId);
    return null;
  }
  const plan = yield* ActivityDeliveryStore.plan(device);
  if (plan.kind === "none") {
    yield* ActivityDeliveryStore.lookAgainAt(deviceId, plan.lookAgainAt);
    return null;
  }
  const alerts = plan.kind === "card" ? plan.alerts : [plan.alert];
  // An account on its way back only finishes the alerts it owes. Postgres shows the next card.
  if (mode === "returning" && alerts.length === 0) {
    yield* ActivityDeliveryStore.lookAgainAt(deviceId, null);
    return null;
  }
  const kind = tokenKindOf(device, plan);
  const token = kind === "activity" ? device.activity_push_token : device.push_token;
  return { device, plan, alerts, kind, token } as const;
});

const deliverToDevice = Effect.fn("activityDelivery.deliverToDevice")(function* <E, R, R2>(
  deviceId: string,
  { sender, copyIsFresh }: DeliveryInput<E, R, R2>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.annotateCurrentSpan({ "relay.mobile.device_id": deviceId });
  yield* ActivityDeliveryStore.recoverInterruptedSend(deviceId);
  const expected = yield* sql.withTransaction(nextSend(deviceId));
  if (expected === null) return;
  // Asked before anything is claimed: if the owner can't answer, the phone surely heard nothing.
  const isOwner = yield* sender.ownsToken(expected);
  if (!(yield* copyIsFresh)) return yield* tryAgain(deviceId);
  // Those answers took time, in which the link, the phone or the thread may have changed.
  const send = yield* sql.withTransaction(
    Effect.gen(function* () {
      const next = yield* nextSend(deviceId);
      // With another token the device stays due, so the alarm asks about that one next.
      if (next === null || next.kind !== expected.kind || next.token !== expected.token)
        return null;
      return {
        ...next,
        leaseUntil: yield* ActivityDeliveryStore.claimSend(deviceId, next.alerts),
      };
    }),
  );
  if (send === null) return;

  const { device, plan, alerts, kind, token, leaseUntil } = send;
  const result = !isOwner
    ? "token_dead"
    : plan.kind === "card"
      ? yield* sender.sendCard({ device, aggregate: plan.aggregate, alerts: plan.alerts })
      : yield* sender.sendNotification({ device, alert: plan.alert });
  yield* Effect.annotateCurrentSpan({
    "relay.delivery.plan": plan.kind,
    "relay.delivery.result": result,
    "relay.delivery.alerts": alerts.length,
  });
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const ended = plan.kind === "card" && plan.aggregate === null && device.platform === "ios";
      if (result === "token_dead" || (result === "sent" && ended)) {
        yield* ActivityAccountStore.dropToken({ deviceId, kind, sentTo: token });
      }
      yield* ActivityDeliveryStore.finishSend({
        device,
        plan,
        // Without its token the card is gone, and any alert it carried goes out as a notification.
        outcome: result === "token_dead" ? "refused" : result,
        leaseUntil,
      });
    }),
  );
});

const tryAgain = Effect.fnUntraced(function* (deviceId: string) {
  const at = (yield* Clock.currentTimeMillis) + TRY_AGAIN_MS;
  yield* ActivityDeliveryStore.lookAgainAt(deviceId, at);
});

interface DeliveryInput<E, R, R2> {
  readonly sender: PushSender<R>;
  readonly copyIsFresh: Effect.Effect<boolean, E, R2>;
}

/** Sends everything that is due. Call only from the alarm, which never overlaps with itself. */
export const deliverDue = Effect.fn("activityDelivery.deliverDue")(function* <E, R, R2>(
  input: DeliveryInput<E, R, R2>,
) {
  for (const deviceId of yield* ActivityDeliveryStore.dueDevices) {
    if (!(yield* input.copyIsFresh)) {
      yield* Effect.annotateCurrentSpan({ "relay.delivery.copy_stale": true });
      yield* tryAgain(deviceId);
      continue;
    }
    // One device's failure must not keep the others waiting.
    yield* deliverToDevice(deviceId, input).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not deliver to a device", { cause }).pipe(
              Effect.andThen(tryAgain(deviceId)),
            ),
      ),
    );
  }
});

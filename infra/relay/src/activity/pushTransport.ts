import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import * as ApnsClient from "../agentActivity/ApnsClient.ts";
import { statusForPhase } from "../agentActivity/agentActivityAggregate.ts";
import { notificationForActivity } from "../agentActivity/agentActivityPayloads.ts";
import * as FcmClient from "../agentActivity/FcmClient.ts";
import {
  androidActivityData,
  androidRecipientData,
  fitFcmData,
} from "../agentActivity/fcmPayloads.ts";
import type { ApnsCredentials } from "../Config.ts";
import type { DeviceCopy } from "./accountCopy.ts";
import type { PushSender, SendResult } from "./activityDelivery.ts";
import { alertText, type PlannedAlert } from "./ActivityDeliveryStore.ts";

const DEAD_APNS_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
]);

const apnsOutcome = (result: ApnsClient.ApnsDeliveryResult): SendResult => {
  if (result.ok) return "sent";
  const dead =
    result.status === 410 ||
    (result.status === 400 &&
      result.reason !== undefined &&
      DEAD_APNS_TOKEN_REASONS.has(result.reason));
  return dead ? "token_dead" : "refused";
};

const notificationOf = ({ state }: PlannedAlert) =>
  notificationForActivity({ ...state, status: statusForPhase(state.phase) });

const threadKey = ({ state }: PlannedAlert) =>
  JSON.stringify([state.environmentId, state.threadId]);

/** The native handler shows each alert id once, so a repeated message can't ring twice. */
const androidAlert = Effect.fnUntraced(function* (alerts: ReadonlyArray<PlannedAlert>) {
  const [first] = alerts;
  const text = alertText(alerts);
  if (first === undefined || text === null) return {};
  const digest = yield* Digest.Digest;
  const key =
    alerts.length === 1
      ? first.id
      : alerts
          .map((alert) => alert.id)
          .toSorted()
          .join();
  const alertId = Hex.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(key)).pipe(Effect.orDie),
  );
  if (alerts.length > 1) {
    return {
      alert_id: alertId,
      alert_title: text.title,
      alert_body: text.body,
      // The overview, so one open thread can't hide the other threads' alerts.
      alert_path: "/",
    };
  }
  const notification = notificationOf(first);
  return {
    alert_id: alertId,
    alert_group: threadKey(first),
    alert_title: notification.title,
    alert_body: notification.body,
    alert_path: notification.deepLink,
  };
});

/** Sends to APNs and FCM and says what is known about the result. */
export const makePushTransport = Effect.fn("pushTransport.make")(function* (options: {
  readonly userId: string;
  readonly apns: ApnsCredentials | null;
}) {
  const apns = yield* ApnsClient.ApnsClient;
  const fcm = yield* FcmClient.FcmClient;
  const digest = yield* Digest.Digest;

  // Bundle ids and APNs environments differ by build.
  const credentialsFor = (credentials: ApnsCredentials, device: DeviceCopy): ApnsCredentials => ({
    ...credentials,
    ...(device.bundle_id ? { bundleId: device.bundle_id } : {}),
    ...(device.aps_environment ? { environment: device.aps_environment } : {}),
  });

  const apnsResult = (send: Effect.Effect<ApnsClient.ApnsDeliveryResult, ApnsClient.ApnsError>) =>
    send.pipe(
      Effect.map(apnsOutcome),
      Effect.catch((error) =>
        Effect.logWarning("APNs send failed", { errorTag: error._tag }).pipe(
          // Only a request that left can have reached the phone.
          Effect.as<SendResult>(error._tag === "ApnsHttpRequestError" ? "unknown" : "refused"),
        ),
      ),
    );

  const sendAndroid = Effect.fnUntraced(function* (input: Parameters<PushSender["sendCard"]>[0]) {
    const { device, aggregate, alerts } = input;
    if (device.push_token === null) return "token_dead" as const;
    const now = yield* DateTime.now;
    return yield* fcm
      .send({
        token: device.push_token,
        packageName: device.bundle_id,
        alert: alerts.length > 0,
        data: fitFcmData({
          t3_kind: "agent_activity",
          ...androidRecipientData(options.userId, device.device_id, device.app_version),
          updated_at: String(now.epochMilliseconds),
          ...androidActivityData(aggregate),
          ...(yield* androidAlert(alerts).pipe(Effect.provideService(Digest.Digest, digest))),
        }),
      })
      .pipe(
        Effect.map(({ unregistered }): SendResult => (unregistered ? "token_dead" : "sent")),
        Effect.catch((error) =>
          Effect.logWarning("FCM send failed", { errorTag: error._tag, status: error.status }).pipe(
            Effect.as<SendResult>(
              error.operation === "send" && error.status === null ? "unknown" : "refused",
            ),
          ),
        ),
      );
  });

  return {
    sendCard: Effect.fnUntraced(function* (input) {
      if (input.device.platform === "android") return yield* sendAndroid(input);
      const token = input.device.activity_push_token;
      if (token === null) return "token_dead";
      if (options.apns === null) return "refused";
      const now = yield* DateTime.now;
      const nowEpochSeconds = Math.floor(now.epochMilliseconds / 1_000);
      return yield* apnsResult(
        apns.sendLiveActivityRequest({
          credentials: credentialsFor(options.apns, input.device),
          request: apns.makeLiveActivityRequest({
            token,
            alert: alertText(input.alerts),
            nowEpochSeconds,
            nowIso: DateTime.formatIso(now),
            ...(input.aggregate === null
              ? { event: "end", state: null }
              : { event: "update", state: input.aggregate }),
          }),
          issuedAtUnixSeconds: nowEpochSeconds,
        }),
      );
    }),
    sendNotification: Effect.fnUntraced(function* ({ device, alert }) {
      if (device.push_token === null) return "token_dead";
      if (options.apns === null) return "refused";
      const now = yield* DateTime.now;
      return yield* apnsResult(
        apns.sendPushNotificationRequest({
          credentials: credentialsFor(options.apns, device),
          request: apns.makePushNotificationRequest({
            token: device.push_token,
            notification: notificationOf(alert),
          }),
          issuedAtUnixSeconds: Math.floor(now.epochMilliseconds / 1_000),
        }),
      );
    }),
  } satisfies Omit<PushSender, "ownsToken">;
});

import * as Notifications from "expo-notifications";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Platform } from "react-native";

import { supportsAgentAwarenessPush } from "./capabilities";

export class AgentAwarenessPushTokenError extends Schema.TaggedError<AgentAwarenessPushTokenError>()(
  "AgentAwarenessPushTokenError",
  {
    operation: Schema.Literals(["read-notification-permissions", "read-native-push-token"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agent awareness operation ${this.operation} failed.`;
  }
}

export interface AgentAwarenessPushTokenState {
  readonly notificationsEnabled: boolean;
  readonly notificationPermissionGranted: boolean;
  readonly pushToken: string | null;
}

let lastNativePushToken: string | null = null;
let nativePushTokenRotations = 0;

function canRegisterPushNotifications(): boolean {
  return Platform.OS === "ios" || Platform.OS === "android";
}

function nativeTokenValue(token: Notifications.DevicePushToken | null): string | null {
  return token?.type === Platform.OS && typeof token.data === "string" && token.data.trim()
    ? token.data.trim()
    : null;
}

/** Reads the device's native (APNs or FCM) push token and whether agent alerts may show. */
export const readAgentAwarenessPushToken = Effect.fn("pushToken.readAgentAwarenessPushToken")(
  function* (observedPushToken?: string) {
    const disabled: AgentAwarenessPushTokenState = {
      notificationsEnabled: false,
      pushToken: null,
      notificationPermissionGranted: false,
    };
    if (!canRegisterPushNotifications() || !supportsAgentAwarenessPush()) {
      return disabled;
    }
    const permissions = yield* Effect.tryPromise({
      try: () => Notifications.getPermissionsAsync(),
      catch: (cause) =>
        new AgentAwarenessPushTokenError({ operation: "read-notification-permissions", cause }),
    });
    // Android FCM data delivery is independent of notification presentation permission.
    if (!permissions.granted && Platform.OS !== "android") {
      return disabled;
    }
    const alertsEnabled =
      permissions.granted &&
      (Platform.OS === "android" && Number(Platform.Version) >= 26
        ? yield* Effect.tryPromise({
            try: () => Notifications.getNotificationChannelAsync("agent-alerts"),
            catch: (cause) =>
              new AgentAwarenessPushTokenError({
                operation: "read-notification-permissions",
                cause,
              }),
          }).pipe(
            Effect.map((channel) => channel?.importance !== Notifications.AndroidImportance.NONE),
            Effect.orElseSucceed(() => false),
          )
        : true);
    if (observedPushToken) {
      lastNativePushToken = observedPushToken;
      nativePushTokenRotations++;
      return {
        notificationsEnabled: alertsEnabled,
        pushToken: observedPushToken,
        notificationPermissionGranted: permissions.granted,
      } satisfies AgentAwarenessPushTokenState;
    }
    const rotationsBeforeLookup = nativePushTokenRotations;
    const token = yield* Effect.tryPromise({
      try: () => Notifications.getDevicePushTokenAsync(),
      catch: (cause) =>
        new AgentAwarenessPushTokenError({ operation: "read-native-push-token", cause }),
    }).pipe(Effect.orElseSucceed(() => null));
    const lookedUpPushToken = nativeTokenValue(token);
    // A rotation observed while this lookup ran is newer than what the lookup returned.
    if (lookedUpPushToken && rotationsBeforeLookup === nativePushTokenRotations) {
      lastNativePushToken = lookedUpPushToken;
    }
    return {
      notificationsEnabled: alertsEnabled,
      pushToken: lastNativePushToken,
      notificationPermissionGranted: permissions.granted,
    } satisfies AgentAwarenessPushTokenState;
  },
);

/** Calls `listener` with each rotated native push token; returns the unsubscribe function. */
export function subscribeAgentAwarenessPushToken(
  listener: (pushToken: string) => void,
): () => void {
  if (!canRegisterPushNotifications()) return () => {};
  const subscription = Notifications.addPushTokenListener((token) => {
    const value = nativeTokenValue(token);
    if (value) listener(value);
  });
  return () => subscription.remove();
}

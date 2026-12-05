import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Platform } from "react-native";

import { supportsAgentAwarenessPush } from "./capabilities";

export class AgentAwarenessPushTokenError extends Schema.TaggedError<AgentAwarenessPushTokenError>()(
  "AgentAwarenessPushTokenError",
  {
    operation: Schema.Literals(["read-notification-permissions", "read-expo-push-token"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agent awareness operation ${this.operation} failed.`;
  }
}

export type AgentAwarenessPushTokenState =
  | { readonly status: "available"; readonly pushToken: string }
  | { readonly status: "unsupported" | "no-eas-project" | "permission-denied" };

// Reading the token is a request to Expo's servers, so it is read again only when it may have
// changed: after the native token rotates or the app returns to the foreground.
let cachedPushToken: string | null = null;

/** The next read asks Expo for the token again. */
export function forgetAgentAwarenessPushToken(): void {
  cachedPushToken = null;
}

/** The EAS project this build was made for; Expo push tokens are issued per project. */
export function easProjectId(): string | null {
  const projectId: unknown = Constants.expoConfig?.extra?.eas?.projectId;
  return typeof projectId === "string" && projectId.trim() ? projectId.trim() : null;
}

/** Reads this device's Expo push token, which the L3 server sends agent alerts to. */
export const readAgentAwarenessPushToken = Effect.fn("pushToken.readAgentAwarenessPushToken")(
  function* () {
    if ((Platform.OS !== "ios" && Platform.OS !== "android") || !supportsAgentAwarenessPush()) {
      return { status: "unsupported" } satisfies AgentAwarenessPushTokenState;
    }
    const projectId = easProjectId();
    if (projectId === null)
      return { status: "no-eas-project" } satisfies AgentAwarenessPushTokenState;
    const permissions = yield* Effect.tryPromise({
      try: () => Notifications.getPermissionsAsync(),
      catch: (cause) =>
        new AgentAwarenessPushTokenError({ operation: "read-notification-permissions", cause }),
    });
    if (!permissions.granted) {
      return { status: "permission-denied" } satisfies AgentAwarenessPushTokenState;
    }
    if (cachedPushToken === null) {
      const token = yield* Effect.tryPromise({
        try: () => Notifications.getExpoPushTokenAsync({ projectId }),
        catch: (cause) =>
          new AgentAwarenessPushTokenError({ operation: "read-expo-push-token", cause }),
      });
      cachedPushToken = token.data;
    }
    return {
      status: "available",
      pushToken: cachedPushToken,
    } satisfies AgentAwarenessPushTokenState;
  },
);

/** Calls `listener` when the native push token rotates, which also changes the Expo token. */
export function subscribeAgentAwarenessPushToken(listener: () => void): () => void {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return () => {};
  const subscription = Notifications.addPushTokenListener(() => {
    forgetAgentAwarenessPushToken();
    listener();
  });
  return () => subscription.remove();
}

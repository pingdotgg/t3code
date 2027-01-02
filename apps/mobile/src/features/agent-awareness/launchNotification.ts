import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

interface LaunchNotificationEmitter {
  getLastNotificationResponse?(): unknown;
  addListener(
    event: "onDidReceiveNotificationResponse",
    listener: (response: unknown) => void,
  ): { remove(): void };
}

/**
 * Tells `onLink` the thread path of the notification tap that launched the app, before
 * `installAgentNotificationNavigation` opens it. Leaves the response for that to consume. Reads
 * expo-notifications' native module, so that a launch without a tap does not load its JS.
 * Android's agent notifications open a URL instead.
 */
export function watchLaunchNotification(onLink: (path: string) => void): () => void {
  if (Platform.OS !== "ios") return () => {};
  const emitter = requireOptionalNativeModule<LaunchNotificationEmitter>(
    "ExpoNotificationsEmitter",
  );
  if (emitter === null) return () => {};
  const tell = (response: unknown) => {
    if (!response) return;
    const { extractAgentNotificationDeepLink } =
      require("./notificationPayload") as typeof import("./notificationPayload");
    const path = extractAgentNotificationDeepLink(response);
    if (path !== null) onLink(path);
  };
  const subscription = emitter.addListener("onDidReceiveNotificationResponse", tell);
  tell(emitter.getLastNotificationResponse?.());
  return () => subscription.remove();
}

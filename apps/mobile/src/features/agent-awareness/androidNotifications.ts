import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { getMessages } from "gt-react-native";
import { Linking, Platform } from "react-native";

import { androidAgentNotificationLabels } from "@t3tools/client-runtime/android-agent-notifications";

import { whenLaunchSettled } from "../../lib/launchSettled";

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  setNotificationLabels?(labelsJson: string): Promise<void>;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("T3AgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
}

export function configureAndroidAgentNotifications(
  deviceId: string,
  userId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure?.(deviceId, userId, appScheme(), ongoingEnabled);
}

/** Stores notification copy in the app's language for pushes that arrive while the app is closed. */
export async function syncAndroidAgentNotificationLabels(): Promise<void> {
  if (!native?.setNotificationLabels) return;
  await whenLaunchSettled();
  const labels = androidAgentNotificationLabels(await getMessages());
  // Without the copy, notifications stay in the last stored language or English.
  await native.setNotificationLabels(JSON.stringify(labels)).catch(() => undefined);
}

export function showAndroidShowcaseAgentActivity(data: Record<string, string>): boolean {
  if (!native?.showShowcaseActivity) return false;
  native.showShowcaseActivity(appScheme(), data);
  return true;
}

export function clearAndroidAgentNotifications(): void {
  native?.clear?.();
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen?.(path);
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return Platform.OS === "android" && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings?.()) {
    await Linking.openSettings();
  }
}

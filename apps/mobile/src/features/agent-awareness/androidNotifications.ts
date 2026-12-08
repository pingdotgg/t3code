import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
  configureLocal?(scheme: string, ongoingEnabled: boolean): void;
  presentLocalActivity?(data: Record<string, string>): void;
  startBackgroundConnection?(title: string, channelName: string): boolean;
  stopBackgroundConnection?(): void;
  isBackgroundConnectionRunning?(): boolean;
  isIgnoringBatteryOptimizations?(): boolean;
  requestIgnoreBatteryOptimizations?(): boolean;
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

/** Builds that predate the background connection lack its native methods. */
export function supportsAndroidBackgroundConnection(): boolean {
  return (
    typeof native?.startBackgroundConnection === "function" &&
    typeof native?.presentLocalActivity === "function"
  );
}

export function configureAndroidLocalAgentNotifications(ongoingEnabled: boolean): void {
  native?.configureLocal?.(appScheme(), ongoingEnabled);
}

/** Renders a relay-shaped agent activity payload exactly as a push would, without a recipient check. */
export function presentAndroidLocalAgentActivity(data: Record<string, string>): void {
  native?.presentLocalActivity?.(data);
}

/** Returns false when Android refuses the start, as it does from the background on Android 12+. */
export function startAndroidBackgroundConnection(copy: {
  readonly title: string;
  readonly channelName: string;
}): boolean {
  return native?.startBackgroundConnection?.(copy.title, copy.channelName) ?? false;
}

export function stopAndroidBackgroundConnection(): void {
  native?.stopBackgroundConnection?.();
}

export function isAndroidBackgroundConnectionRunning(): boolean {
  return native?.isBackgroundConnectionRunning?.() ?? false;
}

export function isAndroidIgnoringBatteryOptimizations(): boolean {
  return native?.isIgnoringBatteryOptimizations?.() ?? false;
}

/** Opens Android's prompt to exempt the app from battery optimization, or the list where it can be. */
export function requestAndroidIgnoreBatteryOptimizations(): boolean {
  return native?.requestIgnoreBatteryOptimizations?.() ?? false;
}

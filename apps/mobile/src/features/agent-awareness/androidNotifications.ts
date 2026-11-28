import Constants from "expo-constants";
import { requireOptionalNativeModule, type EventSubscription } from "expo";
import { Linking, Platform } from "react-native";

export interface UnifiedPushEndpoint {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

interface UnifiedPushEvents {
  onUnifiedPushEndpoint: (event: UnifiedPushEndpoint & { readonly instance: string }) => void;
  onUnifiedPushUnregistered: (event: { readonly instance: string }) => void;
  onUnifiedPushRegistrationFailed: (event: {
    readonly instance: string;
    readonly reason: string;
  }) => void;
}

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
  // Absent from app builds that predate UnifiedPush.
  configureLocalPush?(scheme: string, ongoingEnabled: boolean, enabled: boolean): void;
  registerUnifiedPush?(instance: string): Promise<boolean>;
  unregisterUnifiedPush?(instance: string): void;
  getUnifiedPushEndpoint?(instance: string): UnifiedPushEndpoint | null;
  unifiedPushInstances?(): string[];
  unifiedPushDistributor?(): string | null;
  addListener<E extends keyof UnifiedPushEvents>(
    event: E,
    listener: UnifiedPushEvents[E],
  ): EventSubscription;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("T3AgentNotifications")
    : null;

export function supportsUnifiedPush(): boolean {
  return typeof native?.registerUnifiedPush === "function";
}

export function configureLocalPush(ongoingEnabled: boolean, enabled: boolean): void {
  native?.configureLocalPush?.(appScheme(), ongoingEnabled, enabled);
}

/** Resolves false when no distributor is installed or the user picked none. */
export async function registerUnifiedPush(instance: string): Promise<boolean> {
  return (await native?.registerUnifiedPush?.(instance)) ?? false;
}

export function unregisterUnifiedPush(instance: string): void {
  native?.unregisterUnifiedPush?.(instance);
}

export function getUnifiedPushEndpoint(instance: string): UnifiedPushEndpoint | null {
  return native?.getUnifiedPushEndpoint?.(instance) ?? null;
}

export function unifiedPushInstances(): ReadonlyArray<string> {
  return native?.unifiedPushInstances?.() ?? [];
}

export function unifiedPushDistributor(): string | null {
  return native?.unifiedPushDistributor?.() ?? null;
}

export function addUnifiedPushListener<E extends keyof UnifiedPushEvents>(
  event: E,
  listener: UnifiedPushEvents[E],
): EventSubscription | null {
  return supportsUnifiedPush() ? (native?.addListener(event, listener) ?? null) : null;
}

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

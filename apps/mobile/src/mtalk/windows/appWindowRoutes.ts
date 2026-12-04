import { requireOptionalNativeModule } from "expo";
import { useCallback, useSyncExternalStore } from "react";
import { Platform } from "react-native";

import type { AppWindowId } from "../../lib/appWindows";
import { useDeviceType } from "../../native/native-layout-metrics";

/**
 * mTalk: each window's route, kept on its iOS scene so the window reopens there after a relaunch,
 * and so "Open in New Window" can bring forward a window already showing the route.
 */
const paths = new Map<AppWindowId, string>();
const listeners = new Map<AppWindowId, Set<() => void>>();

export function recordAppWindowPath(windowId: AppWindowId, path: string): void {
  if (paths.get(windowId) === path) return;
  paths.set(windowId, path);
  for (const listener of listeners.get(windowId) ?? []) listener();
}

export function forgetAppWindowPath(windowId: AppWindowId): void {
  paths.delete(windowId);
}

export function useAppWindowPath(windowId: AppWindowId): string | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      const windowListeners = listeners.get(windowId) ?? new Set();
      listeners.set(windowId, windowListeners);
      windowListeners.add(listener);
      return () => {
        windowListeners.delete(listener);
        if (windowListeners.size === 0) listeners.delete(windowId);
      };
    },
    [windowId],
  );
  return useSyncExternalStore(subscribe, () => paths.get(windowId));
}

/** How a window's React root learned the route it opens on (SceneDelegate initial props). */
export interface AppWindowLaunch {
  readonly windowPath?: string;
  readonly windowPathSource?: "open" | "restore";
}

const nativeWindows =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{
        readonly canOpenWindows?: () => Promise<boolean>;
        readonly openWindow?: (path: string) => Promise<string>;
      }>("T3NativeControls")
    : null;

let nativeSupport: boolean | null = null;
const supportListeners = new Set<() => void>();
void nativeWindows
  ?.canOpenWindows?.()
  .then((supported) => {
    nativeSupport = supported;
    for (const listener of supportListeners) listener();
  })
  .catch(() => undefined);

function subscribeSupport(listener: () => void) {
  supportListeners.add(listener);
  return () => {
    supportListeners.delete(listener);
  };
}

/**
 * Whether this window can open another now. iPad always can; the iPhone Duo only while unfolded,
 * and a plain iPhone never, though both declare the same multiple-window support.
 */

export function useCanOpenAppWindows(): boolean {
  const deviceType = useDeviceType();
  const supported = useSyncExternalStore(subscribeSupport, () => nativeSupport === true);
  return supported && (deviceType === "pad" || deviceType === "duo-unfolded");
}

export function threadWindowPath(environmentId: string, threadId: string): string {
  return `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

/** Opens the route in a new window, or brings forward the window already showing it. */
export function openAppWindow(path: string): void {
  void nativeWindows?.openWindow?.(path).catch(() => undefined);
}

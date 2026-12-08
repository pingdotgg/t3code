import * as Notifications from "expo-notifications";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";
import { AppRegistry } from "react-native";

import { m } from "../../i18n/messages";
import { isAppActive, subscribeAppActive } from "../../lib/appState";
import type { Preferences } from "../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  configureAndroidLocalAgentNotifications,
  isAndroidBackgroundConnectionRunning,
  startAndroidBackgroundConnection,
  stopAndroidBackgroundConnection,
  supportsAndroidBackgroundConnection,
} from "./androidNotifications";
import {
  startLocalAgentActivityListener,
  stopLocalAgentActivityListener,
} from "./localActivityListener";

// The native service starts this task to keep JS timers (reconnects, pings) running in the
// background. It must be registered before the first start, and never settles on its own.
if (supportsAndroidBackgroundConnection()) {
  AppRegistry.registerHeadlessTask(
    "T3BackgroundConnection",
    () => () => new Promise<void>(() => {}),
  );
}

/** True when agent activity reaches this device over its own connections, without the relay. */
export function androidBackgroundConnectionEnabled(preferences: Preferences): boolean {
  return (
    preferences.androidBackgroundConnectionEnabled === true && supportsAndroidBackgroundConnection()
  );
}

/**
 * App-lifetime: keeps the foreground service and the local activity listener in step with the
 * Background connection preference and notification permission. The settings toggle only saves
 * the preference, so launch and the toggle share this path.
 */
export function installAndroidBackgroundConnection(): () => void {
  if (!supportsAndroidBackgroundConnection()) return () => {};
  let enabled = false;
  let configuredOngoing: boolean | null = null;
  let generation = 0;

  const stop = () => {
    stopLocalAgentActivityListener();
    stopAndroidBackgroundConnection();
  };

  const reconcile = async () => {
    const run = ++generation;
    if (!enabled) {
      stop();
      return;
    }
    const permission = await Notifications.getPermissionsAsync().catch(() => null);
    if (run !== generation) return;
    if (!permission?.granted) {
      stop();
      return;
    }
    // Android 12+ refuses to start a foreground service from the background, so a launch
    // outside the foreground starts it on the next return instead. A running service only
    // needs its timer hold renewed, which also covers a sticky restart.
    if (isAppActive() || isAndroidBackgroundConnectionRunning()) {
      startAndroidBackgroundConnection({
        title: m(msg("Watching for agent activity")),
        channelName: m(msg("Background connection")),
      });
    }
    startLocalAgentActivityListener();
  };

  const unsubscribePreferences = appAtomRegistry.subscribe(
    mobilePreferencesAtom,
    (result) => {
      if (!AsyncResult.isSuccess(result)) return;
      const nextEnabled = androidBackgroundConnectionEnabled(result.value);
      // Local cards follow the same Ongoing Agent Activity preference as relay pushes.
      const ongoing = result.value.liveActivitiesEnabled !== false;
      if (nextEnabled && ongoing !== configuredOngoing) {
        configuredOngoing = ongoing;
        configureAndroidLocalAgentNotifications(ongoing);
      }
      if (nextEnabled === enabled) return;
      enabled = nextEnabled;
      void reconcile();
    },
    { immediate: true },
  );
  const unsubscribeActive = subscribeAppActive(() => {
    if (enabled) void reconcile();
  });
  return () => {
    generation++;
    unsubscribePreferences();
    unsubscribeActive();
  };
}

import { createWidgetRefresher, WIDGET_REFRESH_INTERVAL } from "./subscriptionUsageSnapshot";

export interface WidgetPresenceTracker {
  readonly getSnapshot: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly refresh: () => Promise<boolean>;
}

interface WidgetInstallationProbe {
  readonly hasExpoWidgets: boolean;
  readonly platform: string;
  readonly checkAndroid?: (() => boolean) | undefined;
  readonly checkIos?: (() => Promise<boolean>) | undefined;
}

/**
 * Resolves whether the SubscriptionUsage home-screen widget is installed.
 * Falls back to `true` when `ExpoWidgets` is present on an older native binary
 * without `hasInstalledWidget`, so OTA updates never break active widgets.
 */
export async function resolveSubscriptionUsageWidgetInstalled(
  probe: WidgetInstallationProbe,
): Promise<boolean> {
  if (!probe.hasExpoWidgets) return false;
  if (probe.platform === "android") {
    if (probe.checkAndroid === undefined) return true;
    try {
      return probe.checkAndroid();
    } catch {
      return true;
    }
  }
  if (probe.platform === "ios") {
    if (probe.checkIos === undefined) return true;
    try {
      return await probe.checkIos();
    } catch {
      return true;
    }
  }
  return false;
}

export function createWidgetPresenceTracker(
  checkInstalled: () => Promise<boolean>,
): WidgetPresenceTracker {
  let installed = false;
  let latestGeneration = 0;
  const listeners = new Set<() => void>();

  const setInstalled = (next: boolean) => {
    if (next === installed) return;
    installed = next;
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => installed,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: async () => {
      const generation = ++latestGeneration;
      let next = installed;
      try {
        next = await checkInstalled();
      } catch {
        next = true;
      }
      if (generation === latestGeneration) {
        setInstalled(next);
      }
      return installed;
    },
  };
}

interface GatedSubscriptionUsageRefreshDeps<Id> {
  readonly isAppActive: () => boolean;
  readonly isCatalogReady: () => boolean;
  readonly getRefreshableEnvironments: () => readonly Id[];
  readonly refreshEnvironment: (id: Id) => Promise<unknown>;
  readonly subscribeCatalog: (onChange: () => void) => () => void;
  readonly subscribeEnvironments: (onChange: () => void) => () => void;
  readonly subscribeAppState: (onChange: () => void) => () => void;
  readonly widgetPresence: WidgetPresenceTracker;
  readonly intervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Keeps provider quotas fresh for the home-screen usage widget only while a
 * SubscriptionUsage widget is actually installed and the app is active.
 */
export function installGatedSubscriptionUsageRefresh<Id>(
  deps: GatedSubscriptionUsageRefreshDeps<Id>,
): () => void {
  const intervalMs = deps.intervalMs ?? WIDGET_REFRESH_INTERVAL;
  const now = deps.now ?? Date.now;
  const refresh = createWidgetRefresher(deps.refreshEnvironment);
  let timer: ReturnType<typeof setInterval> | null = null;
  let wasActive = deps.isAppActive();
  let disposed = false;

  const stopTimer = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  const update = () => {
    if (
      disposed ||
      !deps.widgetPresence.getSnapshot() ||
      !deps.isAppActive() ||
      !deps.isCatalogReady()
    ) {
      return;
    }
    void refresh(deps.getRefreshableEnvironments(), now());
  };

  const syncTimerAndUpdate = () => {
    if (disposed) return;
    const shouldPoll = deps.widgetPresence.getSnapshot() && deps.isAppActive();
    if (shouldPoll) {
      if (timer === null) {
        timer = setInterval(update, intervalMs);
      }
      update();
    } else {
      stopTimer();
    }
  };

  const onAppStateChange = () => {
    if (disposed) return;
    const active = deps.isAppActive();
    const resumed = active && !wasActive;
    wasActive = active;
    if (resumed) {
      // Wait for widget presence before refreshing so removing a widget while backgrounded never fires a stale poll.
      void deps.widgetPresence.refresh().then(() => {
        syncTimerAndUpdate();
      });
      return;
    }
    syncTimerAndUpdate();
  };

  const unsubscribeCatalog = deps.subscribeCatalog(update);
  const unsubscribeEnvironments = deps.subscribeEnvironments(update);
  const unsubscribeAppState = deps.subscribeAppState(onAppStateChange);
  const unsubscribePresence = deps.widgetPresence.subscribe(syncTimerAndUpdate);

  syncTimerAndUpdate();
  if (wasActive) {
    void deps.widgetPresence.refresh();
  }

  return () => {
    disposed = true;
    stopTimer();
    unsubscribeCatalog();
    unsubscribeEnvironments();
    unsubscribeAppState();
    unsubscribePresence();
  };
}

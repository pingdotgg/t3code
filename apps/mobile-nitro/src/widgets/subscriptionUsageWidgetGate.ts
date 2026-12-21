import { createWidgetRefresher } from "./subscriptionUsageSnapshot.ts";

// apps/mobile's subscriptionUsageWidgetGate, without its checks for older native binaries.

export interface WidgetPresenceTracker {
  readonly getSnapshot: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  /** Asks the OS again. The newest call wins; a failed one counts as installed. */
  readonly refresh: () => Promise<boolean>;
}

export function createWidgetPresenceTracker(
  checkInstalled: () => Promise<boolean>,
): WidgetPresenceTracker {
  let installed = false;
  let latestCheck = 0;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => installed,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: async () => {
      const check = ++latestCheck;
      let next = installed;
      try {
        next = await checkInstalled();
      } catch {
        next = true;
      }
      if (check === latestCheck && next !== installed) {
        installed = next;
        for (const listener of listeners) listener();
      }
      return installed;
    },
  };
}

/**
 * Keeps provider quotas fresh for the Home Screen usage widget, only while the user has that
 * widget and the app is active: on each connection change and on a fixed interval. A return to
 * the app first asks whether the widget is still there, so one removed in the background never
 * causes a refresh.
 */
export function installGatedSubscriptionUsageRefresh<Id>(deps: {
  readonly isAppActive: () => boolean;
  readonly isCatalogReady: () => boolean;
  readonly getRefreshableEnvironments: () => ReadonlyArray<Id>;
  readonly refreshEnvironment: (id: Id) => Promise<unknown>;
  readonly subscribeCatalog: (onChange: () => void) => () => void;
  readonly subscribeEnvironments: (onChange: () => void) => () => void;
  readonly subscribeAppState: (onChange: () => void) => () => void;
  /** Calls `run` once per refresh interval until the returned function is called. */
  readonly startInterval: (run: () => void) => () => void;
  readonly widgetPresence: WidgetPresenceTracker;
}): () => void {
  const refresh = createWidgetRefresher(deps.refreshEnvironment);
  let stopInterval: (() => void) | null = null;
  let wasActive = deps.isAppActive();
  let wasInstalled = deps.widgetPresence.getSnapshot();
  let pendingCheck: Promise<boolean> | null = null;
  let disposed = false;

  const stopTimer = () => {
    stopInterval?.();
    stopInterval = null;
  };
  const update = () => {
    if (
      disposed ||
      pendingCheck !== null ||
      !deps.widgetPresence.getSnapshot() ||
      !deps.isAppActive() ||
      !deps.isCatalogReady()
    ) {
      return;
    }
    void refresh(deps.getRefreshableEnvironments(), Date.now());
  };
  const sync = () => {
    if (disposed) return;
    const installed = deps.widgetPresence.getSnapshot();
    // A widget the user just added shows fresh quotas, whatever was refreshed before.
    if (installed && !wasInstalled) refresh.resetCooldown();
    wasInstalled = installed;
    if (pendingCheck !== null || !installed || !deps.isAppActive()) {
      stopTimer();
      return;
    }
    stopInterval ??= deps.startInterval(update);
    update();
  };
  const checkPresence = () => {
    stopTimer();
    const check = deps.widgetPresence.refresh();
    pendingCheck = check;
    const settled = () => {
      if (disposed || pendingCheck !== check) return;
      pendingCheck = null;
      sync();
    };
    void check.then(settled, settled);
  };

  let initializing = true;
  const unsubscribes = [
    deps.subscribeCatalog(() => {
      if (!initializing) update();
    }),
    deps.subscribeEnvironments(() => {
      if (!initializing) update();
    }),
    deps.subscribeAppState(() => {
      if (disposed) return;
      const active = deps.isAppActive();
      const resumed = active && !wasActive;
      wasActive = active;
      if (resumed) {
        checkPresence();
        return;
      }
      if (!active) pendingCheck = null;
      sync();
    }),
    deps.widgetPresence.subscribe(sync),
  ];
  initializing = false;
  if (wasActive) checkPresence();
  else sync();

  return () => {
    disposed = true;
    pendingCheck = null;
    stopTimer();
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

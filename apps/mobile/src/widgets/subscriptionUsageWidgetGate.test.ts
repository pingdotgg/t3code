import { describe, expect, it, vi } from "vite-plus/test";

import { WIDGET_REFRESH_INTERVAL } from "./subscriptionUsageSnapshot";
import {
  createWidgetPresenceTracker,
  installGatedSubscriptionUsageRefresh,
  resolveSubscriptionUsageWidgetInstalled,
} from "./subscriptionUsageWidgetGate";

describe("resolveSubscriptionUsageWidgetInstalled", () => {
  it("returns false when ExpoWidgets is unavailable", async () => {
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: false,
        platform: "ios",
        checkIos: async () => true,
      }),
    ).toBe(false);
  });

  it("uses native Android and iOS widget queries when present", async () => {
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "android",
        checkAndroid: () => false,
      }),
    ).toBe(false);
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "android",
        checkAndroid: () => true,
      }),
    ).toBe(true);
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "ios",
        checkIos: async () => false,
      }),
    ).toBe(false);
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "ios",
        checkIos: async () => true,
      }),
    ).toBe(true);
  });

  it("falls back to true on older native binaries without hasInstalledWidget or on probe failure", async () => {
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "ios",
      }),
    ).toBe(true);
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "android",
      }),
    ).toBe(true);
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "ios",
        checkIos: async () => {
          throw new Error("WidgetKit unavailable");
        },
      }),
    ).toBe(true);
    expect(
      await resolveSubscriptionUsageWidgetInstalled({
        hasExpoWidgets: true,
        platform: "android",
        checkAndroid: () => {
          throw new Error("AppWidgetManager unavailable");
        },
      }),
    ).toBe(true);
  });
});

describe("installGatedSubscriptionUsageRefresh", () => {
  it("skips provider refreshes and timers until a SubscriptionUsage widget is installed, then stops when removed", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 1_000_000;
      let active = true;
      let widgetInstalled = false;
      const catalogListeners = new Set<() => void>();
      const environmentListeners = new Set<() => void>();
      const appStateListeners = new Set<() => void>();
      const refreshed: string[] = [];

      const tracker = createWidgetPresenceTracker(async () => widgetInstalled);
      const dispose = installGatedSubscriptionUsageRefresh({
        isAppActive: () => active,
        isCatalogReady: () => true,
        getRefreshableEnvironments: () => ["env-1", "env-2"],
        refreshEnvironment: async (id) => {
          refreshed.push(id);
        },
        subscribeCatalog: (listener) => {
          catalogListeners.add(listener);
          return () => catalogListeners.delete(listener);
        },
        subscribeEnvironments: (listener) => {
          environmentListeners.add(listener);
          return () => environmentListeners.delete(listener);
        },
        subscribeAppState: (listener) => {
          appStateListeners.add(listener);
          return () => appStateListeners.delete(listener);
        },
        widgetPresence: tracker,
        now: () => currentTime,
      });

      await Promise.resolve();
      expect(tracker.getSnapshot()).toBe(false);
      expect(refreshed).toEqual([]);

      // No timer polls or event-driven refreshes occur while no widget is installed.
      for (const listener of environmentListeners) listener();
      for (const listener of catalogListeners) listener();
      currentTime += WIDGET_REFRESH_INTERVAL * 3;
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 3);
      expect(refreshed).toEqual([]);

      // User backgrounds app, installs the widget, and returns to foreground.
      active = false;
      for (const listener of appStateListeners) listener();
      widgetInstalled = true;
      active = true;
      for (const listener of appStateListeners) listener();
      await Promise.resolve();
      await Promise.resolve();

      expect(tracker.getSnapshot()).toBe(true);
      expect(refreshed).toEqual(["env-1", "env-2"]);

      // While installed and active, the 5-minute interval refreshes quotas.
      currentTime += WIDGET_REFRESH_INTERVAL;
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL);
      expect(refreshed).toEqual(["env-1", "env-2", "env-1", "env-2"]);

      // User backgrounds past the refresh interval, removes the widget, and resumes: no stale refresh fires.
      active = false;
      for (const listener of appStateListeners) listener();
      currentTime += WIDGET_REFRESH_INTERVAL;
      widgetInstalled = false;
      active = true;
      for (const listener of appStateListeners) listener();
      await Promise.resolve();
      await Promise.resolve();

      expect(tracker.getSnapshot()).toBe(false);
      expect(refreshed).toEqual(["env-1", "env-2", "env-1", "env-2"]);
      currentTime += WIDGET_REFRESH_INTERVAL * 2;
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 2);
      expect(refreshed).toEqual(["env-1", "env-2", "env-1", "env-2"]);

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale out-of-order widget presence resolutions", async () => {
    let resolveFirst!: (value: boolean) => void;
    let resolveSecond!: (value: boolean) => void;
    let call = 0;
    const tracker = createWidgetPresenceTracker(
      () =>
        new Promise<boolean>((resolve) => {
          call += 1;
          if (call === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        }),
    );

    const first = tracker.refresh();
    const second = tracker.refresh();
    resolveSecond(false);
    await second;
    expect(tracker.getSnapshot()).toBe(false);

    resolveFirst(true);
    await first;
    expect(tracker.getSnapshot()).toBe(false);
  });

  it("suppresses catalog and environment refreshes while a foreground resume presence probe is pending", async () => {
    let currentTime = 1_000_000;
    let active = true;
    const catalogListeners = new Set<() => void>();
    const environmentListeners = new Set<() => void>();
    const appStateListeners = new Set<() => void>();
    const refreshed: string[] = [];
    const pendingProbes: Array<(installed: boolean) => void> = [];

    const tracker = createWidgetPresenceTracker(
      () =>
        new Promise<boolean>((resolve) => {
          pendingProbes.push(resolve);
        }),
    );

    const dispose = installGatedSubscriptionUsageRefresh({
      isAppActive: () => active,
      isCatalogReady: () => true,
      getRefreshableEnvironments: () => ["env-1"],
      refreshEnvironment: async (id) => {
        refreshed.push(id);
      },
      subscribeCatalog: (listener) => {
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      },
      subscribeEnvironments: (listener) => {
        environmentListeners.add(listener);
        return () => environmentListeners.delete(listener);
      },
      subscribeAppState: (listener) => {
        appStateListeners.add(listener);
        return () => appStateListeners.delete(listener);
      },
      widgetPresence: tracker,
      now: () => currentTime,
    });

    // Startup probe confirms the widget is installed and triggers the initial refresh.
    expect(pendingProbes).toHaveLength(1);
    pendingProbes.shift()!(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(tracker.getSnapshot()).toBe(true);
    expect(refreshed).toEqual(["env-1"]);

    // Background past the refresh interval, remove the widget, then resume.
    active = false;
    for (const listener of appStateListeners) listener();
    currentTime += WIDGET_REFRESH_INTERVAL;
    active = true;
    for (const listener of appStateListeners) listener();
    expect(pendingProbes).toHaveLength(1);
    // Snapshot is still stale `true` while the native probe is pending.
    expect(tracker.getSnapshot()).toBe(true);

    // Catalog and environment updates arriving before the probe settles must not fire a stale poll.
    for (const listener of catalogListeners) listener();
    for (const listener of environmentListeners) listener();
    expect(refreshed).toEqual(["env-1"]);

    // Probe settles with `false`: no refresh fires.
    pendingProbes.shift()!(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(tracker.getSnapshot()).toBe(false);
    expect(refreshed).toEqual(["env-1"]);

    // Background again, reinstall the widget, and resume: once probe resolves `true`, refresh runs.
    active = false;
    for (const listener of appStateListeners) listener();
    active = true;
    for (const listener of appStateListeners) listener();
    expect(pendingProbes).toHaveLength(1);
    for (const listener of environmentListeners) listener();
    expect(refreshed).toEqual(["env-1"]);

    pendingProbes.shift()!(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(tracker.getSnapshot()).toBe(true);
    expect(refreshed).toEqual(["env-1", "env-1"]);

    dispose();
  });

  it("immediately refreshes quotas when widget presence transitions false -> true even within the cooldown window", async () => {
    let currentTime = 1_000_000;
    let active = true;
    let widgetInstalled = true;
    const appStateListeners = new Set<() => void>();
    const refreshed: string[] = [];

    const tracker = createWidgetPresenceTracker(async () => widgetInstalled);
    const dispose = installGatedSubscriptionUsageRefresh({
      isAppActive: () => active,
      isCatalogReady: () => true,
      getRefreshableEnvironments: () => ["env-1"],
      refreshEnvironment: async (id) => {
        refreshed.push(id);
      },
      subscribeCatalog: () => () => undefined,
      subscribeEnvironments: () => () => undefined,
      subscribeAppState: (listener) => {
        appStateListeners.add(listener);
        return () => appStateListeners.delete(listener);
      },
      widgetPresence: tracker,
      now: () => currentTime,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(refreshed).toEqual(["env-1"]);

    // User removes the widget and resumes within the 5-minute cooldown.
    currentTime += 60_000;
    active = false;
    for (const listener of appStateListeners) listener();
    widgetInstalled = false;
    active = true;
    for (const listener of appStateListeners) listener();
    await Promise.resolve();
    await Promise.resolve();
    expect(tracker.getSnapshot()).toBe(false);
    expect(refreshed).toEqual(["env-1"]);

    // User newly adds the widget back 1 minute later (still inside the 5-minute window).
    currentTime += 60_000;
    active = false;
    for (const listener of appStateListeners) listener();
    widgetInstalled = true;
    active = true;
    for (const listener of appStateListeners) listener();
    await Promise.resolve();
    await Promise.resolve();
    expect(tracker.getSnapshot()).toBe(true);
    expect(refreshed).toEqual(["env-1", "env-1"]);

    dispose();
  });
});

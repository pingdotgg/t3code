import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildSubscriptionUsageSnapshot,
  createWidgetRefresher,
  subscriptionUsageDeadlines,
  WIDGET_REFRESH_INTERVAL,
} from "./subscriptionUsageSnapshot.ts";
import {
  createWidgetPresenceTracker,
  installGatedSubscriptionUsageRefresh,
} from "./subscriptionUsageWidgetGate.ts";

function presentation(overrides: {
  driver: "codex" | "claudeAgent";
  checkedAt: string;
  remainingUsedPercent: number;
  resetsAt?: string;
  email?: string;
  displayName?: string;
}) {
  return {
    entry: { target: { label: "MacBook" } },
    serverConfig: {
      providers: [
        {
          driver: overrides.driver,
          enabled: true,
          installed: true,
          instanceId: `${overrides.driver}-1`,
          displayName: overrides.displayName,
          auth: { email: overrides.email },
          usageLimits: {
            checkedAt: overrides.checkedAt,
            windows: [
              {
                kind: "session",
                label: "Session",
                usedPercent: overrides.remainingUsedPercent,
                ...(overrides.resetsAt ? { resetsAt: overrides.resetsAt } : {}),
              },
            ],
          },
        },
      ],
    },
  };
}

describe("subscriptionUsageSnapshot", () => {
  it.each([
    ["the default instance label", undefined, "Claude Agent 1"],
    ["a custom instance label", "Work", "Work"],
    ["email initials", "alice@example.com", "AE"],
  ] as const)("uses %s without exposing account emails", (_, displayName, expectedName) => {
    const checkedAt = "2026-12-01T10:00:00.000Z";
    const resetsAt = "2026-12-01T15:00:00.000Z";
    const snapshot = buildSubscriptionUsageSnapshot(
      new Map([
        [
          "env-1",
          presentation({
            driver: "claudeAgent",
            checkedAt,
            remainingUsedPercent: 30,
            resetsAt,
            email: "alice@example.com",
            ...(displayName === undefined ? {} : { displayName }),
          }),
        ],
      ]) as never,
      "t3nitro://settings/usage?tab=limits",
    );

    expect(snapshot.providers).toHaveLength(1);
    const claude = snapshot.providers[0]!;
    expect(claude.name).toBe("Claude");
    expect(claude.windows[0]?.remaining).toBe(70);
    expect(claude.windows[0]?.accounts?.[0]?.name).toBe(expectedName);
    expect(JSON.stringify(snapshot)).not.toContain("alice@example.com");
  });

  it("computes sorted future expiry deadlines", () => {
    const now = Date.parse("2026-12-01T10:00:00.000Z");
    const deadlines = subscriptionUsageDeadlines(
      {
        checkedAt: now,
        providers: [
          { name: "Codex", detail: "", windows: [], expiresAt: now + 60_000, totalWindows: 0 },
          { name: "Claude", detail: "", windows: [], expiresAt: now + 30_000, totalWindows: 0 },
          { name: "Past", detail: "", windows: [], expiresAt: now - 1_000, totalWindows: 0 },
        ],
      },
      now,
    );
    expect(deadlines).toEqual([now + 30_000, now + 60_000]);
  });

  it("throttles refreshes per environment by WIDGET_REFRESH_INTERVAL", async () => {
    const refresh = vi.fn(async (_id: string) => undefined);
    const run = createWidgetRefresher(refresh);

    await run(["env-1"], 1_000);
    await run(["env-1"], 1_000 + WIDGET_REFRESH_INTERVAL - 1);
    expect(refresh).toHaveBeenCalledTimes(1);

    await run(["env-1"], 1_000 + WIDGET_REFRESH_INTERVAL);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("installGatedSubscriptionUsageRefresh", () => {
  it("refreshes quotas only while a usage widget is installed, checking again on each return", async () => {
    vi.useFakeTimers();
    try {
      let installed = false;
      let active = true;
      let notifyAppState = () => {};
      const refreshEnvironment = vi.fn(async (_id: string) => undefined);
      const stop = installGatedSubscriptionUsageRefresh({
        isAppActive: () => active,
        isCatalogReady: () => true,
        getRefreshableEnvironments: () => ["env"],
        refreshEnvironment,
        subscribeCatalog: () => () => {},
        subscribeEnvironments: () => () => {},
        subscribeAppState: (onChange) => {
          notifyAppState = onChange;
          return () => {};
        },
        startInterval: (run) => {
          const timer = setInterval(run, WIDGET_REFRESH_INTERVAL);
          return () => clearInterval(timer);
        },
        widgetPresence: createWidgetPresenceTracker(async () => installed),
      });
      const setActive = async (next: boolean) => {
        active = next;
        notifyAppState();
        await vi.advanceTimersByTimeAsync(0);
      };

      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 3);
      expect(refreshEnvironment).toHaveBeenCalledTimes(0);

      // Added while the app was in the background: the return refreshes at once.
      await setActive(false);
      installed = true;
      await setActive(true);
      expect(refreshEnvironment).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL);
      expect(refreshEnvironment).toHaveBeenCalledTimes(2);

      // Removed, then added again within the cooldown of the last refresh: it still refreshes.
      await setActive(false);
      installed = false;
      await setActive(true);
      await setActive(false);
      installed = true;
      await setActive(true);
      expect(refreshEnvironment).toHaveBeenCalledTimes(3);

      // Removed in the background: the return and the interval refresh nothing.
      await setActive(false);
      installed = false;
      await setActive(true);
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 3);
      expect(refreshEnvironment).toHaveBeenCalledTimes(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

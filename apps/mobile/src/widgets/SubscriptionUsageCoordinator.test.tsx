import { RegistryContext } from "@effect/atom-react";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  installed: false,
  published: [] as Array<{ showUsed?: boolean }>,
  republishedActivity: 0,
  presenceListeners: new Set<() => void>(),
  showUsedAtom: null as Atom.Writable<boolean | null> | null,
  setInstalled(next: boolean) {
    if (next === this.installed) return;
    this.installed = next;
    for (const listener of this.presenceListeners) listener();
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-linking", () => ({
  createURL: (path: string) => `t3://${path}`,
}));

vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeMode: "dark",
    themeAppearance: "dark",
    themeVariablesByAppearance: {
      light: {
        "--color-background": "#ffffff",
        "--color-card": "#f8f8f8",
        "--color-foreground": "#111111",
        "--color-muted-foreground": "#666666",
        "--color-border": "#dddddd",
      },
      dark: {
        "--color-background": "#111111",
        "--color-card": "#1a1a1a",
        "--color-foreground": "#f8f8f8",
        "--color-muted-foreground": "#999999",
        "--color-border": "#333333",
      },
    },
    isReady: true,
  }),
}));

vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({ isReady: true }),
    },
  };
});

vi.mock("../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      presentationsWithProvidersAtom: Atom.make(new Map()),
    },
  };
});

vi.mock("../state/preferences", async () => {
  const { Atom } = await import("effect/reactivity");
  const showUsedAtom = Atom.make<boolean | null>(false).pipe(Atom.keepAlive);
  harness.showUsedAtom = showUsedAtom;
  return {
    usageLimitsShowUsedAtom: showUsedAtom,
  };
});

vi.mock("./publishAgentActivityWidget", () => ({
  republishAgentActivityWidget: async () => {
    harness.republishedActivity += 1;
  },
}));

vi.mock("./publishSubscriptionUsage", () => ({
  publishSubscriptionUsage: async (snapshot: { showUsed?: boolean }) => {
    harness.published.push(snapshot);
  },
}));

vi.mock("./subscriptionUsageWidgetPresence", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useSubscriptionUsageWidgetInstalled: () =>
      useSyncExternalStore(
        (listener) => {
          harness.presenceListeners.add(listener);
          return () => harness.presenceListeners.delete(listener);
        },
        () => harness.installed,
      ),
  };
});

import { SubscriptionUsageCoordinator } from "./SubscriptionUsageCoordinator";

describe("SubscriptionUsageCoordinator", () => {
  it("skips publishing while no widget is installed and publishes immediately when presence transitions false -> true", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    harness.installed = false;
    harness.published = [];
    harness.republishedActivity = 0;

    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <SubscriptionUsageCoordinator />
          </RegistryContext>,
        );
      });
      await Promise.resolve();
      expect(harness.published).toEqual([]);

      // Newly adding the widget mounts the publisher and immediately publishes a snapshot.
      await act(async () => {
        harness.setInstalled(true);
      });
      await Promise.resolve();
      expect(harness.published).toHaveLength(1);
      expect(harness.published[0]?.showUsed).toBe(false);

      // Flipping Show usage consumed republishes the widget immediately with showUsed enabled.
      await act(async () => {
        registry.set(harness.showUsedAtom!, true);
      });
      await Promise.resolve();
      expect(harness.published).toHaveLength(2);
      expect(harness.published[1]?.showUsed).toBe(true);

      // Removing and re-adding the widget publishes immediately again on false -> true.
      await act(async () => {
        harness.setInstalled(false);
      });
      await Promise.resolve();
      expect(harness.published).toHaveLength(2);

      await act(async () => {
        harness.setInstalled(true);
      });
      await Promise.resolve();
      expect(harness.published).toHaveLength(3);
      expect(harness.published[2]?.showUsed).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

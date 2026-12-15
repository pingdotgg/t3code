import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useEffect, useRef } from "react";
import { Platform } from "nitro-ui-core";

import { useLocale, useMessages, type MessageResolver } from "../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import {
  environmentCatalog,
  environmentPresentations,
  environmentShell,
} from "../state/environments.ts";
import { preferencesAtom, preferencesLoadedAtom } from "../state/preferences.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { serverEnvironment } from "../state/server.ts";
import { themeFor } from "../ui/theme.ts";
import { republishAppShortcuts } from "../features/shortcuts/appShortcutsRuntime.ts";
import { republishAgentActivityWidget } from "./agentActivityWidget.ts";
import {
  buildSubscriptionUsageSnapshot,
  subscriptionUsageDeadlines,
  WIDGET_REFRESH_INTERVAL,
} from "./subscriptionUsageSnapshot.ts";
import {
  createWidgetPresenceTracker,
  installGatedSubscriptionUsageRefresh,
} from "./subscriptionUsageWidgetGate.ts";
import { createWidgetTheme } from "./widgetTheme.ts";

// Defer initial widget IPC/disk work past cold launch (<500ms) and coalesce bursts during hydration.
const INITIAL_WIDGET_PUBLISH_DELAY_MS = 750;
const WIDGET_PUBLISH_DEBOUNCE_MS = 300;

const snapshotAtoms = new Map<string, ReturnType<typeof makeSnapshotAtom>>();

function usageWidgetDeepLinkUrl(): string {
  try {
    return t3Platform().getAppBuild().bundleId.endsWith(".dev")
      ? "zero-dev://settings/usage?tab=limits"
      : "zero://settings/usage?tab=limits";
  } catch {
    return "zero://settings/usage?tab=limits";
  }
}

function makeSnapshotAtom(resolve: MessageResolver) {
  return Atom.make((get) =>
    buildSubscriptionUsageSnapshot(
      get(environmentPresentations.presentationsWithProvidersAtom),
      usageWidgetDeepLinkUrl(),
      Platform.OS === "android" ? Infinity : 6,
      resolve,
    ),
  ).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)));
}

function snapshotAtom(locale: string, resolve: MessageResolver) {
  let atom = snapshotAtoms.get(locale);
  if (atom === undefined) {
    atom = makeSnapshotAtom(resolve);
    snapshotAtoms.set(locale, atom);
  }
  return atom;
}

const shellSettledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" || Option.isSome(shell.error);
  }),
);

const refreshableEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)]
    .filter(
      ([environmentId, presentation]) =>
        presentation.connection.phase === "connected" && get(shellSettledAtom(environmentId)),
    )
    .map(([environmentId]) => environmentId),
);

const subscriptionUsageWidgetPresence = createWidgetPresenceTracker(() =>
  t3Platform().hasInstalledWidget("SubscriptionUsage"),
);

function installSubscriptionUsageRefresh(): () => void {
  let stop: (() => void) | undefined;
  // Past cold launch, like the first publish: the widget check is IPC with the widget host.
  const initialTimer = setTimeout(() => {
    stop = installGatedSubscriptionUsageRefresh({
      isAppActive: () => currentAppState() === "active",
      isCatalogReady: () => appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady,
      getRefreshableEnvironments: () => appAtomRegistry.get(refreshableEnvironmentsAtom),
      refreshEnvironment: (environmentId: EnvironmentId) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.refreshProviders,
          { environmentId, input: { limitsOnly: true } },
          { label: serverEnvironment.refreshProviders.label, reportFailure: false },
        ),
      subscribeCatalog: (onChange) =>
        appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onChange),
      subscribeEnvironments: (onChange) =>
        appAtomRegistry.subscribe(refreshableEnvironmentsAtom, onChange),
      subscribeAppState: (onChange) => onAppStateChange(onChange),
      startInterval: (run) => {
        const timer = setInterval(run, WIDGET_REFRESH_INTERVAL);
        return () => clearInterval(timer);
      },
      widgetPresence: subscriptionUsageWidgetPresence,
    });
  }, INITIAL_WIDGET_PUBLISH_DELAY_MS);
  return () => {
    clearTimeout(initialTimer);
    stop?.();
  };
}

/**
 * Publishes throttled, deferred subscription usage and agent activity snapshots to native
 * Home Screen widgets (iOS WidgetKit & Android AppWidgetProvider).
 */
export function WidgetSyncCoordinator() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const preferences = useAtomValue(preferencesAtom);
  const resolve = useMessages();
  const locale = useLocale();
  const snapshot = useAtomValue(snapshotAtom(locale, resolve));
  const hasPublishedOnceRef = useRef(false);

  // Quota refresher for the usage widget: only while one is installed, after thread shells settle.
  useEffect(() => installSubscriptionUsageRefresh(), []);

  useEffect(() => {
    if (!catalog.isReady || !preferencesLoaded) return;
    const delay = hasPublishedOnceRef.current
      ? WIDGET_PUBLISH_DEBOUNCE_MS
      : INITIAL_WIDGET_PUBLISH_DELAY_MS;
    const timer = setTimeout(() => {
      hasPublishedOnceRef.current = true;
      try {
        const light = themeFor(preferences.lightThemeId, "light").variables;
        const dark = themeFor(preferences.darkThemeId, "dark").variables;
        const payload = {
          ...snapshot,
          theme: createWidgetTheme(preferences.theme, { light, dark }),
        };
        const deadlines = subscriptionUsageDeadlines(snapshot, Date.now());
        t3Platform().setWidgetSnapshot("SubscriptionUsage", JSON.stringify(payload), deadlines);
      } catch {
        // Non-fatal if widget host is unavailable.
      }
    }, delay);
    return () => clearTimeout(timer);
  }, [
    catalog.isReady,
    preferencesLoaded,
    snapshot,
    preferences.theme,
    preferences.lightThemeId,
    preferences.darkThemeId,
  ]);

  useEffect(() => {
    republishAgentActivityWidget(resolve);
    republishAppShortcuts();
  }, [resolve]);

  return null;
}

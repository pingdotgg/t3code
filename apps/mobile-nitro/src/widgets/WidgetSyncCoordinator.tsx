import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MobileThemeIds } from "@t3tools/shared/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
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
import { useActiveThemeIds } from "../state/cabricodeOrgDefaults.ts";
import type { ThemePreference } from "../state/preferences.logic.ts";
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
import {
  homeWidgetSourcesAtom,
  publishHomeWidgets,
  syncHomeWidgetEdits,
} from "./homeWidgetsRuntime.ts";
import { createWidgetTheme } from "./widgetTheme.ts";

// Defer initial widget IPC/disk work past cold launch (<500ms) and coalesce bursts during hydration.
const INITIAL_WIDGET_PUBLISH_DELAY_MS = 750;
const WIDGET_PUBLISH_DEBOUNCE_MS = 300;

// Provider presentations change on every limits reply; rebuild the widget once they settle.
const settledPresentationsAtom = environmentPresentations.presentationsWithProvidersAtom.pipe(
  Atom.debounce(`${WIDGET_PUBLISH_DEBOUNCE_MS} millis`),
);

const snapshotAtoms = new Map<string, ReturnType<typeof makeSnapshotAtom>>();

function makeSnapshotAtom(resolve: MessageResolver) {
  return Atom.make((get) =>
    buildSubscriptionUsageSnapshot(
      get(settledPresentationsAtom),
      "cabricode://settings/usage?tab=limits",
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

function widgetTheme(
  theme: ThemePreference,
  themeIds: MobileThemeIds,
  customThemes: ReadonlyArray<ThemeDefinition>,
) {
  const light = themeFor(themeIds.light, "light", customThemes).variables;
  const dark = themeFor(themeIds.dark, "dark", customThemes).variables;
  return createWidgetTheme(theme, { light, dark });
}

/**
 * Publishes throttled, deferred subscription usage and agent activity snapshots to native
 * Home Screen widgets (iOS WidgetKit & Android AppWidgetProvider).
 */
export function WidgetSyncCoordinator() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const themeMode = useAtomValue(preferencesAtom, (preferences) => preferences.theme);
  const themeIds = useActiveThemeIds();
  const customThemes = useAtomValue(preferencesAtom, (preferences) => preferences.customThemes);
  const resolve = useMessages();
  const locale = useLocale();
  const snapshot = useAtomValue(snapshotAtom(locale, resolve));
  const homeWidgetSources = useAtomValue(homeWidgetSourcesAtom);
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
        const theme = widgetTheme(themeMode, themeIds, customThemes);
        const deadlines = subscriptionUsageDeadlines(snapshot, Date.now());
        t3Platform().setWidgetSnapshot(
          "SubscriptionUsage",
          JSON.stringify({ ...snapshot, theme }),
          deadlines,
        );
      } catch {
        // Non-fatal if widget host is unavailable.
      }
    }, delay);
    return () => clearTimeout(timer);
  }, [catalog.isReady, preferencesLoaded, snapshot, themeMode, themeIds, customThemes]);

  // Always published, even with no widget placed: the widget picker reads this list.
  useEffect(() => {
    if (!catalog.isReady || !preferencesLoaded) return;
    const timer = setTimeout(() => {
      try {
        publishHomeWidgets(
          homeWidgetSources,
          widgetTheme(themeMode, themeIds, customThemes),
          resolve,
        );
      } catch {
        // Non-fatal if widget host is unavailable.
      }
    }, INITIAL_WIDGET_PUBLISH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [
    catalog.isReady,
    preferencesLoaded,
    homeWidgetSources,
    themeMode,
    themeIds,
    customThemes,
    resolve,
  ]);

  // Taps on interactive widgets wait on the phone until the app is back in front.
  useEffect(
    () =>
      onAppStateChange((state) => {
        if (state === "active") void syncHomeWidgetEdits();
      }),
    [],
  );

  useEffect(() => {
    republishAgentActivityWidget(resolve);
    republishAppShortcuts();
  }, [resolve]);

  return null;
}

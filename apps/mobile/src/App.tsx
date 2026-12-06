import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  CommonActions,
  NavigationContainer,
  getActionFromState,
  getStateFromPath,
  type LinkingOptions,
  type NavigationAction,
  type NavigationState,
} from "@react-navigation/native";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { pipe } from "effect/Function";
import { Atom } from "effect/reactivity";
import { requireNativeModule } from "expo";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { useLocale } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, StatusBar } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider, initialWindowMetrics } from "react-native-safe-area-context";

import {
  RootStack,
  rootNavigationPathConfig,
  rootPathnameFromState,
  workspaceLocationFromState,
} from "./Stack";
import * as Dialog from "./components/ui/Dialog";
import { OverlayPortalHost } from "./components/ui/OverlayPortal";
import { markPerfProbe } from "./connection/app-state-wakeups";
import { environmentCatalog } from "./connection/catalog";
import {
  installAgentNotificationNavigation,
  setAgentNotificationPathname,
} from "./features/agent-awareness/notificationNavigation";
import { CloudAuthProvider } from "./features/cloud/CloudAuthProvider";
import { hasCloudPublicConfig } from "./features/cloud/publicConfig";
import {
  pairingFormLinkAction,
  startDevAutoConnect,
  withoutPairingTarget,
} from "./features/connection/devAutoConnect";
import { perfProbe } from "./features/development/perf-probe-hooks";
import { connectHomeFirstPaintSignal } from "./features/home/home-first-paint-gate";
import {
  isPostLaunchIdleReady,
  launchSplashHomeRowsPending,
  markLaunchNonHomeRoutePainted,
  markPostLaunchIdleReady,
  markPostSplashReady,
  onPostLaunchIdleReady,
  onPostSplashReady,
  settleLaunchSplashHomeRows,
  splashCanHide,
  subscribePostLaunchIdleReady,
  useLaunchNonHomeRoutePainted,
  useLaunchSplashHomeBootSnapshotRowsRendered,
  useLaunchSplashHomeRowsPending,
  usePostLaunchIdleReady,
} from "./features/home/home-launch-splash";
import { workspaceDetailLinkAction } from "./features/layout/workspace/workspace-detail-selection";
import {
  hydrateWorkspaceSelections,
  launchURLNow,
  launchWorkspaceURL,
  markWorkspaceThreadReopened,
  readLaunchLink,
  recordWorkspaceSelections,
  settingsLinkPage,
} from "./features/layout/workspace/workspace-selection-store";
import {
  resolvePendingNewTaskPromptLink,
  takeNewTaskPromptLink,
} from "./features/prompt-links/newTaskPromptLink";
import {
  resolvePendingThreadPromptLink,
  takeThreadPromptLink,
} from "./features/prompt-links/threadPromptLink";
import {
  AppearancePreferencesProvider,
  installAppearanceRuntime,
  useAppearancePreferences,
  useAppearancePreferencesReady,
} from "./features/settings/appearance/AppearancePreferencesProvider";
import { takeScheduledTaskNewLink } from "./features/settings/scheduled-task-editor-state";
import {
  restoreSettingsLinkState,
  settingsLinkAction,
} from "./features/settings/settings-navigation";
import {
  installAppShortcuts,
  recordAppShortcutNavigationState,
  republishAppShortcuts,
} from "./features/shortcuts/appShortcutsRuntime";
import { installShowcaseCapture } from "./features/showcase/ShowcaseCaptureCoordinator";
import { prepareNativeShowcaseCapture } from "./features/showcase/nativeShowcaseScene";
import { ThreadArrangementHost } from "./features/threads/ThreadArrangementSheet";
import { GlobalVoiceInputControl } from "./features/voice-input/GlobalVoiceInputControl";
import { I18nProvider } from "./i18n/I18nProvider";
import { DEFAULT_LOCALE } from "./i18n/locales";
import { restoreDraftLinkState, shouldHandleAppLink } from "./lib/appLinking";
import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "./lib/foundation-fast-refresh";
import {
  attachRootNavigation,
  flushRootNavigationQueue,
  linkToRootPath,
  rootNavigationRef,
} from "./lib/rootNavigation";
import { useMobileNavigationTheme } from "./lib/useMobileNavigationTheme";
import { useNativeWorkspaceColumnsReady } from "./native/NativeWorkspaceColumns";
import { NativeLayoutMetricsProvider } from "./native/native-layout-metrics";
import { readBootSnapshotSync } from "./persistence/boot-snapshot";
import { appAtomRegistry } from "./state/atom-registry";
import { environmentShell, shellCachesReadAtom } from "./state/shell";

import "../global.css";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void hydrateWorkspaceSelections();

function getAppStateFromPath(path: string, options: Parameters<typeof getStateFromPath>[1]) {
  return pipe(
    getStateFromPath(path, options),
    (state) => restoreDraftLinkState(state, path),
    (state) => restoreSettingsLinkState(state, settingsLinkPage()),
    takeThreadPromptLink,
    takeNewTaskPromptLink,
    withoutPairingTarget,
    startDevAutoConnect,
    takeScheduledTaskNewLink,
  );
}

async function readInitialURL() {
  const link = await readLaunchLink().catch(() => null);
  markPerfProbe("nav-link-read");
  const url = link ?? (await launchWorkspaceURL());
  markPerfProbe(
    link ? "nav-initial-url:link" : url ? "nav-initial-url:thread" : "nav-initial-url:none",
  );
  return url;
}

const appLinking: LinkingOptions<ReactNavigation.RootParamList> = {
  prefixes: [
    Linking.createURL("/"),
    "t3code://",
    "t3code-dev://",
    "t3code-preview://",
    DEFAULT_HOSTED_APP_URL,
  ],
  enabled: true,
  config: rootNavigationPathConfig as LinkingOptions<ReactNavigation.RootParamList>["config"],
  filter: (url: string) => shouldHandleAppLink(url, hasCloudPublicConfig()),
  // A synchronous string/null lets the container render its screens on the first pass.
  getInitialURL: () => {
    const url = launchURLNow();
    if (url === undefined) return readInitialURL();
    markPerfProbe("nav-link-read");
    markPerfProbe(url ? "nav-initial-url:thread-now" : "nav-initial-url:none-now");
    return url;
  },
  getActionFromState: (
    state: Parameters<typeof getActionFromState>[0],
    options: Parameters<typeof getActionFromState>[1],
  ): ReturnType<typeof getActionFromState> => {
    const current = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
    const selection = workspaceDetailLinkAction(state);
    // A link to a chat is a choice of that chat, also when the app had reopened that same chat.
    if (selection?.payload.detail.name === "Thread") markWorkspaceThreadReopened(undefined);
    return (
      // Our router handles the selection; React Navigation's type only lists its own actions.
      (selection as ReturnType<typeof getActionFromState>) ??
      pairingFormLinkAction(state, current) ??
      settingsLinkAction(state, current) ??
      getActionFromState(state, options)
    );
  },
  getStateFromPath: getAppStateFromPath,
};

function appLinkAction(href: string): NavigationAction {
  const state = getAppStateFromPath(href, rootNavigationPathConfig);
  if (!state) throw new Error(`Failed to parse the href to a navigation state (${href}).`);
  return (
    appLinking.getActionFromState?.(state, rootNavigationPathConfig) ?? CommonActions.reset(state)
  );
}

function linkToAppPath(href: string): void {
  linkToRootPath(href, appLinkAction);
}

const RootNavigator = RootStack.getComponent();
const rootNavigatorElement = <RootNavigator />;

let deferredNavStateHandler: ((state: NavigationState | undefined) => void) | null = null;

function handleNavigationStateChange(state: NavigationState | undefined): void {
  recordWorkspaceSelections(state);
  resolvePendingNewTaskPromptLink(state);
  resolvePendingThreadPromptLink(state);
  if (state) {
    // A launch that opens another route has no Home rows for the splash to wait for.
    // Live Thread routes report readiness once ThreadFeed settles; non-Thread routes settle here.
    const activeRoute = state.routes[state.index];
    if (activeRoute && activeRoute.name !== "Home") {
      settleLaunchSplashHomeRows();
      if (activeRoute.name !== "Thread") {
        markLaunchNonHomeRoutePainted();
      }
    }
    setAgentNotificationPathname(workspaceLocationFromState(state).pathname);
    recordAppShortcutNavigationState(state);
  }
  deferredNavStateHandler?.(state);
}

function handleNavigationReady(): void {
  markPerfProbe("nav-ready");
  handleNavigationStateChange(rootNavigationRef.getRootState());
  flushRootNavigationQueue();
}

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const POST_LAUNCH_IDLE_AFTER_LIVE_MS = 50;
const POST_LAUNCH_IDLE_FALLBACK_MS = 1_500;

const anyEnvironmentShellLiveAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return false;
  let hasEnabled = false;
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    hasEnabled = true;
    if (get(environmentShell.stateValueAtom(environmentId)).status === "live") {
      return true;
    }
  }
  return !hasEnabled;
}).pipe(Atom.withLabel("mobile:any-environment-shell-live"));

function installPostLaunchIdleTrigger(): () => void {
  let disposed = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let paintTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeShell: (() => void) | null = null;

  const cleanup = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (paintTimer !== null) {
      clearTimeout(paintTimer);
      paintTimer = null;
    }
    unsubscribeShell?.();
    unsubscribeShell = null;
  };

  const cancelPostSplash = onPostSplashReady(() => {
    if (disposed || isPostLaunchIdleReady()) return;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      cleanup();
      if (!disposed) markPostLaunchIdleReady();
    }, POST_LAUNCH_IDLE_FALLBACK_MS);

    let liveSeen = false;
    const onLiveChange = (isLive: boolean) => {
      if (!isLive || liveSeen || disposed) return;
      liveSeen = true;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      unsubscribeShell?.();
      unsubscribeShell = null;
      paintTimer = setTimeout(() => {
        paintTimer = null;
        if (!disposed) markPostLaunchIdleReady();
      }, POST_LAUNCH_IDLE_AFTER_LIVE_MS);
    };

    const unsubscribe = appAtomRegistry.subscribe(anyEnvironmentShellLiveAtom, onLiveChange, {
      immediate: true,
    });
    if (liveSeen || disposed) {
      unsubscribe();
    } else {
      unsubscribeShell = unsubscribe;
    }
  });

  return () => {
    disposed = true;
    cancelPostSplash();
    cleanup();
  };
}

const outboxNeededAtBoot = readBootSnapshotSync()?.hasQueuedOutbox === true;
const appServiceDisposers: Array<() => void> = [
  installAppearanceRuntime(),
  installAgentNotificationNavigation(linkToAppPath),
  installAppShortcuts(linkToAppPath),
  installShowcaseCapture(rootPathnameFromState),
  connectHomeFirstPaintSignal({
    getSnapshot: isPostLaunchIdleReady,
    subscribe: subscribePostLaunchIdleReady,
    mode: "idle",
  }),
  installPostLaunchIdleTrigger(),
];
if (outboxNeededAtBoot) {
  const outbox =
    require("./state/threadOutboxDelivery") as typeof import("./state/threadOutboxDelivery");
  appServiceDisposers.push(outbox.installThreadOutboxDelivery());
}

let appServicesDisposed = false;
let deferredAppServicesInstalled = false;
// Fast Refresh evaluates this module again while the idle gate stays ready, and a ready gate
// calls back at once. The callback reads the bindings above, so it registers after them.
appServiceDisposers.push(
  onPostLaunchIdleReady(() => {
    installDeferredAppServices();
    const { reconcileMobilePreferencesFallback } =
      require("./state/preferences") as typeof import("./state/preferences");
    void reconcileMobilePreferencesFallback();
  }),
);
disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  appServicesDisposed = true;
  deferredNavStateHandler = null;
  for (const dispose of appServiceDisposers) dispose();
});

type DeferredAppServicesModule = typeof import("./deferredAppServices");

function installDeferredAppServices(): void {
  if (appServicesDisposed || deferredAppServicesInstalled) return;
  deferredAppServicesInstalled = true;
  const deferred: DeferredAppServicesModule = require("./deferredAppServices");
  deferredNavStateHandler = deferred.handleDeferredNavigationStateChange;
  appServiceDisposers.push(
    ...deferred.installDeferredAppServices({ outboxAlreadyInstalled: outboxNeededAtBoot }),
  );
}

// Cached shells are local reads that end in a fraction of this time; the limit keeps a failed
// read, or a list that does not lay out, from holding the splash screen.
const SPLASH_WAIT_MS = 1_500;

function SplashScreenCoordinator() {
  const preferencesReady = useAppearancePreferencesReady();
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const homeRowsPending = useLaunchSplashHomeRowsPending();
  const homeBootSnapshotRowsRendered = useLaunchSplashHomeBootSnapshotRowsRendered();
  const nonHomeRoutePainted = useLaunchNonHomeRoutePainted();
  const workspaceColumnsReady = useNativeWorkspaceColumnsReady();
  const [waitEnded, setWaitEnded] = useState(false);
  const hidden = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the limit on how long the native splash screen waits for cached shells and their rows
  useEffect(() => {
    const timer = setTimeout(() => setWaitEnded(true), SPLASH_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hides the native splash screen once preferences, columns, and first-paint content are ready, then releases deferred services
  useEffect(() => {
    const bootSnapshotReady = homeBootSnapshotRowsRendered || nonHomeRoutePainted;
    const canHide = splashCanHide({
      preferencesReady,
      shellCachesRead,
      // Home holds the splash in a layout effect of the commit that gives it rows. That can be
      // this commit, after this render read the store.
      homeRowsPending: homeRowsPending || launchSplashHomeRowsPending(),
      bootSnapshotReady,
      workspaceColumnsReady,
      waitEnded,
    });
    if (!canHide || hidden.current) return;
    hidden.current = true;
    settleLaunchSplashHomeRows();
    perfProbe?.mark("splash-hidden");
    void SplashScreen.hide();
    markPostSplashReady();
  }, [
    homeBootSnapshotRowsRendered,
    homeRowsPending,
    nonHomeRoutePainted,
    preferencesReady,
    shellCachesRead,
    waitEnded,
    workspaceColumnsReady,
  ]);

  return null;
}

function PostSplashCoordinators() {
  const ready = usePostLaunchIdleReady();
  if (!ready) return null;
  const { SubscriptionUsageCoordinator } =
    require("./widgets/SubscriptionUsageCoordinator") as typeof import("./widgets/SubscriptionUsageCoordinator");
  const { ConnectDeviceApprovalCoordinator } =
    require("./features/connection/ConnectDeviceApprovalCoordinator") as typeof import("./features/connection/ConnectDeviceApprovalCoordinator");
  return (
    <>
      <SubscriptionUsageCoordinator />
      <ConnectDeviceApprovalCoordinator />
    </>
  );
}

function PostSplashNativeRasterizer() {
  const ready = usePostLaunchIdleReady();
  if (!ready) return null;
  const { ProjectChipIconRasterizer } =
    require("./native/ProjectChipIconImages") as typeof import("./native/ProjectChipIconImages");
  return <ProjectChipIconRasterizer />;
}

function QuickActionsLanguage() {
  const locale = useLocale();
  // Shortcuts published before the catalog loaded are English.
  const publishedLocale = useRef(DEFAULT_LOCALE);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the launcher keeps quick action titles from the last publish, so a language switch republishes them
  useEffect(() => {
    if (Platform.OS !== "android" || publishedLocale.current === locale) return;
    publishedLocale.current = locale;
    republishAppShortcuts();
  }, [locale]);
  return null;
}

export default function App() {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <CloudAuthProvider>
        <AppearancePreferencesProvider>
          <I18nProvider>
            <AppContent />
          </I18nProvider>
        </AppearancePreferencesProvider>
      </CloudAuthProvider>
    </RegistryContext.Provider>
  );
}

function AppContent() {
  const { themeAppearance } = useAppearancePreferences();
  const navigationTheme = useMobileNavigationTheme();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- matches the Android navigation bar to the app theme, as StatusBar does for the status bar
  useEffect(() => {
    if (Platform.OS !== "android") return;
    void requireNativeModule<{ setNavigationBarStyle(light: boolean): Promise<void> }>(
      "T3NativeControls",
    ).setNavigationBarStyle(themeAppearance === "light");
  }, [themeAppearance]);

  return (
    <>
      <QuickActionsLanguage />
      <PostSplashCoordinators />
      <GestureHandlerRootView
        className="flex-1"
        onTouchStartCapture={perfProbe?.touchStart}
        onTouchEndCapture={perfProbe?.touchEnd}
        onTouchCancelCapture={perfProbe?.touchEnd}
      >
        <KeyboardProvider statusBarTranslucent>
          {/* Without initial metrics it renders nothing until native reports the insets. */}
          <SafeAreaProvider initialMetrics={initialWindowMetrics}>
            <StatusBar barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"} />
            {/* native-stack needs the theme's dark flag to select dark native headers. */}
            <GlobalVoiceInputControl>
              <NativeLayoutMetricsProvider>
                <SplashScreenCoordinator />
                <NavigationContainer
                  ref={attachRootNavigation}
                  linking={appLinking}
                  onReady={handleNavigationReady}
                  theme={navigationTheme}
                  onStateChange={handleNavigationStateChange}
                >
                  {rootNavigatorElement}
                </NavigationContainer>
                <Dialog.Host />
                <ThreadArrangementHost />
                <PostSplashNativeRasterizer />
              </NativeLayoutMetricsProvider>
            </GlobalVoiceInputControl>
            <OverlayPortalHost />
          </SafeAreaProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
    </>
  );
}

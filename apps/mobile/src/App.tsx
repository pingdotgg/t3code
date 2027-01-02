import { setClockFormat } from "@t3tools/client-runtime/clock-format";
import { mobilePreferencesAtom, readMobilePreferences } from "./state/preferences";
import { installPermissionUpdateNotice } from "./features/connection/permissionUpdateNotice";
import { installComposerAttachmentUploads } from "./state/composer-attachment-uploads";
import { installThreadOutboxDelivery } from "./state/threadOutboxDelivery";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { requireNativeModule, requireOptionalNativeModule } from "expo";
import { useLocale } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AppState, Platform, processColor, StatusBar } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { initialWindowMetrics, SafeAreaProvider } from "react-native-safe-area-context";
import {
  CommonActions,
  createPathConfigForStaticNavigation,
  createStaticNavigation,
  getActionFromState,
  getStateFromPath,
  type NavigationAction,
  type NavigationState,
} from "@react-navigation/native";
import * as Function from "effect/Function";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { ProjectChipIconRasterizer } from "./native/ProjectChipIconImages";
import { ThreadArrangementHost } from "./features/threads/ThreadArrangementSheet";
import * as Dialog from "./components/ui/Dialog";
import { useAuth } from "@clerk/expo";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { subscribeMovedThreadDrafts } from "@t3tools/client-runtime/state/peerLinks";
import {
  subscribeReadNotifications,
  type ThreadNotifications,
} from "@t3tools/client-runtime/state/thread-visits";
import { environmentCatalog } from "./connection/catalog";
import { AccountSheetHost } from "./features/layout/account-presentation";
import { CloudAuthProvider } from "./features/cloud/CloudAuthProvider";
import { prepareNativeShowcaseCapture } from "./features/showcase/nativeShowcaseScene";
import { installShowcaseCapture } from "./features/showcase/ShowcaseCaptureCoordinator";
import {
  presentPendingIncomingShare,
  pruneIncomingShareImports,
  startIncomingShareInbox,
} from "./features/sharing/IncomingShareProvider";
import {
  installAgentNotificationNavigation,
  setAgentNotificationPathname,
  setInAppNotifications,
} from "./features/agent-awareness/notificationNavigation";
import {
  installAppShortcuts,
  republishAppShortcuts,
  recordAppShortcutNavigationState,
} from "./features/shortcuts/appShortcutsRuntime";
import {
  AppearancePreferencesProvider,
  installAppearanceRuntime,
  useAppearancePreferences,
} from "./features/settings/appearance/AppearancePreferencesProvider";
import { installAgentThreadRowLayout } from "./features/threads/agentThreadRowLayout";
import { RootStack, rootPathnameFromState, workspaceLocationFromState } from "./Stack";
import { I18nProvider } from "./i18n/I18nProvider";
import { appAtomRegistry } from "./state/atom-registry";
import {
  moveComposerDraftContent,
  subscribeComposerDraftModelReconciliation,
  unsentComposerDraftKeysAtom,
} from "./state/use-composer-drafts";
import {
  environmentThreadShells,
  appOpenedAtAtom,
  foregroundReturnsAtom,
  installIdleThreadPages,
  threadEnvironment,
} from "./state/threads";
import { environmentShell, shellCachesReadAtom } from "./state/shell";
import { OverlayPortalHost } from "./components/ui/OverlayPortal";
import { useControlTheme } from "./components/ui/useControlTheme";
import { preloadWelcomeArt } from "./components/ui/WelcomeIntro";
import {
  APP_LINK_PREFIXES,
  consumeInitialAppURL,
  preserveAbsoluteFileLinkPath,
  restoreDraftLinkState,
  shouldHandleAppLink,
  takeCachedAndroidNotificationPath,
} from "./lib/appLinking";
import { consumeAndroidLaunchIntent } from "./native/androidLaunchIntent";
import { consumeIosLaunchURL } from "./native/iosLaunchURL";
import { hasCloudPublicConfig } from "./features/cloud/publicConfig";
import { WelcomeAfterSignOut } from "./features/connection/WelcomeRouteScreen";
import { takeScheduledTaskNewLink } from "./features/settings/scheduled-task-editor-state";
import {
  pairingFormLinkAction,
  startDevAutoConnect,
  withoutPairingTarget,
} from "./features/connection/devAutoConnect";
import {
  resolvePendingNewTaskPromptLink,
  takeNewTaskPromptLink,
} from "./features/prompt-links/newTaskPromptLink";
import {
  resolvePendingThreadPromptLink,
  takeThreadPromptLink,
} from "./features/prompt-links/threadPromptLink";
import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "./lib/foundation-fast-refresh";
import {
  holdLaunchSplashForWelcome,
  launchSplashWelcomeHeld,
  markLaunchSplashHidden,
  useLaunchSplashWelcomeHeld,
} from "./lib/launch-splash";
import { useMobileNavigationTheme } from "./lib/useMobileNavigationTheme";
import { installUiRuntimeMemoryWarningGc } from "./lib/useUiRuntimeMemoryWarningGc";
import { SubscriptionUsageCoordinator } from "./widgets/SubscriptionUsageCoordinator";
import { ConnectDeviceApprovalCoordinator } from "./features/connection/ConnectDeviceApprovalCoordinator";
import { installSubscriptionUsageRefresh } from "./widgets/useSubscriptionUsage";
import { GlobalVoiceInputControl } from "./features/voice-input/GlobalVoiceInputControl";
import {
  launchSplashHomeRowsPending,
  coverLaunchSplashHome,
  settleLaunchSplashHomeRows,
  splashCanHide,
  useLaunchSplashHomeRowsPending,
} from "./features/home/home-launch-splash";
import {
  restoreSettingsLinkState,
  settingsLinkAction,
} from "./features/settings/settings-navigation";
import {
  hydrateWorkspaceSelections,
  launchOpensOnList,
  launchWorkspaceURL,
  markWorkspaceThreadReopened,
  recordWorkspaceSelections,
  settingsLinkPage,
} from "./features/layout/workspace/workspace-selection-store";
import { workspaceDetailLinkAction } from "./features/layout/workspace/workspace-detail-selection";
import { NativeLayoutMetricsProvider } from "./native/native-layout-metrics";
import {
  attachRootNavigation,
  flushRootNavigationQueue,
  linkToRootPath,
  rootNavigationRef,
  whenRootNavigationReady,
} from "./lib/rootNavigation";
import { pruneNewTaskFlowStates } from "./features/threads/new-task-flow-state";
import { pruneNewTaskBranchCheckouts } from "./features/threads/NewTaskDraftRouteScreen";
import { installAppUpdateChecks } from "./features/updates/app-updates";
import { installStoreUpdateChecks } from "./features/app-store/storeUpdate";
import { enableIdleFrames } from "./lib/idleFrames";
import { openLaunchPaintGate } from "./lib/launchPaintGate";
import { knownLaunchURL } from "./lib/launchURL";
import { markLaunchSettled, whenLaunchQuiet, whenLaunchSettled } from "./lib/launchSettled";
import { perfProbe } from "./features/development/perf-probe-hooks";

// Bare, so that it loads now: it returns unsent answers to the draft when a request resolves, which
// can happen before a thread opens.
import "./state/use-selected-thread-requests";
import "../global.css";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void hydrateWorkspaceSelections();

const linkingConfig = {
  initialRouteName: "Home",
  screens: createPathConfigForStaticNavigation(RootStack, { initialRouteName: "Home" }) ?? {},
} as const;

function getAppStateFromPath(path: string, options: Parameters<typeof getStateFromPath>[1]) {
  return Function.pipe(
    getStateFromPath(preserveAbsoluteFileLinkPath(path), options),
    (state) => restoreDraftLinkState(state, path),
    (state) => restoreSettingsLinkState(state, settingsLinkPage()),
    takeThreadPromptLink,
    takeNewTaskPromptLink,
    withoutPairingTarget,
    startDevAutoConnect,
    takeScheduledTaskNewLink,
  );
}

const launchOpensHome = (url: string | null) =>
  url === null ? launchOpensOnList() : !shouldHandleAppLink(url, hasCloudPublicConfig());

async function readInitialURL(): Promise<string | null> {
  const url = await consumeInitialAppURL({
    getInitialURL: () => Linking.getInitialURL(),
    clearInitialURL: () => Linking.clearInitialURL(),
    consumeNativeLaunchIntent: (launchURL) =>
      Platform.OS === "ios" ? consumeIosLaunchURL(launchURL) : consumeAndroidLaunchIntent("url"),
    cloudConfigured: hasCloudPublicConfig(),
    isAndroid: Platform.OS === "android",
  });
  return url === null ? launchWorkspaceURL() : preserveAbsoluteFileLinkPath(url);
}

const appLinking = {
  prefixes: [Linking.createURL("/"), ...APP_LINK_PREFIXES],
  config: { initialRouteName: "Home" },
  filter: (url: string) => shouldHandleAppLink(url, hasCloudPublicConfig()),
  subscribe(listener: (url: string) => void) {
    const subscription = Linking.addEventListener("url", ({ url }) => {
      if (Platform.OS === "android" && rootNavigationRef.isReady()) {
        takeCachedAndroidNotificationPath(Linking, url);
      }
      listener(preserveAbsoluteFileLinkPath(url));
    });
    return () => subscription.remove();
  },
  // Not async: React Navigation renders nothing until a promise resolves.
  getInitialURL: () => {
    const launch = knownLaunchURL();
    // A link that came after the launch URL was read shows up in the second one.
    return launch !== undefined &&
      launch.url === Linking.getLinkingURL() &&
      launchOpensHome(launch.url)
      ? launch.url
      : readInitialURL();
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
  const state = getAppStateFromPath(href, linkingConfig);
  if (!state) throw new Error(`Failed to parse the href to a navigation state (${href}).`);
  return appLinking.getActionFromState(state, linkingConfig) ?? CommonActions.reset(state);
}

function linkToAppPath(href: string): void {
  linkToRootPath(href, appLinkAction);
}

const Navigation = createStaticNavigation(RootStack);

function handleNavigationStateChange(state: NavigationState | undefined): void {
  recordWorkspaceSelections(state);
  presentPendingIncomingShare();
  resolvePendingNewTaskPromptLink(state);
  resolvePendingThreadPromptLink(state);
  if (!state) return;
  // A launch that opens another route has no Home rows for the splash to wait for.
  if (state.routes[state.index]?.name !== "Home") {
    coverLaunchSplashHome();
    openLaunchPaintGate();
  }
  setAgentNotificationPathname(workspaceLocationFromState(state).pathname);
  recordAppShortcutNavigationState(state);
  pruneNewTaskFlowStates(state);
  pruneNewTaskBranchCheckouts(state);
  pruneIncomingShareImports(state);
}

function handleNavigationReady(): void {
  handleNavigationStateChange(rootNavigationRef.getRootState());
  flushRootNavigationQueue();
  if (Platform.OS === "android") {
    // Expo caches a tap even when the URL event arrives before navigation mounts.
    const path = takeCachedAndroidNotificationPath(Linking);
    if (path) linkToAppPath(path);
  }
}

declare const module: { readonly hot?: FoundationHotModule } | undefined;

/** Counts returns from the background, not Control Center or the app switcher. */
function installForegroundReturns(): () => void {
  let backgrounded = AppState.currentState === "background";
  appAtomRegistry.set(appOpenedAtAtom, backgrounded ? null : 0);
  const subscription = AppState.addEventListener("change", (state) => {
    appAtomRegistry.update(appOpenedAtAtom, (openedAt) =>
      state === "background" ? null : (openedAt ?? Date.now()),
    );
    if (state === "background") backgrounded = true;
    if (state !== "active" || !backgrounded) return;
    backgrounded = false;
    appAtomRegistry.update(foregroundReturnsAtom, (count) => count + 1);
  });
  return () => subscription.remove();
}

const appServiceDisposers = [
  installUiRuntimeMemoryWarningGc(),
  installForegroundReturns(),
  subscribeReadNotifications({
    registry: appAtomRegistry,
    foregroundReturnsAtom,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    native: requireOptionalNativeModule<ThreadNotifications>(
      Platform.OS === "android" ? "T3AgentNotifications" : "T3NativeControls",
    ),
  }),
  subscribeComposerDraftModelReconciliation({
    registry: appAtomRegistry,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    shellStateAtom: environmentShell.stateAtom,
    pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
  }),
  subscribeMovedThreadDrafts({
    registry: appAtomRegistry,
    draftKeysAtom: unsentComposerDraftKeysAtom,
    threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    move: (from, to) => moveComposerDraftContent(scopedThreadKey(from), scopedThreadKey(to)),
  }),
  installAppearanceRuntime(),
  installAgentThreadRowLayout(),
  installSubscriptionUsageRefresh(),
  installPermissionUpdateNotice(),
  installThreadOutboxDelivery(),
  installIdleThreadPages(),
  installComposerAttachmentUploads(),
  startIncomingShareInbox(),
  installAgentNotificationNavigation(linkToAppPath),
  appAtomRegistry.subscribe(
    mobilePreferencesAtom,
    () => {
      const preferences = readMobilePreferences();
      setClockFormat(preferences.timestampFormat ?? "locale");
      setInAppNotifications(preferences.inAppNotificationsEnabled !== false);
    },
    { immediate: true },
  ),
  installAppShortcuts(linkToAppPath),
  installAppUpdateChecks(),
  installStoreUpdateChecks(),
  installShowcaseCapture(rootPathnameFromState),
];
disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  for (const dispose of appServiceDisposers) dispose();
});

// The Markdown parser behind thread links is the one slow module that only an open thread uses. Load
// it once Home is at rest, or the first thread to open waits for it.
void whenLaunchSettled().then(() => {
  setTimeout(() => void require("@t3tools/shared/threadLinks"), 1_000);
});

// Cached shells are local reads that end in a fraction of this time; the limit keeps a failed
// read, or a list that does not lay out, from holding the splash screen.
const SPLASH_WAIT_MS = 1_500;
// Bundled images decode in a few frames; Welcome must open before the splash hold ends.
const WELCOME_PRELOAD_MS = 1_500;

function ConnectLaunch() {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const empty = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) =>
    catalog.isReady ? catalog.entries.size === 0 : undefined,
  );
  const pending = !isSignedIn && (empty === undefined || (empty && !isLoaded));
  const decided = useRef(false);
  const { colorScheme } = useControlTheme();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Choose the first route once, even when account restoration outlasts the native splash.
  useLayoutEffect(() => {
    if (decided.current || pending) return;
    decided.current = true;
    if (!empty || isSignedIn) return;
    whenRootNavigationReady(() => {
      // A notification or link already chose its own destination.
      const routes = rootNavigationRef.getRootState()?.routes;
      if (routes?.length !== 1 || routes[0]?.name !== "Home") return;
      holdLaunchSplashForWelcome();
      openLaunchPaintGate();
      // Welcome opens over the splash, so its first frame must already hold the decoded artwork.
      void Promise.race([
        preloadWelcomeArt(colorScheme).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, WELCOME_PRELOAD_MS)),
      ]).then(() => {
        const current = rootNavigationRef.getRootState()?.routes;
        if (current?.length === 1 && current[0]?.name === "Home") {
          rootNavigationRef.navigate("Welcome");
        }
      });
    });
  }, [colorScheme, pending, empty, isSignedIn]);

  return <SplashScreenCoordinator welcomePending={pending} />;
}

function SplashScreenCoordinator({
  welcomePending = false,
}: {
  readonly welcomePending?: boolean;
}) {
  const { isReady } = useAppearancePreferences();
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const homeRowsPending = useLaunchSplashHomeRowsPending();
  const [waitEnded, setWaitEnded] = useState(false);
  const welcomeHeld = useLaunchSplashWelcomeHeld();
  const hidden = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the limit on how long the native splash screen waits for cached shells and their rows
  useEffect(() => {
    const timer = setTimeout(() => setWaitEnded(true), SPLASH_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hides the native splash screen once preferences have loaded and the cached rows are laid out
  useEffect(() => {
    const canHide = splashCanHide({
      preferencesReady: isReady,
      shellCachesRead,
      // Home holds the splash in a layout effect of the commit that gives it rows. That can be
      // this commit, after this render read the store.
      homeRowsPending: homeRowsPending || launchSplashHomeRowsPending(),
      waitEnded,
    });
    if (!canHide || hidden.current || (welcomePending && !waitEnded)) return;
    // Launch chose Welcome in a layout effect of this commit; wait for it to draw frame 0.
    if (welcomeHeld || launchSplashWelcomeHeld()) return;
    hidden.current = true;
    settleLaunchSplashHomeRows();
    void SplashScreen.hide();
    markLaunchSplashHidden();
    // hide() lets Android draw. Give the first frame a chance to paint before other startup work.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        markLaunchSettled();
        enableIdleFrames();
      }),
    );
  }, [isReady, shellCachesRead, homeRowsPending, waitEnded, welcomeHeld, welcomePending]);

  return null;
}

function QuickActionsLanguage() {
  const locale = useLocale();
  const publishedLocale = useRef<string | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the launcher keeps quick action titles from the last publish, so a language switch republishes them
  useEffect(() => {
    if (Platform.OS !== "android" || publishedLocale.current === locale) return;
    publishedLocale.current = locale;
    republishAppShortcuts();
  }, [locale]);
  return null;
}

/** For what draws nothing and follows every machine: it mounts once they had time to connect. */
function AfterLaunch(props: { readonly children: ReactNode }) {
  const [ready, setReady] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the launch ends outside React, with the native splash and a timer
  useEffect(() => void whenLaunchQuiet().then(() => setReady(true)), []);
  return ready ? props.children : null;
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
  const { themeAppearance, themeMode, isReady } = useAppearancePreferences();
  const navigationTheme = useMobileNavigationTheme();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android draws the next launch splash before JS can restore the saved theme.
  useEffect(() => {
    if (Platform.OS !== "android" || !isReady) return;
    void requireNativeModule<{ setApplicationNightMode(mode: string): Promise<void> }>(
      "T3NativeControls",
    ).setApplicationNightMode(themeMode);
  }, [isReady, themeMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- matches the Android navigation bar to the app theme, as StatusBar does for the status bar
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const backgroundColor = processColor(navigationTheme.colors.background);
    void requireNativeModule<{
      setNavigationBarStyle(light: boolean, backgroundColor: number | null): Promise<void>;
    }>("T3NativeControls").setNavigationBarStyle(
      themeAppearance === "light",
      typeof backgroundColor === "number" ? backgroundColor : null,
    );
  }, [navigationTheme.colors.background, themeAppearance]);

  return (
    <>
      {hasCloudPublicConfig() ? <ConnectLaunch /> : <SplashScreenCoordinator />}
      <QuickActionsLanguage />
      <AfterLaunch>
        <SubscriptionUsageCoordinator />
        <ConnectDeviceApprovalCoordinator />
      </AfterLaunch>
      <GestureHandlerRootView
        className="flex-1"
        style={
          Platform.OS === "android"
            ? { flex: 1, backgroundColor: navigationTheme.colors.background }
            : undefined
        }
        onTouchStartCapture={perfProbe?.touchStart}
        onTouchEndCapture={perfProbe?.touchEnd}
        onTouchCancelCapture={perfProbe?.touchEnd}
      >
        <KeyboardProvider statusBarTranslucent navigationBarTranslucent>
          <SafeAreaProvider initialMetrics={initialWindowMetrics}>
            <StatusBar barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"} />
            {/* native-stack needs the theme's dark flag to select dark native headers. */}
            <GlobalVoiceInputControl>
              <NativeLayoutMetricsProvider>
                <Navigation
                  ref={attachRootNavigation}
                  linking={appLinking}
                  onReady={handleNavigationReady}
                  theme={navigationTheme}
                  onStateChange={handleNavigationStateChange}
                />
                <Dialog.Host />
                <ThreadArrangementHost />
                <AccountSheetHost />
                <ProjectChipIconRasterizer />
              </NativeLayoutMetricsProvider>
            </GlobalVoiceInputControl>
            <OverlayPortalHost />
            {hasCloudPublicConfig() ? <WelcomeAfterSignOut /> : null}
          </SafeAreaProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
    </>
  );
}

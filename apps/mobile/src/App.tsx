import { installPermissionUpdateNotice } from "./features/connection/permissionUpdateNotice";
import { installComposerAttachmentUploads } from "./state/composer-attachment-uploads";
import { installThreadOutboxDelivery } from "./state/threadOutboxDelivery";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { requireNativeModule, requireOptionalNativeModule } from "expo";
import { useLocale } from "gt-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform, StatusBar } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  CommonActions,
  createPathConfigForStaticNavigation,
  createStaticNavigation,
  getActionFromState,
  getStateFromPath,
  NavigationIndependentTree,
  type NavigationAction,
  type NavigationContainerRef,
} from "@react-navigation/native";
import { pipe } from "effect/Function";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { ProjectChipIconRasterizer } from "./native/ProjectChipIconImages";
import { ThreadArrangementHost } from "./features/threads/ThreadArrangementSheet";
import * as Dialog from "./components/ui/Dialog";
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
import { RootStack, rootPathnameFromState, workspaceLocationFromState } from "./Stack";
import { I18nProvider } from "./i18n/I18nProvider";
import { DEFAULT_LOCALE } from "./i18n/locales";
import { appAtomRegistry } from "./state/atom-registry";
import { environmentCatalog } from "./connection/catalog";
import { prewarmDpopProofKeyPair } from "./features/cloud/dpop";
import { subscribeComposerDraftModelReconciliation } from "./state/use-composer-drafts";
import { environmentThreadShells, foregroundReturnsAtom, threadEnvironment } from "./state/threads";
import { environmentShell, shellCachesReadAtom } from "./state/shell";
import { OverlayPortalHost } from "./components/ui/OverlayPortal";
import { shouldHandleAppLink, restoreDraftLinkState } from "./lib/appLinking";
import { hasCloudPublicConfig } from "./features/cloud/publicConfig";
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
import { useMobileNavigationTheme } from "./lib/useMobileNavigationTheme";
import { installUiRuntimeMemoryWarningGc } from "./lib/useUiRuntimeMemoryWarningGc";
import { SubscriptionUsageCoordinator } from "./widgets/SubscriptionUsageCoordinator";
import { ConnectDeviceApprovalCoordinator } from "./features/connection/ConnectDeviceApprovalCoordinator";
import { installSubscriptionUsageRefresh } from "./widgets/useSubscriptionUsage";
import { GlobalVoiceInputControl } from "./features/voice-input/GlobalVoiceInputControl";
import {
  launchSplashHomeRowsPending,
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
  launchWorkspaceURL,
  markWorkspaceThreadReopened,
  recordWorkspaceSelections,
  settingsLinkPage,
} from "./features/layout/workspace/workspace-selection-store";
import { workspaceDetailLinkAction } from "./features/layout/workspace/workspace-detail-selection";
import { NativeLayoutMetricsProvider } from "./native/native-layout-metrics";
import { NativeWindowObserver } from "./native/NativeWindowObserver";
import {
  activateAppWindow,
  allocateAppWindowId,
  AppWindowContext,
  closeAppWindow,
  subscribeAppWindows,
  useAppWindowId,
  type AppWindowId,
} from "./lib/appWindows";
import {
  attachRootNavigation,
  deliverWarmUrl,
  flushRootNavigationQueue,
  linkToRootPath,
  registerWindowUrlListener,
  rootNavigationForWindow,
  rootNavigationRef,
  rootNavigationRoutes,
  rootNavigationWindowId,
} from "./lib/rootNavigation";
import { pruneNewTaskFlowStates } from "./features/threads/new-task-flow-state";
import { pruneNewTaskBranchCheckouts } from "./features/threads/NewTaskDraftRouteScreen";
import { installAppUpdateChecks } from "./features/updates/app-updates";
import { perfProbe } from "./features/development/perf-probe-hooks";

import "../global.css";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void SplashScreen.preventAutoHideAsync().catch(() => {});
void hydrateWorkspaceSelections();
prewarmDpopProofKeyPair();

const linkingConfig = {
  initialRouteName: "Home",
  screens: createPathConfigForStaticNavigation(RootStack, { initialRouteName: "Home" }) ?? {},
} as const;

function getAppStateFromPath(
  path: string,
  options: Parameters<typeof getStateFromPath>[1],
  windowId = rootNavigationWindowId(),
) {
  return pipe(
    getStateFromPath(path, options),
    (state) => restoreDraftLinkState(state, path),
    (state) => restoreSettingsLinkState(state, settingsLinkPage(windowId)),
    (state) => takeThreadPromptLink(state, windowId),
    (state) => takeNewTaskPromptLink(state, windowId),
    withoutPairingTarget,
    startDevAutoConnect,
    takeScheduledTaskNewLink,
  );
}

function getAppActionFromState(
  state: Parameters<typeof getActionFromState>[0],
  options: Parameters<typeof getActionFromState>[1],
  windowId = rootNavigationWindowId(),
): ReturnType<typeof getActionFromState> {
  const nav =
    windowId === null
      ? rootNavigationRef
      : (rootNavigationForWindow(windowId) ?? rootNavigationRef);
  const current = nav.isReady() ? nav.getRootState() : undefined;
  const selection = workspaceDetailLinkAction(state);
  // A link to a chat is a choice of that chat, also when the app had reopened that same chat.
  if (selection?.payload.detail.name === "Thread") markWorkspaceThreadReopened(undefined, windowId);
  return (
    // Our router handles the selection; React Navigation's type only lists its own actions.
    (selection as ReturnType<typeof getActionFromState>) ??
    pairingFormLinkAction(state, current) ??
    settingsLinkAction(state, current) ??
    getActionFromState(state, options)
  );
}

// A link that launched the app opens in its first window. A window opened later starts where the
// app remembers; Android's replacement activity still reads the link that started it.
let launchLinkTaken = false;

async function initialWindowURL(windowId: AppWindowId) {
  const readsLaunchLink = !launchLinkTaken || Platform.OS !== "ios";
  launchLinkTaken = true;
  return (
    (readsLaunchLink ? await Linking.getInitialURL() : null) ?? (await launchWorkspaceURL(windowId))
  );
}

const appLinking = {
  prefixes: [
    Linking.createURL("/"),
    "t3code://",
    "t3code-dev://",
    "t3code-preview://",
    DEFAULT_HOSTED_APP_URL,
  ],
  config: { initialRouteName: "Home" },
  filter: (url: string) => shouldHandleAppLink(url, hasCloudPublicConfig()),
  getActionFromState: (
    state: Parameters<typeof getActionFromState>[0],
    options: Parameters<typeof getActionFromState>[1],
  ): ReturnType<typeof getActionFromState> => getAppActionFromState(state, options),
  getStateFromPath: getAppStateFromPath,
};

function appLinkAction(href: string): NavigationAction {
  const windowId = rootNavigationWindowId();
  const state = getAppStateFromPath(href, linkingConfig, windowId);
  if (!state) throw new Error(`Failed to parse the href to a navigation state (${href}).`);
  return getAppActionFromState(state, linkingConfig, windowId) ?? CommonActions.reset(state);
}

function linkToAppPath(href: string): void {
  linkToRootPath(href, appLinkAction);
}

/** One app-level URL listener queues warm links until the active window's container is ready. */
function installWarmUrlLinking(): () => void {
  const subscription = Linking.addEventListener("url", ({ url }) => {
    deliverWarmUrl(url);
  });
  return () => subscription.remove();
}

/** Every window's container hears an opened link; it belongs to the window in use. */
function windowLinking(windowId: AppWindowId) {
  return {
    ...appLinking,
    getInitialURL: () => initialWindowURL(windowId),
    getStateFromPath: (path: string, options: Parameters<typeof getStateFromPath>[1]) =>
      getAppStateFromPath(path, options, windowId),
    getActionFromState: (
      state: Parameters<typeof getActionFromState>[0],
      options: Parameters<typeof getActionFromState>[1],
    ) => getAppActionFromState(state, options, windowId),
    subscribe: (listener: (url: string) => void) => registerWindowUrlListener(windowId, listener),
  };
}

const Navigation = createStaticNavigation(RootStack);

/**
 * Runs when any window navigates and when another window comes into use. Per-window state records
 * against the window that changed; app-wide services follow the window in use.
 */
function handleNavigationStateChange(changedWindowId?: AppWindowId): void {
  if (changedWindowId !== undefined) {
    const changedNav = rootNavigationForWindow(changedWindowId);
    if (changedNav?.isReady()) {
      recordWorkspaceSelections(changedNav.getRootState(), changedWindowId);
    }
  }
  // A draft is live while any open window still has its route; run even when a closing window
  // left no active container ready.
  const routes = rootNavigationRoutes();
  pruneNewTaskFlowStates(routes);
  pruneNewTaskBranchCheckouts(routes);
  pruneIncomingShareImports(routes);

  const activeWindowId = rootNavigationWindowId();
  const state = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
  resolvePendingNewTaskPromptLink(state, activeWindowId);
  resolvePendingThreadPromptLink(state, activeWindowId);
  // A window that is still mounting reports once its container is ready.
  if (!state) return;
  if (changedWindowId === undefined) recordWorkspaceSelections(state, activeWindowId);
  presentPendingIncomingShare();
  // A launch that opens another route has no Home rows for the splash to wait for.
  if (state.routes[state.index]?.name !== "Home") settleLaunchSplashHomeRows();
  setAgentNotificationPathname(workspaceLocationFromState(state).pathname);
  recordAppShortcutNavigationState(state);
}

function handleNavigationReady(windowId: AppWindowId): void {
  handleNavigationStateChange(windowId);
  flushRootNavigationQueue();
}

const nativeControls = requireOptionalNativeModule<{
  readonly revealWindow?: (windowId: AppWindowId) => Promise<boolean>;
}>("T3NativeControls");

function hideSplashScreen(windowId: AppWindowId): void {
  if (Platform.OS === "ios" && nativeControls?.revealWindow) {
    void nativeControls
      .revealWindow(windowId)
      .then((handled) => {
        if (!handled) void SplashScreen.hide();
      })
      .catch(() => {
        void SplashScreen.hide();
      });
    return;
  }
  void SplashScreen.hide();
}

declare const module: { readonly hot?: FoundationHotModule } | undefined;

/** Counts returns from the background, not Control Center or the app switcher. */
function installForegroundReturns(): () => void {
  let backgrounded = AppState.currentState === "background";
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") backgrounded = true;
    if (state !== "active" || !backgrounded) return;
    backgrounded = false;
    appAtomRegistry.update(foregroundReturnsAtom, (count) => count + 1);
  });
  return () => subscription.remove();
}

const appServiceDisposers = [
  // Building the connection runtime connects every saved environment. Starting here rather than at
  // the first screen read lets the handshakes, several round trips on a slow network, overlap the
  // first render instead of following it.
  appAtomRegistry.mount(environmentCatalog.catalogValueAtom),
  installUiRuntimeMemoryWarningGc(),
  installForegroundReturns(),
  subscribeComposerDraftModelReconciliation({
    registry: appAtomRegistry,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    shellStateAtom: environmentShell.stateAtom,
    pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
  }),
  installAppearanceRuntime(),
  installSubscriptionUsageRefresh(),
  installPermissionUpdateNotice(),
  installThreadOutboxDelivery(),
  installComposerAttachmentUploads(),
  startIncomingShareInbox(),
  installAgentNotificationNavigation(linkToAppPath),
  installAppShortcuts(linkToAppPath),
  installAppUpdateChecks(),
  installShowcaseCapture(rootPathnameFromState),
  installWarmUrlLinking(),
  subscribeAppWindows(() => handleNavigationStateChange()),
];
disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  for (const dispose of appServiceDisposers) dispose();
});

// Cached shells are local reads that end in a fraction of this time; the limit keeps a failed
// read, or a list that does not lay out, from holding the splash screen.
const SPLASH_WAIT_MS = 1_500;

function SplashScreenCoordinator() {
  const windowId = useAppWindowId();
  const { isReady } = useAppearancePreferences();
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const homeRowsPending = useLaunchSplashHomeRowsPending();
  const [waitEnded, setWaitEnded] = useState(false);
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
    if (!canHide || hidden.current) return;
    hidden.current = true;
    settleLaunchSplashHomeRows();
    hideSplashScreen(windowId);
  }, [isReady, shellCachesRead, homeRowsPending, waitEnded, windowId]);

  return null;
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

// iOS mounts this once per window, on one JS runtime: see lib/appWindows.
export default function App() {
  const [windowId] = useState(allocateAppWindowId);
  return (
    <AppWindowContext value={windowId}>
      <RegistryContext.Provider value={appAtomRegistry}>
        <CloudAuthProvider>
          <AppearancePreferencesProvider>
            <I18nProvider>
              <AppContent />
            </I18nProvider>
          </AppearancePreferencesProvider>
        </CloudAuthProvider>
      </RegistryContext.Provider>
    </AppWindowContext>
  );
}

function AppContent() {
  const windowId = useAppWindowId();
  const { themeAppearance } = useAppearancePreferences();
  const navigationTheme = useMobileNavigationTheme();
  const linking = useMemo(() => windowLinking(windowId), [windowId]);
  const attachNavigation = useCallback(
    (navigation: NavigationContainerRef<ReactNavigation.RootParamList> | null) =>
      attachRootNavigation(windowId, navigation),
    [windowId],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this root's window with the store the app's services read outside React; a new window opens in use
  useEffect(() => {
    activateAppWindow(windowId);
    return () => closeAppWindow(windowId);
  }, [windowId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- matches the Android navigation bar to the app theme, as StatusBar does for the status bar
  useEffect(() => {
    if (Platform.OS !== "android") return;
    void requireNativeModule<{ setNavigationBarStyle(light: boolean): Promise<void> }>(
      "T3NativeControls",
    ).setNavigationBarStyle(themeAppearance === "light");
  }, [themeAppearance]);

  return (
    <>
      <SplashScreenCoordinator />
      <NativeWindowObserver
        windowId={windowId}
        onChange={(state) =>
          state === "active" ? activateAppWindow(windowId) : closeAppWindow(windowId)
        }
      />
      <QuickActionsLanguage />
      <SubscriptionUsageCoordinator />
      <ConnectDeviceApprovalCoordinator />
      <GestureHandlerRootView
        className="flex-1"
        onTouchStartCapture={perfProbe?.touchStart}
        onTouchEndCapture={perfProbe?.touchEnd}
        onTouchCancelCapture={perfProbe?.touchEnd}
      >
        <KeyboardProvider statusBarTranslucent>
          <SafeAreaProvider>
            <StatusBar barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"} />
            {/* native-stack needs the theme's dark flag to select dark native headers. */}
            <GlobalVoiceInputControl>
              <NativeLayoutMetricsProvider>
                {/* Each window's root has a container; they are not nested, and each handles links. */}
                <NavigationIndependentTree>
                  <Navigation
                    ref={attachNavigation}
                    linking={linking}
                    onReady={() => handleNavigationReady(windowId)}
                    theme={navigationTheme}
                    onStateChange={() => handleNavigationStateChange(windowId)}
                  />
                </NavigationIndependentTree>
                <Dialog.Host />
                <ThreadArrangementHost />
                <ProjectChipIconRasterizer />
              </NativeLayoutMetricsProvider>
            </GlobalVoiceInputControl>
            <OverlayPortalHost />
          </SafeAreaProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
    </>
  );
}

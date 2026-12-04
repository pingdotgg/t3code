import { installPermissionUpdateNotice } from "./features/connection/permissionUpdateNotice";
import { installComposerAttachmentUploads } from "./state/composer-attachment-uploads";
import { installThreadOutboxDelivery } from "./state/threadOutboxDelivery";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { requireNativeModule, requireOptionalNativeModule } from "expo";
import { useLocale } from "gt-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StatusBar } from "react-native";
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
  type NavigationState,
} from "@react-navigation/native";
import { pipe } from "effect/Function";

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
import {
  forgetAppWindowPath,
  recordAppWindowPath,
  useAppWindowPath,
  type AppWindowLaunch,
} from "./mtalk/windows/appWindowRoutes";
import { I18nProvider } from "./i18n/I18nProvider";
import { DEFAULT_LOCALE } from "./i18n/locales";
import { appAtomRegistry } from "./state/atom-registry";
import { subscribeComposerDraftModelReconciliation } from "./state/use-composer-drafts";
import { environmentThreadShells, threadEnvironment } from "./state/threads";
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
  forgetWorkspaceSelections,
  hydrateWorkspaceSelections,
  launchWorkspaceURL,
  recordWorkspaceSelections,
  workspaceHasColumns,
  settingsLinkPage,
} from "./features/layout/workspace/workspace-selection-store";
import { workspaceDetailLinkAction } from "./features/layout/workspace/workspace-detail-selection";
import {
  firstNativeLayoutMetrics,
  NativeLayoutMetricsProvider,
} from "./native/native-layout-metrics";
import { NATIVE_METRICS_TIMEOUT_MS } from "./native/NativeWorkspaceColumns";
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
  flushRootNavigationQueue,
  rootNavigationForWindow,
  rootNavigationWindowStatus,
  rootNavigationWindowId,
  linkToRootPath,
  rootNavigationRef,
  rootNavigationRoutes,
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
    (state) => restoreSettingsLinkState(state, settingsLinkPage()),
    (state) => takeThreadPromptLink(state, windowId),
    (state) => takeNewTaskPromptLink(state, windowId),
    withoutPairingTarget,
    startDevAutoConnect,
    takeScheduledTaskNewLink,
  );
}

// A link that launched the app opens in its first window. A window opened later starts where the
// app remembers; Android's replacement activity still reads the link that started it.
let launchLinkTaken = false;

// mTalk: a window opened on a route starts there; one restored after relaunch starts on its own
// route unless a link launched the app.
async function initialWindowURL(windowId: AppWindowId, launch: AppWindowLaunch) {
  const windowURL = launch.windowPath
    ? `${Linking.createURL("/")}${launch.windowPath.replace(/^\//, "")}`
    : null;
  if (windowURL && launch.windowPathSource === "open") return windowURL;
  const readsLaunchLink = !launchLinkTaken || Platform.OS !== "ios";
  launchLinkTaken = true;
  const launchLink = readsLaunchLink ? await Linking.getInitialURL() : null;
  if (launchLink) return launchLink;
  // Like the remembered chat, a restored route reopens only where the window has columns; a
  // phone-sized window reopens on its list as before.
  if (
    windowURL &&
    workspaceHasColumns(await firstNativeLayoutMetrics(windowId, NATIVE_METRICS_TIMEOUT_MS))
  ) {
    return windowURL;
  }
  return await launchWorkspaceURL(windowId);
}

const appLinking = {
  prefixes: [Linking.createURL("/"), "mtalk://", "mtalk-dev://", "mtalk-preview://"],
  config: { initialRouteName: "Home" },
  filter: (url: string) => shouldHandleAppLink(url, hasCloudPublicConfig()),
  getActionFromState: (
    state: Parameters<typeof getActionFromState>[0],
    options: Parameters<typeof getActionFromState>[1],
  ): ReturnType<typeof getActionFromState> => {
    const current = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
    return (
      // Our router handles the selection; React Navigation's type only lists its own actions.
      (workspaceDetailLinkAction(state) as ReturnType<typeof getActionFromState>) ??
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

/** Every window's container hears an opened link; it belongs to the window in use. */
function windowLinking(windowId: AppWindowId, launch: AppWindowLaunch) {
  return {
    ...appLinking,
    getInitialURL: () => initialWindowURL(windowId, launch),
    getStateFromPath: (path: string, options: Parameters<typeof getStateFromPath>[1]) =>
      getAppStateFromPath(path, options, windowId),
    subscribe: (listener: (url: string) => void) => {
      const subscription = Linking.addEventListener("url", ({ url }) => {
        if (rootNavigationWindowStatus(windowId) === "current") listener(url);
      });
      return () => subscription.remove();
    },
  };
}

const Navigation = createStaticNavigation(RootStack);

/**
 * Runs when any window navigates and when another window comes into use. The app's services
 * follow the window in use, so they read its state whichever window changed.
 */
function handleNavigationStateChange(): void {
  // A window that is still mounting reports once its container is ready.
  if (!rootNavigationRef.isReady()) return;
  const state = rootNavigationRef.getRootState();
  recordWorkspaceSelections(state);
  presentPendingIncomingShare();
  resolvePendingNewTaskPromptLink(state);
  resolvePendingThreadPromptLink(state);
  if (!state) return;
  // A launch that opens another route has no Home rows for the splash to wait for.
  if (state.routes[state.index]?.name !== "Home") settleLaunchSplashHomeRows();
  setAgentNotificationPathname(workspaceLocationFromState(state).pathname);
  recordAppShortcutNavigationState(state);
  // A draft is live while any window still has its route.
  const routes = rootNavigationRoutes();
  pruneNewTaskFlowStates(routes);
  pruneNewTaskBranchCheckouts(routes);
  pruneIncomingShareImports(routes);
}

function handleNavigationReady(): void {
  handleNavigationStateChange();
  flushRootNavigationQueue();
}

/**
 * mTalk: a route a link can reopen. Drafts serialize their params as "[object Object]" and some
 * pages have no path, so those keep the window's last route that round-trips.
 */
function restorablePath(state: NavigationState): string | undefined {
  const { pathname, routeName } = workspaceLocationFromState(state);
  if (pathname === "/") return pathname;
  if (pathname.includes("draft=")) return undefined;
  const reopened = getStateFromPath(pathname.slice(1), linkingConfig);
  return reopened?.routes.at(-1)?.name === routeName ? pathname : undefined;
}

/** mTalk: keeps the window's route on its scene (restore, Open in New Window) and its pages. */
function recordWindowRoute(windowId: AppWindowId): void {
  const navigation = rootNavigationForWindow(windowId);
  const state = navigation?.isReady() ? navigation.getRootState() : undefined;
  if (!state) return;
  recordWorkspaceSelections(state, windowId);
  const path = restorablePath(state);
  if (path) recordAppWindowPath(windowId, path);
}

const nativeControls = requireOptionalNativeModule<{
  readonly revealWindows?: () => Promise<void>;
}>("T3NativeControls");

function hideSplashScreen(): void {
  void SplashScreen.hide();
  // expo-splash-screen hides the launch screen of the newest window only. Native code counts the
  // windows: another one can be connected before its root has registered here.
  void nativeControls?.revealWindows?.().catch(() => undefined);
}

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const appServiceDisposers = [
  installUiRuntimeMemoryWarningGc(),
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
  subscribeAppWindows(handleNavigationStateChange),
];
disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  for (const dispose of appServiceDisposers) dispose();
});

// Cached shells are local reads that end in a fraction of this time; the limit keeps a failed
// read, or a list that does not lay out, from holding the splash screen.
const SPLASH_WAIT_MS = 1_500;

function SplashScreenCoordinator() {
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
    hideSplashScreen();
  }, [isReady, shellCachesRead, homeRowsPending, waitEnded]);

  return null;
}

/** Reports the window's use and close, and keeps its route on its scene (restore, Open in New Window). */
function WindowObserver(props: { readonly windowId: AppWindowId }) {
  const { windowId } = props;
  return (
    <NativeWindowObserver
      restorationPath={useAppWindowPath(windowId)}
      onChange={(state) =>
        state === "active" ? activateAppWindow(windowId) : closeAppWindow(windowId)
      }
    />
  );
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
export default function App(props: AppWindowLaunch) {
  const [windowId] = useState(allocateAppWindowId);
  const [launch] = useState<AppWindowLaunch>(() => ({
    windowPath: props.windowPath,
    windowPathSource: props.windowPathSource,
  }));
  return (
    <AppWindowContext value={windowId}>
      <RegistryContext.Provider value={appAtomRegistry}>
        <CloudAuthProvider>
          <AppearancePreferencesProvider>
            <I18nProvider>
              <AppContent launch={launch} />
            </I18nProvider>
          </AppearancePreferencesProvider>
        </CloudAuthProvider>
      </RegistryContext.Provider>
    </AppWindowContext>
  );
}

function AppContent(props: { readonly launch: AppWindowLaunch }) {
  const windowId = useAppWindowId();
  const { themeAppearance } = useAppearancePreferences();
  const navigationTheme = useMobileNavigationTheme();
  const linking = useMemo(() => windowLinking(windowId, props.launch), [windowId, props.launch]);
  const handleWindowReady = useCallback(() => {
    recordWindowRoute(windowId);
    handleNavigationReady();
  }, [windowId]);
  const handleWindowStateChange = useCallback(() => {
    recordWindowRoute(windowId);
    handleNavigationStateChange();
  }, [windowId]);
  const attachNavigation = useCallback(
    (navigation: NavigationContainerRef<ReactNavigation.RootParamList> | null) =>
      attachRootNavigation(windowId, navigation),
    [windowId],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this root's window with the store the app's services read outside React; a new window opens in use
  useEffect(() => {
    activateAppWindow(windowId);
    return () => {
      closeAppWindow(windowId);
      forgetAppWindowPath(windowId);
      forgetWorkspaceSelections(windowId);
    };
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
      <WindowObserver windowId={windowId} />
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
                    onReady={handleWindowReady}
                    theme={navigationTheme}
                    onStateChange={handleWindowStateChange}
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

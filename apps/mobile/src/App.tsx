import { installPermissionUpdateNotice } from "./features/connection/permissionUpdateNotice";
import { installComposerAttachmentUploads } from "./state/composer-attachment-uploads";
import { installThreadOutboxDelivery } from "./state/threadOutboxDelivery";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { requireNativeModule } from "expo";
import { useLocale } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, StatusBar } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider, initialWindowMetrics } from "react-native-safe-area-context";
import {
  CommonActions,
  createPathConfigForStaticNavigation,
  createStaticNavigation,
  getActionFromState,
  getStateFromPath,
  type NavigationAction,
  type NavigationState,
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
  hydrateWorkspaceSelections,
  launchURLNow,
  launchWorkspaceURL,
  readLaunchLink,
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
} from "./lib/rootNavigation";
import { pruneNewTaskFlowStates } from "./features/threads/new-task-flow-state";
import { pruneNewTaskBranchCheckouts } from "./features/threads/NewTaskDraftRouteScreen";
import { installAppUpdateChecks } from "./features/updates/app-updates";
import { perfProbe } from "./features/development/perf-probe-hooks";
import { PerfMark } from "./components/PerfMark";

import "../global.css";
// Registers its draft pruner at module scope; resolutions can land before any thread screen loads.
import "./state/use-selected-thread-requests";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void hydrateWorkspaceSelections();

const linkingConfig = {
  initialRouteName: "Home",
  screens: createPathConfigForStaticNavigation(RootStack, { initialRouteName: "Home" }) ?? {},
} as const;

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
  const link = await readLaunchLink();
  perfProbe?.mark("nav-link-read");
  const url = link ?? (await launchWorkspaceURL());
  perfProbe?.mark(
    link ? "nav-initial-url:link" : url ? "nav-initial-url:thread" : "nav-initial-url:none",
  );
  return url;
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
  // A string, unlike a promise, lets the container render its screens in its first pass.
  getInitialURL: () => {
    const url = launchURLNow();
    if (url === undefined) return readInitialURL();
    perfProbe?.mark("nav-link-read");
    perfProbe?.mark(url ? "nav-initial-url:thread-now" : "nav-initial-url:none-now");
    return url;
  },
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

const Navigation = createStaticNavigation(RootStack);

function handleNavigationStateChange(state: NavigationState | undefined): void {
  recordWorkspaceSelections(state);
  presentPendingIncomingShare();
  resolvePendingNewTaskPromptLink(state);
  resolvePendingThreadPromptLink(state);
  if (!state) return;
  // A launch that opens another route has no Home rows for the splash to wait for.
  if (state.routes[state.index]?.name !== "Home") settleLaunchSplashHomeRows();
  setAgentNotificationPathname(workspaceLocationFromState(state).pathname);
  recordAppShortcutNavigationState(state);
  pruneNewTaskFlowStates(state);
  pruneNewTaskBranchCheckouts(state);
  pruneIncomingShareImports(state);
}

function handleNavigationReady(): void {
  perfProbe?.mark("nav-ready");
  handleNavigationStateChange(rootNavigationRef.getRootState());
  flushRootNavigationQueue();
}

declare const module: { readonly hot?: FoundationHotModule } | undefined;

// The first frame needs these: the theme, the outbox rows Home shows, and the share, notification
// and quick action that may have launched the app.
const appServiceDisposers = [
  installAppearanceRuntime(),
  installThreadOutboxDelivery(),
  startIncomingShareInbox(),
  installAgentNotificationNavigation(linkToAppPath),
  installAppShortcuts(linkToAppPath),
  installShowcaseCapture(rootPathnameFromState),
];
let appServicesDisposed = false;
let deferredAppServicesInstalled = false;
disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  appServicesDisposed = true;
  for (const dispose of appServiceDisposers) dispose();
});

// Starts once the splash screen hides, so their reads and requests do not compete with the launch.
function installDeferredAppServices(): void {
  if (appServicesDisposed || deferredAppServicesInstalled) return;
  deferredAppServicesInstalled = true;
  appServiceDisposers.push(
    installUiRuntimeMemoryWarningGc(),
    subscribeComposerDraftModelReconciliation({
      registry: appAtomRegistry,
      threadShellAtom: environmentThreadShells.threadShellAtom,
      threadRefsAtom: environmentThreadShells.threadRefsAtom,
      shellStateAtom: environmentShell.stateAtom,
      pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
    }),
    installSubscriptionUsageRefresh(),
    installPermissionUpdateNotice(),
    installComposerAttachmentUploads(),
    installAppUpdateChecks(),
  );
}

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
    perfProbe?.mark("splash-hidden");
    void SplashScreen.hide();
    setTimeout(installDeferredAppServices, 0);
  }, [isReady, shellCachesRead, homeRowsPending, waitEnded]);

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

export default function App() {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <CloudAuthProvider>
        {perfProbe ? <PerfMark probe={perfProbe} name="gate:cloud-auth" /> : null}
        <AppearancePreferencesProvider>
          {perfProbe ? <PerfMark probe={perfProbe} name="gate:appearance" /> : null}
          <I18nProvider>
            {perfProbe ? <PerfMark probe={perfProbe} name="gate:i18n" /> : null}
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
      <SplashScreenCoordinator />
      <QuickActionsLanguage />
      <SubscriptionUsageCoordinator />
      <ConnectDeviceApprovalCoordinator />
      <GestureHandlerRootView
        className="flex-1"
        onTouchStartCapture={perfProbe?.touchStart}
        onTouchEndCapture={perfProbe?.touchEnd}
        onTouchCancelCapture={perfProbe?.touchEnd}
      >
        {perfProbe ? <PerfMark probe={perfProbe} name="gate:gesture-root" /> : null}
        <KeyboardProvider statusBarTranslucent>
          {perfProbe ? <PerfMark probe={perfProbe} name="gate:keyboard" /> : null}
          {/* Without initial metrics it renders nothing until native reports the insets. */}
          <SafeAreaProvider initialMetrics={initialWindowMetrics}>
            {perfProbe ? <PerfMark probe={perfProbe} name="gate:safe-area" /> : null}
            <StatusBar barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"} />
            {/* native-stack needs the theme's dark flag to select dark native headers. */}
            <GlobalVoiceInputControl>
              {perfProbe ? <PerfMark probe={perfProbe} name="gate:voice-input" /> : null}
              <NativeLayoutMetricsProvider>
                {perfProbe ? <PerfMark probe={perfProbe} name="gate:layout-metrics" /> : null}
                <Navigation
                  ref={attachRootNavigation}
                  linking={appLinking}
                  onReady={handleNavigationReady}
                  theme={navigationTheme}
                  onStateChange={handleNavigationStateChange}
                />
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

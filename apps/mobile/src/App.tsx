import { installAccountEnvironmentAutoConnect } from "./features/connection/account-environment-auto-connect";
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
import { SafeAreaProvider } from "react-native-safe-area-context";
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
import { environmentCatalog } from "./connection/catalog";
import { prewarmDpopProofKeyPair } from "./features/cloud/dpop";
import { subscribeComposerDraftModelReconciliation } from "./state/use-composer-drafts";
import { installComposerDraftBackgroundFlush } from "./state/composer-draft-background-flush";
import { environmentThreadShells, threadEnvironment } from "./state/threads";
import { environmentShell, shellCachesReadAtom } from "./state/shell";
import { OverlayPortalHost } from "./components/ui/OverlayPortal";
import { shouldHandleAppLink, restoreDraftLinkState } from "./lib/appLinking";
import { installLateActivityUnsettle } from "./features/threads/lateActivityUnsettle";
import { installThreadPrefetch } from "./features/threads/threadPrefetch";
import { startVoiceOutbox } from "./features/voice-input/voiceOutboxRuntime";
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
import { installVoiceDestinationLinks } from "./features/voice-input/voiceDestinationLink";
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
import { EveningLockGate } from "./features/evening-lock/EveningLockGate";
import { perfProbe } from "./features/development/perf-probe-hooks";
import { problemAnalytics } from "@t3tools/client-runtime/problem-analytics";
import {
  createRageTapHandlers,
  installProblemAnalytics,
  recordProblemAnalyticsScreen,
} from "./features/observability/problemAnalytics";

import "../global.css";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void SplashScreen.preventAutoHideAsync().catch(() => {});
void hydrateWorkspaceSelections();
startVoiceOutbox();
prewarmDpopProofKeyPair();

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
  getInitialURL: async () => (await Linking.getInitialURL()) ?? (await launchWorkspaceURL()),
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
  recordProblemAnalyticsScreen(state);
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
  handleNavigationStateChange(rootNavigationRef.getRootState());
  flushRootNavigationQueue();
}

declare const module: { readonly hot?: FoundationHotModule } | undefined;

const appServiceDisposers = [
  installProblemAnalytics(),
  // Building the connection runtime connects every saved environment. Starting here rather than at
  // the first screen read lets the handshakes, several round trips on a slow network, overlap the
  // first render instead of following it.
  appAtomRegistry.mount(environmentCatalog.catalogValueAtom),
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
  installAccountEnvironmentAutoConnect(),
  installThreadOutboxDelivery(),
  installLateActivityUnsettle(),
  installThreadPrefetch(),
  installComposerAttachmentUploads(),
  installComposerDraftBackgroundFlush(),
  startIncomingShareInbox(),
  installAgentNotificationNavigation(linkToAppPath),
  installAppShortcuts(linkToAppPath),
  installVoiceDestinationLinks(linkToAppPath),
  installAppUpdateChecks(),
  installShowcaseCapture(rootPathnameFromState),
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
    void SplashScreen.hide();
    // The first screen is usable: start_timing measures app start for problem reports.
    problemAnalytics()?.interactive();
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
        <AppearancePreferencesProvider>
          <I18nProvider>
            <AppContent />
          </I18nProvider>
        </AppearancePreferencesProvider>
      </CloudAuthProvider>
    </RegistryContext.Provider>
  );
}

const rageTaps = createRageTapHandlers();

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
        onTouchStartCapture={(event) => {
          perfProbe?.touchStart();
          rageTaps.onTouchStartCapture(event);
        }}
        onTouchEndCapture={(event) => {
          perfProbe?.touchEnd();
          rageTaps.onTouchEndCapture(event);
        }}
        onTouchCancelCapture={() => {
          perfProbe?.touchEnd();
          rageTaps.onTouchCancelCapture();
        }}
      >
        <KeyboardProvider statusBarTranslucent>
          <SafeAreaProvider>
            <StatusBar barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"} />
            {/* native-stack needs the theme's dark flag to select dark native headers. */}
            <EveningLockGate>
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
                  <ProjectChipIconRasterizer />
                </NativeLayoutMetricsProvider>
              </GlobalVoiceInputControl>
              <OverlayPortalHost />
            </EveningLockGate>
          </SafeAreaProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
    </>
  );
}

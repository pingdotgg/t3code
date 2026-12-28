import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { createBrowserHistory, createHashHistory } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import { getMessages, msg, onLocaleChange } from "gt-react";

import { applyAppearanceContrast } from "./appearanceContrast";
import { applyAppearanceFontVariables, TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "./appearanceFonts";
import { startElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { startBrowserProfileReporting } from "./browser/BrowserProfileReporter";
import { startPreviewTitleRecording } from "./browserHistoryStore";
import { setServerRelayTelemetry } from "./cloud/publicConfig";
import { startClientErrorReporting } from "./lib/clientErrorReporting";
import { startFollowingWorkspaceDefaults } from "./lib/followWorkspaceDefaults";
import { startTelemetry } from "./lib/telemetryFleet";
import {
  dismissChatOverlays,
  retainThreadOverlaysForThread,
} from "./components/chat/threadOverlayRetention";
import { resolveWindowTitleThreadStatus } from "./components/Sidebar.logic";
import { startSshPasswordPromptQueue } from "./components/desktop/SshPasswordPromptDialog";
import { startKeybindingsUpdateToasts } from "./components/KeybindingsUpdateToast";
import { startThreadNotifications } from "./components/ThreadNotificationCoordinator";
import { startGitHubStarPromptSync } from "./components/GitHubStarPrompt";
import { startAgentOpenedPreviews } from "./components/preview/agentOpenedPreviews";
import { startMainAppLocationTracking } from "./components/sidebar/mainAppLocation";
import { APP_BASE_NAME, APP_DISPLAY_NAME, APP_STAGE_LABEL } from "./branding";
import { resolveServerBackedAppDisplayName, resolveWindowTitle } from "./branding.logic";
import { isElectron } from "./env";
import { navigateHistory, skipEmbeddedPages } from "./navigationHistory";
import { registerMenuAction } from "./shortcuts/dispatcher";
import {
  subscribeComposerDraftModelReconciliation,
  subscribeDraftThreadPromotion,
  subscribeMovedComposerDrafts,
  useComposerDraftStore,
} from "./composerDraftStore";
import { environmentCatalog } from "./connection/catalog";
import { startDefaultThemeAdoption } from "./hooks/useDefaultTheme";
import { startEnvironmentThemeRepaint } from "./hooks/useEnvironmentTheme";
import { startThemeBackground } from "./themeBackground";
import { readLocalStorageValue, subscribeLocalStorageKey } from "./hooks/useLocalStorage";
import { startHostEnvironmentLookup } from "./state/primaryEnvironment";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettingsHydration,
  startModelPreferencesMigration,
  subscribeClientSettings,
} from "./hooks/useSettings";
import { syncBrowserChromeTheme } from "./hooks/useTheme";
import { startThreadVisitedMigration } from "./hooks/useThreadVisitedMigration";
import { installDesktopPasteAsText } from "./lib/desktopPasteAsText";
import { syncDocumentPinchZoomAttribute } from "./lib/pinchZoom";
import {
  syncDocumentElectronPlatformClasses,
  syncDocumentWindowControlsOverlayClass,
} from "./lib/windowControlsOverlay";
import { isLocalEnvironmentDisabled } from "./localEnvironment";
import { startProviderAuthDelivery } from "./providerAuthDelivery";
import { getRouter, type AppRouter } from "./router";
import { useThreadPopoutStore } from "./threadPopoutStore";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentProjects } from "./state/projects";
import { primaryRelayTracingAllowedAtom, primaryServerConfigAtom } from "./state/server";
import { environmentShell } from "./state/shell";
import { startWorkspaceFocus } from "./lib/workspaceFocus";
import { startI18n, whenLocaleReady } from "./i18n/runtime";
import { guardDomAgainstPageTranslation } from "./lib/pageTranslationGuard";
import { registerOpenFavoriteEditorCommand } from "./components/chat/OpenInPickerShortcut";
import { sandboxSleepStatesAtom, startOldSandboxConnectionPruning } from "./state/sandbox";
import {
  environmentThreadShells,
  installIdleThreadPages,
  threadEnvironment,
} from "./state/threads";
import { registerThreadMoveRouter } from "./state/threadMove";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "./threadRoutes";

/** Writes appearance settings onto the document, touching only the groups that changed. */
function startClientAppearance(): void {
  const root = document.documentElement;
  let applied: ClientSettings | null = null;
  let appliedSeparateFonts: boolean | null = null;
  const apply = () => {
    const settings = getClientSettings();
    const previous = applied;
    applied = settings;
    const separateFonts = readLocalStorageValue(
      TYPOGRAPHY_ADVANCED_STORAGE_KEY,
      false,
      Schema.Boolean,
    );
    const previousSeparateFonts = appliedSeparateFonts;
    appliedSeparateFonts = separateFonts;
    if (previous?.diffColorScheme !== settings.diffColorScheme) {
      root.dataset.diffColorScheme = settings.diffColorScheme;
    }
    if (previous?.chatWidth !== settings.chatWidth) {
      root.dataset.chatWidth = settings.chatWidth;
    }
    if (previous?.htmlPreviewWidth !== settings.htmlPreviewWidth) {
      root.dataset.htmlPreviewWidth = settings.htmlPreviewWidth;
    }
    if (previous?.appearanceContrast !== settings.appearanceContrast) {
      applyAppearanceContrast(root, settings.appearanceContrast);
    }
    if (previous?.glassOpacity !== settings.glassOpacity) {
      root.style.setProperty("--glass-opacity", `${settings.glassOpacity}%`);
      if (settings.glassOpacity === 100) {
        root.style.setProperty("--glass-blur", "0px");
        root.style.setProperty("--glass-backdrop-filter", "none");
      } else {
        root.style.removeProperty("--glass-blur");
        root.style.removeProperty("--glass-backdrop-filter");
      }
    }
    if (
      previous?.fontFamilySans !== settings.fontFamilySans ||
      previous.fontFamilyCode !== settings.fontFamilyCode ||
      previous.fontFamilyComposer !== settings.fontFamilyComposer ||
      previous.fontSizeInterface !== settings.fontSizeInterface ||
      previous.fontSizePrompt !== settings.fontSizePrompt ||
      previous.fontSizeCode !== settings.fontSizeCode ||
      previous.fontSmoothing !== settings.fontSmoothing ||
      previousSeparateFonts !== separateFonts
    ) {
      applyAppearanceFontVariables(root, {
        sans: settings.fontFamilySans,
        code: settings.fontFamilyCode,
        composer: settings.fontFamilyComposer,
        sizeInterface: settings.fontSizeInterface,
        sizePrompt: settings.fontSizePrompt,
        sizeCode: settings.fontSizeCode,
        smoothing: settings.fontSmoothing,
        separate: separateFonts,
      });
    }
  };
  subscribeClientSettings(apply);
  subscribeLocalStorageKey(TYPOGRAPHY_ADVANCED_STORAGE_KEY, apply);
  apply();
}

function readOpenThreadRef(router: AppRouter): ScopedThreadRef | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  return resolveActiveThreadRouteRef(target, draft);
}

/**
 * Names the open thread and its project in the window title, or the app when none is open.
 * Screen readers read it on Alt+Tab, so it can lead with the thread and what it's doing.
 */
function startDocumentTitle(router: AppRouter): void {
  const readOnGuestPage = () => router.state.matches.some((match) => match.routeId === "/guest");
  let openThreadRef = readOpenThreadRef(router);
  let onGuestPage = readOnGuestPage();
  const write = async () => {
    if (!isClientSettingsHydrated() || getClientSettings().broadcastMode) {
      if (document.title !== APP_DISPLAY_NAME) document.title = APP_DISPLAY_NAME;
      return;
    }
    const m = await getMessages();
    // GuestPage titles the tab after the shared thread.
    if (onGuestPage || getClientSettings().broadcastMode) return;
    const thread =
      openThreadRef === null
        ? null
        : appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(openThreadRef));
    const project =
      thread === null
        ? null
        : appAtomRegistry.get(
            environmentProjects.projectAtom(
              scopeProjectRef(thread.environmentId, thread.projectId),
            ),
          );
    const screenReaderWindowTitle = getClientSettings().screenReaderWindowTitle;
    const sleepStates =
      screenReaderWindowTitle && thread !== null
        ? appAtomRegistry.get(sandboxSleepStatesAtom)
        : null;
    const sandboxSleepState =
      thread !== null &&
      sleepStates !== null &&
      sleepStates.byEnvironmentId.has(thread.environmentId)
        ? (sleepStates.byEnvironmentId.get(thread.environmentId) ?? null)
        : null;
    const sandboxSleepThread =
      thread !== null && sleepStates !== null && sandboxSleepState === "asleep"
        ? (sleepStates.sleepThreadsByEnvironmentId.get(thread.environmentId)?.get(thread.id) ??
          null)
        : null;
    const statusThread =
      thread === null || sandboxSleepState === null
        ? thread
        : { ...thread, sandboxSleepState, sandboxSleepThread };
    const title = resolveWindowTitle({
      appDisplayName: resolveServerBackedAppDisplayName({
        baseName: APP_BASE_NAME,
        fallbackDisplayName: APP_DISPLAY_NAME,
        fallbackStageLabel: APP_STAGE_LABEL,
        primaryServerVersion:
          appAtomRegistry.get(primaryServerConfigAtom)?.environment.serverVersion ?? null,
      }),
      projectTitle: project ? (scratchProjectDefaultLabel(project, m) ?? project.title) : null,
      threadTitle: thread?.title ?? null,
      ...(screenReaderWindowTitle && {
        screenReader: {
          threadStatus:
            statusThread === null ? null : resolveWindowTitleThreadStatus(statusThread, m),
        },
      }),
      desktop: isElectron,
    });
    // Projects change whenever any project does; most changes leave the title alone.
    if (document.title !== title) document.title = title;
  };
  // The open thread's own shell, since the shell lists skip threads hidden by a tag filter.
  let unsubscribeOpenThread = () => {};
  let unsubscribeSleepStates = () => {};
  const watchSleepStates = () => {
    unsubscribeSleepStates();
    unsubscribeSleepStates =
      openThreadRef !== null && !onGuestPage && getClientSettings().screenReaderWindowTitle
        ? appAtomRegistry.subscribe(sandboxSleepStatesAtom, write)
        : () => {};
  };
  const watchOpenThread = () => {
    unsubscribeOpenThread();
    unsubscribeOpenThread =
      openThreadRef === null
        ? () => {}
        : appAtomRegistry.subscribe(
            environmentThreadShells.quietThreadShellAtom(openThreadRef),
            write,
          );
    watchSleepStates();
  };
  // The draft store changes on every keystroke; only a new open thread matters here.
  const updateOpenThread = () => {
    const next = readOpenThreadRef(router);
    const nextOnGuestPage = readOnGuestPage();
    if (
      nextOnGuestPage === onGuestPage &&
      (next && scopedThreadKey(next)) === (openThreadRef && scopedThreadKey(openThreadRef))
    ) {
      return;
    }
    openThreadRef = next;
    onGuestPage = nextOnGuestPage;
    watchOpenThread();
    write();
  };
  watchOpenThread();
  appAtomRegistry.subscribe(primaryServerConfigAtom, write, { immediate: true });
  appAtomRegistry.subscribe(environmentProjects.projectsAtom, write);
  const onClientSettingsChange = () => {
    watchSleepStates();
    write();
  };
  subscribeClientSettings(onClientSettingsChange);
  subscribeClientSettingsHydration(onClientSettingsChange);
  onLocaleChange(write);
  router.subscribe("onResolved", updateOpenThread);
  useComposerDraftStore.subscribe(updateOpenThread);
}

/**
 * Each route paints its own surface, which the browser chrome samples once it is on screen.
 * onRendered only fires for a new href; onResolved also covers `router.invalidate()`, which
 * can swap the root between the bare outlet and the shell at the same address.
 */
function startBrowserChromeThemeSync(router: AppRouter): void {
  const resync = () => window.requestAnimationFrame(syncBrowserChromeTheme);
  router.subscribe("onRendered", resync);
  router.subscribe("onResolved", resync);
}

/**
 * Chat overlays belong to the thread they were opened in, so they drop when its view goes: the
 * route leaves the thread, or its pop-out closes.
 */
function startThreadOverlayRetention(router: AppRouter): void {
  const retain = () => {
    const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    const draftSession =
      target?.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(target.draftId)
        : null;
    const threadRef =
      target?.kind === "server"
        ? target.threadRef
        : draftSession
          ? scopeThreadRef(draftSession.environmentId, draftSession.threadId)
          : null;
    retainThreadOverlaysForThread(threadRef ? scopedThreadKey(threadRef) : null);
  };
  router.subscribe("onResolved", retain);
  useThreadPopoutStore.subscribe((next, previous) => {
    if (next.popouts.length >= previous.popouts.length) return;
    for (const popout of previous.popouts) {
      if (!next.popouts.includes(popout)) dismissChatOverlays(popout.key);
    }
    retain();
  });
}

/**
 * Starts every app-lifetime service once, before the first render, and returns the router.
 * They run for the life of the page, so their disposers are dropped here.
 */
export function startAppServices(): AppRouter {
  // Ahead of the history: the provider auth code must leave the address before anything reads it.
  startProviderAuthDelivery();

  // Electron loads the app from a file-backed shell, so hash history avoids path resolution issues.
  const router = getRouter(
    skipEmbeddedPages(isElectron ? createHashHistory() : createBrowserHistory()),
  );
  // The desktop app sends these for macOS swipe gestures.
  registerMenuAction("navigation.back", () => navigateHistory("back"));
  registerMenuAction("navigation.forward", () => navigateHistory("forward"));

  if (isElectron) {
    syncDocumentElectronPlatformClasses(navigator.platform);
    syncDocumentWindowControlsOverlayClass();
  }

  syncDocumentPinchZoomAttribute();
  installDesktopPasteAsText(window.desktopBridge, window);
  guardDomAgainstPageTranslation();

  startClientAppearance();
  startI18n();
  if (isElectron && !isLocalEnvironmentDisabled()) {
    const writeConnectionLabel = async () => {
      await whenLocaleReady();
      const panel = document.getElementById("boot-shell-progress");
      if (!panel) return;
      const m = await getMessages();
      panel.dataset.connecting = m(msg("Connecting to environment"));
    };
    void writeConnectionLabel();
    void ensureClientSettingsHydrated().then(writeConnectionLabel, () => undefined);
  }
  void whenLocaleReady().then(() => startDocumentTitle(router));
  startKeybindingsUpdateToasts();
  startThreadNotifications(appAtomRegistry, router);
  startHostEnvironmentLookup();
  appAtomRegistry.subscribe(primaryRelayTracingAllowedAtom, setServerRelayTelemetry, {
    immediate: true,
  });
  startTelemetry();
  startClientErrorReporting();
  startEnvironmentThemeRepaint();
  startThemeBackground();
  startBrowserChromeThemeSync(router);
  startDefaultThemeAdoption();
  startModelPreferencesMigration();
  startOldSandboxConnectionPruning();
  startFollowingWorkspaceDefaults();
  startGitHubStarPromptSync();
  startAgentOpenedPreviews();
  if (isElectron) startElectronBrowserHost();
  startPreviewTitleRecording();
  startBrowserProfileReporting();
  registerOpenFavoriteEditorCommand();
  startThreadOverlayRetention(router);
  // Drafts promote as their server threads arrive, wherever the user is.
  subscribeDraftThreadPromotion({
    registry: appAtomRegistry,
    threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
  });
  subscribeComposerDraftModelReconciliation({
    registry: appAtomRegistry,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    shellStateAtom: environmentShell.stateAtom,
    pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
  });
  subscribeMovedComposerDrafts({
    registry: appAtomRegistry,
    threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
  });
  installIdleThreadPages();
  startMainAppLocationTracking(router);
  registerThreadMoveRouter({
    openThread: (threadRef) =>
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }),
    readCurrentThreadRef: () => {
      const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
      return target?.kind === "server" ? target.threadRef : null;
    },
  });
  startWorkspaceFocus(router);
  startThreadVisitedMigration(appAtomRegistry);
  startSshPasswordPromptQueue();

  return router;
}

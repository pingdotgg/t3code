import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { createBrowserHistory, createHashHistory } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, onCurrentMessagesChange } from "gt-react";

import { applyAppearanceContrast } from "./appearanceContrast";
import { applyAppearanceFontVariables, TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "./appearanceFonts";
import {
  captureBootComposerHandoff,
  schedulePendingBootFilePasteReplay,
  schedulePendingBootShortcutReplayFallback,
  setBootComposerCommitter,
} from "./bootComposerHandoff";
import { setServerRelayTelemetry } from "./cloud/publicConfig";
import { retainThreadOverlaysForThread } from "./components/chat/threadOverlayRetention";
import { startSshPasswordPromptQueue } from "./components/desktop/sshPasswordPromptStore";
import { resolveWindowTitleThreadStatus } from "./components/Sidebar.logic";
import { startMainAppLocationTracking } from "./components/sidebar/mainAppLocation";
import { APP_BASE_NAME, APP_DISPLAY_NAME, APP_STAGE_LABEL } from "./branding";
import { resolveServerBackedAppDisplayName, resolveWindowTitle } from "./branding.logic";
import { isElectron } from "./env";
import { readDesktopPrimaryBearerToken } from "./environments/primary/desktopAuth";
import { isLocalEnvironmentDisabled } from "./localEnvironment";
import {
  subscribeComposerDraftModelReconciliation,
  subscribeDraftThreadPromotion,
  useComposerDraftStore,
} from "./composerDraftStore";
import { startDefaultThemeAdoption } from "./hooks/useDefaultTheme";
import { startEnvironmentThemeRepaint } from "./hooks/useEnvironmentTheme";
import { startThemeBackground } from "./themeBackground";
import { readLocalStorageValue, subscribeLocalStorageKey } from "./hooks/useLocalStorage";
import {
  getClientSettings,
  startModelPreferencesMigration,
  subscribeClientSettings,
} from "./hooks/useSettings";
import { syncBrowserChromeTheme } from "./hooks/useTheme";
import { tryPrepareBootDraftHashBeforeRouter } from "./lib/bootDraftRedirect";
import { installDesktopPasteAsText } from "./lib/desktopPasteAsText";
import {
  cancelRendererIdleHeapCompaction,
  noteRendererBurstActivity,
  scheduleRendererIdleHeapCompaction,
  setRendererStreamingTurnsActive,
} from "./lib/rendererIdleHeapCompaction";
import {
  syncDocumentElectronPlatformClasses,
  syncDocumentWindowControlsOverlayClass,
} from "./lib/windowControlsOverlay";
import { startProviderAuthDelivery } from "./providerAuthDelivery";
import { getRouter, type AppRouter } from "./router";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentProjects } from "./state/projects";
import { primaryRelayTracingAllowedAtom, primaryServerConfigAtom } from "./state/server";
import { environmentShell, releaseBootShellHydration } from "./state/shell";
import { startWorkspaceFocus } from "./lib/workspaceFocus";
import { m } from "./i18n/messages";
import { startI18n } from "./i18n/runtime";
import { guardDomAgainstPageTranslation } from "./lib/pageTranslationGuard";
import { installChatRouteCommands } from "./shortcuts/chatRouteCommands";
import { installCommandPaletteCommands } from "./shortcuts/commandPaletteCommands";
import { environmentThreadShells, threadEnvironment } from "./state/threads";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "./threadRoutes";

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
      } else {
        root.style.removeProperty("--glass-blur");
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

function windowTitleThreadStatus(
  thread: Parameters<typeof resolveWindowTitleThreadStatus>[0] | null,
): string | null {
  return thread === null ? null : resolveWindowTitleThreadStatus(thread, m);
}

/**
 * Names the open thread and its project in the window title, or the app when none is open.
 * Screen readers read it on Alt+Tab, so it can lead with the thread and what it's doing.
 */
function startDocumentTitle(router: AppRouter): void {
  const readOnGuestPage = () => router.state.matches.some((match) => match.routeId === "/guest");
  let openThreadRef = readOpenThreadRef(router);
  let onGuestPage = readOnGuestPage();
  const write = () => {
    // GuestPage titles the tab after the shared thread.
    if (onGuestPage) return;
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
    const title = resolveWindowTitle({
      appDisplayName: resolveServerBackedAppDisplayName({
        baseName: APP_BASE_NAME,
        fallbackDisplayName: APP_DISPLAY_NAME,
        fallbackStageLabel: APP_STAGE_LABEL,
        primaryServerVersion:
          appAtomRegistry.get(primaryServerConfigAtom)?.environment.serverVersion ?? null,
      }),
      projectTitle: project?.isScratch ? m(msg("No project")) : (project?.title ?? null),
      threadTitle: thread?.title ?? null,
      ...(getClientSettings().screenReaderWindowTitle && {
        screenReader: {
          threadStatus: windowTitleThreadStatus(thread),
        },
      }),
      desktop: isElectron,
    });
    // Projects change whenever any project does; most changes leave the title alone.
    if (document.title !== title) document.title = title;
  };
  // The open thread's own shell, since the shell lists skip threads hidden by a tag filter.
  let unsubscribeOpenThread = () => {};
  const watchOpenThread = () => {
    unsubscribeOpenThread();
    unsubscribeOpenThread =
      openThreadRef === null
        ? () => {}
        : appAtomRegistry.subscribe(
            environmentThreadShells.quietThreadShellAtom(openThreadRef),
            write,
          );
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
  subscribeClientSettings(write);
  onCurrentMessagesChange(write);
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

/** Chat overlays belong to the thread they were opened in, so leaving its route drops them. */
function startThreadOverlayRetention(router: AppRouter): void {
  router.subscribe("onResolved", () => {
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
  });
}

const DEEP_IDLE_RENDERER_COMPACT_DELAY_MS = 15_000;
const POST_BOOT_BURST_GRACE_MS = 6_000;

/** Runs one-shot idle V8 heap compaction after startup, settled turns, and thread bursts. */
function startRendererIdleHeapCompaction(router: AppRouter): void {
  const startedAtMs = performance.now();
  scheduleRendererIdleHeapCompaction(DEEP_IDLE_RENDERER_COMPACT_DELAY_MS);

  let initialized = false;
  let hadActiveTurns = false;
  let lastThreadCount = -1;
  let lastOpenThreadKey: string | null = null;

  const observeThreads = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    const hasActiveTurns = threads.some((thread) => threadRuntimeIsActive(thread.runtime));
    const threadCount = threads.length;
    setRendererStreamingTurnsActive(hasActiveTurns);
    if (!initialized) {
      initialized = true;
      hadActiveTurns = hasActiveTurns;
      lastThreadCount = threadCount;
      if (hasActiveTurns) {
        cancelRendererIdleHeapCompaction();
      }
      return;
    }
    if (hasActiveTurns) {
      hadActiveTurns = true;
      lastThreadCount = threadCount;
      return;
    }
    const threadCountChanged = threadCount !== lastThreadCount;
    const settledFromActive = hadActiveTurns;
    hadActiveTurns = false;
    lastThreadCount = threadCount;
    if (
      settledFromActive ||
      (threadCountChanged && performance.now() - startedAtMs >= POST_BOOT_BURST_GRACE_MS)
    ) {
      // Wait for the 15s deep-idle quiet window before trimming renderer caches and running async GC.
      noteRendererBurstActivity(DEEP_IDLE_RENDERER_COMPACT_DELAY_MS);
    }
  };

  appAtomRegistry.subscribe(environmentThreadShells.quietThreadShellsAtom, observeThreads, {
    immediate: true,
  });

  router.subscribe("onResolved", () => {
    const openRef = readOpenThreadRef(router);
    const nextKey = openRef === null ? null : scopedThreadKey(openRef);
    if (nextKey === lastOpenThreadKey) return;
    const hadPrevious = lastOpenThreadKey !== null;
    lastOpenThreadKey = nextKey;
    if (hadPrevious && performance.now() - startedAtMs >= POST_BOOT_BURST_GRACE_MS) {
      noteRendererBurstActivity(DEEP_IDLE_RENDERER_COMPACT_DELAY_MS);
    }
  });
}

/**
 * Starts every app-lifetime service once, before the first render, and returns the router.
 * They run for the life of the page, so their disposers are dropped here.
 */
export function startAppServices(): AppRouter {
  // Start desktop bearer token IPC immediately so it overlaps with router and appearance init.
  if (isElectron && !isLocalEnvironmentDisabled()) {
    void readDesktopPrimaryBearerToken().catch(() => {});
  }

  // Ahead of the history: the provider auth code must leave the address before anything reads it.
  startProviderAuthDelivery();
  const bootDraftId = tryPrepareBootDraftHashBeforeRouter();
  setBootComposerCommitter(() => {
    const bootHandoff = captureBootComposerHandoff(bootDraftId);
    if (bootHandoff === null) return;
    if (bootDraftId !== null && bootHandoff.text.length > 0) {
      useComposerDraftStore.getState().setPrompt(bootDraftId, bootHandoff.text);
    }
    if (
      bootHandoff.pendingSubmit ||
      bootHandoff.pendingShortcuts.length > 0 ||
      bootHandoff.pendingFiles.length > 0
    ) {
      releaseBootShellHydration();
    }
    if (bootHandoff.pendingShortcuts.length > 0) {
      schedulePendingBootShortcutReplayFallback();
    }
    if (bootHandoff.pendingFiles.length > 0) {
      schedulePendingBootFilePasteReplay();
    }
  });

  // Electron loads the app from a file-backed shell, so hash history avoids path resolution issues.
  const router = getRouter(isElectron ? createHashHistory() : createBrowserHistory());

  if (isElectron) {
    syncDocumentElectronPlatformClasses(navigator.platform);
    syncDocumentWindowControlsOverlayClass();
  }

  installDesktopPasteAsText(window.desktopBridge, window);
  guardDomAgainstPageTranslation();

  startClientAppearance();
  startI18n();
  startBrowserChromeThemeSync(router);
  startThreadOverlayRetention(router);
  startMainAppLocationTracking(router);
  startWorkspaceFocus(router);
  // Register global keydown shortcut listeners and the desktop SSH password prompt queue
  // synchronously before first paint so boot-time Cmd/Ctrl+K/P/N presses and SSH prompts are
  // never dropped; their heavy dialog UIs remain lazy-loaded on demand in __root.tsx.
  installChatRouteCommands(router);
  installCommandPaletteCommands(router);
  startSshPasswordPromptQueue();
  router.subscribe("onBeforeLoad", ({ toLocation }) => {
    if (toLocation.pathname !== "/" && !toLocation.pathname.startsWith("/draft/")) {
      releaseBootShellHydration();
    }
  });

  const startRuntimeSubscriptions = () => {
    startDocumentTitle(router);
    startRendererIdleHeapCompaction(router);
    appAtomRegistry.subscribe(primaryRelayTracingAllowedAtom, setServerRelayTelemetry, {
      immediate: true,
    });
    startEnvironmentThemeRepaint();
    startThemeBackground();
    startDefaultThemeAdoption();
    startModelPreferencesMigration();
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
  };
  if (!isElectron) {
    startRuntimeSubscriptions();
  }

  // Dynamically load non-render background coordinators and toast listeners past initial paint
  // and stagger them into tiers so module evaluation never stalls the first keystroke.
  const startInteractiveDeferredServices = () => {
    void Promise.allSettled([
      import("./components/chat/OpenInPickerShortcut").then((module) =>
        module.registerOpenFavoriteEditorCommand(),
      ),
    ]);
  };
  const startIdleDeferredServices = () => {
    void Promise.allSettled([
      import("./state/primaryEnvironment").then((module) => module.startHostEnvironmentLookup()),
      ...(isElectron
        ? [
            import("./browser/ElectronBrowserHost").then((module) =>
              module.startElectronBrowserHost(),
            ),
          ]
        : []),
      import("./components/GitHubStarPrompt").then((module) => module.startGitHubStarPromptSync()),
      import("./components/preview/agentOpenedPreviews").then((module) =>
        module.startAgentOpenedPreviews(),
      ),
      ...(isElectron
        ? [
            import("./components/sidebar/updateEverythingRun").then((module) =>
              module.startDesktopUpdateLaunchNotice(),
            ),
          ]
        : []),
      import("./browserHistoryStore").then((module) => module.startPreviewTitleRecording()),
      import("./browser/BrowserProfileReporter").then((module) =>
        module.startBrowserProfileReporting(),
      ),
      import("./components/BackgroundThreadAnnouncer").then((module) =>
        module.startBackgroundThreadAnnouncements(appAtomRegistry, router),
      ),
      import("./hooks/useThreadVisitedMigration").then((module) =>
        module.startThreadVisitedMigration(appAtomRegistry),
      ),
      import("./components/KeybindingsUpdateToast").then((module) =>
        module.startKeybindingsUpdateToasts(),
      ),
      import("./components/SlowRpcRequestToastCoordinator").then((module) =>
        module.startSlowRpcRequestToasts(),
      ),
      import("./components/HostFreezeToastCoordinator").then((module) =>
        module.startHostFreezeToasts(),
      ),
      import("./components/LegacyThreadMigrationToast").then((module) =>
        module.startLegacyThreadMigrationToast(),
      ),
      import("./components/PermissionUpdateNotice").then((module) =>
        module.startPermissionUpdateNotices(router),
      ),
      import("./components/ThreadNotificationCoordinator").then((module) =>
        module.startThreadNotifications(appAtomRegistry, router),
      ),
      import("./components/pullRequest/guide/PullRequestGuideRunCoordinator").then((module) =>
        module.startGuideRunNotifications(appAtomRegistry, router),
      ),
    ]);
  };
  const scheduleWhenIdle = (task: () => void, delayMs: number, idleTimeoutMs: number) => {
    window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(task, { timeout: idleTimeoutMs });
      } else {
        task();
      }
    }, delayMs);
  };
  const scheduleDeferredServices = () => {
    if (isElectron) {
      window.setTimeout(startRuntimeSubscriptions, 350);
    }
    scheduleWhenIdle(startInteractiveDeferredServices, 1_200, 1_500);
    scheduleWhenIdle(startIdleDeferredServices, 1_800, 2_500);
  };
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(scheduleDeferredServices);
  } else {
    scheduleDeferredServices();
  }

  return router;
}

import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  continuedPreviewTab,
  environmentOrigin,
  previewUrlNeedsMachine,
  watchedTabContinues,
} from "@t3tools/client-runtime/preview/moved-thread-tabs";
import { subscribeMovedThreads } from "@t3tools/client-runtime/state/peerLinks";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PREVIEW_ZOOM_LEVELS,
  type PreviewSessionSnapshot,
  truncatePreviewTitle,
} from "@t3tools/contracts/preview";
import * as Atom from "effect/reactivity/Atom";

import { previewRuntimeTabId } from "../browser/previewRuntimeTabId";
import { rendersServerTabNatively } from "../browser/previewRuntime";
import {
  moveTimelinePosition,
  subscribeTimelinePositionKeys,
  timelinePositionKeys,
} from "../components/chat/timelineScrollAnchoring";
import { openPreviewSession } from "../components/preview/openPreviewSession";
import { previewBridge } from "../components/preview/previewBridge";
import { environmentCatalog } from "../connection/catalog";
import { useDiffPanelStore } from "../diffPanelStore";
import { isElectron } from "../env";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import {
  type AdoptedPreviewPage,
  adoptPreviewPage,
  beginPreviewSessionClose,
  type DesktopPreviewOverlay,
  previewNavStatus,
  readThreadPreviewState,
  setActivePreviewTab,
  setPreviewAwaitsPages,
} from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentSupportsServerBrowser, readThreadShell } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { previewEnvironment } from "../state/preview";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readPreparedConnection } from "../state/session";
import { environmentThreadShells } from "../state/threads";
import { moveThreadDetailsExpanded } from "../threadDetailsExpandedStore";

const OPEN_TIMEOUT_MS = 4_000;

/**
 * Moved threads whose browser tabs are still opening on the other machine. Their view follows once
 * the tabs are there, so the panel never closes and opens again.
 */
export const arrivingThreadPanelsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-handoff:arriving-panels"),
);

interface ContinuingTab {
  readonly snapshot: PreviewSessionSnapshot;
  readonly url: string | undefined;
  readonly overlay: DesktopPreviewOverlay | null;
  /** The live page this window holds, unless its address only works on the machine left behind. */
  readonly page: AdoptedPreviewPage | null;
}

interface ContinuedTab extends ContinuingTab {
  readonly opened: PreviewSessionSnapshot;
}

function continuingTabs(from: ScopedThreadRef): ReadonlyArray<ContinuingTab> {
  const threadKey = scopedThreadKey(from);
  const state = readThreadPreviewState(from);
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const fromOrigin = environmentOrigin(readPreparedConnection(from.environmentId)?.httpBaseUrl);
  const shown = new Set<string>();
  for (const surface of useRightPanelStore.getState().byThreadKey[threadKey]?.surfaces ?? []) {
    if (surface.kind === "preview" && surface.resourceId) shown.add(surface.resourceId);
  }
  const floating = usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]?.source;
  if (floating?.kind === "browser" && floating.threadId === undefined) shown.add(floating.tabId);

  return [...shown].flatMap((tabId): ReadonlyArray<ContinuingTab> => {
    const snapshot = state.sessions[tabId];
    if (!snapshot || state.closingTabIds.has(tabId)) return [];
    const hostedHere =
      isElectron &&
      (snapshot.runtime !== "server" ||
        rendersServerTabNatively(from.environmentId, primaryEnvironmentId, snapshot));
    if (!hostedHere && !watchedTabContinues(snapshot, fromOrigin)) return [];
    const overlay = state.desktopByTabId[tabId] ?? null;
    const status = previewNavStatus(snapshot, overlay);
    if (status._tag === "Idle") return [{ snapshot, url: undefined, overlay, page: null }];
    const { url } = status;
    const adopted = state.adoptedByTabId[tabId];
    const ownOrigin = adopted ? adopted.ownOrigin : fromOrigin;
    if (hostedHere && overlay?.hasWebContents && !previewUrlNeedsMachine(url, ownOrigin)) {
      const page = adopted ?? {
        runtimeTabId: previewRuntimeTabId(from, state, tabId),
        environmentId: from.environmentId,
        ownOrigin,
      };
      return [{ snapshot, url, overlay, page }];
    }
    // A file the machine left behind serves opens only with the access this page already has.
    if (URL.parse(url)?.origin === ownOrigin) return [];
    return [{ snapshot, url, overlay, page: null }];
  });
}

async function continueTab(
  from: ScopedThreadRef,
  to: ScopedThreadRef,
  tab: ContinuingTab,
  tooLate: Promise<null>,
): Promise<ContinuedTab | null> {
  const { snapshot, page, overlay } = tab;
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const zoomFactor =
    snapshot.zoomFactor ?? PREVIEW_ZOOM_LEVELS.find((level) => level === overlay?.zoomFactor);
  const colorScheme = snapshot.colorScheme ?? overlay?.colorScheme;
  const opening = openPreviewSession({
    threadRef: to,
    openPreview: ({ environmentId, input }) =>
      runAtomCommand(
        appAtomRegistry,
        previewEnvironment.open,
        {
          environmentId,
          input: { ...input, continues: continuedPreviewTab(from, snapshot.tabId) },
        },
        { reportFailure: false },
      ),
    ...(tab.url === undefined ? {} : { url: tab.url }),
    ...(snapshot.viewport === undefined ? {} : { viewport: snapshot.viewport }),
    ...(snapshot.profileId === undefined ? {} : { profileId: snapshot.profileId }),
    ...(zoomFactor === undefined ? {} : { zoomFactor }),
    ...(colorScheme === undefined ? {} : { colorScheme }),
    // This window keeps the page, so the tab must be one a desktop window draws. A streamed tab
    // stays one, for the other clients that show it.
    ...(page === null
      ? snapshot.headless && readEnvironmentSupportsServerBrowser(to.environmentId)
        ? { runtime: "server" }
        : {}
      : {
          runtime:
            to.environmentId === primaryEnvironmentId &&
            readEnvironmentSupportsServerBrowser(to.environmentId)
              ? "server"
              : "desktop",
        }),
  });
  const result = await Promise.race([opening, tooLate]);
  if (result === null || result._tag === "Failure") return null;
  const opened = result.value;
  if (page === null) return { ...tab, opened };
  const serverDriven = opened.runtime === "server";
  if (serverDriven && !rendersServerTabNatively(to.environmentId, primaryEnvironmentId, opened)) {
    return { ...tab, page: null, opened };
  }
  if (serverDriven || snapshot.runtime === "server") {
    // Before the old tab closes, which unloads whatever page its server still drives.
    const rebound = await previewBridge
      ?.rebindTab(
        page.runtimeTabId,
        serverDriven ? { threadId: to.threadId, tabId: opened.tabId } : null,
      )
      .then(
        () => true,
        () => false,
      );
    if (rebound !== true) return { ...tab, page: null, opened };
  }
  return { ...tab, opened };
}

/** Everything the window shows switches to the new thread in one step. */
function movePanelState(
  from: ScopedThreadRef,
  to: ScopedThreadRef,
  tabs: ReadonlyArray<ContinuedTab>,
): void {
  const fromKey = scopedThreadKey(from);
  const tabIds = new Map(tabs.map((tab) => [tab.snapshot.tabId, tab.opened.tabId]));
  const activeTabId = tabIds.get(readThreadPreviewState(from).activeTabId ?? "");
  useRightPanelStore.getState().moveThread(from, to, {
    fromProjectId: readThreadShell(from)?.projectId ?? null,
    toProjectId: readThreadShell(to)?.projectId ?? null,
    tabIds,
  });
  useDiffPanelStore.getState().moveThread(from, to);
  usePreviewMiniPlayerStore.getState().moveThread(from, to, tabIds);
  moveThreadDetailsExpanded(from, to);
  moveTimelinePosition(fromKey, scopedThreadKey(to));
  // One notification, so the browser host never renders a page as closed in between.
  Atom.batch(() => {
    for (const { snapshot, opened, page, overlay } of tabs) {
      if (page) adoptPreviewPage(to, opened.tabId, page, overlay);
      beginPreviewSessionClose(from, snapshot.tabId);
    }
    if (activeTabId) setActivePreviewTab(to, activeTabId);
    setPreviewAwaitsPages(to, false);
    appAtomRegistry.update(arrivingThreadPanelsAtom, (arriving) => {
      if (!arriving.has(fromKey)) return arriving;
      const next = new Set(arriving);
      next.delete(fromKey);
      return next;
    });
  });
}

function settleTabs(
  from: ScopedThreadRef,
  to: ScopedThreadRef,
  tabs: ReadonlyArray<ContinuedTab>,
): void {
  for (const { snapshot, opened, page, overlay } of tabs) {
    void runAtomCommand(
      appAtomRegistry,
      previewEnvironment.close,
      {
        environmentId: from.environmentId,
        input: { threadId: from.threadId, tabId: snapshot.tabId },
      },
      { reportFailure: false },
    );
    // An adopted page loads nothing, so its machine would hear of it only on the next navigation.
    if (!page || !overlay || opened.runtime === "server" || overlay.navStatus._tag === "Idle") {
      continue;
    }
    void runAtomCommand(
      appAtomRegistry,
      previewEnvironment.reportStatus,
      {
        environmentId: to.environmentId,
        input: {
          threadId: to.threadId,
          tabId: opened.tabId,
          navStatus: {
            ...overlay.navStatus,
            title: truncatePreviewTitle(overlay.navStatus.title),
          },
          canGoBack: overlay.canGoBack,
          canGoForward: overlay.canGoForward,
        },
      },
      { reportFailure: false },
    );
  }
}

async function moveThreadPanels(from: ScopedThreadRef, to: ScopedThreadRef): Promise<void> {
  const fromKey = scopedThreadKey(from);
  const tabs = continuingTabs(from);
  if (tabs.length === 0) {
    movePanelState(from, to, []);
    return;
  }
  appAtomRegistry.update(arrivingThreadPanelsAtom, (arriving) => new Set(arriving).add(fromKey));
  setPreviewAwaitsPages(to, true);
  // The view goes on without a tab that opens too late; its page stays where it is.
  const tooLate = new Promise<null>((resolve) => {
    setTimeout(() => resolve(null), OPEN_TIMEOUT_MS);
  });
  const opened = await Promise.all(
    tabs.map((tab) => continueTab(from, to, tab, tooLate).catch(() => null)),
  );
  const continued = opened.filter((tab) => tab !== null);
  movePanelState(from, to, continued);
  settleTabs(from, to, continued);
}

/** Keeps `threadKeysAtom` listing the threads this window holds panels or a reading position for. */
function trackPanelThreadKeys(): {
  readonly threadKeysAtom: Atom.Atom<ReadonlyArray<string>>;
  readonly stop: () => void;
} {
  const read = () => {
    const panels = useRightPanelStore.getState();
    return [
      ...new Set([
        ...Object.keys(panels.byThreadKey),
        ...Object.keys(panels.threadPanelVisibilityByThreadKey),
        ...Object.keys(useDiffPanelStore.getState().byThreadKey),
        ...Object.keys(usePreviewMiniPlayerStore.getState().byThreadKey),
        ...timelinePositionKeys(),
      ]),
    ];
  };
  const threadKeysAtom = Atom.make<ReadonlyArray<string>>(read()).pipe(
    Atom.keepAlive,
    Atom.withLabel("thread-handoff:panel-thread-keys"),
  );
  const sync = () =>
    appAtomRegistry.update(threadKeysAtom, (current) => {
      const next = new Set(read());
      return next.size === current.length && current.every((key) => next.has(key))
        ? current
        : [...next];
    });
  const stops = [
    useRightPanelStore.subscribe(sync),
    useDiffPanelStore.subscribe(sync),
    usePreviewMiniPlayerStore.subscribe(sync),
    subscribeTimelinePositionKeys(sync),
  ];
  return {
    threadKeysAtom,
    stop: () => {
      for (const stop of stops) stop();
    },
  };
}

const canShowThreadAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const to = parseScopedThreadKey(threadKey);
    return (
      to !== null &&
      get(environmentSummaries.connectedEnvironmentIdsAtom).includes(to.environmentId) &&
      get(environmentThreadShells.quietThreadShellAtom(to)) !== null
    );
  }).pipe(Atom.withLabel(`thread-handoff:can-show:${threadKey}`)),
);

/**
 * Takes the side panels and the reading position along when a thread moves to another machine.
 * Pages in this desktop window stay loaded; see `subscribeMovedThreads`.
 */
export function startMovedThreadPanels(): () => void {
  const { threadKeysAtom, stop } = trackPanelThreadKeys();
  // A tab that stays behind joins the old panel again. Moving once more would hold back the pages
  // that already arrived.
  const moved = new Set<string>();
  const unsubscribe = subscribeMovedThreads({
    registry: appAtomRegistry,
    keysAtom: threadKeysAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    readyAtom: (to) => canShowThreadAtom(scopedThreadKey(to)),
    move: (from, to) => {
      const fromKey = scopedThreadKey(from);
      if (moved.has(fromKey)) return;
      // Until its tabs are known, they still have to come along once they are.
      const { listLoaded, sessions } = readThreadPreviewState(from);
      if (listLoaded || Object.keys(sessions).length > 0) moved.add(fromKey);
      void moveThreadPanels(from, to);
    },
  });
  return () => {
    unsubscribe();
    stop();
  };
}

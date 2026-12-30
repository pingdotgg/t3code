import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { withDesktopTab } from "../../browser/desktopTabLifetime";
import { rendersServerTabNatively } from "../../browser/previewRuntime";
import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { getClientSettings } from "../../hooks/useSettings";
import {
  browserMiniPlayerSource,
  type PreviewMiniPlayerSource,
  previewMiniPlayerSourceKey,
  previewMiniPlayerSourceThreadRef,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import {
  previewNavStatus,
  previewStateAtom,
  previewThreadRefsAtom,
  setActivePreviewTab,
  type ThreadPreviewState,
} from "../../previewStateStore";
import {
  rightPanelHostRef,
  type RightPanelSurface,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { deviceEnvironment } from "../../state/device";
import { readEnvironmentSupportsServerBrowser } from "../../state/entities";
import { environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentServerConfigsAtom } from "../../state/server";
import { previewBridge } from "./previewBridge";
import { isPreviewThreadPresented } from "./usePreviewSession";

/**
 * Shows browsers an agent or another client revealed for a thread: floating
 * over chat unless the open panel already has the tab, or focusing an existing
 * panel tab when the reveal is forced.
 */
export function revealServerTabs(
  threadRef: ScopedThreadRef,
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
  options: { readonly autoShowFloatingPreview: boolean },
): void {
  if (!readEnvironmentSupportsServerBrowser(threadRef.environmentId)) return;
  const hostRef = rightPanelHostRef(threadRef);
  for (const session of sessions) {
    const force = session.revealRequest?.force === true;
    if (!options.autoShowFloatingPreview && !force) continue;
    if (hostRef !== threadRef) {
      // The host's panel cannot hold another thread's browser, so the tab floats over its chat.
      usePreviewMiniPlayerStore
        .getState()
        .open(hostRef, browserMiniPlayerSource(session.tabId, threadRef.threadId));
      continue;
    }
    const panel = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
    const surface = panel?.surfaces.find(
      (surface) => surface.kind === "preview" && surface.resourceId === session.tabId,
    );
    if (surface && force) {
      useRightPanelStore.getState().revealSurface(threadRef, surface.id);
      setActivePreviewTab(threadRef, session.tabId);
      dockFloatingPreviewInPanel(threadRef);
    } else if (!surface || !panel?.isOpen) {
      usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(session.tabId));
    }
  }
}

export const isHiddenFromPanel = (
  session: PreviewSessionSnapshot,
  closingTabIds: ReadonlySet<string>,
) => (session.runtime === "server" && session.reveal === false) || closingTabIds.has(session.tabId);

/** The tab the browser shortcut opens: never one an agent keeps in the background or one closing. */
export function panelBrowserTabId(
  state: ThreadPreviewState,
  panelTabId: string | null,
): string | null {
  const shown = (session: PreviewSessionSnapshot | undefined) =>
    session && !isHiddenFromPanel(session, state.closingTabIds) ? session : undefined;
  return (
    shown(state.activeTabId ? state.sessions[state.activeTabId] : undefined)?.tabId ??
    shown(panelTabId ? state.sessions[panelTabId] : undefined)?.tabId ??
    Object.values(state.sessions).findLast((session) => shown(session))?.tabId ??
    null
  );
}

/**
 * Keeps a thread's browser panel tabs and floating browser in step with its
 * preview sessions. Server-hosted sessions are only complete once the first
 * list has loaded; before that, a missing session is not a closed one.
 */
export function followPreviewSessions(
  threadRef: ScopedThreadRef,
  state: ThreadPreviewState,
  previous?: ThreadPreviewState,
): void {
  if (readEnvironmentSupportsServerBrowser(threadRef.environmentId) && !state.listLoaded) return;
  const sessions = Object.values(state.sessions);
  // A closed popup returns to the tab that opened it, while that tab is still open.
  const openerTabIds = new Map<string, string>();
  for (const closed of Object.values(previous?.sessions ?? {})) {
    if (closed.openerTabId && !state.sessions[closed.tabId] && state.sessions[closed.openerTabId])
      openerTabIds.set(closed.tabId, closed.openerTabId);
  }
  const panelSurface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  const panelTabId = panelSurface?.kind === "preview" ? panelSurface.resourceId : null;
  useRightPanelStore.getState().reconcileBrowserSurfaces(
    threadRef,
    sessions.map((session) => session.tabId),
    new Set(
      sessions
        .filter((session) => isHiddenFromPanel(session, state.closingTabIds))
        .map((session) => session.tabId),
    ),
    openerTabIds,
  );
  if (panelTabId && !state.sessions[panelTabId]) {
    // The preview store picks its own fallback tab, which can differ from the panel's.
    const next = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    if (next?.kind === "preview" && next.resourceId)
      setActivePreviewTab(threadRef, next.resourceId);
  }
  const hostRef = rightPanelHostRef(threadRef);
  for (const floatRef of hostRef === threadRef ? [threadRef] : [threadRef, hostRef]) {
    const miniPlayer = usePreviewMiniPlayerStore.getState();
    const source = miniPlayer.byThreadKey[scopedThreadKey(floatRef)]?.source;
    if (source?.kind !== "browser") continue;
    if (previewMiniPlayerSourceThreadRef(floatRef, source).threadId !== threadRef.threadId)
      continue;
    if (state.sessions[source.tabId]) continue;
    const openerTabId = openerTabIds.get(source.tabId);
    if (openerTabId)
      miniPlayer.open(floatRef, browserMiniPlayerSource(openerTabId, source.threadId));
    else miniPlayer.close(floatRef);
  }
  dockFloatingPreviewInPanel(threadRef);
}

/**
 * Server tabs that are new, or carry a new reveal request, since `previous`.
 * Nothing is fresh until the first list has loaded: that list is the baseline,
 * so a reload never reopens previews the user dismissed. A tab this client was
 * closing comes back without a reveal if the close fails.
 */
function freshlyRevealedServerTabs(
  previous: ThreadPreviewState,
  next: ThreadPreviewState,
): ReadonlyArray<PreviewSessionSnapshot> {
  if (!previous.listLoaded || previous.sessions === next.sessions) return [];
  return Object.values(next.sessions).filter((session) => {
    if (session.runtime !== "server" || session.reveal !== true) return false;
    if (previous.suppressedTabIds.has(session.tabId)) return false;
    const before = previous.sessions[session.tabId];
    const requested = session.revealRequest;
    return requested ? before?.revealRequest?.id !== requested.id : before === undefined;
  });
}

/**
 * Tells the desktop's server which forced reveals this window shows nowhere, because no chat or
 * browser panel of the thread is mounted. The agent's call then stops waiting for the tab.
 */
function declineUnshownReveals(
  threadRef: ScopedThreadRef,
  serverEpoch: string | null,
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
): void {
  const bridge = previewBridge;
  if (!bridge) return;
  if (isPreviewThreadPresented(threadRef) || isPreviewThreadPresented(rightPanelHostRef(threadRef)))
    return;
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  for (const session of sessions) {
    const request = session.revealRequest;
    if (
      request?.force !== true ||
      !rendersServerTabNatively(threadRef.environmentId, primaryEnvironmentId, session)
    )
      continue;
    const runtimeTabId = previewRuntimeTabId(threadRef, serverEpoch, session.tabId);
    // Async, so a desktop shell older than this frontend rejects instead of throwing here.
    withDesktopTab(runtimeTabId, async () => bridge.declineReveal(runtimeTabId, request.id));
  }
}

function followThread(threadKey: string, threadRef: ScopedThreadRef): () => void {
  const atom = previewStateAtom(threadKey);
  let previous = appAtomRegistry.get(atom);
  return appAtomRegistry.subscribe(atom, (next) => {
    const before = previous;
    previous = next;
    // Reveals run first so a revealed tab floats before it gains a panel tab.
    const revealed = freshlyRevealedServerTabs(before, next);
    if (revealed.length > 0) {
      revealServerTabs(threadRef, revealed, {
        autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      });
      declineUnshownReveals(threadRef, next.serverEpoch, revealed);
    }
    if (
      before.sessions !== next.sessions ||
      before.listLoaded !== next.listLoaded ||
      before.closingTabIds !== next.closingTabIds
    ) {
      followPreviewSessions(threadRef, next, before);
    }
  });
}

// `openedAt` tells a session apart from one that ended and reopened on the same device while
// this client was disconnected.
const sessionKey = (session: DeviceServiceState["sessions"][number]) =>
  `${session.threadId}:${session.hostId}:${session.deviceId}:${session.openedAt}`;

/**
 * Per environment: the device sessions seen in the last snapshot. The first
 * snapshot is a baseline, so persisted tabs restore themselves and existing
 * sessions never resurrect tabs the user closed. Baselines outlive a
 * disconnect, so a device an agent opened during the gap still shows.
 */
const deviceSessionBaselines = new Map<EnvironmentId, ReadonlySet<string>>();

const userDeviceOpenKey = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  target: { readonly hostId: string; readonly deviceId: string },
) => `${environmentId}\u0000${threadId}\u0000${target.hostId}\u0000${target.deviceId}`;

/** Device opens the Device picker started; the picker reveals these itself, if still open. */
const userDeviceOpens = new Map<string, number>();

export function trackUserDeviceOpen(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  target: { readonly hostId: string; readonly deviceId: string },
): () => void {
  const key = userDeviceOpenKey(environmentId, threadId, target);
  userDeviceOpens.set(key, (userDeviceOpens.get(key) ?? 0) + 1);
  return () => {
    const count = (userDeviceOpens.get(key) ?? 1) - 1;
    if (count > 0) userDeviceOpens.set(key, count);
    else userDeviceOpens.delete(key);
  };
}

function hasLiveSession(
  state: DeviceServiceState,
  threadId: ThreadId,
  target: { readonly hostId: string; readonly deviceId: string },
): boolean {
  return state.sessions.some(
    (session) =>
      session.threadId === threadId &&
      session.hostId === target.hostId &&
      session.deviceId === target.deviceId,
  );
}

/**
 * A device the agent opens floats over its thread's chat, or becomes a panel tab
 * when floating previews are off; sheet layouts get neither. A session without a
 * device summary yet stays out of the baseline so a later snapshot opens it.
 * Floating devices whose session ended close here.
 */
export function applyDeviceSnapshot(
  environmentId: EnvironmentId,
  state: DeviceServiceState,
  options: { readonly sheetLayout: boolean; readonly autoShowFloatingPreview: boolean },
): void {
  const deviceFor = (session: DeviceServiceState["sessions"][number]) =>
    state.devices.find((entry) => entry.hostId === session.hostId && entry.id === session.deviceId);

  const previous = deviceSessionBaselines.get(environmentId);
  // Record the baseline before closing ended floats: closing the last floating device
  // synchronously stops watching and deletes this baseline via `usePreviewMiniPlayerStore`.
  deviceSessionBaselines.set(
    environmentId,
    new Set(state.sessions.filter((session) => deviceFor(session) !== undefined).map(sessionKey)),
  );

  const miniPlayer = usePreviewMiniPlayerStore.getState();
  for (const [threadKey, entry] of Object.entries(miniPlayer.byThreadKey)) {
    if (entry.source.kind !== "device") continue;
    const ref = parseScopedThreadKey(threadKey);
    if (ref?.environmentId === environmentId && !hasLiveSession(state, ref.threadId, entry.source))
      miniPlayer.close(ref);
  }

  if (!previous || options.sheetLayout) return;
  for (const session of state.sessions) {
    if (previous.has(sessionKey(session))) continue;
    const device = deviceFor(session);
    if (!device) continue;
    // A booted AVD or Expo simulator gets a new id; `openedAs` keeps the one the picker asked for.
    const requested = { hostId: session.hostId, deviceId: session.openedAs ?? session.deviceId };
    if (userDeviceOpens.has(userDeviceOpenKey(environmentId, session.threadId, requested)))
      continue;
    const threadRef = scopeThreadRef(environmentId, session.threadId);
    const target = {
      hostId: session.hostId,
      deviceId: session.deviceId,
      platform: device.platform,
      name: device.name,
    };
    if (options.autoShowFloatingPreview) {
      usePreviewMiniPlayerStore.getState().open(threadRef, { kind: "device", ...target });
      continue;
    }
    const existing = useRightPanelStore
      .getState()
      .byThreadKey[scopedThreadKey(threadRef)]?.surfaces.some(
        (surface) =>
          surface.kind === "device" &&
          surface.target?.hostId === session.hostId &&
          surface.target.deviceId === session.deviceId,
      );
    if (existing) continue;
    useRightPanelStore.getState().openDevice(threadRef, target, true);
  }
}

/**
 * Floats a device panel tab over chat. A tab whose device session already
 * ended has nothing to stream, so it only closes the panel. Before the first
 * device snapshot the tab floats, and that snapshot closes it if needed.
 */
function floatDeviceSurface(
  threadRef: ScopedThreadRef,
  source: Extract<PreviewMiniPlayerSource, { kind: "device" }>,
  state: DeviceServiceState | null,
): void {
  if (state !== null && !hasLiveSession(state, threadRef.threadId, source)) return;
  usePreviewMiniPlayerStore.getState().open(threadRef, source);
}

/** Floats a browser panel tab over chat, unless it never navigated. */
function floatBrowserSurface(
  threadRef: ScopedThreadRef,
  tabId: string,
  state: ThreadPreviewState,
): void {
  const snapshot = state.sessions[tabId] ?? null;
  if (previewNavStatus(snapshot, state.desktopByTabId[tabId] ?? null)._tag === "Idle") return;
  usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(tabId));
}

/** The floating source a panel tab would become: its browser or device, if it has one. */
export function panelSurfaceMiniPlayerSource(
  surface: RightPanelSurface | null,
): PreviewMiniPlayerSource | null {
  if (surface?.kind === "preview" && surface.resourceId) {
    return browserMiniPlayerSource(surface.resourceId);
  }
  if (surface?.kind === "device" && surface.target) return { kind: "device", ...surface.target };
  return null;
}

/** Ends the float of a browser or device once the open panel shows it again. */
export function dockFloatingPreviewInPanel(threadRef: ScopedThreadRef): void {
  const miniPlayer = usePreviewMiniPlayerStore.getState();
  const floating = miniPlayer.byThreadKey[scopedThreadKey(threadRef)]?.source;
  if (!floating) return;
  const docked = panelSurfaceMiniPlayerSource(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
  );
  if (docked && previewMiniPlayerSourceKey(docked) === previewMiniPlayerSourceKey(floating)) {
    miniPlayer.close(threadRef);
  }
}

/** Floats a panel's browser or device as the panel closes, when Auto-show floating preview is on. */
export function floatPanelSurfaceOnClose(
  threadRef: ScopedThreadRef,
  source: PreviewMiniPlayerSource,
  options: {
    readonly autoShowFloatingPreview: boolean;
    readonly previewState: ThreadPreviewState;
    readonly deviceState: DeviceServiceState | null;
  },
): void {
  if (!options.autoShowFloatingPreview) return;
  if (source.kind === "browser") {
    floatBrowserSurface(threadRef, source.tabId, options.previewState);
  } else {
    floatDeviceSurface(threadRef, source, options.deviceState);
  }
}

export function resetDeviceSessionBaselinesForTests(): void {
  deviceSessionBaselines.clear();
  userDeviceOpens.clear();
}

export function shouldWatchEnvironmentDevices(
  config: ServerConfig | undefined,
  hasFloatingDevice: boolean,
): boolean {
  return (
    hasFloatingDevice ||
    (config?.settings.enableDeviceSupport === true &&
      config.settings.enableAgentDeviceAccess === true)
  );
}

function watchEnvironmentDevices(environmentId: EnvironmentId): () => void {
  return appAtomRegistry.subscribe(
    deviceEnvironment.state({ environmentId, input: {} }),
    (result) => {
      const state = AsyncResult.getOrElse(result, () => null);
      if (state === null) return;
      applyDeviceSnapshot(environmentId, state, {
        sheetLayout: window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches,
        autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      });
    },
    { immediate: true },
  );
}

export function startEnvironmentDeviceWatches(deps: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
  readonly watchEnvironment: (environmentId: EnvironmentId) => () => void;
}): () => void {
  const watchedEnvironments = new Map<EnvironmentId, () => void>();
  let syncing = false;
  let needsResync = false;
  let disposed = false;

  const syncWatchedEnvironments = () => {
    if (disposed) return;
    if (syncing) {
      needsResync = true;
      return;
    }
    syncing = true;
    try {
      do {
        if (disposed) return;
        needsResync = false;
        const connectedIds = deps.registry.get(deps.connectedEnvironmentIdsAtom);
        const serverConfigs = deps.registry.get(deps.serverConfigsAtom);
        const floatingEnvironments = new Set<EnvironmentId>();
        for (const [threadKey, entry] of Object.entries(
          usePreviewMiniPlayerStore.getState().byThreadKey,
        )) {
          if (entry.source.kind !== "device") continue;
          const ref = parseScopedThreadKey(threadKey);
          if (ref !== null) floatingEnvironments.add(ref.environmentId);
        }
        const desired = new Set<EnvironmentId>();
        for (const environmentId of connectedIds) {
          if (
            shouldWatchEnvironmentDevices(
              serverConfigs.get(environmentId),
              floatingEnvironments.has(environmentId),
            )
          ) {
            desired.add(environmentId);
          }
        }
        for (const [environmentId, stop] of watchedEnvironments) {
          if (desired.has(environmentId)) continue;
          watchedEnvironments.delete(environmentId);
          stop();
          if (disposed) return;
          if (needsResync) break;
        }
        if (needsResync) continue;
        // Keep baselines across transient disconnects while watching stays demanded,
        // but clear them whenever demand ends so a later restart does not diff stale sessions.
        for (const environmentId of deviceSessionBaselines.keys()) {
          if (
            !shouldWatchEnvironmentDevices(
              serverConfigs.get(environmentId),
              floatingEnvironments.has(environmentId),
            )
          ) {
            deviceSessionBaselines.delete(environmentId);
          }
        }
        for (const environmentId of desired) {
          if (watchedEnvironments.has(environmentId)) continue;
          const stop = deps.watchEnvironment(environmentId);
          if (disposed) {
            stop();
            return;
          }
          watchedEnvironments.set(environmentId, stop);
          if (needsResync) break;
        }
      } while (needsResync);
    } finally {
      syncing = false;
      needsResync = false;
    }
  };
  const stopEnvironments = deps.registry.subscribe(
    deps.connectedEnvironmentIdsAtom,
    syncWatchedEnvironments,
  );
  const stopConfigs = deps.registry.subscribe(deps.serverConfigsAtom, syncWatchedEnvironments);
  const stopMiniPlayers = usePreviewMiniPlayerStore.subscribe(syncWatchedEnvironments);
  syncWatchedEnvironments();
  return () => {
    disposed = true;
    stopEnvironments();
    stopConfigs();
    stopMiniPlayers();
    for (const stop of watchedEnvironments.values()) stop();
    watchedEnvironments.clear();
  };
}

/**
 * Follows every thread's browser previews and connected environments whose
 * agent device access is enabled (or that currently float a device): an agent
 * in a background thread can open either.
 */
export function startAgentOpenedPreviews(): () => void {
  const followed = new Map<string, () => void>();
  const followNewThreads = (refs: ReadonlyMap<string, ScopedThreadRef>) => {
    for (const [threadKey, threadRef] of refs) {
      if (!followed.has(threadKey)) followed.set(threadKey, followThread(threadKey, threadRef));
    }
  };
  const stopIndex = appAtomRegistry.subscribe(previewThreadRefsAtom, followNewThreads, {
    immediate: true,
  });
  const stopDeviceWatches = startEnvironmentDeviceWatches({
    registry: appAtomRegistry,
    connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    watchEnvironment: watchEnvironmentDevices,
  });
  return () => {
    stopIndex();
    stopDeviceWatches();
    for (const stop of followed.values()) stop();
  };
}

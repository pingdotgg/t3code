import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { studioApp, type StudioAppId } from "@t3tools/contracts/studio";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { getMessages, msg } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";
import {
  isStudioSurfaceId,
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
  type StudioSurface,
} from "~/rightPanelStore";

import { studioConnection } from "./studioConnections";
import {
  studioSession,
  studioTabScopeForKey,
  useStudioStore,
  type StudioDocument,
} from "./studioStore";

const lastUsedByScope = new Map<string, number>();
let usageClock = 0;

/** Records that a Studio tab was shown, for picking the most recently used one. */
export function markStudioTabUsed(scope: string): void {
  lastUsedByScope.set(scope, ++usageClock);
}

/** The scope of a Studio tab `panel`'s thread shows: the owner's, for a copy shared with it. */
export const studioSurfaceScope = (panel: ScopedThreadRef, surface: StudioSurface): string =>
  studioTabScopeForKey(surface.owner ?? scopedThreadKey(panel), surface.id);

const panelStudioSurfaces = (panel: ScopedThreadRef) => {
  const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panel);
  return {
    activeSurfaceId: state.activeSurfaceId,
    tabs: state.surfaces.filter(
      (surface): surface is StudioSurface =>
        surface.kind === "studio" && isStudioSurfaceId(surface.id),
    ),
  };
};

/**
 * The Studio tab an open request reuses: the thread's selected Studio tab, else the most recently
 * used one showing `appId`, else the most recently used. Null when the thread has none. Tabs
 * shared with the thread count unless `owned`.
 */
export function chooseStudioTab(
  threadRef: ScopedThreadRef,
  appId?: StudioAppId,
  owned = false,
): StudioSurface | null {
  return chooseStudioTabIn(rightPanelHostRef(threadRef), appId, owned);
}

/** `chooseStudioTab` in `host`'s own panel, for an agent whose thread may show as a side chat. */
export function chooseStudioTabIn(
  host: ScopedThreadRef,
  appId?: StudioAppId,
  owned = false,
): StudioSurface | null {
  const panel = panelStudioSurfaces(host);
  const tabs = owned ? panel.tabs.filter((surface) => !surface.owner) : panel.tabs;
  if (tabs.length === 0) return null;
  const selected = tabs.find((surface) => surface.id === panel.activeSurfaceId);
  if (selected) return selected;
  // Never-shown tabs rank by tab order, after every shown one.
  const recency = (surface: StudioSurface, index: number) =>
    (lastUsedByScope.get(studioSurfaceScope(host, surface)) ?? 0) * tabs.length + index;
  const byRecency = tabs
    .map((surface, index) => ({ surface, rank: recency(surface, index) }))
    .toSorted((left, right) => right.rank - left.rank)
    .map(({ surface }) => surface);
  const { sessions } = useStudioStore.getState();
  const showingApp =
    appId === undefined
      ? undefined
      : byRecency.find(
          (surface) => studioSession(sessions, studioSurfaceScope(host, surface)).appId === appId,
        );
  return showingApp ?? byRecency[0] ?? null;
}

export interface StudioTabRequest {
  readonly appId?: StudioAppId;
  readonly document?: StudioDocument;
}

function applyStudioTab(
  host: ScopedThreadRef,
  surface: StudioSurface | null,
  request: StudioTabRequest,
): string {
  const id = useRightPanelStore.getState().openStudio(host, surface?.id);
  const scope = surface
    ? studioSurfaceScope(host, surface)
    : studioTabScopeForKey(scopedThreadKey(host), id);
  const studio = useStudioStore.getState();
  if (request.document !== undefined) {
    studio.openDocument(
      scope,
      request.appId ?? studioSession(studio.sessions, scope).appId,
      request.document,
    );
  } else if (request.appId !== undefined) {
    studio.selectApp(scope, request.appId);
  }
  markStudioTabUsed(scope);
  return scope;
}

/**
 * The tab a request should change: `chooseStudioTab`'s, unless that is a copy shared from another
 * thread and the request would replace its document or app; then one the thread owns.
 */
function targetStudioTab(host: ScopedThreadRef, request: StudioTabRequest): StudioSurface | null {
  const chosen = chooseStudioTab(host, request.appId);
  if (chosen === null || !chosen.owner) return chosen;
  const replaces =
    request.document !== undefined ||
    (request.appId !== undefined &&
      studioSession(useStudioStore.getState().sessions, studioSurfaceScope(host, chosen)).appId !==
        request.appId);
  return replaces ? chooseStudioTab(host, request.appId, true) : chosen;
}

/**
 * Shows the Studio tab `targetStudioTab` picks, switched to the request's app and document, adding
 * one only when the thread has none. Asks first when that would discard unsaved work; false if
 * the person declined. Agent requests never ask; their dispatch checks `studioScopeIsDirty`.
 */
export async function openStudioTab(
  threadRef: ScopedThreadRef,
  request: StudioTabRequest = {},
): Promise<boolean> {
  const host = rightPanelHostRef(threadRef);
  const surface = targetStudioTab(host, request);
  if (surface !== null) {
    const scope = studioSurfaceScope(host, surface);
    const replaces =
      request.document !== undefined ||
      (request.appId !== undefined &&
        studioSession(useStudioStore.getState().sessions, scope).appId !== request.appId);
    if (replaces && !(await confirmDiscardStudioChanges(scope))) return false;
  }
  // The confirmed tab may have closed while the dialog was up.
  const stillOpen = panelStudioSurfaces(host).tabs.some((tab) => tab.id === surface?.id);
  applyStudioTab(host, stillOpen ? surface : targetStudioTab(host, request), request);
  return true;
}

/** The mounted app in `scope` has changes it has not saved. */
export const studioScopeIsDirty = (scope: string): boolean =>
  studioConnection(scope)?.status.dirty === true;

/** True when none of `scopes` has unsaved changes, or the person agrees to discard them. */
export async function confirmDiscardStudioChanges(
  scopes: string | readonly string[],
  view?: Window,
): Promise<boolean> {
  const dirty = (typeof scopes === "string" ? [scopes] : scopes).filter(studioScopeIsDirty);
  const [first] = dirty;
  if (first === undefined) return true;
  const m = await getMessages();
  const message =
    dirty.length === 1
      ? m(
          msg`${{ app: studioApp(studioSession(useStudioStore.getState().sessions, first).appId).name }} has unsaved changes. Discard them?`,
        )
      : m(msg`${{ count: dirty.length }} Studio tabs have unsaved changes. Discard them?`);
  const owner = view ?? globalThis.window;
  return (
    (await requestConfirmDialog(message, { variant: "destructive" }, view)) ??
    owner.confirm(message)
  );
}

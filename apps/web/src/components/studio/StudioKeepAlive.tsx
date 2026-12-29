import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import { Suspense, useSyncExternalStore } from "react";

import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProject, useThreadWorkspace } from "~/state/entities";
import { useReturnToMainWindow } from "~/threadPopoutActions";
import { StudioPanel } from "../chat/rightPanelSurfacePreload";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../ui/empty";
import {
  activeStudioSlot,
  claimStudioSlot,
  registerStudioKeepAliveFrame,
  startStudioTab,
  studioKeepAliveElementId,
  studioKeepAliveFrame,
  subscribeStudioSlot,
  useStudioKeepAliveStore,
} from "./studioKeepAliveState";
import { studioTabOwnerKey, studioTabScopeForKey } from "./studioStore";

/** Above in-flow panels, under sheets (46), dialogs (50) and menus, like hosted browser pages. */
const FRAME_Z_INDEX = 30;
/** A tab started before any panel showed it still needs a box to lay out in. */
const UNSHOWN_SIZE = { width: 1280, height: 800 };

const VISIBLE = { visibility: "visible" } as const;
const HIDDEN = { visibility: "hidden" } as const;
/**
 * Unseen but still drawing, for an agent call to a tab no panel shows. Chromium stops a frame's
 * `requestAnimationFrame` under `visibility: hidden`, outside the viewport or clipped away, and
 * throttles it under `opacity: 0`; 0.001 changes no 8-bit pixel and keeps full speed.
 */
const DRAWN_UNSEEN = { visibility: "visible", opacity: 0.001, pointerEvents: "none" } as const;

/** Every tab a thread owns, as scopes joined into one string so the selector stays stable. */
const ownedStudioScopes = (state: ReturnType<typeof useRightPanelStore.getState>): string =>
  Object.entries(state.byThreadKey)
    .flatMap(([threadKey, panel]) =>
      panel.surfaces.flatMap((surface) =>
        surface.kind === "studio" && !surface.owner
          ? [studioTabScopeForKey(threadKey, surface.id)]
          : [],
      ),
    )
    .toSorted()
    .join("\n");

/**
 * The window's Studio apps: one per started tab that its owner still holds, mounted for the
 * window's life and laid over the panel that shows it. Sorted by scope, so adding or closing a
 * tab never moves another tab's frame.
 */
export function StudioKeepAliveLayer() {
  const owned = useRightPanelStore(ownedStudioScopes);
  const started = useStudioKeepAliveStore((state) => state.started);
  const scopes = owned === "" ? [] : owned.split("\n").filter((scope) => started[scope]);
  return (
    <div className="contents" data-studio-keep-alive-layer>
      {scopes.map((scope) => {
        const owner = parseScopedThreadKey(studioTabOwnerKey(scope) ?? "");
        return owner ? <StudioKeepAliveTab key={scope} scope={scope} owner={owner} /> : null;
      })}
    </div>
  );
}

const useActiveSlot = (scope: string) =>
  useSyncExternalStore(
    (listener) => subscribeStudioSlot(scope, listener),
    () => activeStudioSlot(scope),
  );

function StudioKeepAliveTab(props: { readonly scope: string; readonly owner: ScopedThreadRef }) {
  const { scope, owner } = props;
  const slot = useActiveSlot(scope);
  const workspace = useThreadWorkspace(owner);
  const project = useProject(
    workspace?.projectId ? scopeProjectRef(owner.environmentId, workspace.projectId) : null,
  );
  const workspaceRoot = workspace?.worktreePath ?? project?.workspaceRoot ?? null;
  const attach = (element: HTMLDivElement) => {
    element.style.width = `${UNSHOWN_SIZE.width}px`;
    element.style.height = `${UNSHOWN_SIZE.height}px`;
    element.style.zIndex = String(FRAME_Z_INDEX);
    return registerStudioKeepAliveFrame(scope, element);
  };
  const working = useStudioKeepAliveStore((state) => (state.working[scope] ?? 0) > 0);
  const shown = slot !== null;
  return (
    <div
      ref={attach}
      id={studioKeepAliveElementId(scope)}
      data-studio-keep-alive={scope}
      inert={!shown}
      className="fixed top-0 left-0 flex flex-col overflow-hidden bg-background"
      style={shown ? VISIBLE : working ? DRAWN_UNSEEN : HIDDEN}
    >
      {/* The layer sits outside the router, so a failing app must not take the window down. */}
      <RenderErrorBoundary fallback={null} resetKeys={[scope]}>
        <Suspense fallback={null}>
          <StudioPanel
            environmentId={owner.environmentId}
            scope={scope}
            workspaceRoot={workspaceRoot}
            threadId={owner.threadId}
            shown={shown}
            viewer={slot?.viewer ?? null}
          />
        </Suspense>
      </RenderErrorBoundary>
    </div>
  );
}

/**
 * Where a thread's panel shows a Studio tab. The app itself stays in the window's keep-alive
 * layer and is laid over this box; showing the slot starts the app if it hasn't started. A thread
 * pop-out offers the way back to the main window instead, since the frame can't move there.
 */
export function StudioTabSlot(props: {
  readonly scope: string;
  readonly viewer: ScopedThreadRef;
  readonly className?: string;
}) {
  return useOwnerWindow() === window ? (
    <MainWindowStudioTabSlot {...props} />
  ) : (
    <StudioInMainWindow className={props.className} />
  );
}

function StudioInMainWindow({ className }: { readonly className?: string | undefined }) {
  const returnToMainWindow = useReturnToMainWindow();
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyTitle>
          <T>This Studio tab is in the main window</T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" variant="outline" onClick={() => returnToMainWindow?.()}>
          <T>Return to main window to view Studio</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function MainWindowStudioTabSlot(props: {
  readonly scope: string;
  readonly viewer: ScopedThreadRef;
  readonly className?: string | undefined;
}) {
  const { scope } = props;
  // A string, so the compiled ref callback keeps its identity while the same thread shows the tab.
  const viewerKey = scopedThreadKey(props.viewer);
  const claimed = useActiveSlot(scope);
  const attach = (element: HTMLDivElement) => {
    const viewer = parseScopedThreadKey(viewerKey);
    if (!viewer) return undefined;
    // A sheet is its own stacking context above the layer, so the frame is lifted over it.
    const sheet = element.closest('[data-slot="sheet-viewport"]');
    const sheetZIndex = sheet ? Number(getComputedStyle(sheet).zIndex) || 0 : 0;
    const update = () => {
      if (activeStudioSlot(scope)?.element !== element) return;
      const frame = studioKeepAliveFrame(scope);
      if (!frame) return;
      const rect = element.getBoundingClientRect();
      frame.style.transform = `translate(${Math.round(rect.x)}px, ${Math.round(rect.y)}px)`;
      frame.style.width = `${Math.max(1, Math.round(rect.width))}px`;
      frame.style.height = `${Math.max(1, Math.round(rect.height))}px`;
      frame.style.zIndex = String(Math.max(FRAME_Z_INDEX, sheetZIndex + 1));
    };
    startStudioTab(scope);
    const release = claimStudioSlot(scope, { element, viewer, update });
    const observed: Element[] = [element];
    // Sidebar width changes move the slot without changing its size.
    observed.push(...document.querySelectorAll('[data-slot="sidebar-gap"]'));
    const stopObserving = observeResize(observed, update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    // A sheet slides in with a transform, which moves the slot without resizing anything.
    sheet?.addEventListener("transitionend", update);
    return () => {
      stopObserving();
      sheet?.removeEventListener("transitionend", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      release();
    };
  };
  return (
    <div
      ref={attach}
      className={props.className}
      data-studio-tab-slot={scope}
      // A modal sheet aria-hides the layer, so the slot adopts the tab in the accessibility tree.
      aria-owns={claimed?.element ? studioKeepAliveElementId(scope) : undefined}
    >
      {/* Covered by the app while this slot shows it; seen when another pane shows the tab. */}
      <p className="m-auto text-muted-foreground text-xs">
        <T>This Studio tab is showing in another pane</T>
      </p>
    </div>
  );
}

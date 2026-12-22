import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { Columns2, GripHorizontal, LayoutGrid, Maximize2, Minimize2, Rows2, X } from "lucide-react";
import { type CSSProperties, memo, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  ComposerHandleContext,
  useComposerHandleContext,
  type ComposerHandleRef,
} from "../../composerHandleContext";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn, isMacPlatform } from "../../lib/utils";
import { shortcutLabelForCommand, threadJumpCommandForIndex } from "../../keybindings";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { primaryServerKeybindingsAtom } from "../../state/server";
import {
  applySplitTree,
  closeSplitPane,
  findSplitPane,
  layoutSplitTree,
  MAX_SPLIT_PANES,
  moveSplitPane,
  navigateSplitLayout,
  openSplitPane,
  promoteSplitPane,
  readSplitDraftDrag,
  readSplitLayout,
  readSplitNewThreadPlacement,
  rememberSplitNewThreadPlacement,
  useSplitWorkspaceInactiveDim,
  saveSplitLayout,
  SPLIT_DROP_ATTRIBUTE,
  SPLIT_DROP_EVENT,
  SPLIT_JUMP_EVENT,
  SPLIT_NEW_THREAD_EVENT,
  SPLIT_OPEN_EVENT,
  SPLIT_PREVIEW_EVENT,
  SPLIT_WORKSPACE_QUERY,
  splitTargetKey,
  type SplitThreadDrop,
  type SplitNewThreadRequest,
  type SplitLayout,
  type SplitPane,
} from "../../splitWorkspace";
import {
  fullSplitBounds,
  neighborSplitPane,
  placeSplitTreePane,
  presetSplitTree,
  resizeSplitTree,
  splitGeometry,
  splitPlacement,
  type SplitBounds,
  type SplitDirection,
  type SplitEdge,
  type SplitPlacement,
  type SplitPreset,
} from "../../splitWorkspaceGeometry";
import { buildThreadRouteParams, type ThreadRouteTarget } from "../../threadRoutes";
import { ThreadRouteView } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { useThreadJumpHintsVisible } from "../Sidebar.logic";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { SplitWorkspaceDivider } from "./SplitWorkspaceDivider";
import { createSplitFindStore } from "./threadFindStore";
import { SplitPaneContext } from "./splitPaneContext";

const SPLIT_FOCUS_KEYS: Partial<Record<string, SplitDirection>> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

function focusSplitPane(grid: HTMLElement | null, id: string) {
  const pane = grid?.querySelector<HTMLElement>(`[data-split-pane="${CSS.escape(id)}"]`);
  const editor = pane?.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  (editor ?? pane)?.focus({ preventScroll: true });
}

function resolveTarget(target: ThreadRouteTarget): ThreadRouteTarget {
  if (target.kind === "server") return target;
  const ref = useComposerDraftStore.getState().getPromotedDraftRedirect(target.draftId);
  return ref ? { kind: "server", threadRef: ref } : target;
}

function boundsStyle(bounds: SplitBounds): CSSProperties {
  return {
    left: `${bounds.x * 100}%`,
    top: `${bounds.y * 100}%`,
    width: `${bounds.width * 100}%`,
    height: `${bounds.height * 100}%`,
  };
}

interface DockPreview {
  readonly destination: string;
  readonly source: string | null;
  readonly placement: SplitPlacement;
}

function dockPlacement(element: HTMLElement, point: SplitThreadDrop["point"]) {
  const bounds = element.getBoundingClientRect();
  return splitPlacement(
    (point.x - bounds.left) / bounds.width,
    (point.y - bounds.top) / bounds.height,
  );
}

export const SplitWorkspace = memo(function SplitWorkspace({
  target,
  background,
}: {
  target: ThreadRouteTarget;
  background: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const globalComposerRef = useComposerHandleContext();
  const wide = useMediaQuery(SPLIT_WORKSPACE_QUERY);
  const [layout, setLayout] = useState(() =>
    navigateSplitLayout(readSplitLayout(), target, resolveTarget),
  );
  const routeKey = splitTargetKey(target);
  const [lastRouteKey, setLastRouteKey] = useState(routeKey);
  // Browser navigation reuses the active slot, or selects the existing slot for that URL.
  if (lastRouteKey !== routeKey) {
    setLastRouteKey(routeKey);
    setLayout(navigateSplitLayout(layout, target, resolveTarget));
  }
  const latest = useRef(layout);
  const grid = useRef<HTMLDivElement>(null);
  const requestedFocus = useRef<string | null>(null);
  const [maximized, setMaximized] = useState<string | null>(null);
  const shownMaximized = wide && maximized === layout.active ? maximized : null;
  const isolated = shownMaximized ?? (wide ? null : layout.active);
  const count = layout.panes.length;
  const [inactiveDim] = useSplitWorkspaceInactiveDim();
  const pendingSource = useRef<string | null>(null);
  const recentPanes = useRef<string[]>([]);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const showJumpHints = useThreadJumpHintsVisible(keybindings, null);
  const pendingNewThread = useRef<(SplitNewThreadRequest & { routeKey: string }) | null>(null);
  const [choosingNewThread, setChoosingNewThread] = useState(false);
  const [dockPreview, setDockPreview] = useState<DockPreview | null>(null);
  const [resizePreview, setResizePreview] = useState<{ path: string; ratio: number } | null>(null);
  const tree = layoutSplitTree(layout);
  const geometry = splitGeometry(
    tree && resizePreview ? resizeSplitTree(tree, resizePreview.path, resizePreview.ratio) : tree,
  );
  const previewSource = dockPreview?.source ?? "";
  const previewBounds =
    dockPreview?.placement === "center" && dockPreview.source === null
      ? isolated
        ? fullSplitBounds
        : geometry.panes.get(dockPreview.destination)
      : dockPreview && tree
        ? splitGeometry(
            placeSplitTreePane(
              tree,
              previewSource,
              dockPreview.destination,
              dockPreview.placement,
              dockPreview.source !== null,
            ),
          ).panes.get(previewSource)
        : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed route/layout to event handlers and device storage
  useLayoutEffect(() => {
    latest.current = layout;
    saveSplitLayout(layout);
    const focusId = requestedFocus.current;
    if (focusId !== null) {
      requestedFocus.current = null;
      focusSplitPane(grid.current, focusId);
    }
    const { active, panes } = layout;
    if (active) {
      recentPanes.current = [
        active,
        ...recentPanes.current.filter(
          (id) => id !== active && panes.some((pane) => pane.id === id),
        ),
      ];
    } else {
      recentPanes.current = [];
    }
  }, [layout]);

  const navigateToTarget = (next: ThreadRouteTarget) => {
    if (splitTargetKey(next) === routeKey) return;
    if (next.kind === "draft") {
      void navigate({ to: "/draft/$draftId", params: { draftId: next.draftId }, replace: true });
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(next.threadRef),
        replace: true,
      });
    }
  };
  const updateLayout = (next: SplitLayout) => {
    latest.current = next;
    setLayout(next);
  };
  const activate = useStableCallback((id: string, focus?: boolean) => {
    const current = latest.current;
    const pane = current.panes.find((candidate) => candidate.id === id);
    if (!pane || current.active === id || background) return;
    if (focus) requestedFocus.current = id;
    setMaximized(null);
    updateLayout({ ...current, active: id });
    navigateToTarget(resolveTarget(pane.target));
  });
  const focusNeighbor = useStableCallback((event: KeyboardEvent) => {
    const direction = SPLIT_FOCUS_KEYS[event.key];
    const mac = isMacPlatform(navigator.platform);
    const modified =
      event.altKey && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
    if (!direction || !modified || event.shiftKey || event.defaultPrevented || event.isComposing)
      return;
    const { active, panes } = latest.current;
    const { target } = event;
    // Dialogs and menus render outside the grid.
    const inWorkspace =
      target === document.body || (target instanceof Node && grid.current?.contains(target));
    if (!inWorkspace || !active || background || !wide || isolated || isTerminalFocused()) return;
    const next = neighborSplitPane(
      splitGeometry(layoutSplitTree(latest.current)).panes,
      active,
      direction,
      recentPanes.current,
    );
    if (!next || !panes.some((pane) => pane.id === next)) return;
    event.preventDefault();
    event.stopPropagation();
    activate(next, true);
  });
  const jump = useStableCallback((event: Event) => {
    const { active, panes } = latest.current;
    const pane = panes[(event as CustomEvent<number>).detail];
    if (background || !wide || panes.length < 2 || !pane) return;
    event.preventDefault();
    if (pane.id === active) focusSplitPane(grid.current, pane.id);
    else activate(pane.id, true);
  });
  const add = useStableCallback(
    (incoming: ThreadRouteTarget, placement?: { paneId: string; edge: SplitEdge }) => {
      if (!wide || background) return false;
      const current = latest.current;
      const next = openSplitPane(current, incoming, resolveTarget, placement);
      if (next === current) {
        toastManager.add({ type: "info", title: gt`All workspace panels are in use` });
        return false;
      }
      setMaximized(null);
      requestedFocus.current = next.active;
      updateLayout(next);
      navigateToTarget(resolveTarget(incoming));
      return true;
    },
  );
  const openDraft = useStableCallback((draftId: DraftId) => add({ kind: "draft", draftId }));
  const finishNewThread = useStableCallback(
    (destination: "new-panel" | "active-panel" | "cancel") => {
      const request = pendingNewThread.current;
      pendingNewThread.current = null;
      setChoosingNewThread(false);
      request?.resolve(destination === "new-panel" ? openDraft : destination);
    },
  );
  const requestNewThread = useStableCallback((event: Event) => {
    if (!wide || background) return;
    const request = (event as CustomEvent<SplitNewThreadRequest>).detail;
    event.preventDefault();
    if (pendingNewThread.current) {
      request.resolve("cancel");
      return;
    }
    const preference = readSplitNewThreadPlacement();
    if (preference === "active-panel") {
      request.resolve("active-panel");
    } else if (preference === "new-panel" && latest.current.panes.length < MAX_SPLIT_PANES) {
      request.resolve(openDraft);
    } else {
      pendingNewThread.current = { ...request, routeKey };
      setChoosingNewThread(true);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses a pending choice when the router or viewport leaves its workspace
  useEffect(() => {
    const pending = pendingNewThread.current;
    if (pending && (pending.routeKey !== routeKey || background || !wide)) {
      finishNewThread("cancel");
    }
  }, [background, finishNewThread, routeKey, wide]);
  const close = useStableCallback((id: string, reason?: "unavailable" | "shortcut") => {
    const current = latest.current;
    const next = closeSplitPane(current, id);
    if (current === next) return;
    updateLayout(next);
    if (current.active !== id) return;
    setMaximized(null);
    const nextPane = next.panes.find((pane) => pane.id === next.active);
    if (nextPane && !background) {
      requestedFocus.current = nextPane.id;
      navigateToTarget(resolveTarget(nextPane.target));
    } else if (!nextPane && !background) {
      saveSplitLayout(next);
      void navigate({
        to: "/",
        search: reason === "shortcut" ? { closedThread: true } : {},
        replace: reason === "unavailable",
      });
    }
  });
  const promote = useStableCallback((id: string, ref: ScopedThreadRef) => {
    const current = latest.current;
    const pane = current.panes.find((candidate) => candidate.id === id);
    if (pane?.target.kind !== "draft") return;
    const next = promoteSplitPane(current, id, ref);
    updateLayout(next);
    if (next.active === id && !background) navigateToTarget({ kind: "server", threadRef: ref });
  });
  const maximize = useStableCallback((id: string) => {
    activate(id);
    setMaximized((current) => (current === id ? null : id));
  });
  const move = useStableCallback(
    (source: string, destination: string, placement?: SplitPlacement) => {
      const current = latest.current;
      const next = moveSplitPane(current, source, destination, placement);
      if (next !== current) updateLayout(next);
    },
  );
  const moveBy = useStableCallback((id: string, offset: number) => {
    const panes = latest.current.panes;
    const targetPane = panes[panes.findIndex((pane) => pane.id === id) + offset];
    if (targetPane) move(id, targetPane.id);
  });
  const resize = useStableCallback((path: string, ratio: number) => {
    const current = latest.current;
    const root = layoutSplitTree(current);
    if (root) updateLayout(applySplitTree(current, resizeSplitTree(root, path, ratio)));
  });
  const previewResize = useStableCallback((path: string, ratio: number | null) => {
    setResizePreview(ratio === null ? null : { path, ratio });
  });
  const choosePreset = useStableCallback((preset: SplitPreset) => {
    const current = latest.current;
    const root = presetSplitTree(
      current.panes.map((pane) => pane.id),
      preset,
    );
    if (!root) return;
    const orientation = preset === "rows" || preset === "above" ? "rows" : "columns";
    setMaximized(null);
    updateLayout(applySplitTree({ ...current, orientation }, root));
  });
  const changeOrientation = useStableCallback(() => {
    const root = layoutSplitTree(latest.current);
    choosePreset(root && "axis" in root && root.axis === "rows" ? "columns" : "rows");
  });

  const showDock = (
    source: string | null,
    element: HTMLElement,
    point: SplitThreadDrop["point"],
  ) => {
    const destination = element.dataset.splitPane;
    if (!destination || destination === source || background || !wide) {
      setDockPreview(null);
      return;
    }
    const placement = dockPlacement(element, point);
    if (
      source === null &&
      placement !== "center" &&
      latest.current.panes.length >= MAX_SPLIT_PANES
    ) {
      setDockPreview(null);
      return;
    }
    setDockPreview((previous) =>
      previous?.destination === destination &&
      previous.source === source &&
      previous.placement === placement
        ? previous
        : { destination, source, placement },
    );
  };
  const sidebarPoint = useStableCallback((event: Event) => {
    const detail = (event as CustomEvent<SplitThreadDrop | null>).detail;
    const element = event.target;
    if (!detail || !(element instanceof HTMLElement)) {
      setDockPreview(null);
      return;
    }
    const current = latest.current;
    const existing = findSplitPane(current, detail.target, resolveTarget);
    showDock(existing?.id ?? null, element, detail.point);
  });
  const externalDrop = useStableCallback((event: Event) => {
    setDockPreview(null);
    const element = event.target;
    if (!wide || background || !(element instanceof HTMLElement) || !element.dataset.splitPane)
      return;
    const { target: incoming, point } = (event as CustomEvent<SplitThreadDrop>).detail;
    const current = latest.current;
    const id = element.dataset.splitPane;
    const existing = findSplitPane(current, incoming, resolveTarget);
    const placement = dockPlacement(element, point);
    if (existing) {
      move(existing.id, id, placement);
      activate(existing.id);
      event.preventDefault();
    } else if (placement === "center" && current.panes.some((pane) => pane.id === id)) {
      const next = navigateSplitLayout({ ...current, active: id }, incoming, resolveTarget);
      requestedFocus.current = id;
      updateLayout(next);
      navigateToTarget(resolveTarget(incoming));
      event.preventDefault();
    } else if (placement !== "center" && add(incoming, { paneId: id, edge: placement })) {
      event.preventDefault();
    }
  });
  const nativeStart = useStableCallback((id: string) => {
    pendingSource.current = id;
  });
  const nativePoint = useStableCallback((element: HTMLElement, point: SplitThreadDrop["point"]) => {
    if (pendingSource.current) showDock(pendingSource.current, element, point);
  });
  const nativeEnd = useStableCallback(() => {
    pendingSource.current = null;
    setDockPreview(null);
  });
  const nativeDrop = useStableCallback(
    (source: string, element: HTMLElement, point: SplitThreadDrop["point"]) => {
      const id = element.dataset.splitPane;
      if (id) move(source, id, dockPlacement(element, point));
      nativeEnd();
    },
  );
  const draftDropTarget = (target: EventTarget) =>
    wide &&
    !background &&
    latest.current.panes.length < MAX_SPLIT_PANES &&
    target instanceof Element
      ? target.closest<HTMLElement>(`[${SPLIT_DROP_ATTRIBUTE}]`)
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- receives sidebar menu, drag preview and drop events
  useEffect(() => {
    const element = grid.current;
    const open = (event: Event) => {
      add((event as CustomEvent<ThreadRouteTarget>).detail);
    };
    window.addEventListener(SPLIT_OPEN_EVENT, open);
    window.addEventListener(SPLIT_JUMP_EVENT, jump);
    window.addEventListener("keydown", focusNeighbor, true);
    window.addEventListener(SPLIT_NEW_THREAD_EVENT, requestNewThread);
    window.addEventListener("dragend", nativeEnd);
    element?.addEventListener(SPLIT_PREVIEW_EVENT, sidebarPoint);
    element?.addEventListener(SPLIT_DROP_EVENT, externalDrop);
    return () => {
      pendingNewThread.current?.resolve("cancel");
      pendingNewThread.current = null;
      window.removeEventListener(SPLIT_OPEN_EVENT, open);
      window.removeEventListener(SPLIT_JUMP_EVENT, jump);
      window.removeEventListener("keydown", focusNeighbor, true);
      window.removeEventListener(SPLIT_NEW_THREAD_EVENT, requestNewThread);
      window.removeEventListener("dragend", nativeEnd);
      element?.removeEventListener(SPLIT_PREVIEW_EVENT, sidebarPoint);
      element?.removeEventListener(SPLIT_DROP_EVENT, externalDrop);
    };
  }, [add, externalDrop, focusNeighbor, jump, nativeEnd, requestNewThread, sidebarPoint]);

  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden md:h-dvh" inert={background}>
      <div
        ref={grid}
        className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
        data-split-workspace=""
        onDragOver={(event) => {
          if (!readSplitDraftDrag(event.dataTransfer)) return;
          const pane = draftDropTarget(event.target);
          const point = { x: event.clientX, y: event.clientY };
          if (!pane || dockPlacement(pane, point) === "center") {
            setDockPreview(null);
            return;
          }
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          showDock(null, pane, point);
        }}
        onDrop={(event) => {
          const createDraft = readSplitDraftDrag(event.dataTransfer);
          if (!createDraft) return;
          const pane = draftDropTarget(event.target);
          const paneId = pane?.dataset.splitPane;
          setDockPreview(null);
          if (!pane || !paneId) return;
          const placement = dockPlacement(pane, { x: event.clientX, y: event.clientY });
          if (placement === "center") return;
          event.preventDefault();
          createDraft((draftId) => add({ kind: "draft", draftId }, { paneId, edge: placement }));
        }}
        onDragLeave={(event) => {
          if (!(
            event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
          )) {
            setDockPreview(null);
          }
        }}
      >
        {layout.panes.map((pane, index) => (
          <WorkspacePane
            key={pane.id}
            jumpLabel={
              showJumpHints
                ? shortcutLabelForCommand(keybindings, threadJumpCommandForIndex(index))
                : null
            }
            pane={pane}
            active={layout.active === pane.id}
            hidden={isolated !== null && isolated !== pane.id}
            background={background}
            wide={wide}
            count={count}
            inactiveDim={inactiveDim}
            bounds={isolated ? fullSplitBounds : (geometry.panes.get(pane.id) ?? fullSplitBounds)}
            rowsFirst={tree !== null && "axis" in tree && tree.axis === "rows"}
            maximized={shownMaximized === pane.id}
            canReorder={isolated === null && count > 1}
            globalComposerRef={globalComposerRef}
            onActivate={activate}
            onClose={close}
            onPromote={promote}
            onMaximize={maximize}
            onOrientation={changeOrientation}
            onPreset={choosePreset}
            onMoveBy={moveBy}
            onNativeStart={nativeStart}
            onNativePoint={nativePoint}
            onNativeDrop={nativeDrop}
            onNativeEnd={nativeEnd}
            onOpenDraft={openDraft}
          />
        ))}
        {wide && !isolated
          ? geometry.dividers.map((divider) => (
              <SplitWorkspaceDivider
                key={divider.path}
                {...divider}
                container={grid}
                onPreviewResize={previewResize}
                onResize={resize}
              />
            ))
          : null}
        {wide && !background && previewBounds ? (
          <div
            aria-hidden="true"
            data-split-drop-preview=""
            className="pointer-events-none absolute z-20 p-1.5"
            style={boundsStyle(previewBounds)}
          >
            <div className="grid size-full place-items-center rounded-lg border-2 border-primary/60 bg-primary/15">
              <span className="rounded-md border border-primary/30 bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-sm">
                {dockPreview?.placement === "center"
                  ? dockPreview.source === null
                    ? gt`Replace thread`
                    : gt`Swap panels`
                  : gt`Split here`}
              </span>
            </div>
          </div>
        ) : null}
      </div>
      {choosingNewThread && !background && wide ? (
        <SplitNewThreadDialog canAddPanel={count < MAX_SPLIT_PANES} onChoose={finishNewThread} />
      ) : null}
    </SidebarInset>
  );
});

function SplitNewThreadDialog(props: {
  canAddPanel: boolean;
  onChoose: (destination: "new-panel" | "active-panel" | "cancel") => void;
}) {
  const gt = useGT();
  const [remember, setRemember] = useState(false);
  const [open, setOpen] = useState(true);
  const destination = useRef<"new-panel" | "active-panel" | "cancel">("cancel");
  const choose = (choice: "new-panel" | "active-panel") => {
    destination.current = choice;
    if (remember) {
      rememberSplitNewThreadPlacement(choice);
    }
    setOpen(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) props.onChoose(destination.current);
      }}
    >
      <DialogPopup finalFocus={() => destination.current === "cancel"}>
        <DialogHeader>
          <DialogTitle>
            <T>Where should the new thread open?</T>
          </DialogTitle>
          <DialogDescription>
            {props.canAddPanel ? (
              <T>Open another panel to keep all current conversations visible.</T>
            ) : (
              gt`All workspace panels are in use`
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={remember}
              onCheckedChange={(checked) => setRemember(checked === true)}
            />
            {gt`Don't ask again`}
          </label>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button variant="outline" onClick={() => choose("active-panel")}>
            <T>Use active panel</T>
          </Button>
          <DialogAction disabled={!props.canAddPanel} onClick={() => choose("new-panel")}>
            <T>Open new panel</T>
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const PANE_DRAG_TYPE = "application/x-t3code-split-pane";

const WorkspacePane = memo(function WorkspacePane(props: {
  pane: SplitPane;
  active: boolean;
  hidden: boolean;
  background: boolean;
  wide: boolean;
  count: number;
  inactiveDim: number;
  jumpLabel: string | null;
  bounds: SplitBounds;
  rowsFirst: boolean;
  maximized: boolean;
  canReorder: boolean;
  globalComposerRef: ComposerHandleRef | null;
  onActivate: (id: string) => void;
  onClose: (id: string, reason?: "unavailable" | "shortcut") => void;
  onPromote: (id: string, ref: ScopedThreadRef) => void;
  onMaximize: (id: string) => void;
  onOrientation: () => void;
  onPreset: (preset: SplitPreset) => void;
  onMoveBy: (id: string, offset: number) => void;
  onNativeStart: (id: string) => void;
  onNativePoint: (element: HTMLElement, point: SplitThreadDrop["point"]) => void;
  onNativeDrop: (id: string, element: HTMLElement, point: SplitThreadDrop["point"]) => void;
  onNativeEnd: () => void;
  onOpenDraft: (draftId: DraftId) => void;
}) {
  const { active, background, pane, hidden, wide, onActivate, onClose, onPromote } = props;
  const gt = useGT();
  const composerRef = useRef<ComposerHandleRef["current"]>(null);
  const [findStore] = useState(createSplitFindStore);
  const eligibleDropTarget = wide && !background && !hidden;
  const unavailable = useStableCallback(() => onClose(pane.id, "unavailable"));
  const promoted = useStableCallback((ref: ScopedThreadRef) => onPromote(pane.id, ref));

  return (
    <section
      aria-label={gt`Thread panel`}
      tabIndex={-1}
      data-split-pane={pane.id}
      data-split-active={active ? "" : undefined}
      {...(eligibleDropTarget ? { [SPLIT_DROP_ATTRIBUTE]: "" } : {})}
      hidden={hidden}
      inert={background || hidden}
      style={boundsStyle(props.bounds)}
      className={cn("absolute min-h-0 min-w-0 overflow-hidden", !hidden && "flex flex-col")}
      onPointerDownCapture={(event) => {
        if (!(event.target instanceof Element && event.target.closest("[data-split-controls]")))
          onActivate(pane.id);
      }}
      onFocusCapture={(event) => {
        if (!(event.target instanceof Element && event.target.closest("[data-split-controls]")))
          onActivate(pane.id);
      }}
      onDragOver={(event) => {
        if (!props.canReorder || !event.dataTransfer.types.includes(PANE_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        props.onNativePoint(event.currentTarget, { x: event.clientX, y: event.clientY });
      }}
      onDrop={(event) => {
        const source = event.dataTransfer.getData(PANE_DRAG_TYPE);
        if (!source || !props.canReorder) return;
        event.preventDefault();
        event.stopPropagation();
        props.onNativeDrop(source, event.currentTarget, { x: event.clientX, y: event.clientY });
      }}
    >
      {!active && wide && props.count > 1 ? (
        // Washes out the other panels, painted above their opaque surfaces.
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-30 bg-background"
          style={{ opacity: props.inactiveDim / 100 }}
        />
      ) : null}
      {wide && props.count > 1 && props.jumpLabel ? (
        <div className="pointer-events-none absolute inset-0 z-40 grid place-items-center">
          <span
            aria-hidden="true"
            data-split-jump-hint=""
            className="rounded-xl border border-border bg-popover px-5 py-3 text-3xl font-semibold text-popover-foreground shadow-lg"
          >
            {props.jumpLabel}
          </span>
        </div>
      ) : null}
      {wide && props.count > 1 ? (
        <div
          data-split-controls=""
          className={cn(
            "relative z-10 flex h-7 shrink-0 items-center justify-end border-b px-1",
            "border-t-2 border-b-border",
            active ? "border-t-primary" : "border-t-transparent",
          )}
        >
          <div className="mr-auto flex items-center gap-1">
            {props.canReorder ? (
              <button
                type="button"
                className="grid size-6 cursor-grab place-items-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing"
                aria-label={gt`Move panel`}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData(PANE_DRAG_TYPE, pane.id);
                  event.dataTransfer.effectAllowed = "move";
                  props.onNativeStart(pane.id);
                }}
                onDragEnd={props.onNativeEnd}
                onKeyDown={(event) => {
                  const offset =
                    event.key === "ArrowLeft" || event.key === "ArrowUp"
                      ? -1
                      : event.key === "ArrowRight" || event.key === "ArrowDown"
                        ? 1
                        : 0;
                  if (offset === 0) return;
                  event.preventDefault();
                  event.stopPropagation();
                  props.onMoveBy(pane.id, offset);
                }}
              >
                <GripHorizontal className="size-4" />
              </button>
            ) : null}
          </div>
          {props.count === 2 ? (
            <Button
              size="icon-xs"
              variant="ghost"
              onClick={props.onOrientation}
              aria-label={
                props.rowsFirst ? gt`Arrange panels in columns` : gt`Arrange panels in rows`
              }
            >
              {props.rowsFirst ? <Columns2 /> : <Rows2 />}
            </Button>
          ) : (
            <WorkspaceLayoutMenu count={props.count} onChoose={props.onPreset} />
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={() => props.onMaximize(pane.id)}
            aria-label={props.maximized ? gt`Restore workspace` : gt`Maximize panel`}
          >
            {props.maximized ? <Minimize2 /> : <Maximize2 />}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={() => onClose(pane.id)}
            aria-label={gt`Close panel`}
          >
            <X />
          </Button>
        </div>
      ) : null}
      <ComposerHandleContext value={composerRef}>
        <SplitPaneContext
          value={{
            active: active && !background && !hidden,
            activate: () => onActivate(pane.id),
            findStore,
            canOpenPane: wide && props.count < MAX_SPLIT_PANES,
            globalComposerRef: props.globalComposerRef,
            closePane: () => onClose(pane.id, "shortcut"),
            openDraft: props.onOpenDraft,
          }}
        >
          <ThreadRouteView
            target={pane.target}
            background={background}
            pane={{ ownsRoute: active, hidden, onUnavailable: unavailable, onPromoted: promoted }}
          />
        </SplitPaneContext>
      </ComposerHandleContext>
    </section>
  );
});

function WorkspaceLayoutMenu({
  count,
  onChoose,
}: {
  count: number;
  onChoose: (preset: SplitPreset) => void;
}) {
  const gt = useGT();
  const options: { preset: SplitPreset; label: string }[] = [
    { preset: "columns", label: gt`Side by side` },
    { preset: "rows", label: gt`Stacked` },
    { preset: "beside", label: count === 3 ? gt`One beside two` : gt`One beside three` },
    { preset: "above", label: count === 3 ? gt`One above two` : gt`One above three` },
    ...(count === 4 ? [{ preset: "grid" as const, label: gt`Two by two` }] : []),
  ];
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-xs" variant="ghost" aria-label={gt`Choose panel layout`} />}
      >
        <LayoutGrid />
      </MenuTrigger>
      <MenuPopup align="end">
        {options.map(({ preset, label }) => {
          const miniature = splitGeometry(
            presetSplitTree(
              Array.from({ length: count }, (_, index) => String(index)),
              preset,
            ),
          );
          return (
            <MenuItem key={preset} onClick={() => onChoose(preset)}>
              <span
                aria-hidden="true"
                className="relative h-4 w-5 shrink-0 overflow-hidden rounded-sm bg-muted"
              >
                {[...miniature.panes].map(([id, bounds]) => (
                  <span key={id} className="absolute p-px" style={boundsStyle(bounds)}>
                    <span className="block size-full rounded-xs bg-muted-foreground/65" />
                  </span>
                ))}
              </span>
              {label}
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}

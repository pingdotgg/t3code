import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { DraftId } from "./lib/draftId";
import {
  readLocalStorageValue,
  setLocalStorageItem,
  useLocalStorage,
  writeLocalStorageValue,
} from "./hooks/useLocalStorage";
import { randomUUID } from "./lib/utils";
import {
  placeSplitTreePane,
  presetSplitTree,
  removeSplitTreePane,
  restoreSplitTree,
  SplitAxis,
  type SplitEdge,
  type SplitPlacement,
  type SplitTree,
  SplitTreeSchema,
  splitRatio,
  splitTreePanes,
} from "./splitWorkspaceGeometry";
import type { ThreadRouteTarget } from "./threadRoutes";

export function useSplitWorkspacePreference() {
  return useLocalStorage("t3code:split-workspace-enabled:v1", false, Schema.Boolean);
}

const newThreadPlacementKey = "t3code:split-workspace-new-thread:v1";
const newThreadPlacementSchema = Schema.Literals(["ask", "new-panel", "active-panel"]);

export function useSplitNewThreadPlacement() {
  return useLocalStorage(newThreadPlacementKey, "ask", newThreadPlacementSchema);
}

export function readSplitNewThreadPlacement() {
  return readLocalStorageValue(newThreadPlacementKey, "ask", newThreadPlacementSchema);
}

export function rememberSplitNewThreadPlacement(placement: "new-panel" | "active-panel") {
  writeLocalStorageValue(newThreadPlacementKey, placement, "ask", newThreadPlacementSchema);
}

export const MAX_SPLIT_WORKSPACE_INACTIVE_DIM = 60;

export function useSplitWorkspaceInactiveDim() {
  return useLocalStorage(
    "t3code:split-workspace-inactive-dim:v1",
    20,
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_SPLIT_WORKSPACE_INACTIVE_DIM })),
  );
}

export const MAX_SPLIT_PANES = 4;
export const SPLIT_WORKSPACE_QUERY = "lg";
const storageKey = "t3code:split-workspace:v1";

const targetSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("server"),
    threadRef: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
  }),
  Schema.Struct({ kind: Schema.Literal("draft"), draftId: DraftId }),
]);
const layoutSchema = Schema.Struct({
  panes: Schema.Array(Schema.Struct({ id: Schema.String, target: targetSchema })),
  active: Schema.NullOr(Schema.String),
  orientation: SplitAxis,
  tree: Schema.optional(SplitTreeSchema),
  columns: Schema.Number,
  rows: Schema.Number,
});
export type SplitLayout = typeof layoutSchema.Type;
export type SplitPane = SplitLayout["panes"][number];

export const emptySplitLayout: SplitLayout = {
  panes: [],
  active: null,
  orientation: "columns",
  columns: 0.5,
  rows: 0.5,
};

export function splitTargetKey(target: ThreadRouteTarget): string {
  return target.kind === "draft" ? `draft:${target.draftId}` : scopedThreadKey(target.threadRef);
}

export function layoutSplitTree(layout: SplitLayout): SplitTree | null {
  if (layout.tree) return layout.tree;
  const ids = layout.panes.map((pane) => pane.id);
  const axis = layout.orientation;
  if (ids.length <= 2) {
    const tree = presetSplitTree(ids, axis);
    return tree && "axis" in tree ? { ...tree, ratio: layout[axis] } : tree;
  }
  // Preserve the former two-track layout until the user rearranges it.
  const other = axis === "columns" ? "rows" : "columns";
  const [first, second, third, fourth] = ids;
  if (!first || !second || !third) return null;
  return {
    axis: other,
    ratio: layout[other],
    first: { axis, ratio: layout[axis], first: { pane: first }, second: { pane: second } },
    second: fourth
      ? { axis, ratio: layout[axis], first: { pane: third }, second: { pane: fourth } }
      : { pane: third },
  };
}

export function applySplitTree(layout: SplitLayout, tree: SplitTree): SplitLayout {
  const panesById = new Map(layout.panes.map((pane) => [pane.id, pane]));
  const panes = splitTreePanes(tree).flatMap((id) => {
    const pane = panesById.get(id);
    return pane ? [pane] : [];
  });
  return { ...layout, panes, tree };
}

export function restoreSplitLayout(layout: SplitLayout): SplitLayout {
  const ids = new Set<string>();
  const targets = new Set<string>();
  const panes = layout.panes.filter(({ id, target }) => {
    const key = splitTargetKey(target);
    if (!id || ids.has(id) || targets.has(key) || targets.size >= MAX_SPLIT_PANES) return false;
    ids.add(id);
    targets.add(key);
    return true;
  });
  const { tree, ...stored } = layout;
  const available = new Set(panes.map((pane) => pane.id));
  const safeTree = tree ? restoreSplitTree(tree, available) : null;
  return {
    ...stored,
    ...(safeTree && available.size === 0 ? { tree: safeTree } : {}),
    panes,
    active: panes.find((pane) => pane.id === layout.active)?.id ?? panes[0]?.id ?? null,
    columns: splitRatio(layout.columns),
    rows: splitRatio(layout.rows),
  };
}

let liveLayout: SplitLayout | undefined;

export function readSplitLayout() {
  return (
    liveLayout ??
    restoreSplitLayout(readLocalStorageValue(storageKey, emptySplitLayout, layoutSchema))
  );
}

export function readSplitDraftIds(): ReadonlySet<string> {
  return new Set(
    readSplitLayout().panes.flatMap(({ target }) =>
      target.kind === "draft" ? [target.draftId] : [],
    ),
  );
}

const layoutListeners = new Set<() => void>();

function subscribeSplitLayout(listener: () => void) {
  layoutListeners.add(listener);
  return () => {
    layoutListeners.delete(listener);
  };
}

/** The open panels' thread keys in panel order, one per line so the snapshot stays stable. */
export function useSplitPaneKeys() {
  return useSyncExternalStore(subscribeSplitLayout, () =>
    readSplitLayout()
      .panes.map((pane) => splitTargetKey(pane.target))
      .join("\n"),
  );
}

export function saveSplitLayout(layout: SplitLayout) {
  liveLayout = layout;
  for (const listener of layoutListeners) listener();
  try {
    setLocalStorageItem(storageKey, layout, layoutSchema);
  } catch {
    // A blocked or full localStorage must leave the in-memory workspace usable.
  }
}

export function findSplitPane(
  layout: SplitLayout,
  target: ThreadRouteTarget,
  resolve: (target: ThreadRouteTarget) => ThreadRouteTarget,
) {
  const key = splitTargetKey(resolve(target));
  return layout.panes.find((pane) => splitTargetKey(resolve(pane.target)) === key);
}

export function navigateSplitLayout(
  layout: SplitLayout,
  target: ThreadRouteTarget,
  resolve: (target: ThreadRouteTarget) => ThreadRouteTarget,
): SplitLayout {
  const existing = findSplitPane(layout, target, resolve);
  if (existing) {
    const currentKey = splitTargetKey(existing.target);
    const nextKey = splitTargetKey(target);
    // Keep the current pane instance during a draft handoff, including browser Back to its draft.
    return {
      ...layout,
      active: existing.id,
      panes:
        currentKey === nextKey || target.kind === "draft"
          ? layout.panes
          : layout.panes.map((pane) => (pane.id === existing.id ? { ...pane, target } : pane)),
    };
  }
  if (layout.active === null) {
    const pane = { id: splitTargetKey(target), target };
    return { ...layout, panes: [pane], active: pane.id };
  }
  return {
    ...layout,
    panes: layout.panes.map((pane) => (pane.id === layout.active ? { ...pane, target } : pane)),
  };
}

export function openSplitPane(
  layout: SplitLayout,
  target: ThreadRouteTarget,
  resolve: (target: ThreadRouteTarget) => ThreadRouteTarget,
  placement?: { paneId: string; edge: SplitEdge },
): SplitLayout {
  const existing = findSplitPane(layout, target, resolve);
  if (existing) return { ...layout, active: existing.id };
  if (layout.panes.length >= MAX_SPLIT_PANES) return layout;
  const id = randomUUID();
  const next = { ...layout, panes: [...layout.panes, { id, target }], active: id };
  const tree = layoutSplitTree(layout);
  if (!tree || (!placement && !layout.tree)) return next;
  const destination = placement?.paneId ?? layout.active;
  if (!destination) return next;
  const edge = placement?.edge ?? (layout.orientation === "columns" ? "right" : "bottom");
  return applySplitTree(next, placeSplitTreePane(tree, id, destination, edge, false));
}

export function closeSplitPane(layout: SplitLayout, id: string): SplitLayout {
  const index = layout.panes.findIndex((pane) => pane.id === id);
  if (index < 0) return layout;
  const panes = layout.panes.filter((pane) => pane.id !== id);
  const { tree, ...rest } = layout;
  const remaining = tree ? removeSplitTreePane(tree, id) : null;
  return {
    ...rest,
    ...(remaining ? { tree: remaining } : {}),
    panes,
    active: layout.active === id ? ((panes[index] ?? panes[index - 1])?.id ?? null) : layout.active,
  };
}

export function moveSplitPane(
  layout: SplitLayout,
  source: string,
  destination: string,
  placement: SplitPlacement = "center",
): SplitLayout {
  const from = layout.panes.findIndex((pane) => pane.id === source);
  const to = layout.panes.findIndex((pane) => pane.id === destination);
  if (from < 0 || to < 0 || from === to) return layout;
  const tree = layoutSplitTree(layout);
  return tree
    ? applySplitTree(layout, placeSplitTreePane(tree, source, destination, placement, true))
    : layout;
}

export function promoteSplitPane(layout: SplitLayout, id: string, threadRef: ScopedThreadRef) {
  const target = { kind: "server", threadRef } as const;
  const duplicate = layout.panes.find(
    (pane) => pane.id !== id && splitTargetKey(pane.target) === splitTargetKey(target),
  );
  const next = duplicate ? closeSplitPane(layout, duplicate.id) : layout;
  return {
    ...next,
    active: duplicate && layout.active === duplicate.id ? id : next.active,
    panes: next.panes.map((pane) => (pane.id === id ? { ...pane, target } : pane)),
  };
}

export const SPLIT_OPEN_EVENT = "t3code:split-open";
export const SPLIT_JUMP_EVENT = "t3code:split-jump";
export const SPLIT_NEW_THREAD_EVENT = "t3code:split-new-thread";
const SPLIT_NEW_THREAD_DRAG_TYPE = "application/x-t3code-new-split-thread";

export type OpenSplitDraft = (draftId: DraftId) => void;
export interface SplitNewThreadRequest {
  readonly resolve: (destination: OpenSplitDraft | "active-panel" | "cancel") => void;
}

export function requestSplitNewThreadDestination() {
  if (typeof window === "undefined") return undefined;
  const { promise, resolve } =
    Promise.withResolvers<Parameters<SplitNewThreadRequest["resolve"]>[0]>();
  const handled = !window.dispatchEvent(
    new CustomEvent<SplitNewThreadRequest>(SPLIT_NEW_THREAD_EVENT, {
      cancelable: true,
      detail: { resolve },
    }),
  );
  return handled ? promise : undefined;
}

let createDraggedDraft: ((open: OpenSplitDraft) => void) | null = null;

export function startSplitDraftDrag(
  dataTransfer: DataTransfer,
  createDraft: (open: OpenSplitDraft) => void,
) {
  dataTransfer.setData(SPLIT_NEW_THREAD_DRAG_TYPE, "");
  dataTransfer.effectAllowed = "copy";
  createDraggedDraft = createDraft;
}

export function readSplitDraftDrag(dataTransfer: DataTransfer) {
  return dataTransfer.types.includes(SPLIT_NEW_THREAD_DRAG_TYPE) ? createDraggedDraft : null;
}

export function endSplitDraftDrag() {
  createDraggedDraft = null;
}

export const SPLIT_PREVIEW_EVENT = "t3code:split-preview";
export interface SplitThreadDrop {
  readonly target: Extract<ThreadRouteTarget, { kind: "server" }>;
  readonly point: { x: number; y: number };
}
export const SPLIT_DROP_EVENT = "t3code:split-drop";
export const SPLIT_DROP_ATTRIBUTE = "data-split-drop";

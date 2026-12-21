import { create } from "zustand";
import type { DockPaneKind, DockPaneParams } from "./WorkspaceDockPanes";

const PENDING_TRANSFERS_STORAGE_KEY =
  "t3code:workspace-shell:pending-transfers:v1";

export interface TransferredPanelSnapshot {
  readonly id: string;
  readonly component: DockPaneKind;
  readonly title: string;
  readonly params: Omit<
    DockPaneParams,
    "onOpenFile" | "onOpenDiff" | "onOpenTerminal" | "initialCommand"
  >;
}

export interface DraggingDockTabInfo {
  readonly worktreeKey: string;
  readonly sourceSubId: string | null;
  readonly panelId: string;
  readonly title: string;
}

export interface ActiveDockContextInfo {
  readonly worktreeKey: string;
  readonly worktreeLabel: string;
  readonly activeSubId: string | null;
}

type MovePanelHandler = (
  panelId: string,
  targetSubId: string | null,
) => boolean;

interface DockTransferState {
  readonly draggingTab: DraggingDockTabInfo | null;
  readonly activeContext: ActiveDockContextInfo | null;
  setDraggingTab: (tab: DraggingDockTabInfo | null) => void;
  setActiveContext: (ctx: ActiveDockContextInfo | null) => void;
}

export const useWorkspaceDockTransferStore = create<DockTransferState>()(
  (set) => ({
    draggingTab: null,
    activeContext: null,
    setDraggingTab: (draggingTab) => set({ draggingTab }),
    setActiveContext: (activeContext) => set({ activeContext }),
  }),
);

let activeMoveHandler: {
  worktreeKey: string;
  sourceSubId: string | null;
  move: MovePanelHandler;
} | null = null;

export function registerActiveDockMoveHandler(
  worktreeKey: string,
  sourceSubId: string | null,
  move: MovePanelHandler,
): () => void {
  const entry = { worktreeKey, sourceSubId, move };
  activeMoveHandler = entry;
  return () => {
    if (activeMoveHandler === entry) {
      activeMoveHandler = null;
    }
  };
}

export function moveActivePanelToSubWorkspace(
  panelId: string,
  targetSubId: string | null,
): boolean {
  if (!activeMoveHandler) return false;
  if (activeMoveHandler.sourceSubId === targetSubId) return false;
  return activeMoveHandler.move(panelId, targetSubId);
}

export function dropDraggedTabOnSubWorkspace(
  targetWorktreeKey: string,
  targetSubId: string | null,
): boolean {
  const dragging = useWorkspaceDockTransferStore.getState().draggingTab;
  useWorkspaceDockTransferStore.getState().setDraggingTab(null);
  if (!dragging) return false;
  if (dragging.worktreeKey !== targetWorktreeKey) return false;
  if (dragging.sourceSubId === targetSubId) return false;
  if (
    !activeMoveHandler ||
    activeMoveHandler.worktreeKey !== targetWorktreeKey ||
    activeMoveHandler.sourceSubId !== dragging.sourceSubId
  ) {
    return false;
  }
  return activeMoveHandler.move(dragging.panelId, targetSubId);
}

export function buildWorkspaceLayoutKey(
  worktreeKey: string,
  subId: string | null,
): string {
  return subId ? `${worktreeKey}::sub::${subId}` : worktreeKey;
}

function readPendingMap(): Record<string, Array<TransferredPanelSnapshot>> {
  try {
    const raw = window.localStorage.getItem(PENDING_TRANSFERS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as Record<string, Array<TransferredPanelSnapshot>>;
  } catch {
    return {};
  }
}

function writePendingMap(
  map: Record<string, Array<TransferredPanelSnapshot>>,
): void {
  try {
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(PENDING_TRANSFERS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        PENDING_TRANSFERS_STORAGE_KEY,
        JSON.stringify(map),
      );
    }
  } catch {
    // Ignore storage quota errors.
  }
}

export function queueTransferredPanel(
  targetLayoutKey: string,
  panel: TransferredPanelSnapshot,
): void {
  const map = readPendingMap();
  const existing = map[targetLayoutKey] ?? [];
  const deduped = existing.filter((item) => item.id !== panel.id);
  map[targetLayoutKey] = [...deduped, panel];
  writePendingMap(map);
}

export function consumePendingTransferredPanels(
  layoutKey: string,
): ReadonlyArray<TransferredPanelSnapshot> {
  const map = readPendingMap();
  const list = map[layoutKey];
  if (!list || list.length === 0) return [];
  delete map[layoutKey];
  writePendingMap(map);
  return list;
}

export function clearPendingTransferredPanels(layoutKey: string): void {
  const map = readPendingMap();
  if (!(layoutKey in map)) return;
  delete map[layoutKey];
  writePendingMap(map);
}

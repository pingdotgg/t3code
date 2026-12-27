// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { msg } from "gt-i18n";
import { scopeThreadRef, scopedThreadKey, parseScopedThreadKey } from "./environment/scoped.ts";
import { threadFollowsConnection, type EnvironmentThreadShell } from "./state/models.ts";
import { filterSearchableThreads } from "./state/threadSearch.ts";
export const INFINITY_CELL_WIDTH = 451;
export const INFINITY_CELL_HEIGHT = 772;
export const INFINITY_GUTTER = 8;

export const INFINITY_PITCH_X = INFINITY_CELL_WIDTH + INFINITY_GUTTER;
export const INFINITY_PITCH_Y = INFINITY_CELL_HEIGHT + INFINITY_GUTTER;
export const INFINITY_CANVAS_PADDING = 8;
const INFINITY_BOTTOM_RESERVE = 138;
const INFINITY_TOP_RESERVE = 52;
export const INFINITY_MIN_ZOOM = 0.1;
export const INFINITY_MAX_ZOOM = 2;
export const INFINITY_LIVE_PANE_CAP = 4;
export interface InfinityCell {
  readonly col: number;
  readonly row: number;
}

export interface InfinityPane extends InfinityCell {
  readonly id: string;
}

export interface InfinityCamera {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface InfinityDesktop {
  readonly id: string;
  readonly name: string;
  readonly panes: readonly InfinityPane[];
  readonly focusedPaneId: string | null;
  readonly camera: InfinityCamera | null;
}

export interface InfinityLayoutState {
  readonly desktops: readonly InfinityDesktop[];
  readonly activeDesktopId: string;
}

export interface InfinityRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface InfinityMetrics {
  readonly width: number;
  readonly height: number;
  readonly fit: InfinityRect;
}

export function infinityMetrics(width: number, height: number): InfinityMetrics {
  const safeWidth = Math.max(0, width);
  const safeHeight = Math.max(0, height);
  return {
    width: safeWidth,
    height: safeHeight,
    fit: {
      left: INFINITY_CANVAS_PADDING,
      top: INFINITY_CANVAS_PADDING + INFINITY_TOP_RESERVE,
      width: Math.max(1, safeWidth - 2 * INFINITY_CANVAS_PADDING),
      height: Math.max(
        1,
        safeHeight - 2 * INFINITY_CANVAS_PADDING - INFINITY_BOTTOM_RESERVE - INFINITY_TOP_RESERVE,
      ),
    },
  };
}

export function clampInfinityZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(INFINITY_MAX_ZOOM, Math.max(INFINITY_MIN_ZOOM, zoom));
}

export function infinityCellWorldRect(cell: InfinityCell): InfinityRect {
  return {
    left: cell.col * INFINITY_PITCH_X,
    top: cell.row * INFINITY_PITCH_Y,
    width: INFINITY_CELL_WIDTH,
    height: INFINITY_CELL_HEIGHT,
  };
}

export function infinityCellScreenRect(camera: InfinityCamera, cell: InfinityCell): InfinityRect {
  const world = infinityCellWorldRect(cell);
  return {
    left: camera.x + world.left * camera.zoom,
    top: camera.y + world.top * camera.zoom,
    width: world.width * camera.zoom,
    height: world.height * camera.zoom,
  };
}

export function screenToInfinityWorld(
  camera: InfinityCamera,
  screenX: number,
  screenY: number,
): { x: number; y: number } {
  return { x: (screenX - camera.x) / camera.zoom, y: (screenY - camera.y) / camera.zoom };
}

export function zoomInfinityCameraAt(
  camera: InfinityCamera,
  screenX: number,
  screenY: number,
  zoom: number,
): InfinityCamera {
  const nextZoom = clampInfinityZoom(zoom);
  const world = screenToInfinityWorld(camera, screenX, screenY);
  return { zoom: nextZoom, x: screenX - world.x * nextZoom, y: screenY - world.y * nextZoom };
}

export function centreInfinityCameraOnPoint(
  worldX: number,
  worldY: number,
  zoom: number,
  metrics: InfinityMetrics,
): InfinityCamera {
  const nextZoom = clampInfinityZoom(zoom);
  const fit = metrics.fit;
  return {
    zoom: nextZoom,
    x: fit.left + fit.width / 2 - worldX * nextZoom,
    y: fit.top + fit.height / 2 - worldY * nextZoom,
  };
}

export function centreInfinityCamera(
  cell: InfinityCell,
  zoom: number,
  metrics: InfinityMetrics,
): InfinityCamera {
  const world = infinityCellWorldRect(cell);
  return centreInfinityCameraOnPoint(
    world.left + world.width / 2,
    world.top + world.height / 2,
    zoom,
    metrics,
  );
}

export function zoomToInfinityPaneCamera(
  cell: InfinityCell,
  metrics: InfinityMetrics,
): InfinityCamera {
  const zoom = Math.min(
    metrics.fit.width / INFINITY_CELL_WIDTH,
    metrics.fit.height / INFINITY_CELL_HEIGHT,
  );
  return centreInfinityCamera(cell, zoom, metrics);
}

interface CellBounds {
  readonly minCol: number;
  readonly maxCol: number;
  readonly minRow: number;
  readonly maxRow: number;
}

function cellBounds(cells: readonly InfinityCell[]): CellBounds | null {
  if (cells.length === 0) return null;
  let minCol = Infinity;
  let maxCol = -Infinity;
  let minRow = Infinity;
  let maxRow = -Infinity;
  for (const cell of cells) {
    minCol = Math.min(minCol, cell.col);
    maxCol = Math.max(maxCol, cell.col);
    minRow = Math.min(minRow, cell.row);
    maxRow = Math.max(maxRow, cell.row);
  }
  return { minCol, maxCol, minRow, maxRow };
}

function boundsWorldRect(bounds: CellBounds, pitchX = INFINITY_PITCH_X): InfinityRect {
  return {
    left: bounds.minCol * pitchX,
    top: bounds.minRow * INFINITY_PITCH_Y,
    width: (bounds.maxCol - bounds.minCol + 1) * pitchX - INFINITY_GUTTER,
    height: (bounds.maxRow - bounds.minRow + 1) * INFINITY_PITCH_Y - INFINITY_GUTTER,
  };
}

export function fitAllInfinityCamera(
  panes: readonly InfinityCell[],
  metrics: InfinityMetrics,
): InfinityCamera {
  const bounds = cellBounds(panes);
  if (!bounds) return centreInfinityCamera({ col: 0, row: 0 }, 1, metrics);
  const box = boundsWorldRect(bounds);
  const zoom = Math.min(1, metrics.fit.width / box.width, metrics.fit.height / box.height);
  return centreInfinityCameraOnPoint(
    box.left + box.width / 2,
    box.top + box.height / 2,
    zoom,
    metrics,
  );
}
export function infinityCellVisibleShare(
  camera: InfinityCamera,
  metrics: InfinityMetrics,
  cell: InfinityCell,
): number {
  const rect = infinityCellScreenRect(camera, cell);
  const visibleWidth = Math.max(
    0,
    Math.min(rect.left + rect.width, metrics.width) - Math.max(rect.left, 0),
  );
  const visibleHeight = Math.max(
    0,
    Math.min(rect.top + rect.height, metrics.height) - Math.max(rect.top, 0),
  );
  return rect.width <= 0 || rect.height <= 0
    ? 0
    : (visibleWidth * visibleHeight) / (rect.width * rect.height);
}

// A pinch can otherwise swap equally visible chats on subpixel rounding alone.
function comparePanePriority(a: number, b: number): number {
  return Math.abs(a - b) < 1e-6 ? 0 : a - b;
}

export function selectInfinityLivePaneIds(input: {
  readonly panes: readonly InfinityPane[];
  readonly focusedPaneId: string | null;
  readonly camera: InfinityCamera;
  readonly metrics: InfinityMetrics;
}): Set<string> {
  const cap = INFINITY_LIVE_PANE_CAP;

  const centreOf = (cell: InfinityCell) => {
    const rect = infinityCellScreenRect(input.camera, cell);
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const canvasCentre = { x: input.metrics.width / 2, y: input.metrics.height / 2 };
  const focusedPane = input.panes.find((pane) => pane.id === input.focusedPaneId) ?? null;
  const focusCentre = focusedPane ? centreOf(focusedPane) : canvasCentre;
  const candidates = input.panes
    .map((pane) => {
      const centre = centreOf(pane);
      return {
        id: pane.id,
        share: infinityCellVisibleShare(input.camera, input.metrics, pane),
        focused: pane.id === input.focusedPaneId,
        fromFocus: Math.hypot(centre.x - focusCentre.x, centre.y - focusCentre.y),
        fromCentre: Math.hypot(centre.x - canvasCentre.x, centre.y - canvasCentre.y),
      };
    })
    .filter((candidate) => candidate.share > 0)
    .sort(
      (a, b) =>
        Number(b.focused) - Number(a.focused) ||
        comparePanePriority(b.share, a.share) ||
        comparePanePriority(a.fromFocus, b.fromFocus) ||
        comparePanePriority(a.fromCentre, b.fromCentre),
    );
  return new Set(candidates.slice(0, cap).map((candidate) => candidate.id));
}
export interface InfinityEdgeIndicator {
  readonly paneIds: readonly string[];

  readonly x: number;
  readonly y: number;

  readonly angle: number;
}

export function infinityEdgeIndicators(input: {
  readonly camera: InfinityCamera;
  readonly metrics: InfinityMetrics;
  readonly panes: readonly InfinityPane[];
  readonly area: InfinityRect;

  readonly avoid?: InfinityRect | null;
  readonly mergeDistance: number;
}): InfinityEdgeIndicator[] {
  const { area } = input;
  const centreX = area.left + area.width / 2;
  const centreY = area.top + area.height / 2;
  const points: { id: string; x: number; y: number; angle: number; distance: number }[] = [];
  for (const pane of input.panes) {
    if (infinityCellVisibleShare(input.camera, input.metrics, pane) > 0) continue;
    const rect = infinityCellScreenRect(input.camera, pane);
    const dx = rect.left + rect.width / 2 - centreX;
    const dy = rect.top + rect.height / 2 - centreY;
    if (dx === 0 && dy === 0) continue;
    // How far along the ray the area's edge is, horizontally and vertically.
    const tx = dx === 0 ? Infinity : area.width / 2 / Math.abs(dx);
    const ty = dy === 0 ? Infinity : area.height / 2 / Math.abs(dy);
    const t = Math.min(tx, ty, 1);
    let x = centreX + dx * t;
    let y = centreY + dy * t;
    const avoid = input.avoid;
    if (
      avoid &&
      x >= avoid.left &&
      x <= avoid.left + avoid.width &&
      y >= avoid.top &&
      y <= avoid.top + avoid.height
    ) {
      y = Math.max(area.top, avoid.top - input.mergeDistance / 2);
      x = Math.min(x, area.left + area.width);
    }
    points.push({ id: pane.id, x, y, angle: Math.atan2(dy, dx), distance: Math.hypot(dx, dy) });
  }
  points.sort((a, b) => a.distance - b.distance);
  const merged: { paneIds: string[]; x: number; y: number; angle: number }[] = [];
  for (const point of points) {
    const near = merged.find(
      (indicator) => Math.hypot(indicator.x - point.x, indicator.y - point.y) < input.mergeDistance,
    );
    if (near) near.paneIds.push(point.id);
    else merged.push({ paneIds: [point.id], x: point.x, y: point.y, angle: point.angle });
  }
  return merged;
}
export interface InfinityMinimapFrame {
  readonly scale: number;

  readonly worldLeft: number;
  readonly worldTop: number;

  readonly width: number;
  readonly height: number;
}

export function infinityMinimapFrame(
  panes: readonly InfinityCell[],
  maxWidth: number,
  maxHeight: number,
  paneWidth = INFINITY_CELL_WIDTH,
): InfinityMinimapFrame | null {
  const bounds = cellBounds(panes);
  if (!bounds) return null;
  const pitchX = paneWidth + INFINITY_GUTTER;
  const box = boundsWorldRect(bounds, pitchX);
  const margin = pitchX / 2;
  const worldWidth = box.width + 2 * margin;
  const worldHeight = box.height + 2 * margin;
  const scale = Math.min(maxWidth / worldWidth, maxHeight / worldHeight);
  return {
    scale,
    worldLeft: box.left - margin,
    worldTop: box.top - margin,
    width: worldWidth * scale,
    height: worldHeight * scale,
  };
}

export function infinityMinimapPaneRect(
  frame: InfinityMinimapFrame,
  cell: InfinityCell,
): InfinityRect {
  const box = infinityCellWorldRect(cell);
  const left = Math.round((box.left - frame.worldLeft) * frame.scale);
  const top = Math.round((box.top - frame.worldTop) * frame.scale);
  const right = Math.round((box.left + box.width - frame.worldLeft) * frame.scale) - 1;
  const bottom = Math.round((box.top + box.height - frame.worldTop) * frame.scale) - 1;
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

export function sameInfinityCell(a: InfinityCell, b: InfinityCell): boolean {
  return a.col === b.col && a.row === b.row;
}

export function infinityPaneAt(
  panes: readonly InfinityPane[],
  cell: InfinityCell,
  ignorePaneId?: string,
): InfinityPane | null {
  return panes.find((pane) => pane.id !== ignorePaneId && sameInfinityCell(pane, cell)) ?? null;
}

export function nextFreeInfinityCell(
  panes: readonly InfinityPane[],
  anchor: InfinityCell | null,
): InfinityCell {
  const row = anchor?.row ?? 0;
  let col = anchor ? anchor.col + 1 : 0;
  while (infinityPaneAt(panes, { col, row })) col += 1;
  return { col, row };
}

function nearestInfinityCellWhere(
  target: InfinityCell,
  maxRadius: number,
  fits: (cell: InfinityCell) => boolean,
): InfinityCell | null {
  if (fits(target)) return target;
  // Rings of growing Chebyshev distance; within a ring the straight-line nearest wins, then
  // the one further left/up, so the result never depends on iteration quirks.
  for (let radius = 1; radius <= maxRadius; radius += 1) {
    let best: InfinityCell | null = null;
    let bestDistance = Infinity;
    for (let dRow = -radius; dRow <= radius; dRow += 1) {
      for (let dCol = -radius; dCol <= radius; dCol += 1) {
        if (Math.max(Math.abs(dRow), Math.abs(dCol)) !== radius) continue;
        const cell = { col: target.col + dCol, row: target.row + dRow };
        if (!fits(cell)) continue;
        const distance = Math.hypot(dCol, dRow);
        if (distance < bestDistance - 1e-9) {
          best = cell;
          bestDistance = distance;
        }
      }
    }
    if (best) return best;
  }
  return null;
}

export function nearestFreeInfinityCell(
  panes: readonly InfinityPane[],
  target: InfinityCell,
  ignorePaneId?: string,
): InfinityCell {
  return (
    nearestInfinityCellWhere(
      target,
      panes.length + 1,
      (cell) => !infinityPaneAt(panes, cell, ignorePaneId),
    ) ?? nextFreeInfinityCell(panes, target)
  );
}

export function snapInfinityCell(worldX: number, worldY: number): InfinityCell {
  return {
    col: Math.round(worldX / INFINITY_PITCH_X),
    row: Math.round(worldY / INFINITY_PITCH_Y),
  };
}

export function createInfinityDesktop(id: string, name: string): InfinityDesktop {
  return { id, name, panes: [], focusedPaneId: null, camera: null };
}

export function findInfinityDesktop(
  state: InfinityLayoutState,
  desktopId: string,
): InfinityDesktop | null {
  return state.desktops.find((desktop) => desktop.id === desktopId) ?? null;
}

export function activeInfinityDesktop(state: InfinityLayoutState): InfinityDesktop {
  return findInfinityDesktop(state, state.activeDesktopId) ?? state.desktops[0]!;
}

function updateDesktop(
  state: InfinityLayoutState,
  desktopId: string,
  update: (desktop: InfinityDesktop) => InfinityDesktop,
): InfinityLayoutState {
  let changed = false;
  const desktops = state.desktops.map((desktop) => {
    if (desktop.id !== desktopId) return desktop;
    const next = update(desktop);
    if (next !== desktop) changed = true;
    return next;
  });
  return changed ? { ...state, desktops } : state;
}

export function addInfinityDesktop(
  state: InfinityLayoutState,
  desktop: InfinityDesktop,
): InfinityLayoutState {
  return { desktops: [...state.desktops, desktop], activeDesktopId: desktop.id };
}

export function renameInfinityDesktop(
  state: InfinityLayoutState,
  desktopId: string,
  name: string,
): InfinityLayoutState {
  const trimmed = name.trim();
  if (trimmed.length === 0) return state;
  return updateDesktop(state, desktopId, (desktop) =>
    desktop.name === trimmed ? desktop : { ...desktop, name: trimmed },
  );
}

export function deleteInfinityDesktop(
  state: InfinityLayoutState,
  desktopId: string,
): InfinityLayoutState {
  const index = state.desktops.findIndex((desktop) => desktop.id === desktopId);
  if (index < 0 || state.desktops.length <= 1) return state;
  const desktops = state.desktops.filter((desktop) => desktop.id !== desktopId);
  const activeDesktopId =
    state.activeDesktopId === desktopId
      ? desktops[Math.min(index, desktops.length - 1)]!.id
      : state.activeDesktopId;
  return { desktops, activeDesktopId };
}

export function setActiveInfinityDesktop(
  state: InfinityLayoutState,
  desktopId: string,
): InfinityLayoutState {
  if (state.activeDesktopId === desktopId || !findInfinityDesktop(state, desktopId)) return state;
  return { ...state, activeDesktopId: desktopId };
}
export function addInfinityThreadPane(
  state: InfinityLayoutState,
  desktopId: string,

  paneId: string,
): { state: InfinityLayoutState; paneId: string } {
  const desktop = findInfinityDesktop(state, desktopId);
  if (!desktop) return { state, paneId };
  const existing = desktop.panes.find((pane) => pane.id === paneId);
  if (existing) {
    return { state: setInfinityFocusedPane(state, desktopId, existing.id), paneId: existing.id };
  }
  const anchor =
    desktop.panes.find((pane) => pane.id === desktop.focusedPaneId) ??
    desktop.panes[desktop.panes.length - 1] ??
    null;
  const cell = nextFreeInfinityCell(desktop.panes, anchor);
  return {
    state: updateDesktop(state, desktopId, (current) => ({
      ...current,
      panes: [...current.panes, { id: paneId, col: cell.col, row: cell.row }],
      focusedPaneId: paneId,
    })),
    paneId,
  };
}
export function moveInfinityPane(
  state: InfinityLayoutState,
  desktopId: string,
  paneId: string,
  target: InfinityCell,
): InfinityLayoutState {
  return updateDesktop(state, desktopId, (desktop) => {
    const pane = desktop.panes.find((entry) => entry.id === paneId);
    if (!pane) return desktop;
    const cell = nearestFreeInfinityCell(desktop.panes, target, paneId);
    if (sameInfinityCell(pane, cell)) return desktop;
    return {
      ...desktop,
      panes: desktop.panes.map((entry) =>
        entry.id === paneId ? { ...entry, col: cell.col, row: cell.row } : entry,
      ),
    };
  });
}

function nearestPane(panes: readonly InfinityPane[], removed: InfinityCell): InfinityPane | null {
  let best: InfinityPane | null = null;
  let bestDistance = Infinity;
  for (const pane of panes) {
    const distance = Math.hypot(pane.col - removed.col, pane.row - removed.row);
    if (distance < bestDistance) {
      best = pane;
      bestDistance = distance;
    }
  }
  return best;
}

export function removeInfinityPane(
  state: InfinityLayoutState,
  desktopId: string,
  paneId: string,
): InfinityLayoutState {
  return updateDesktop(state, desktopId, (desktop) => {
    const pane = desktop.panes.find((entry) => entry.id === paneId);
    if (!pane) return desktop;
    const panes = desktop.panes.filter((entry) => entry.id !== paneId);
    return {
      ...desktop,
      panes,
      focusedPaneId:
        desktop.focusedPaneId === paneId
          ? (nearestPane(panes, pane)?.id ?? null)
          : desktop.focusedPaneId,
    };
  });
}

export function setInfinityFocusedPane(
  state: InfinityLayoutState,
  desktopId: string,
  paneId: string,
): InfinityLayoutState {
  return updateDesktop(state, desktopId, (desktop) =>
    desktop.focusedPaneId === paneId || !desktop.panes.some((pane) => pane.id === paneId)
      ? desktop
      : { ...desktop, focusedPaneId: paneId },
  );
}

export function setInfinityDesktopCamera(
  state: InfinityLayoutState,
  desktopId: string,
  camera: InfinityCamera,
): InfinityLayoutState {
  return updateDesktop(state, desktopId, (desktop) =>
    desktop.camera &&
    desktop.camera.x === camera.x &&
    desktop.camera.y === camera.y &&
    desktop.camera.zoom === camera.zoom
      ? desktop
      : { ...desktop, camera: { x: camera.x, y: camera.y, zoom: camera.zoom } },
  );
}
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1_000_000;

function sanitizeCamera(value: unknown): InfinityCamera | null {
  if (!value || typeof value !== "object") return null;
  const camera = value as Record<string, unknown>;
  if (!finite(camera.x) || !finite(camera.y) || !finite(camera.zoom) || camera.zoom <= 0) {
    return null;
  }
  return { x: camera.x, y: camera.y, zoom: clampInfinityZoom(camera.zoom) };
}

function sanitizeDesktop(value: unknown): InfinityDesktop | null {
  if (!value || typeof value !== "object") return null;
  const desktop = value as Record<string, unknown>;
  if (typeof desktop.id !== "string" || desktop.id.length === 0) return null;
  const name = typeof desktop.name === "string" ? desktop.name.trim() : "";
  const panes: InfinityPane[] = [];
  const seenPaneIds = new Set<string>();

  for (const entry of Array.isArray(desktop.panes) ? desktop.panes : []) {
    if (!entry || typeof entry !== "object") continue;
    const pane = entry as Record<string, unknown>;
    if (
      typeof pane.id !== "string" ||
      !parseScopedThreadKey(pane.id) ||
      !finite(pane.col) ||
      !Number.isInteger(pane.col) ||
      !finite(pane.row) ||
      !Number.isInteger(pane.row) ||
      seenPaneIds.has(pane.id)
    ) {
      continue;
    }

    // Two panes never share a cell: a duplicate moves to the nearest free one.
    const cell = nearestFreeInfinityCell(panes, {
      col: pane.col,
      row: pane.row,
    });
    panes.push({ id: pane.id, col: cell.col, row: cell.row });
    seenPaneIds.add(pane.id);
  }
  const focusedPaneId =
    typeof desktop.focusedPaneId === "string" && seenPaneIds.has(desktop.focusedPaneId)
      ? desktop.focusedPaneId
      : (panes[0]?.id ?? null);
  return {
    id: desktop.id,
    name: name.length > 0 ? name : desktop.id,
    panes,
    focusedPaneId,
    camera: sanitizeCamera(desktop.camera),
  };
}

export function sanitizeInfinityLayout(value: unknown): InfinityLayoutState | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const desktops: InfinityDesktop[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw.desktops) ? raw.desktops : []) {
    const desktop = sanitizeDesktop(entry);
    if (!desktop || seen.has(desktop.id)) continue;
    seen.add(desktop.id);
    desktops.push(desktop);
  }
  if (desktops.length === 0) return null;
  const activeDesktopId =
    typeof raw.activeDesktopId === "string" && seen.has(raw.activeDesktopId)
      ? raw.activeDesktopId
      : desktops[0]!.id;
  return { desktops, activeDesktopId };
}

export const INFINITY_STORAGE_KEY = "akcode:infinity:v1";

export function loadInfinityLayout(
  raw: string | null | undefined,
  defaultName: string,
): InfinityLayoutState {
  if (raw) {
    try {
      const saved = sanitizeInfinityLayout(JSON.parse(raw));
      if (saved) return saved;
    } catch {}
  }
  return { desktops: [createInfinityDesktop("1", defaultName)], activeDesktopId: "1" };
}

export function saveDesktopName(state: InfinityLayoutState, name: string, rename: boolean) {
  if (rename) return renameInfinityDesktop(state, state.activeDesktopId, name);
  if (!name.trim()) return state;
  let id = state.desktops.length + 1;
  while (findInfinityDesktop(state, String(id))) id++;
  return addInfinityDesktop(state, createInfinityDesktop(String(id), name.trim()));
}

type Hosts = ReadonlyMap<
  string,
  { readonly entry: { readonly target: { readonly label: string } } }
>;
export function infinityThreads(threads: readonly EnvironmentThreadShell[], hosts: Hosts) {
  return filterSearchableThreads(threads)
    .map((thread) => {
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const waiting =
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.hasActionableProposedPlan ||
        thread.runtime?.status === "waiting";
      const active = waiting || threadFollowsConnection(thread);
      return {
        id: scopedThreadKey(ref),
        ref,
        title: thread.title,
        host: hosts.size > 1 ? hosts.get(thread.environmentId)?.entry.target.label : undefined,
        waiting,
        active,
        status: waiting ? msg("Needs you") : active ? msg("Running") : msg("Idle"),
      };
    })
    .sort((a, b) => Number(b.waiting) - Number(a.waiting) || Number(b.active) - Number(a.active));
}

export function infinityOverview(
  state: InfinityLayoutState,
  threads: readonly EnvironmentThreadShell[],
  query: string,
  hosts: Hosts,
) {
  const desktop = activeInfinityDesktop(state);
  const all = infinityThreads(threads, hosts);
  const byKey = new Map(all.map((t) => [t.id, t]));
  const pins = new Set(desktop.panes.map((p) => p.id));
  const search = query.trim().toLowerCase();
  const candidates = all.filter((t) => !pins.has(t.id) && t.title.toLowerCase().includes(search));
  return {
    desktop,
    pinned: desktop.panes.map((p) => ({ id: p.id, thread: byKey.get(p.id) })),
    candidates: candidates.slice(0, 30),
  };
}

/**
 * Pure model for saved views of a filterable list: a named snapshot of filters, sort, visible
 * columns and density. No React and no storage; callers persist the serialized form themselves.
 */
import { SAVED_VIEW_NAME_MAX_LENGTH } from "@t3tools/client-runtime/saved-views";

export type SavedViewFilters = Record<string, string | string[]>;
export type SavedViewDensity = "compact" | "default" | "comfortable";

export interface SavedViewSort {
  readonly columnId: string;
  readonly direction: "asc" | "desc";
}

export interface SavedView {
  readonly id: string;
  readonly name: string;
  readonly filters: SavedViewFilters;
  readonly sort?: SavedViewSort;
  readonly columns?: ReadonlyArray<string>;
  readonly density?: SavedViewDensity;
}

/** The part of a list's state that a saved view captures. */
export interface SavedViewState {
  readonly filters: SavedViewFilters;
  readonly sort?: SavedViewSort | undefined;
  readonly columns?: ReadonlyArray<string> | undefined;
  readonly density?: SavedViewDensity | undefined;
}

export type SavedViewNameError = "empty" | "too-long" | "duplicate";

export function validateViewName(
  name: string,
  views: ReadonlyArray<Pick<SavedView, "id" | "name">>,
  editingId?: string,
): SavedViewNameError | null {
  const trimmed = name.trim();
  if (!trimmed) return "empty";
  if (trimmed.length > SAVED_VIEW_NAME_MAX_LENGTH) return "too-long";
  const lowered = trimmed.toLowerCase();
  return views.some((view) => view.id !== editingId && view.name.toLowerCase() === lowered)
    ? "duplicate"
    : null;
}

function normalizeFilters(filters: SavedViewFilters): SavedViewFilters {
  const result: SavedViewFilters = {};
  for (const key of Object.keys(filters).toSorted()) {
    const value = filters[key];
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length > 0) result[key] = value.toSorted();
    } else if (value !== "") {
      result[key] = value;
    }
  }
  return result;
}

export function createSavedView(id: string, name: string, state: SavedViewState): SavedView {
  return {
    id,
    name: name.trim(),
    filters: normalizeFilters(state.filters),
    ...(state.sort ? { sort: state.sort } : {}),
    ...(state.columns ? { columns: [...state.columns] } : {}),
    ...(state.density ? { density: state.density } : {}),
  };
}

/** The list state a view stands for. Parts the view does not store stay `undefined`. */
export function applySavedView(view: SavedView): SavedViewState {
  return {
    filters: { ...view.filters },
    sort: view.sort,
    columns: view.columns ? [...view.columns] : undefined,
    density: view.density,
  };
}

/** True when `current` differs from what the view stores. Parts the view omits are ignored. */
export function isViewDirty(current: SavedViewState, view: SavedView): boolean {
  if (JSON.stringify(normalizeFilters(current.filters)) !== JSON.stringify(view.filters)) {
    return true;
  }
  if (view.sort) {
    if (current.sort?.columnId !== view.sort.columnId) return true;
    if (current.sort.direction !== view.sort.direction) return true;
  } else if (current.sort) {
    return true;
  }
  if (view.columns && JSON.stringify(current.columns) !== JSON.stringify(view.columns)) return true;
  return view.density !== undefined && current.density !== view.density;
}

export function renameView(
  views: ReadonlyArray<SavedView>,
  id: string,
  name: string,
): ReadonlyArray<SavedView> {
  return views.map((view) => (view.id === id ? { ...view, name: name.trim() } : view));
}

/** Replaces the view with the same id, or appends it. */
export function upsertView(
  views: ReadonlyArray<SavedView>,
  view: SavedView,
): ReadonlyArray<SavedView> {
  return views.some((existing) => existing.id === view.id)
    ? views.map((existing) => (existing.id === view.id ? view : existing))
    : [...views, view];
}

export function removeView(views: ReadonlyArray<SavedView>, id: string): ReadonlyArray<SavedView> {
  return views.filter((view) => view.id !== id);
}

export function serializeViews(views: ReadonlyArray<SavedView>): string {
  return JSON.stringify(views);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");
const DENSITIES: ReadonlyArray<unknown> = ["compact", "default", "comfortable"];

function parseView(value: unknown): SavedView | null {
  if (!isRecord(value)) return null;
  const { id, name, filters, sort, columns, density } = value;
  if (typeof id !== "string" || id === "") return null;
  if (typeof name !== "string" || name.trim() === "" || name.length > SAVED_VIEW_NAME_MAX_LENGTH) {
    return null;
  }
  if (!isRecord(filters)) return null;
  const parsedFilters: SavedViewFilters = {};
  for (const [key, entry] of Object.entries(filters)) {
    if (typeof entry === "string" || isStringArray(entry)) parsedFilters[key] = entry;
    else return null;
  }
  let parsedSort: SavedViewSort | undefined;
  if (sort !== undefined) {
    if (
      !isRecord(sort) ||
      typeof sort.columnId !== "string" ||
      (sort.direction !== "asc" && sort.direction !== "desc")
    ) {
      return null;
    }
    parsedSort = { columnId: sort.columnId, direction: sort.direction };
  }
  if (columns !== undefined && !isStringArray(columns)) return null;
  if (density !== undefined && !DENSITIES.includes(density)) return null;
  return {
    id,
    name,
    filters: parsedFilters,
    ...(parsedSort ? { sort: parsedSort } : {}),
    ...(columns ? { columns } : {}),
    ...(density ? { density: density as SavedViewDensity } : {}),
  };
}

/** Parses serialized views, dropping invalid entries and repeated ids. Never throws. */
export function parseViews(raw: string | null | undefined): ReadonlyArray<SavedView> {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const views: SavedView[] = [];
  for (const entry of data) {
    const view = parseView(entry);
    if (!view || seen.has(view.id)) continue;
    seen.add(view.id);
    views.push(view);
  }
  return views;
}

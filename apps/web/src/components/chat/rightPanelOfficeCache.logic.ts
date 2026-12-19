import { officePreviewKind } from "@t3tools/shared/filePreview";

import type { RightPanelSurface } from "../../rightPanelStore";

/**
 * Bound mounted Office previews kept alive across right-panel tab switches.
 * Each preview can hold a layout worker whose memory is only freed on termination.
 */
export const MAX_CACHED_OFFICE_SURFACES = 3;

export type OfficeFileSurface = Extract<RightPanelSurface, { kind: "file" }>;

export interface OfficeSurfaceCacheEntry {
  readonly id: string;
  readonly lastUsed: number;
}

export interface OfficeSurfaceCacheState {
  readonly scopeKey: string;
  readonly seq: number;
  readonly entries: ReadonlyArray<OfficeSurfaceCacheEntry>;
}

export function isOfficeFileSurface(surface: RightPanelSurface): surface is OfficeFileSurface {
  if (surface.kind !== "file") return false;
  if (surface.attachment) {
    return officePreviewKind(surface.attachment) !== null;
  }
  if (surface.relativePath.endsWith("/") || surface.relativePath.endsWith("\\")) {
    return false;
  }
  return officePreviewKind({ name: surface.relativePath }) !== null;
}

export function canRenderOfficeFileSurface(
  surface: OfficeFileSurface,
  projectName: string | null,
  workspaceRoot: string | undefined,
): boolean {
  return surface.attachment !== undefined || (projectName !== null && Boolean(workspaceRoot));
}

/**
 * Reconciles the bounded LRU cache of open Office file surfaces while preserving insertion order
 * in `entries` so React never reorders sibling DOM nodes and resets scroll positions.
 */
export function reconcileOfficeSurfaceCache(
  state: OfficeSurfaceCacheState,
  scopeKey: string,
  openOfficeSurfaceIds: { has(id: string): boolean },
  activeOfficeSurfaceId: string | null,
  maxEntries: number = MAX_CACHED_OFFICE_SURFACES,
): OfficeSurfaceCacheState {
  const validActiveId =
    activeOfficeSurfaceId !== null && openOfficeSurfaceIds.has(activeOfficeSurfaceId)
      ? activeOfficeSurfaceId
      : null;

  if (state.scopeKey !== scopeKey) {
    return {
      scopeKey,
      seq: validActiveId === null ? 0 : 1,
      entries: validActiveId === null ? [] : [{ id: validActiveId, lastUsed: 1 }],
    };
  }

  let changed = false;
  const retained: OfficeSurfaceCacheEntry[] = [];
  for (const entry of state.entries) {
    if (openOfficeSurfaceIds.has(entry.id)) {
      retained.push(entry);
    } else {
      changed = true;
    }
  }

  if (validActiveId === null) {
    return changed ? { ...state, entries: retained } : state;
  }

  const activeIndex = retained.findIndex((entry) => entry.id === validActiveId);
  if (activeIndex >= 0) {
    const existing = retained[activeIndex]!;
    if (!changed && existing.lastUsed === state.seq) {
      return state;
    }
    const nextSeq = state.seq + 1;
    return {
      scopeKey,
      seq: nextSeq,
      entries: retained.map((entry, index) =>
        index === activeIndex ? { id: entry.id, lastUsed: nextSeq } : entry,
      ),
    };
  }

  const nextSeq = state.seq + 1;
  const bounded = retained.slice();
  const cap = Math.max(1, maxEntries);
  while (bounded.length >= cap) {
    let oldestIndex = 0;
    for (let index = 1; index < bounded.length; index += 1) {
      if (bounded[index]!.lastUsed < bounded[oldestIndex]!.lastUsed) {
        oldestIndex = index;
      }
    }
    bounded.splice(oldestIndex, 1);
  }
  bounded.push({ id: validActiveId, lastUsed: nextSeq });

  return {
    scopeKey,
    seq: nextSeq,
    entries: bounded,
  };
}

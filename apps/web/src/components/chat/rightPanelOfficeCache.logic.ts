import { officePreviewKind } from "@t3tools/shared/filePreview";

import type { RightPanelSurface } from "../../rightPanelStore";

/**
 * Bound mounted Office previews kept alive across right-panel tab switches.
 * Each preview can hold a layout worker whose memory is only freed on termination.
 */
const MAX_CACHED_OFFICE_PREVIEWS = 3;

type OfficeFileSurface = Extract<RightPanelSurface, { kind: "file" }>;

interface OfficeSurfaceCacheEntry {
  readonly id: string;
  readonly lastUsed: number;
}

export interface OfficeSurfaceCacheState {
  readonly scopeKey: string;
  readonly seq: number;
  readonly entries: ReadonlyArray<OfficeSurfaceCacheEntry>;
}

export function isCacheableOfficePath(relativePath: string): boolean {
  if (relativePath.endsWith("/") || relativePath.endsWith("\\")) {
    return false;
  }
  const kind = officePreviewKind({ name: relativePath });
  // EPUB viewers can play narration or embedded media audio, so switching away must unmount them.
  return kind !== null && kind !== "epub";
}

export function isOfficeFileSurface(surface: RightPanelSurface): surface is OfficeFileSurface {
  if (surface.kind !== "file" || surface.attachment || surface.folderTrail !== undefined) {
    return false;
  }
  return isCacheableOfficePath(surface.relativePath);
}

/**
 * Reconciles the bounded LRU cache of open Office previews while preserving insertion order
 * in `entries` so React never reorders sibling DOM nodes and resets scroll positions.
 */
export function reconcileOfficeSurfaceCache(
  state: OfficeSurfaceCacheState,
  scopeKey: string,
  openOfficeSurfaceIds: { has(id: string): boolean },
  activeOfficeSurfaceId: string | null,
  maxEntries: number = MAX_CACHED_OFFICE_PREVIEWS,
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

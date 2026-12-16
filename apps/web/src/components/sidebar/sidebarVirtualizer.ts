import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { observeResize } from "~/lib/observeResize";
import { useStableCallback } from "../../hooks/useStableCallback";

export const SIDEBAR_VIRTUALIZATION_THRESHOLD = 60;
export const SIDEBAR_LIST_GAP_PX = 1;
const SIDEBAR_VIRTUAL_OVERSCAN_PX = 540;
const SIDEBAR_VIRTUAL_MIN_BUFFER_PX = 60;
const DEFAULT_VIEWPORT_HEIGHT_PX = 720;
const DEFAULT_INITIAL_END_INDEX = 20;

interface SidebarVirtualRange {
  readonly startIndex: number;
  readonly endIndex: number;
}

type SidebarVirtualSegment =
  | { readonly kind: "item"; readonly index: number }
  | { readonly kind: "spacer"; readonly key: string; readonly height: number };

export interface SidebarVirtualItemDescriptor {
  readonly key: string;
  readonly rowId?: string | undefined;
  readonly parentRowId?: string | undefined;
  readonly estimatedStride: number;
  /** Shared layout kind so unmeasured rows inherit the real measured height of siblings. */
  readonly strideGroup?: string | undefined;
  readonly strideMode?: "default" | "drag-boundary" | "zero-marker" | "folder-header";
}

export interface SidebarMeasuredStride {
  readonly stride: number;
  readonly strideGroup: string | undefined;
}

interface SidebarVirtualizerSnapshot {
  readonly measuredStrides: ReadonlyMap<string, SidebarMeasuredStride>;
  readonly groupStrides: ReadonlyMap<string, number>;
  readonly windowRange: SidebarVirtualRange;
}

const EMPTY_MEASURED_STRIDES: ReadonlyMap<string, SidebarMeasuredStride> = new Map();
const EMPTY_GROUP_STRIDES: ReadonlyMap<string, number> = new Map();

function createSidebarVirtualizerStore() {
  let snapshot: SidebarVirtualizerSnapshot = {
    measuredStrides: EMPTY_MEASURED_STRIDES,
    groupStrides: EMPTY_GROUP_STRIDES,
    windowRange: { startIndex: 0, endIndex: DEFAULT_INITIAL_END_INDEX },
  };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    setMeasurements: (
      measuredStrides: ReadonlyMap<string, SidebarMeasuredStride>,
      groupStrides: ReadonlyMap<string, number>,
    ) => {
      snapshot = { ...snapshot, measuredStrides, groupStrides };
      emit();
    },
    setWindowRange: (windowRange: SidebarVirtualRange) => {
      if (
        snapshot.windowRange.startIndex === windowRange.startIndex &&
        snapshot.windowRange.endIndex === windowRange.endIndex
      ) {
        return;
      }
      snapshot = { ...snapshot, windowRange };
      emit();
    },
  };
}

/** Prefix sums of item vertical strides (`offsets[i]` = top of item `i`, `offsets[N]` = total). */
export function computeVirtualOffsets(
  items: ReadonlyArray<
    Pick<SidebarVirtualItemDescriptor, "key" | "estimatedStride" | "strideGroup">
  >,
  measuredStrides: ReadonlyMap<string, SidebarMeasuredStride>,
  groupStrides: ReadonlyMap<string, number> = EMPTY_GROUP_STRIDES,
): number[] {
  const count = items.length;
  const offsets = new Array<number>(count + 1);
  offsets[0] = 0;
  const hasMeasured = measuredStrides.size > 0;
  const hasGroups = groupStrides.size > 0;
  let total = 0;
  let lastGroup: string | undefined;
  let lastGroupStride: number | undefined;
  for (let i = 0; i < count; i += 1) {
    const item = items[i]!;
    let stride: number | undefined;
    if (hasMeasured) {
      const cached = measuredStrides.get(item.key);
      if (cached !== undefined && cached.strideGroup === item.strideGroup) {
        stride = cached.stride;
      }
    }
    if (stride === undefined) {
      const group = item.strideGroup;
      if (hasGroups && group !== undefined) {
        if (group !== lastGroup) {
          lastGroup = group;
          lastGroupStride = groupStrides.get(group);
        }
        stride = lastGroupStride;
      }
      stride ??= item.estimatedStride;
    }
    total += stride;
    offsets[i + 1] = total;
  }
  return offsets;
}

function lowerBoundOffset(offsets: readonly number[], targetPx: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= targetPx) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findVisibleVirtualRange(
  offsets: readonly number[],
  scrollOffset: number,
  viewportHeight: number,
  overscanPx: number = SIDEBAR_VIRTUAL_OVERSCAN_PX,
): SidebarVirtualRange {
  const count = offsets.length - 1;
  if (count <= 0) return { startIndex: 0, endIndex: -1 };
  const topEdge = Math.max(0, scrollOffset - overscanPx);
  const bottomEdge = scrollOffset + Math.max(viewportHeight, 1) + overscanPx;
  const startIndex = Math.min(lowerBoundOffset(offsets, topEdge), count - 1);
  const endIndex = Math.min(lowerBoundOffset(offsets, bottomEdge), count - 1);
  return { startIndex, endIndex: Math.max(startIndex, endIndex) };
}

/** True when scrolling pushed the viewport within `minBufferPx` of the currently mounted window. */
function shouldUpdateVirtualRange(
  offsets: readonly number[],
  range: SidebarVirtualRange,
  scrollOffset: number,
  viewportHeight: number,
  minBufferPx: number = SIDEBAR_VIRTUAL_MIN_BUFFER_PX,
): boolean {
  const count = offsets.length - 1;
  if (count <= 0) return false;
  const startIndex = Math.max(0, Math.min(range.startIndex, count - 1));
  const endIndex = Math.max(startIndex, Math.min(range.endIndex, count - 1));
  const topOk = startIndex === 0 || offsets[startIndex]! <= scrollOffset - minBufferPx;
  const bottomOk =
    endIndex >= count - 1 ||
    offsets[endIndex + 1]! >= scrollOffset + Math.max(viewportHeight, 1) + minBufferPx;
  return !topOk || !bottomOk;
}

/**
 * Turns a visible window plus pinned indices into direct `<li>` item runs separated by flow
 * spacers whose heights preserve exact `offsetTop` geometry across a `flex-col gap-px` list.
 */
export function buildVirtualSegments(
  offsets: readonly number[],
  startIndex: number,
  endIndex: number,
  pinnedIndices: readonly number[],
  gapPx: number = SIDEBAR_LIST_GAP_PX,
): SidebarVirtualSegment[] {
  const count = offsets.length - 1;
  if (count <= 0) return [];
  const clampedStart = Math.max(0, Math.min(startIndex, count - 1));
  const clampedEnd = Math.max(clampedStart, Math.min(endIndex, count - 1));

  let beforePinned: number[] | null = null;
  let afterPinned: number[] | null = null;
  for (let i = 0; i < pinnedIndices.length; i += 1) {
    const pinned = pinnedIndices[i]!;
    if (pinned < 0 || pinned >= count) continue;
    if (pinned < clampedStart) {
      if (beforePinned === null) beforePinned = [pinned];
      else beforePinned.push(pinned);
    } else if (pinned > clampedEnd) {
      if (afterPinned === null) afterPinned = [pinned];
      else afterPinned.push(pinned);
    }
  }
  if (beforePinned !== null && beforePinned.length > 1) beforePinned.sort((a, b) => a - b);
  if (afterPinned !== null && afterPinned.length > 1) afterPinned.sort((a, b) => a - b);

  const segments: SidebarVirtualSegment[] = [];
  let cursor = 0;
  let beforeSpacerSlot = 0;
  let afterSpacerSlot = 0;
  if (beforePinned !== null) {
    for (let i = 0; i < beforePinned.length; i += 1) {
      const index = beforePinned[i]!;
      if (index < cursor) continue;
      if (index > cursor) {
        const height = offsets[index]! - offsets[cursor]! - gapPx;
        if (height > 0) {
          segments.push({ kind: "spacer", key: `__vspacer:before:${beforeSpacerSlot++}`, height });
        }
      }
      segments.push({ kind: "item", index });
      cursor = index + 1;
    }
  }
  if (clampedStart > cursor) {
    const height = offsets[clampedStart]! - offsets[cursor]! - gapPx;
    if (height > 0) {
      segments.push({ kind: "spacer", key: `__vspacer:before:${beforeSpacerSlot++}`, height });
    }
  }
  for (let index = clampedStart; index <= clampedEnd; index += 1) {
    segments.push({ kind: "item", index });
  }
  cursor = clampedEnd + 1;
  if (afterPinned !== null) {
    for (let i = 0; i < afterPinned.length; i += 1) {
      const index = afterPinned[i]!;
      if (index < cursor) continue;
      if (index > cursor) {
        const height = offsets[index]! - offsets[cursor]! - gapPx;
        if (height > 0) {
          segments.push({ kind: "spacer", key: `__vspacer:after:${afterSpacerSlot++}`, height });
        }
      }
      segments.push({ kind: "item", index });
      cursor = index + 1;
    }
  }
  if (cursor < count) {
    const height = offsets[count]! - offsets[cursor]! - gapPx;
    if (height > 0) {
      segments.push({ kind: "spacer", key: `__vspacer:after:${afterSpacerSlot++}`, height });
    }
  }
  return segments;
}

function isVirtualListChild(child: Element): child is HTMLElement {
  if (!(child instanceof HTMLElement) || child.inert) return false;
  if (child.getAttribute("data-testid") === "sidebar-draft-divider") return false;
  if (child.firstElementChild?.getAttribute("data-testid") === "sidebar-draft-row") return false;
  return true;
}

function measureVirtualGeometryInViewport(list: HTMLUListElement, viewport: HTMLElement) {
  let firstVirtualChild: HTMLElement | null = null;
  for (const child of list.children) {
    if (!isVirtualListChild(child)) continue;
    firstVirtualChild = child;
    break;
  }
  const listTop =
    list.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
  return {
    listTop,
    virtualOrigin: listTop + (firstVirtualChild?.offsetTop ?? 0),
  };
}

export function useSidebarVirtualizer<TItem extends SidebarVirtualItemDescriptor>(input: {
  readonly items: readonly TItem[];
  readonly listRef: RefObject<HTMLUListElement | null>;
  readonly pinnedIndices: readonly number[];
  readonly enabled: boolean;
  readonly onWindowShift?: (() => void) | undefined;
  readonly onWindowCommit?: (() => void) | undefined;
}) {
  const { items, listRef, pinnedIndices, enabled, onWindowShift, onWindowCommit } = input;
  const [store] = useState(createSidebarVirtualizerStore);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { measuredStrides, groupStrides, windowRange } = snapshot;

  const offsets = enabled ? computeVirtualOffsets(items, measuredStrides, groupStrides) : null;
  const segments =
    enabled && offsets !== null
      ? buildVirtualSegments(
          offsets,
          windowRange.startIndex,
          windowRange.endIndex,
          pinnedIndices,
          SIDEBAR_LIST_GAP_PX,
        )
      : null;

  const offsetsRef = useRef<number[] | null>(null);
  const segmentsRef = useRef<SidebarVirtualSegment[] | null>(segments);
  const itemsRef = useRef<readonly TItem[]>(items);
  const rangeRef = useRef<SidebarVirtualRange>(windowRange);
  const enabledRef = useRef(enabled);
  const virtualOriginRef = useRef(0);
  const pendingScrollAnchorRef = useRef<{
    readonly element: HTMLElement;
    readonly viewportOffset: number;
  } | null>(null);
  const lastSnapshotRef = useRef(snapshot);
  const lastItemsRef = useRef(items);
  const lastSegmentsRef = useRef(segments);
  const onWindowShiftStable = useStableCallback(() => onWindowShift?.());
  const onWindowCommitStable = useStableCallback(() => onWindowCommit?.());

  const measureAndSync = useStableCallback(() => {
    const currentOffsets = offsetsRef.current;
    const currentSegments = segmentsRef.current;
    const currentItems = itemsRef.current;
    const currentRange = rangeRef.current;
    if (!enabledRef.current || currentOffsets === null || currentSegments === null) return;
    const list = listRef.current;
    const viewport = list?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
    if (!list || !viewport || list.getClientRects().length === 0) return;

    const { listTop, virtualOrigin } = measureVirtualGeometryInViewport(list, viewport);
    virtualOriginRef.current = virtualOrigin;
    const scrollOffset = Math.max(0, viewport.scrollTop - virtualOrigin);
    const viewportHeight = viewport.clientHeight || DEFAULT_VIEWPORT_HEIGHT_PX;
    const visibleTopInList = viewport.scrollTop - listTop;
    const visibleBottomInList = visibleTopInList + viewportHeight;
    let scale: number | null = null;
    const { measuredStrides: curMeasured, groupStrides: curGroups } = store.getSnapshot();

    const mountedElements: HTMLElement[] = [];
    for (const child of list.children) {
      if (!isVirtualListChild(child)) continue;
      mountedElements.push(child);
    }

    if (mountedElements.length === currentSegments.length) {
      let updates: Map<string, SidebarMeasuredStride> | null = null;
      let groupUpdates: Map<string, number> | null = null;
      let firstVisibleAnchor: {
        readonly element: HTMLElement;
        readonly viewportOffset: number;
      } | null = null;
      for (let i = 0; i < currentSegments.length; i += 1) {
        const segment = currentSegments[i]!;
        if (segment.kind !== "item") continue;
        const entry = currentItems[segment.index];
        if (
          entry === undefined ||
          entry.strideMode === "zero-marker" ||
          entry.strideMode === "drag-boundary"
        ) {
          continue;
        }
        const element = mountedElements[i]!;
        const top = element.offsetTop;
        const height = element.offsetHeight;
        // Rows use content-visibility:auto, so offscreen overscan items report intrinsic hints
        // rather than painted heights; measure only rows intersecting the visible viewport.
        if (top + height <= visibleTopInList || top >= visibleBottomInList) {
          continue;
        }
        if (firstVisibleAnchor === null && viewport.scrollTop > 0) {
          firstVisibleAnchor = {
            element,
            viewportOffset: top - viewport.scrollTop,
          };
        }
        let measured: number;
        if (entry.strideMode === "folder-header") {
          if (scale === null) {
            const rootFontSize = Number.parseFloat(
              getComputedStyle(document.documentElement).fontSize,
            );
            scale = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize / 16 : 1;
          }
          measured = height + (segment.index > 0 ? Math.round(8 * scale) : 0) + SIDEBAR_LIST_GAP_PX;
        } else {
          measured = height + SIDEBAR_LIST_GAP_PX;
        }
        if (
          entry.strideGroup !== undefined &&
          !curGroups.has(entry.strideGroup) &&
          !(groupUpdates !== null && groupUpdates.has(entry.strideGroup)) &&
          measured > SIDEBAR_LIST_GAP_PX
        ) {
          if (groupUpdates === null) groupUpdates = new Map(curGroups);
          groupUpdates.set(entry.strideGroup, measured);
        }
        const effectiveGroupStride =
          entry.strideGroup !== undefined
            ? (groupUpdates?.get(entry.strideGroup) ?? curGroups.get(entry.strideGroup))
            : undefined;
        const cached = curMeasured.get(entry.key);
        const previousMeasured =
          cached !== undefined && cached.strideGroup === entry.strideGroup
            ? cached.stride
            : undefined;
        const previous =
          previousMeasured ??
          (entry.strideGroup !== undefined ? curGroups.get(entry.strideGroup) : undefined) ??
          entry.estimatedStride;
        const expected = effectiveGroupStride ?? entry.estimatedStride;
        if (Math.abs(measured - previous) >= 1) {
          // Only store per-item overrides when an item diverges from its learned group stride.
          if (Math.abs(measured - expected) >= 1 || previousMeasured !== undefined) {
            if (updates === null) updates = new Map(curMeasured);
            if (Math.abs(measured - expected) < 1) updates.delete(entry.key);
            else updates.set(entry.key, { stride: measured, strideGroup: entry.strideGroup });
          }
        }
      }
      if (updates !== null || groupUpdates !== null) {
        // Re-anchor the first visible row after the spacer heights commit so group stride
        // updates never shift rows in an overflow-anchor:none scroll container.
        if (firstVisibleAnchor !== null) {
          pendingScrollAnchorRef.current = firstVisibleAnchor;
        }
        // Keep the map bounded when scopes change across very large histories.
        if (updates !== null && updates.size > currentItems.length * 2 + 256) {
          const activeKeys = new Set(currentItems.map((item) => item.key));
          for (const key of updates.keys()) {
            if (!activeKeys.has(key)) updates.delete(key);
          }
        }
        store.setMeasurements(updates ?? curMeasured, groupUpdates ?? curGroups);
        return;
      }
    }

    if (shouldUpdateVirtualRange(currentOffsets, currentRange, scrollOffset, viewportHeight)) {
      const next = findVisibleVirtualRange(currentOffsets, scrollOffset, viewportHeight);
      if (next.startIndex !== currentRange.startIndex || next.endIndex !== currentRange.endIndex) {
        rangeRef.current = next;
        onWindowShiftStable();
        store.setWindowRange(next);
      }
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures mounted virtual rows against real layout heights and syncs range to viewport
  useLayoutEffect(() => {
    offsetsRef.current = offsets;
    segmentsRef.current = segments;
    itemsRef.current = items;
    rangeRef.current = windowRange;
    enabledRef.current = enabled;

    const anchor = pendingScrollAnchorRef.current;
    pendingScrollAnchorRef.current = null;
    if (anchor !== null && anchor.element.isConnected) {
      const viewport =
        listRef.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
      if (viewport) {
        const targetScrollTop = Math.max(0, anchor.element.offsetTop - anchor.viewportOffset);
        if (Math.abs(viewport.scrollTop - targetScrollTop) >= 1) {
          viewport.scrollTop = targetScrollTop;
        }
      }
    }

    const virtualOnlyCommit =
      lastSnapshotRef.current !== snapshot ||
      (lastItemsRef.current === items && lastSegmentsRef.current !== segments);
    lastSnapshotRef.current = snapshot;
    lastItemsRef.current = items;
    lastSegmentsRef.current = segments;
    if (virtualOnlyCommit) {
      onWindowCommitStable();
    }

    measureAndSync();
  }, [
    enabled,
    items,
    listRef,
    measureAndSync,
    offsets,
    onWindowCommitStable,
    segments,
    snapshot,
    windowRange,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to scroll and viewport resize on the sidebar scroll viewport while virtualized
  useEffect(() => {
    if (!enabled) return;
    // Parent ref callbacks attach after child layout effects on initial mount, so measure once here too.
    measureAndSync();
    const list = listRef.current;
    const viewport = list?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
    if (!list || !viewport) return;

    const syncFromViewport = () => {
      const currentOffsets = offsetsRef.current;
      if (!enabledRef.current || currentOffsets === null) return;
      const scrollOffset = Math.max(0, viewport.scrollTop - virtualOriginRef.current);
      const viewportHeight = viewport.clientHeight || DEFAULT_VIEWPORT_HEIGHT_PX;
      if (
        !shouldUpdateVirtualRange(currentOffsets, rangeRef.current, scrollOffset, viewportHeight)
      ) {
        return;
      }
      const next = findVisibleVirtualRange(currentOffsets, scrollOffset, viewportHeight);
      if (
        next.startIndex !== rangeRef.current.startIndex ||
        next.endIndex !== rangeRef.current.endIndex
      ) {
        rangeRef.current = next;
        onWindowShiftStable();
        store.setWindowRange(next);
      }
    };

    let lastObservedWidth = viewport.clientWidth;
    const onViewportResize = (entries: readonly ResizeObserverEntry[]) => {
      const nextWidth = entries.at(-1)?.contentRect.width ?? viewport.clientWidth;
      if (Math.abs(nextWidth - lastObservedWidth) >= 0.5) {
        lastObservedWidth = nextWidth;
        measureAndSync();
        return;
      }
      syncFromViewport();
    };

    viewport.addEventListener("scroll", syncFromViewport, { passive: true });
    const stopObservingResize = observeResize(viewport, onViewportResize);
    return () => {
      viewport.removeEventListener("scroll", syncFromViewport);
      stopObservingResize();
    };
  }, [enabled, listRef, measureAndSync, onWindowShiftStable, store]);

  const revealRow = useStableCallback((rowId: string, onMounted: (row: HTMLElement) => void) => {
    const list = listRef.current;
    if (!list) return;
    const existing = list.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(rowId)}"]`);
    if (existing) {
      onMounted(existing);
      return;
    }
    const currentOffsets = offsetsRef.current;
    const currentItems = itemsRef.current;
    if (!enabledRef.current || currentOffsets === null) return;
    const index = currentItems.findIndex((item) => item.rowId === rowId);
    if (index < 0) return;

    const viewport = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (viewport) {
      const { virtualOrigin: origin } = measureVirtualGeometryInViewport(list, viewport);
      virtualOriginRef.current = origin;
      const itemTop = origin + currentOffsets[index]!;
      const itemBottom = origin + currentOffsets[index + 1]!;
      const viewTop = viewport.scrollTop;
      const viewHeight = viewport.clientHeight || DEFAULT_VIEWPORT_HEIGHT_PX;
      const viewBottom = viewTop + viewHeight;
      if (itemTop < viewTop) {
        viewport.scrollTop = itemTop;
      } else if (itemBottom > viewBottom) {
        viewport.scrollTop = Math.max(0, itemBottom - viewHeight);
      }
      const nextScrollOffset = Math.max(0, viewport.scrollTop - origin);
      const rawRange = findVisibleVirtualRange(currentOffsets, nextScrollOffset, viewHeight);
      const nextRange = {
        startIndex: Math.min(rawRange.startIndex, index),
        endIndex: Math.max(rawRange.endIndex, index),
      };
      onWindowShiftStable();
      rangeRef.current = nextRange;
      flushSync(() => {
        store.setWindowRange(nextRange);
      });
    } else {
      const nextRange = {
        startIndex: Math.min(rangeRef.current.startIndex, index),
        endIndex: Math.max(rangeRef.current.endIndex, index),
      };
      onWindowShiftStable();
      rangeRef.current = nextRange;
      flushSync(() => {
        store.setWindowRange(nextRange);
      });
    }
    const mounted = list.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(rowId)}"]`);
    if (mounted) onMounted(mounted);
  });

  const strideAt = useStableCallback((index: number) => {
    const current = offsetsRef.current;
    if (current === null || index < 0 || index >= current.length - 1) return undefined;
    return current[index + 1]! - current[index]!;
  });

  return {
    virtualized: enabled,
    segments,
    revealRow,
    strideAt,
  };
}

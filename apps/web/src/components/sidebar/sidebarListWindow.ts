import {
  startTransition,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import { observeResize } from "~/lib/observeResize";
import type { SidebarTreeVirtualizer } from "~/lib/sidebarTree";

const SIDEBAR_WINDOW_OVERSCAN_PX = 480;
const SIDEBAR_SCROLL_BUCKET_PX = 160;
const DEFAULT_VIEWPORT_HEIGHT_PX = 900;
const ESTIMATED_CHROME_HEIGHT_PX = 140;
const ROW_GAP_PX = 1;

export interface SidebarWindowEntry {
  readonly key: string;
  readonly rowId?: string;
  readonly sortableId?: string;
  readonly estimatedHeightPx: number;
  readonly gapAfterPx: number;
  readonly pinned?: boolean;
  readonly groupId?: string;
}

export type SidebarWindowSegment =
  | { readonly kind: "item"; readonly key: string }
  | { readonly kind: "spacer"; readonly key: string; readonly heightPx: number };

export interface SidebarWindowPlan {
  readonly segments: ReadonlyArray<SidebarWindowSegment>;
  readonly mountedKeys: ReadonlySet<string>;
  readonly mountedSortableIds: string[];
  readonly mountedSortableIdsKey: string;
  readonly heightBySortableId: ReadonlyMap<string, number>;
  readonly offsets: ReadonlyArray<{
    readonly top: number;
    readonly bottom: number;
    readonly height: number;
  }>;
  readonly indexByRowId: ReadonlyMap<string, number>;
  readonly navigableRowIds: readonly string[];
  readonly totalHeightPx: number;
  readonly windowSignature: string;
}

export function computeSidebarWindowPlan(input: {
  readonly entries: ReadonlyArray<SidebarWindowEntry>;
  readonly measuredHeights: ReadonlyMap<string, number>;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly overscanPx?: number;
  readonly forceMountedKeys?: ReadonlySet<string>;
  readonly forceMountedRowIds?: ReadonlySet<string>;
}): SidebarWindowPlan {
  const {
    entries,
    measuredHeights,
    scrollTop,
    viewportHeight,
    forceMountedKeys,
    forceMountedRowIds,
  } = input;
  const overscanPx = input.overscanPx ?? SIDEBAR_WINDOW_OVERSCAN_PX;
  const windowTop = Math.max(0, scrollTop - overscanPx);
  const windowBottom = scrollTop + viewportHeight + overscanPx;

  const offsets: { readonly top: number; readonly bottom: number; readonly height: number }[] = [];
  const indexByRowId = new Map<string, number>();
  const navigableRowIds: string[] = [];
  const heightBySortableId = new Map<string, number>();

  let cursor = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const height = measuredHeights.get(entry.key) ?? entry.estimatedHeightPx;
    const top = cursor;
    const bottom = top + height;
    offsets.push({ top, bottom, height });
    if (entry.rowId !== undefined) {
      indexByRowId.set(entry.rowId, i);
      navigableRowIds.push(entry.rowId);
    }
    if (entry.sortableId !== undefined) heightBySortableId.set(entry.sortableId, height);
    cursor = bottom + entry.gapAfterPx;
  }

  const mounted = new Array<boolean>(entries.length).fill(false);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const offset = offsets[i]!;
    if (
      entry.pinned === true ||
      forceMountedKeys?.has(entry.key) === true ||
      (entry.rowId !== undefined && forceMountedRowIds?.has(entry.rowId) === true) ||
      (offset.bottom >= windowTop && offset.top <= windowBottom)
    ) {
      mounted[i] = true;
    }
  }

  // Keep a group's heading mounted when the visible window starts mid-group.
  for (let i = 1; i < entries.length; i += 1) {
    if (!mounted[i] || mounted[i - 1] || entries[i]!.groupId === undefined) continue;
    const groupId = entries[i]!.groupId;
    for (let j = i - 1; j >= 0 && entries[j]!.groupId === groupId; j -= 1) {
      if (entries[j]!.rowId?.startsWith("group:")) {
        mounted[j] = true;
        break;
      }
    }
  }

  const segments: SidebarWindowSegment[] = [];
  const mountedKeys = new Set<string>();
  const mountedSortableIds: string[] = [];
  const signatureParts: string[] = [];

  for (let i = 0; i < entries.length;) {
    if (mounted[i]) {
      const entry = entries[i]!;
      segments.push({ kind: "item", key: entry.key });
      mountedKeys.add(entry.key);
      if (entry.sortableId !== undefined) mountedSortableIds.push(entry.sortableId);
      signatureParts.push(entry.key);
      i += 1;
      continue;
    }
    const start = i;
    let runHeight = 0;
    while (i < entries.length && !mounted[i]) {
      runHeight += offsets[i]!.height + entries[i]!.gapAfterPx;
      i += 1;
    }
    const spacerKey = `spacer:${entries[start]!.key}`;
    segments.push({
      kind: "spacer",
      key: spacerKey,
      heightPx: Math.max(0, runHeight - ROW_GAP_PX),
    });
    signatureParts.push(`${spacerKey}:${i - start}`);
  }

  return {
    segments,
    mountedKeys,
    mountedSortableIds,
    mountedSortableIdsKey: mountedSortableIds.join("\n"),
    heightBySortableId,
    offsets,
    indexByRowId,
    navigableRowIds,
    totalHeightPx: offsets.at(-1)?.bottom ?? 0,
    windowSignature: signatureParts.join("\n"),
  };
}

function initialViewportHeight(): number {
  return typeof window !== "undefined" && window.innerHeight > 0
    ? Math.max(240, window.innerHeight - ESTIMATED_CHROME_HEIGHT_PX)
    : DEFAULT_VIEWPORT_HEIGHT_PX;
}

function nearestScrollTop(
  currentScrollTop: number,
  viewportHeight: number,
  targetTop: number,
  targetBottom: number,
): number {
  if (targetTop < currentScrollTop) return Math.max(0, targetTop);
  if (targetBottom > currentScrollTop + viewportHeight) {
    return Math.max(0, targetBottom - viewportHeight);
  }
  return currentScrollTop;
}

export function useSidebarListWindow(input: {
  readonly entries: ReadonlyArray<SidebarWindowEntry>;
  readonly layoutResetKey: string;
  readonly listRef: RefObject<HTMLUListElement | null>;
  readonly forceMountedKeys?: ReadonlySet<string>;
  readonly revealRowId: string | null;
  readonly revealPending: boolean;
  readonly onScrollWindowChange?: () => void;
}) {
  const {
    entries,
    layoutResetKey,
    listRef,
    forceMountedKeys,
    revealRowId,
    revealPending,
    onScrollWindowChange,
  } = input;

  const [viewportMetrics, setViewportMetrics] = useState(() => ({
    scrollTop: 0,
    viewportHeight: initialViewportHeight(),
  }));
  const [measuredState, setMeasuredState] = useState<{
    readonly resetKey: string;
    readonly heights: ReadonlyMap<string, number>;
  }>(() => ({ resetKey: layoutResetKey, heights: new Map() }));
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [overscanReady, setOverscanReady] = useState(false);
  const mountRevealDoneRef = useRef(false);
  const revealedPendingRowIdRef = useRef<string | null>(null);

  const measuredHeights =
    measuredState.resetKey === layoutResetKey ? measuredState.heights : new Map<string, number>();
  if (measuredState.resetKey !== layoutResetKey) {
    setMeasuredState({ resetKey: layoutResetKey, heights: new Map() });
  }

  const plan = computeSidebarWindowPlan({
    entries,
    measuredHeights,
    scrollTop: viewportMetrics.scrollTop,
    viewportHeight: viewportMetrics.viewportHeight,
    overscanPx: overscanReady ? SIDEBAR_WINDOW_OVERSCAN_PX : 0,
    ...(forceMountedKeys ? { forceMountedKeys } : {}),
    ...(focusedRowId === null ? {} : { forceMountedRowIds: new Set([focusedRowId]) }),
  });

  const [stableSortableIds, setStableSortableIds] = useState(() => ({
    key: plan.mountedSortableIdsKey,
    ids: plan.mountedSortableIds,
  }));
  let mountedSortableIds = stableSortableIds.ids;
  if (stableSortableIds.key !== plan.mountedSortableIdsKey) {
    mountedSortableIds = plan.mountedSortableIds;
    setStableSortableIds({ key: plan.mountedSortableIdsKey, ids: plan.mountedSortableIds });
  }

  const planRef = useRef(plan);
  const entriesRef = useRef(entries);
  const viewportMetricsRef = useRef(viewportMetrics);
  const onScrollWindowChangeRef = useRef(onScrollWindowChange);
  const previousWindowSignatureRef = useRef(plan.windowSignature);
  const lastScrollTriggerRef = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes latest window plan to refs read by scroll, focus, and keyboard callbacks
  useLayoutEffect(() => {
    planRef.current = plan;
    entriesRef.current = entries;
    viewportMetricsRef.current = viewportMetrics;
    onScrollWindowChangeRef.current = onScrollWindowChange;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to DOM focusin/focusout so a keyboard-focused row stays mounted offscreen
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const onFocusIn = (event: FocusEvent) => {
      const row =
        event.target instanceof HTMLElement
          ? event.target.closest<HTMLElement>("[data-sidebar-row]")
          : null;
      setFocusedRowId(row && list.contains(row) ? (row.dataset.sidebarRow ?? null) : null);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && list.contains(event.relatedTarget)) return;
      setFocusedRowId(null);
    };
    list.addEventListener("focusin", onFocusIn);
    list.addEventListener("focusout", onFocusOut);
    return () => {
      list.removeEventListener("focusin", onFocusIn);
      list.removeEventListener("focusout", onFocusOut);
    };
  }, [listRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defers offscreen overscan rows until after the first visible frame paints
  useEffect(() => {
    if (overscanReady) return;
    const frameId = requestAnimationFrame(() => startTransition(() => setOverscanReady(true)));
    return () => cancelAnimationFrame(frameId);
  }, [overscanReady]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes visible window bounds with ScrollArea viewport scroll and resize events
  useLayoutEffect(() => {
    const list = listRef.current;
    const viewport = list?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!list || !viewport) return;

    let frameId: number | null = null;
    let pendingForce = false;
    const syncMetrics = (force: boolean, allowShrink: boolean) => {
      const nextScrollTop = Math.max(0, viewport.scrollTop - list.offsetTop);
      const nextHeight =
        viewport.clientHeight > 0 ? viewport.clientHeight : initialViewportHeight();
      const latest = viewportMetricsRef.current;
      if (
        !allowShrink &&
        latest.scrollTop === nextScrollTop &&
        nextHeight < latest.viewportHeight
      ) {
        scheduleSync(true);
        return;
      }
      setViewportMetrics((current) => {
        const atBoundary =
          nextScrollTop <= 0 ||
          viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 2;
        if (
          !force &&
          current.viewportHeight === nextHeight &&
          !atBoundary &&
          Math.abs(nextScrollTop - current.scrollTop) < SIDEBAR_SCROLL_BUCKET_PX
        ) {
          return current;
        }
        if (current.scrollTop === nextScrollTop && current.viewportHeight === nextHeight) {
          return current;
        }
        lastScrollTriggerRef.current = performance.now();
        return { scrollTop: nextScrollTop, viewportHeight: nextHeight };
      });
    };
    const scheduleSync = (force: boolean) => {
      if (force) pendingForce = true;
      if (frameId !== null) return;
      frameId = requestAnimationFrame(() => {
        frameId = null;
        const shouldForce = pendingForce;
        pendingForce = false;
        syncMetrics(shouldForce, true);
      });
    };

    syncMetrics(true, false);
    const onScroll = () => scheduleSync(false);
    viewport.addEventListener("scroll", onScroll, { passive: true });
    const stopResize = observeResize(viewport, () => scheduleSync(true));
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      viewport.removeEventListener("scroll", onScroll);
      stopResize();
    };
  }, [listRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- caches measured DOM row heights and anchors scrollTop above the viewport
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (
      previousWindowSignatureRef.current !== plan.windowSignature &&
      performance.now() - lastScrollTriggerRef.current < 250
    ) {
      onScrollWindowChangeRef.current?.();
    }
    previousWindowSignatureRef.current = plan.windowSignature;

    const viewport = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (viewport && viewport.clientHeight > viewportMetrics.viewportHeight) {
      const nextHeight = viewport.clientHeight;
      setViewportMetrics((current) =>
        current.viewportHeight >= nextHeight ? current : { ...current, viewportHeight: nextHeight },
      );
    }
    if (!overscanReady && viewportMetrics.scrollTop === 0) return;

    const viewportTop = viewport ? viewport.getBoundingClientRect().top : 0;
    let nextHeights: Map<string, number> | null = null;
    let aboveViewportDelta = 0;

    for (const child of list.children) {
      if (!(child instanceof HTMLElement) || child.dataset.sidebarSpacer !== undefined) continue;
      const rowId =
        child.dataset.threadItem ??
        child.querySelector<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRow;
      const entryIndex = rowId === undefined ? undefined : plan.indexByRowId.get(rowId);
      if (entryIndex === undefined) continue;
      const measured = Math.round(child.offsetHeight);
      if (measured <= 0) continue;
      const entry = entries[entryIndex]!;
      const previous = measuredHeights.get(entry.key) ?? entry.estimatedHeightPx;
      if (Math.abs(measured - previous) < 1) continue;
      if (nextHeights === null) nextHeights = new Map(measuredHeights);
      nextHeights.set(entry.key, measured);
      if (
        viewport &&
        viewport.scrollTop > 0 &&
        child.getBoundingClientRect().bottom <= viewportTop
      ) {
        aboveViewportDelta += measured - previous;
      }
    }

    if (nextHeights !== null) {
      const updated = nextHeights;
      if (viewport && aboveViewportDelta !== 0) {
        viewport.scrollTop += aboveViewportDelta;
        setMeasuredState({ resetKey: layoutResetKey, heights: updated });
      } else {
        startTransition(() => setMeasuredState({ resetKey: layoutResetKey, heights: updated }));
      }
    }
  }, [
    entries,
    layoutResetKey,
    listRef,
    measuredHeights,
    overscanReady,
    plan.indexByRowId,
    plan.windowSignature,
    viewportMetrics.scrollTop,
    viewportMetrics.viewportHeight,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the viewport to reveal an unmounted active route row
  useLayoutEffect(() => {
    if (!revealPending || revealRowId === null) {
      revealedPendingRowIdRef.current = null;
    }
    if (revealRowId === null) return;
    const needsPendingReveal = revealPending && revealedPendingRowIdRef.current !== revealRowId;
    if (!needsPendingReveal && mountRevealDoneRef.current) return;
    const index = plan.indexByRowId.get(revealRowId);
    const list = listRef.current;
    const viewport = list?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (index === undefined || !list || !viewport || viewport.clientHeight <= 0) return;

    const offset = plan.offsets[index]!;
    const absoluteTop = list.offsetTop + offset.top;
    const absoluteBottom = list.offsetTop + offset.bottom;
    mountRevealDoneRef.current = true;
    if (revealPending) {
      revealedPendingRowIdRef.current = revealRowId;
    }
    if (
      plan.mountedKeys.has(entries[index]!.key) &&
      absoluteTop >= viewport.scrollTop &&
      absoluteBottom <= viewport.scrollTop + viewport.clientHeight
    ) {
      return;
    }
    const nextTop = nearestScrollTop(
      viewport.scrollTop,
      viewport.clientHeight,
      absoluteTop,
      absoluteBottom,
    );
    if (Math.abs(nextTop - viewport.scrollTop) >= 1) {
      viewport.scrollTop = nextTop;
      lastScrollTriggerRef.current = performance.now();
      setViewportMetrics({
        scrollTop: Math.max(0, nextTop - list.offsetTop),
        viewportHeight: viewport.clientHeight,
      });
    }
  }, [entries, listRef, plan, revealPending, revealRowId]);

  const [treeVirtualizer] = useState<SidebarTreeVirtualizer>(() => {
    const revealRow = (rowId: string): boolean => {
      const currentPlan = planRef.current;
      const index = currentPlan.indexByRowId.get(rowId);
      const list = listRef.current;
      const viewport = list?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (index === undefined || !list || !viewport) return false;
      const viewportHeight =
        viewport.clientHeight > 0 ? viewport.clientHeight : initialViewportHeight();
      const offset = currentPlan.offsets[index]!;
      const nextTop = nearestScrollTop(
        viewport.scrollTop,
        viewportHeight,
        list.offsetTop + offset.top,
        list.offsetTop + offset.bottom,
      );
      if (Math.abs(nextTop - viewport.scrollTop) >= 1) viewport.scrollTop = nextTop;
      lastScrollTriggerRef.current = performance.now();
      setViewportMetrics({ scrollTop: Math.max(0, nextTop - list.offsetTop), viewportHeight });
      return true;
    };
    const revealIfUnmounted = (targetId: string | undefined): string | null => {
      if (targetId === undefined) return null;
      const currentPlan = planRef.current;
      const index = currentPlan.indexByRowId.get(targetId);
      if (index === undefined || currentPlan.mountedKeys.has(entriesRef.current[index]!.key)) {
        return null;
      }
      return revealRow(targetId) ? targetId : null;
    };
    return {
      revealRow,
      revealEdge: (edge) =>
        revealIfUnmounted(
          edge === "start"
            ? planRef.current.navigableRowIds[0]
            : planRef.current.navigableRowIds.at(-1),
        ),
      revealAdjacent: (rowId, direction) => {
        const ids = planRef.current.navigableRowIds;
        const pos = ids.indexOf(rowId);
        if (pos < 0) return null;
        const nextId = ids[Math.min(Math.max(pos + direction, 0), ids.length - 1)];
        return nextId === rowId ? null : revealIfUnmounted(nextId);
      },
    };
  });

  return { plan, mountedSortableIds, treeVirtualizer };
}

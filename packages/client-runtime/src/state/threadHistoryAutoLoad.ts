export type ThreadHistoryAutoLoadTarget =
  | { readonly kind: "top" }
  | { readonly kind: "gap"; readonly seamItemId: string };

export type ThreadHistoryAutoLoadDirection = "up" | "down";

export interface ThreadHistoryAutoLoadGap {
  readonly seamItemId: string;
  /** Offset along the scroll axis in the same coordinate space as `scrollOffset`. */
  readonly offset: number;
}

export interface ThreadHistoryAutoLoadBoundary {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** Identifier of the oldest loaded boundary item/cursor; changes on prepends, not live appends. */
  readonly leadingItemId: string | null;
  readonly gaps: ReadonlyArray<ThreadHistoryAutoLoadGap>;
}

export interface ThreadHistoryAutoLoadViewport {
  readonly scrollOffset: number;
  readonly viewportSize: number;
  readonly contentSize: number;
  readonly timestampMs: number;
  /** True during initial positioning, thread-switch restore, find navigation, or citation jumps. */
  readonly suppressed: boolean;
}

export interface ThreadHistoryScrollSample {
  readonly offset: number;
  readonly contentSize: number;
  readonly timestampMs: number;
  /** Smoothed velocity in px/s along the scroll axis (negative = up, positive = down). */
  readonly velocityPxPerSec: number;
}

export type ThreadHistoryAutoLoadState =
  | {
      readonly phase: "idle";
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "requesting";
      readonly target: ThreadHistoryAutoLoadTarget;
      readonly direction: ThreadHistoryAutoLoadDirection;
      readonly continueDirection: ThreadHistoryAutoLoadDirection | null;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly startedAtMs: number;
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "loading";
      readonly target: ThreadHistoryAutoLoadTarget;
      readonly direction: ThreadHistoryAutoLoadDirection;
      readonly continueDirection: ThreadHistoryAutoLoadDirection | null;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "settling";
      readonly direction: ThreadHistoryAutoLoadDirection;
      readonly continueDirection: ThreadHistoryAutoLoadDirection | null;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly startedAtMs: number;
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "paused-error";
      readonly lastScroll: ThreadHistoryScrollSample | null;
    };

export type ThreadHistoryAutoLoadEvent =
  | { readonly type: "reset" }
  | {
      readonly type: "scroll";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    }
  | {
      readonly type: "intent-up";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    }
  | {
      readonly type: "sync";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    }
  | {
      readonly type: "layout-settled";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    };

export type ThreadHistoryAutoLoadEffect = {
  readonly type: "load";
  readonly target: ThreadHistoryAutoLoadTarget;
};

export interface ThreadHistoryAutoLoadTransition {
  readonly state: ThreadHistoryAutoLoadState;
  readonly effect: ThreadHistoryAutoLoadEffect | null;
}

/**
 * Whether upward input should hold the next older page. A client keeps the cursor it last held
 * for, so repeated input asks once per page.
 */
export function shouldHoldEarlierPage(
  history: Pick<ThreadHistoryAutoLoadBoundary, "hasMoreHistory" | "loading" | "error"> & {
    readonly cursor?: string | null;
  },
  heldCursor: string | null,
): boolean {
  return (
    history.hasMoreHistory &&
    !history.loading &&
    history.error === null &&
    history.cursor != null &&
    history.cursor !== heldCursor
  );
}

const THREAD_HISTORY_PREFETCH_VIEWPORTS = 1.25;
const THREAD_HISTORY_MIN_PREFETCH_DISTANCE_PX = 700;
const THREAD_HISTORY_MAX_PREFETCH_VIEWPORTS = 3;
const THREAD_HISTORY_MAX_PREFETCH_DISTANCE_PX = 2_400;
const THREAD_HISTORY_MAX_SCROLL_PREFETCH_RATIO = 0.65;
const THREAD_HISTORY_VELOCITY_LOOKAHEAD_SECONDS = 0.6;
export const THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS = 4;
export const THREAD_HISTORY_LOAD_START_TIMEOUT_MS = 1_500;
export const THREAD_HISTORY_SETTLE_TIMEOUT_MS = 500;

const MAX_TRACKED_VELOCITY_PX_PER_SEC = 8_000;
const VELOCITY_RESET_GAP_MS = 400;
const MIN_VELOCITY_SAMPLE_DT_MS = 8;
const SCROLL_DELTA_EPSILON_PX = 1;
const CONTENT_RESIZE_EPSILON_PX = 2;
const PREPEND_ANCHOR_TOLERANCE_PX = 4;
const CONTINUATION_TOP_VIEWPORTS = 0.75;
const CONTINUATION_MIN_TOP_PX = 500;

export const INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE: ThreadHistoryAutoLoadState = {
  phase: "idle",
  lastScroll: null,
};

function threadHistoryAutoLoadSignature(boundary: ThreadHistoryAutoLoadBoundary): string {
  const gapsKey = boundary.gaps.map((gap) => gap.seamItemId).join(",");
  return `${boundary.hasMoreHistory ? 1 : 0}:${boundary.leadingItemId ?? ""}:${gapsKey}`;
}

export function resolveThreadHistoryPrefetchDistance(
  viewportSize: number,
  speedPxPerSec = 0,
  maxScrollOffset?: number,
): number {
  const rawBase = Math.max(
    viewportSize * THREAD_HISTORY_PREFETCH_VIEWPORTS,
    THREAD_HISTORY_MIN_PREFETCH_DISTANCE_PX,
  );
  const base =
    maxScrollOffset !== undefined && Number.isFinite(maxScrollOffset) && maxScrollOffset > 0
      ? Math.min(rawBase, maxScrollOffset * THREAD_HISTORY_MAX_SCROLL_PREFETCH_RATIO)
      : rawBase;
  const max = Math.max(
    viewportSize * THREAD_HISTORY_MAX_PREFETCH_VIEWPORTS,
    THREAD_HISTORY_MAX_PREFETCH_DISTANCE_PX,
  );
  const clampedSpeed = Math.max(0, Math.min(MAX_TRACKED_VELOCITY_PX_PER_SEC, speedPxPerSec));
  return Math.min(max, base + clampedSpeed * THREAD_HISTORY_VELOCITY_LOOKAHEAD_SECONDS);
}

function clampScrollOffset(viewport: ThreadHistoryAutoLoadViewport): number {
  if (viewport.contentSize > 0) {
    const maxOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
    return Math.max(0, Math.min(maxOffset, viewport.scrollOffset));
  }
  return Math.max(0, viewport.scrollOffset);
}

function makeStillSample(viewport: ThreadHistoryAutoLoadViewport): ThreadHistoryScrollSample {
  return {
    offset: clampScrollOffset(viewport),
    contentSize: viewport.contentSize,
    timestampMs: viewport.timestampMs,
    velocityPxPerSec: 0,
  };
}

function advanceScrollSample(
  previous: ThreadHistoryScrollSample | null,
  viewport: ThreadHistoryAutoLoadViewport,
): {
  readonly sample: ThreadHistoryScrollSample;
  readonly direction: ThreadHistoryAutoLoadDirection | null;
} {
  if (previous === null) {
    return { sample: makeStillSample(viewport), direction: null };
  }
  const clampedOffset = clampScrollOffset(viewport);
  const deltaOffset = clampedOffset - previous.offset;
  const deltaContent = viewport.contentSize - previous.contentSize;
  const contentResized = Math.abs(deltaContent) > CONTENT_RESIZE_EPSILON_PX;
  // Prepending rows with visible-content anchoring shifts scrollOffset by deltaContent;
  // ignore that programmatic adjustment so it never reads as downward user scrolling.
  if (contentResized && Math.abs(deltaOffset - deltaContent) <= PREPEND_ANCHOR_TOLERANCE_PX) {
    return { sample: makeStillSample(viewport), direction: null };
  }
  const direction: ThreadHistoryAutoLoadDirection | null =
    deltaOffset < -SCROLL_DELTA_EPSILON_PX
      ? "up"
      : deltaOffset > SCROLL_DELTA_EPSILON_PX
        ? "down"
        : null;
  const dtMs = viewport.timestampMs - previous.timestampMs;
  let velocityPxPerSec = 0;
  if (!contentResized && dtMs > 0 && dtMs <= VELOCITY_RESET_GAP_MS) {
    const instant = (deltaOffset / Math.max(dtMs, MIN_VELOCITY_SAMPLE_DT_MS)) * 1_000;
    const clamped = Math.max(
      -MAX_TRACKED_VELOCITY_PX_PER_SEC,
      Math.min(MAX_TRACKED_VELOCITY_PX_PER_SEC, instant),
    );
    velocityPxPerSec = previous.velocityPxPerSec * 0.6 + clamped * 0.4;
  }
  return {
    sample: {
      offset: clampedOffset,
      contentSize: viewport.contentSize,
      timestampMs: viewport.timestampMs,
      velocityPxPerSec,
    },
    direction,
  };
}

function nextContinuationDirection(
  state: Extract<ThreadHistoryAutoLoadState, { phase: "requesting" | "loading" | "settling" }>,
  event: Exclude<ThreadHistoryAutoLoadEvent, { type: "reset" }>,
  scrollDirection: ThreadHistoryAutoLoadDirection | null,
): ThreadHistoryAutoLoadDirection | null {
  if (state.continueDirection === null || event.viewport.suppressed) return null;
  if (event.type === "scroll" && scrollDirection !== null && scrollDirection !== state.direction) {
    return null;
  }
  if (event.type === "intent-up" && state.direction === "down") {
    return null;
  }
  return state.continueDirection;
}

function pickAutoLoadTarget(input: {
  readonly direction: ThreadHistoryAutoLoadDirection;
  readonly viewport: ThreadHistoryAutoLoadViewport;
  readonly previousOffset?: number;
  readonly boundary: ThreadHistoryAutoLoadBoundary;
  readonly prefetchDistance: number;
  readonly topDistanceOverride?: number;
}): ThreadHistoryAutoLoadTarget | null {
  const { direction, viewport, boundary, prefetchDistance } = input;
  const viewportTop = Math.max(0, viewport.scrollOffset);
  const viewportBottom = viewportTop + viewport.viewportSize;
  const prevTop =
    input.previousOffset === undefined ? viewportTop : Math.max(0, input.previousOffset);

  if (direction === "up") {
    const upperReach = Math.max(viewportTop, prevTop);
    let bestGap: { readonly seamItemId: string; readonly distance: number } | null = null;
    for (const gap of boundary.gaps) {
      if (!Number.isFinite(gap.offset) || gap.offset > upperReach) continue;
      const distance = Math.max(0, viewportTop - gap.offset);
      if (distance <= prefetchDistance && (bestGap === null || distance < bestGap.distance)) {
        bestGap = { seamItemId: gap.seamItemId, distance };
      }
    }
    if (bestGap !== null) {
      return { kind: "gap", seamItemId: bestGap.seamItemId };
    }
    const topThreshold = input.topDistanceOverride ?? prefetchDistance;
    if (boundary.hasMoreHistory && viewportTop <= topThreshold) {
      return { kind: "top" };
    }
    return null;
  }

  const lowerReach = Math.min(viewportTop, prevTop);
  let bestGap: { readonly seamItemId: string; readonly distance: number } | null = null;
  for (const gap of boundary.gaps) {
    if (!Number.isFinite(gap.offset) || gap.offset < lowerReach) continue;
    const distance = Math.max(0, gap.offset - viewportBottom);
    if (distance <= prefetchDistance && (bestGap === null || distance < bestGap.distance)) {
      bestGap = { seamItemId: gap.seamItemId, distance };
    }
  }
  return bestGap === null ? null : { kind: "gap", seamItemId: bestGap.seamItemId };
}

function startRequesting(input: {
  readonly target: ThreadHistoryAutoLoadTarget;
  readonly direction: ThreadHistoryAutoLoadDirection;
  readonly consecutiveLoads: number;
  readonly boundary: ThreadHistoryAutoLoadBoundary;
  readonly viewport: ThreadHistoryAutoLoadViewport;
  readonly lastScroll: ThreadHistoryScrollSample | null;
}): ThreadHistoryAutoLoadTransition {
  return {
    state: {
      phase: "requesting",
      target: input.target,
      direction: input.direction,
      continueDirection: input.direction,
      consecutiveLoads: input.consecutiveLoads,
      boundarySignature: threadHistoryAutoLoadSignature(input.boundary),
      startedAtMs: input.viewport.timestampMs,
      lastScroll: input.lastScroll,
    },
    effect: { type: "load", target: input.target },
  };
}

export function transitionThreadHistoryAutoLoad(
  state: ThreadHistoryAutoLoadState,
  event: ThreadHistoryAutoLoadEvent,
): ThreadHistoryAutoLoadTransition {
  if (event.type === "reset") {
    return { state: INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, effect: null };
  }

  const { viewport, boundary } = event;
  if (viewport.viewportSize <= 0) {
    return { state, effect: null };
  }

  if (boundary.error !== null) {
    const sample = viewport.suppressed
      ? null
      : event.type === "scroll" || event.type === "layout-settled"
        ? makeStillSample(viewport)
        : state.lastScroll;
    return { state: { phase: "paused-error", lastScroll: sample }, effect: null };
  }

  if (state.phase === "paused-error") {
    const sample = viewport.suppressed
      ? null
      : event.type === "scroll" || event.type === "layout-settled"
        ? makeStillSample(viewport)
        : state.lastScroll;
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }

  if (state.phase === "requesting") {
    const signature = threadHistoryAutoLoadSignature(boundary);
    const scrollUpdate =
      event.type === "scroll" && !viewport.suppressed
        ? advanceScrollSample(state.lastScroll, viewport)
        : null;
    const nextScroll = viewport.suppressed
      ? null
      : scrollUpdate !== null
        ? scrollUpdate.sample
        : event.type === "layout-settled"
          ? makeStillSample(viewport)
          : state.lastScroll;
    const continueDirection = nextContinuationDirection(
      state,
      event,
      scrollUpdate?.direction ?? null,
    );
    if (boundary.loading) {
      return {
        state: {
          phase: "loading",
          target: state.target,
          direction: state.direction,
          continueDirection,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          lastScroll: nextScroll,
        },
        effect: null,
      };
    }
    if (signature !== state.boundarySignature) {
      return {
        state: {
          phase: "settling",
          direction: state.direction,
          continueDirection,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          startedAtMs: viewport.timestampMs,
          lastScroll: nextScroll,
        },
        effect: null,
      };
    }
    if (viewport.timestampMs - state.startedAtMs >= THREAD_HISTORY_LOAD_START_TIMEOUT_MS) {
      const recovered: ThreadHistoryAutoLoadState = {
        phase: "idle",
        lastScroll: viewport.suppressed ? null : state.lastScroll,
      };
      return event.type === "scroll" || event.type === "intent-up"
        ? transitionThreadHistoryAutoLoad(recovered, event)
        : { state: recovered, effect: null };
    }
    return { state: { ...state, continueDirection, lastScroll: nextScroll }, effect: null };
  }

  if (state.phase === "loading") {
    const signature = threadHistoryAutoLoadSignature(boundary);
    const scrollUpdate =
      event.type === "scroll" && !viewport.suppressed
        ? advanceScrollSample(state.lastScroll, viewport)
        : null;
    const nextScroll = viewport.suppressed
      ? null
      : scrollUpdate !== null
        ? scrollUpdate.sample
        : event.type === "layout-settled"
          ? makeStillSample(viewport)
          : state.lastScroll;
    const continueDirection = nextContinuationDirection(
      state,
      event,
      scrollUpdate?.direction ?? null,
    );
    if (boundary.loading) {
      return { state: { ...state, continueDirection, lastScroll: nextScroll }, effect: null };
    }
    if (signature !== state.boundarySignature) {
      return {
        state: {
          phase: "settling",
          direction: state.direction,
          continueDirection,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          startedAtMs: viewport.timestampMs,
          lastScroll: nextScroll,
        },
        effect: null,
      };
    }
    return { state: { phase: "idle", lastScroll: nextScroll }, effect: null };
  }

  if (state.phase === "settling") {
    if (
      event.type !== "layout-settled" &&
      viewport.timestampMs - state.startedAtMs >= THREAD_HISTORY_SETTLE_TIMEOUT_MS
    ) {
      const recovered: ThreadHistoryAutoLoadState = {
        phase: "idle",
        lastScroll: viewport.suppressed ? null : state.lastScroll,
      };
      return event.type === "scroll" || event.type === "intent-up"
        ? transitionThreadHistoryAutoLoad(recovered, event)
        : { state: recovered, effect: null };
    }
    if (event.type === "scroll") {
      if (viewport.suppressed) {
        return {
          state: { ...state, continueDirection: null, lastScroll: null },
          effect: null,
        };
      }
      const { sample, direction } = advanceScrollSample(state.lastScroll, viewport);
      const continueDirection = nextContinuationDirection(state, event, direction);
      return { state: { ...state, continueDirection, lastScroll: sample }, effect: null };
    }
    if (event.type !== "layout-settled") {
      const continueDirection = nextContinuationDirection(state, event, null);
      const lastScroll = viewport.suppressed ? null : state.lastScroll;
      return {
        state:
          continueDirection === state.continueDirection && lastScroll === state.lastScroll
            ? state
            : { ...state, continueDirection, lastScroll },
        effect: null,
      };
    }
    const settledScroll = viewport.suppressed ? null : makeStillSample(viewport);
    const signature = threadHistoryAutoLoadSignature(boundary);
    if (
      viewport.suppressed ||
      boundary.loading ||
      state.continueDirection === null ||
      signature === state.boundarySignature ||
      state.consecutiveLoads >= THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS
    ) {
      return { state: { phase: "idle", lastScroll: settledScroll }, effect: null };
    }
    const maxScrollOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
    const prefetchDistance = resolveThreadHistoryPrefetchDistance(
      viewport.viewportSize,
      0,
      maxScrollOffset,
    );
    const continuationTopDistance = Math.max(
      viewport.viewportSize * CONTINUATION_TOP_VIEWPORTS,
      CONTINUATION_MIN_TOP_PX,
    );
    const target = pickAutoLoadTarget({
      direction: state.continueDirection,
      viewport,
      boundary,
      prefetchDistance,
      topDistanceOverride: continuationTopDistance,
    });
    if (target === null) {
      return { state: { phase: "idle", lastScroll: settledScroll }, effect: null };
    }
    return startRequesting({
      target,
      direction: state.continueDirection,
      consecutiveLoads: state.consecutiveLoads + 1,
      boundary,
      viewport,
      lastScroll: settledScroll,
    });
  }

  // phase === "idle"
  if (viewport.suppressed) {
    return { state: { phase: "idle", lastScroll: null }, effect: null };
  }

  if (event.type === "layout-settled") {
    return {
      state: { phase: "idle", lastScroll: makeStillSample(viewport) },
      effect: null,
    };
  }

  if (event.type === "sync") {
    if (state.lastScroll === null) {
      return { state: { phase: "idle", lastScroll: makeStillSample(viewport) }, effect: null };
    }
    if (state.lastScroll.contentSize !== viewport.contentSize) {
      return { state: { phase: "idle", lastScroll: null }, effect: null };
    }
    return { state, effect: null };
  }

  if (boundary.loading) {
    const sample =
      event.type === "scroll"
        ? advanceScrollSample(state.lastScroll, viewport).sample
        : makeStillSample(viewport);
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }

  if (event.type === "intent-up") {
    const sample = makeStillSample(viewport);
    const prefetchDistance = resolveThreadHistoryPrefetchDistance(viewport.viewportSize, 0);
    const target = pickAutoLoadTarget({
      direction: "up",
      viewport,
      boundary,
      prefetchDistance,
    });
    if (target === null) {
      return { state: { phase: "idle", lastScroll: sample }, effect: null };
    }
    return startRequesting({
      target,
      direction: "up",
      consecutiveLoads: 1,
      boundary,
      viewport,
      lastScroll: sample,
    });
  }

  // event.type === "scroll"
  const { sample, direction } = advanceScrollSample(state.lastScroll, viewport);
  if (direction === null) {
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }
  const speed =
    direction === "up"
      ? Math.max(0, -sample.velocityPxPerSec)
      : Math.max(0, sample.velocityPxPerSec);
  const maxScrollOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
  const prefetchDistance = resolveThreadHistoryPrefetchDistance(
    viewport.viewportSize,
    speed,
    maxScrollOffset,
  );
  const target = pickAutoLoadTarget({
    direction,
    viewport,
    ...(state.lastScroll === null ? {} : { previousOffset: state.lastScroll.offset }),
    boundary,
    prefetchDistance,
  });
  if (target === null) {
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }
  return startRequesting({
    target,
    direction,
    consecutiveLoads: 1,
    boundary,
    viewport,
    lastScroll: sample,
  });
}

import { describe, expect, it } from "vite-plus/test";

import { loadPatchedListInternals } from "./legendListInternals.test-support";
import {
  THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
} from "./threadFeedEndFollow";

type Width = "split" | "full";

interface Row {
  readonly id: string;
  readonly height: Readonly<Record<Width, number>>;
  readonly fixed?: true;
}

interface ReflowAnchor {
  key: string;
  readonly sizeOnly: boolean;
  readonly reflow?: {
    readonly edge?: "start" | "end";
    readonly fraction?: number;
    readonly topOffset?: number;
    readonly bottomOffset?: number;
    readonly position?: number;
    readonly measured?: boolean;
    readonly fixedOffset?: number;
  };
}

interface CalculateOptions {
  readonly doMVCP?: boolean;
  readonly forceFullItemPositions?: boolean;
  readonly mvcpAdjustmentSource?: string;
}

interface FeedState {
  scroll: number;
  scrollLength: number;
  positions: number[];
  sizes: Map<string, number>;
  sizesKnown: Map<string, number>;
  indexByKey: Map<string, number>;
  idCache: string[];
  idsInView: string[];
  totalSize: number;
  visibleContentAnchor: ReflowAnchor | undefined;
  didFinishInitialScroll: boolean;
  scrollingTo: object | undefined;
  isDragging?: boolean;
  isMomentumScrolling?: boolean;
  freshDataTransitionEpoch: number;
  handledFreshDataTransitionEpoch: number;
  contentInsetOverride: { bottom: number };
  viewabilityInsetEnd?: number;
  ignoreScrollFromMVCP?: { lt?: number; gt?: number };
  lastLayout?: { x: number; y: number; width: number; height: number };
  otherAxisSize?: number;
  containerItemKeys: Map<string, number>;
  enableScrollForNextCalculateItemsInView?: boolean;
  scrollForNextCalculateItemsInView?: object;
  triggerCalculateItemsInView: (options: CalculateOptions) => void;
  props: { data: Row[] };
}

interface FeedCtx {
  readonly values: Map<string, unknown>;
  readonly state: FeedState;
}

interface CaptureOptions {
  readonly topOffset?: number;
  readonly bottomOffset?: number;
  readonly position?: number;
}

interface ReflowKeyRef {
  current: { readonly dataKey: unknown; readonly reflowKey: unknown };
}

interface ListInternals {
  readonly captureReflowAnchor: (
    ctx: FeedCtx,
    readingArea: CaptureOptions,
    targetArea?: CaptureOptions,
  ) => void;
  readonly calculateItemsInView: (ctx: FeedCtx, options: CalculateOptions) => void;
  readonly noteReflowRowMeasured: (state: FeedState, itemKey: string) => void;
  readonly setReflowAnchorArea: (ctx: FeedCtx, area: CaptureOptions) => void;
  readonly prepareMVCP: (
    ctx: FeedCtx,
    dataChanged: boolean,
    adjustmentSource?: string,
  ) => (() => void) | undefined;
  readonly createImperativeHandle: (
    ctx: FeedCtx,
    scheduleImperativeScrollCommit: () => void,
  ) => {
    readonly clearCaches: (options: { mode: "sizes" | "full" }) => void;
    readonly reportContentInset: (inset: { bottom: number }) => void;
    readonly reportViewabilityInsetEndInternal: (inset: number) => void;
  };
  readonly updateScroll: (
    ctx: FeedCtx,
    scroll: number,
    forceUpdate: boolean,
    options: { fromNativeScrollEvent: boolean; nativeGeometryChanged?: boolean },
  ) => void;
  readonly setHeaderSize: (ctx: FeedCtx, size: number) => void;
  readonly handleLayout: (
    ctx: FeedCtx,
    layout: { x: number; y: number; width: number; height: number },
    setCanRender: (canRender: boolean) => void,
  ) => void;
  readonly stopIgnoringScrollFromMVCP: (state: FeedState) => void;
  readonly advanceReflowKey: (
    previousRef: ReflowKeyRef,
    reflowKey: unknown,
    dataKey: unknown,
  ) => boolean;
}

const internalNames = [
  "captureReflowAnchor",
  "calculateItemsInView",
  "noteReflowRowMeasured",
  "setReflowAnchorArea",
  "prepareMVCP",
  "createImperativeHandle",
  "updateScroll",
  "setHeaderSize",
  "handleLayout",
  "stopIgnoringScrollFromMVCP",
  "advanceReflowKey",
] as const;
const android = loadPatchedListInternals<ListInternals>(internalNames, "android");
const ios = loadPatchedListInternals<ListInternals>(internalNames, "ios");

// Galaxy Z Fold, expanded: the chat pane is 760 tall in both widths, the app bar covers the top
// 64 (a list-header spacer on Android) and the composer the bottom 120.
const scrollLength = 760;
const barInset = 64;
const composerInset = 120;
const readingOffsetFor = (length: number, insetEnd = composerInset, top = barInset) =>
  top + (length - top - insetEnd) / 2;
const readingOffset = readingOffsetFor(scrollLength);

const thread: Row[] = [
  { id: "user-0", height: { split: 80, full: 60 } },
  { id: "assistant-1", height: { split: 1400, full: 820 } },
  { id: "tools-2", height: { split: 44, full: 44 }, fixed: true },
  { id: "assistant-3", height: { split: 900, full: 520 } },
  { id: "user-4", height: { split: 120, full: 80 } },
  { id: "user-5", height: { split: 96, full: 64 } },
  { id: "user-6", height: { split: 96, full: 64 } },
  { id: "assistant-7", height: { split: 1600, full: 940 } },
  { id: "html-8", height: { split: 300, full: 520 }, fixed: true },
  { id: "assistant-9", height: { split: 700, full: 400 } },
  { id: "user-10", height: { split: 100, full: 70 } },
];

function relayout(
  ctx: FeedCtx,
  width: Width,
  shouldUpdate: (row: Row) => boolean = () => true,
): void {
  const { state, values } = ctx;
  let position = 0;
  state.props.data.forEach((row, index) => {
    if (shouldUpdate(row) || !state.sizesKnown.has(row.id)) {
      state.sizes.set(row.id, row.height[width]);
      state.sizesKnown.set(row.id, row.height[width]);
    }
    state.positions[index] = position;
    state.indexByKey.set(row.id, index);
    position += state.sizesKnown.get(row.id) ?? 0;
  });
  state.positions.length = state.props.data.length;
  state.totalSize = position;
  values.set("totalSize", position);
}

// What the list does in render on new data: rebuild the key index for the new rows.
function setData(ctx: FeedCtx, data: Row[]): void {
  const { state } = ctx;
  state.props.data = data;
  state.idCache = [];
  state.indexByKey = new Map(data.map((row, index) => [row.id, index]));
}

interface FeedOptions {
  readonly os?: "android" | "ios";
  readonly width: Width;
  readonly scroll?: number;
  readonly isAtEnd?: boolean;
  readonly isFollowingEnd?: boolean;
  readonly data?: Row[];
}

function createFeed({
  os = "android",
  width,
  scroll = 0,
  isAtEnd = false,
  isFollowingEnd = false,
  data = thread,
}: FeedOptions) {
  const adjustments: number[] = [];
  const timers = new Map<string, () => void>();
  const nativeInset = os === "ios";
  const values = new Map<string, unknown>([
    ["headerSize", nativeInset ? 0 : barInset],
    ["readyToRender", true],
    ["numContainers", 8],
    ["isAtEnd", isAtEnd],
    ["isFollowingEnd", isFollowingEnd],
  ]);
  const ctx = {
    values,
    listeners: new Map(),
    positionListeners: new Map(),
    scrollAxisGap: 0,
    containerLayoutTriggers: new Map(),
    state: {
      didFinishInitialScroll: true,
      didContainersLayout: true,
      queuedInitialLayout: true,
      scroll,
      scrollLength,
      positions: [] as number[],
      sizes: new Map<string, number>(),
      sizesKnown: new Map<string, number>(),
      indexByKey: new Map<string, number>(),
      idCache: [] as string[],
      idsInView: [] as string[],
      columns: [],
      columnSpans: [],
      containerItemKeys: new Map(),
      containerItemGenerations: [],
      stickyContainerPool: new Set(),
      enableScrollForNextCalculateItemsInView: false,
      scrollForNextCalculateItemsInView: undefined as object | undefined,
      averageSizes: {},
      containerItemMetadata: new Map(),
      scrollHistory: [],
      totalSize: 0,
      visibleContentAnchor: undefined as ReflowAnchor | undefined,
      scrollingTo: undefined as object | undefined,
      isDragging: false,
      isMomentumScrolling: false,
      freshDataTransitionEpoch: 0,
      handledFreshDataTransitionEpoch: 0,
      contentInsetOverride: { bottom: composerInset },
      viewabilityInsetEnd: undefined as number | undefined,
      ignoreScrollFromMVCP: undefined as { lt?: number; gt?: number } | undefined,
      lastLayout: { x: 0, y: 0, width: 800, height: scrollLength },
      refScroller: { current: null },
      otherAxisSize: 800,
      scheduledWork: {
        cancel: (name: string) => timers.delete(name),
        has: (name: string) => timers.has(name),
        timeout: (run: () => void, _delay: number, name: string) => timers.set(name, run),
        frame: () => {},
        microtask: () => {},
      },
      scrollAdjustHandler: {
        getAdjust: () => adjustments.reduce((sum, amount) => sum + amount, 0),
        requestAdjust: (amount: number) => adjustments.push(amount),
      },
      triggerCalculateItemsInView: (_options: CalculateOptions) => {},
      props: {
        data,
        keyExtractor: (row: Row) => row.id,
        getFixedItemSize: (row: Row) => (row.fixed ? row.height[width] : undefined),
        estimatedItemSize: 180,
        drawDistance: 250,
        maintainVisibleContentPosition: { data: true, size: true },
        maintainScrollAtEnd: THREAD_FEED_MAINTAIN_SCROLL_AT_END,
        maintainScrollAtEndThreshold: THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
        onEndReachedThreshold: 0.5,
        alwaysRenderIndicesArr: [],
        alwaysRenderIndicesSet: new Set(),
        ...(nativeInset ? { contentInset: { top: barInset } } : {}),
      },
    },
  };
  relayout(ctx, width);
  const feed = { ctx, adjustments, timers, os, internals: os === "ios" ? ios : android, width };
  // Each list-driven pass (layout, header, inset): snapshot MVCP, measure at the current width, adjust.
  ctx.state.triggerCalculateItemsInView = ({ doMVCP, mvcpAdjustmentSource }) => {
    const adjust = doMVCP
      ? feed.internals.prepareMVCP(ctx, false, mvcpAdjustmentSource)
      : undefined;
    relayout(ctx, feed.width);
    adjust?.();
  };
  return feed;
}

type Feed = ReturnType<typeof createFeed>;

// List-driven passes run through the real calculateItemsInView, with its cached visible range on.
// Every row already has a container, so the pass allocates none.
function withRealCalculateItemsInView(feed: Feed): void {
  const { state } = feed.ctx;
  state.containerItemKeys = new Map(state.props.data.map((row, index) => [row.id, index]));
  state.enableScrollForNextCalculateItemsInView = true;
  feed.ctx.state.triggerCalculateItemsInView = (options) =>
    feed.internals.calculateItemsInView(feed.ctx, options);
}

const startOffset = (feed: Feed) =>
  ((feed.ctx.values.get("headerSize") as number | undefined) ?? 0) +
  ((feed.ctx.values.get("alignItemsAtEndPadding") as number | undefined) ?? 0);
const minScroll = (feed: Feed) => (feed.os === "ios" ? -barInset : 0);
const maxScroll = (feed: Feed) => {
  const { state } = feed.ctx;
  return Math.max(
    minScroll(feed),
    startOffset(feed) + state.totalSize + state.contentInsetOverride.bottom - state.scrollLength,
  );
};

// The row and the fraction through it under a line `viewportOffset` below the list's top edge.
function contentAt(feed: Feed, viewportOffset = readingOffset) {
  const { state } = feed.ctx;
  const line = state.scroll - startOffset(feed) + viewportOffset;
  const index = state.positions.findLastIndex((position) => position <= line);
  const row = state.props.data[Math.max(0, index)]!;
  const position = state.positions[Math.max(0, index)]!;
  return { id: row.id, fraction: (line - position) / state.sizesKnown.get(row.id)! };
}

function scrollToContent(feed: Feed, id: string, fraction: number, viewportOffset = readingOffset) {
  const { state } = feed.ctx;
  const index = state.indexByKey.get(id)!;
  state.scroll =
    state.positions[index]! +
    fraction * state.sizesKnown.get(id)! +
    startOffset(feed) -
    viewportOffset;
}

function capture(feed: Feed, options: CaptureOptions = {}) {
  feed.internals.captureReflowAnchor(feed.ctx, {
    topOffset: barInset,
    position: 0.5,
    ...options,
  });
}

// One calculateItemsInView pass: the rows report their sizes, then snapshot MVCP, apply the new
// row sizes and adjust.
function measurePass(
  feed: Feed,
  width: Width,
  shouldUpdate?: (row: Row) => boolean,
  dataChanged = false,
) {
  for (const row of feed.ctx.state.props.data) {
    if (shouldUpdate?.(row) ?? true) feed.internals.noteReflowRowMeasured(feed.ctx.state, row.id);
  }
  const adjust = feed.internals.prepareMVCP(feed.ctx, dataChanged, "item-size");
  relayout(feed.ctx, width, shouldUpdate);
  adjust?.();
}

function reflow(feed: Feed, width: Width) {
  capture(feed);
  feed.width = width;
  measurePass(feed, width);
}

function nativeScroll(feed: Feed, scroll: number, nativeGeometryChanged = false) {
  feed.internals.updateScroll(feed.ctx, scroll, false, {
    fromNativeScrollEvent: true,
    nativeGeometryChanged,
  });
}

describe("patched LegendList reflow anchor", () => {
  it("keeps the middle of the reading area on the same words when the chat narrows", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-3", 0.4);
    const before = contentAt(feed);

    reflow(feed, "split");

    expect(contentAt(feed).id).toBe(before.id);
    expect(contentAt(feed).fraction).toBeCloseTo(before.fraction, 6);
  });

  it("keeps the middle of the reading area on the same words when the chat widens", () => {
    const feed = createFeed({ width: "split" });
    scrollToContent(feed, "assistant-3", 0.75);

    reflow(feed, "full");

    expect(contentAt(feed).id).toBe("assistant-3");
    expect(contentAt(feed).fraction).toBeCloseTo(0.75, 6);
  });

  it("stops at the end when the anchored words can no longer reach the middle", () => {
    const feed = createFeed({ width: "split" });
    scrollToContent(feed, "assistant-9", 0.6);
    expect(feed.ctx.state.scroll).toBeLessThan(maxScroll(feed));

    reflow(feed, "full");

    expect(feed.ctx.state.scroll).toBe(maxScroll(feed));
  });

  it("holds the place inside a single message taller than the screen", () => {
    const feed = createFeed({ width: "split" });
    scrollToContent(feed, "assistant-7", 0.5);
    const top = contentAt(feed, barInset);
    const bottom = contentAt(feed, scrollLength - composerInset);
    expect([top.id, bottom.id], "the message covers the whole reading area").toEqual([
      "assistant-7",
      "assistant-7",
    ]);

    reflow(feed, "full");

    expect(contentAt(feed).id).toBe("assistant-7");
    expect(contentAt(feed).fraction).toBeCloseTo(0.5, 6);
  });

  it("centers on the same short message among several on screen", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "user-5", 0.25);

    reflow(feed, "split");

    expect(contentAt(feed).id).toBe("user-5");
    expect(contentAt(feed).fraction).toBeCloseTo(0.25, 6);
  });

  it("reads the line midway between the app bar and the composer", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-3", 0.5);

    capture(feed);
    expect(feed.ctx.state.visibleContentAnchor).toMatchObject({
      key: "assistant-3",
      reflow: { fraction: 0.5, topOffset: barInset, position: 0.5 },
    });

    const withoutComposer = readingOffsetFor(scrollLength, 0);
    capture(feed, { bottomOffset: 0 });
    expect(feed.ctx.state.visibleContentAnchor).toMatchObject({
      key: contentAt(feed, withoutComposer).id,
      reflow: { fraction: contentAt(feed, withoutComposer).fraction, bottomOffset: 0 },
    });
  });

  it("ends the reading area at the composer and keyboard, not at blank space below the end", () => {
    const blankSpace = 300;
    const feed = createFeed({ width: "full" });
    feed.ctx.state.contentInsetOverride = { bottom: composerInset + blankSpace };
    feed.ctx.state.viewabilityInsetEnd = composerInset;
    scrollToContent(feed, "assistant-7", 0.3);

    reflow(feed, "split");

    expect(contentAt(feed).id).toBe("assistant-7");
    expect(contentAt(feed).fraction).toBeCloseTo(0.3, 6);
  });

  it("reads the line in the current viewport when the pane height changes with the width", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-3", 0.4);
    capture(feed);

    // Folding: the next layout reports the narrow pane at a new height before rows re-measure.
    feed.width = "split";
    feed.internals.handleLayout(feed.ctx, { x: 0, y: 0, width: 400, height: 600 }, () => {});

    expect(feed.ctx.state.scrollLength).toBe(600);
    expect(contentAt(feed, readingOffsetFor(600)).id).toBe("assistant-3");
    expect(contentAt(feed, readingOffsetFor(600)).fraction).toBeCloseTo(0.4, 6);
  });

  it("re-centers in the layout pass itself when the pane grows with the width", () => {
    const feed = createFeed({ width: "split" });
    scrollToContent(feed, "assistant-3", 0.4);
    capture(feed);
    withRealCalculateItemsInView(feed);
    const passes: CalculateOptions[] = [];
    feed.ctx.state.triggerCalculateItemsInView = (options) => passes.push(options);

    feed.internals.handleLayout(feed.ctx, { x: 0, y: 0, width: 800, height: 900 }, () => {});

    expect(passes, "no second pass after the layout pass").toHaveLength(0);
    expect(feed.ctx.state.ignoreScrollFromMVCP, "and no MVCP echo filter").toBeUndefined();
    expect(contentAt(feed, readingOffsetFor(900)).id).toBe("assistant-3");
    expect(contentAt(feed, readingOffsetFor(900)).fraction).toBeCloseTo(0.4, 6);
  });

  it("re-centers on the held words when the header grows late", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");

    feed.internals.setHeaderSize(feed.ctx, barInset + 36);

    expect(contentAt(feed).id).toBe("assistant-7");
    expect(contentAt(feed).fraction).toBeCloseTo(0.6, 6);
  });

  it("re-centers on the held words when the composer inset changes late", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");
    const { reportContentInset } = feed.internals.createImperativeHandle(feed.ctx, () => {});

    // The draft rewraps from two lines to one at the new width.
    reportContentInset({ bottom: composerInset - 24 });

    const offset = readingOffsetFor(scrollLength, composerInset - 24);
    expect(contentAt(feed, offset).id).toBe("assistant-7");
    expect(contentAt(feed, offset).fraction).toBeCloseTo(0.6, 6);
  });

  it("re-centers on the held words when the reported viewability inset changes late", () => {
    const feed = createFeed({ width: "full" });
    feed.ctx.state.viewabilityInsetEnd = composerInset;
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");
    const { reportViewabilityInsetEndInternal } = feed.internals.createImperativeHandle(
      feed.ctx,
      () => {},
    );

    reportViewabilityInsetEndInternal(composerInset + 40);

    const offset = readingOffsetFor(scrollLength, composerInset + 40);
    expect(contentAt(feed, offset).id).toBe("assistant-7");
    expect(contentAt(feed, offset).fraction).toBeCloseTo(0.6, 6);
  });

  it("keeps a feed resting on its start at the start", () => {
    const feed = createFeed({ width: "full", scroll: 0 });

    reflow(feed, "split");

    expect(feed.ctx.state.visibleContentAnchor?.reflow?.edge).toBe("start");
    expect(feed.ctx.state.scroll).toBe(0);
  });

  it("leaves a feed that follows the end to end following", () => {
    const feed = createFeed({ width: "full", isAtEnd: true, isFollowingEnd: true });
    feed.ctx.state.scroll = maxScroll(feed);

    capture(feed);

    expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("keeps a feed resting on its end at the end when it no longer follows the end", () => {
    const feed = createFeed({ width: "full", isAtEnd: true });
    feed.ctx.state.scroll = maxScroll(feed);

    reflow(feed, "split");

    expect(feed.ctx.state.visibleContentAnchor?.reflow?.edge).toBe("end");
    expect(feed.ctx.state.scroll).toBe(maxScroll(feed));
  });

  it("shows the end of a short thread aligned to the end once it overflows on narrowing", () => {
    const short = thread.slice(9);
    const fullHeight = short.reduce((sum, row) => sum + row.height.full, 0);
    const feed = createFeed({ width: "full", data: short, isAtEnd: true });
    feed.ctx.values.set(
      "alignItemsAtEndPadding",
      scrollLength - barInset - composerInset - fullHeight,
    );
    expect(maxScroll(feed), "the thread fits in full width").toBe(0);

    capture(feed);
    feed.ctx.values.set("alignItemsAtEndPadding", 0);
    feed.width = "split";
    measurePass(feed, "split");

    expect(feed.ctx.state.visibleContentAnchor?.reflow?.edge).toBe("end");
    expect(maxScroll(feed), "the thread overflows in split width").toBeGreaterThan(0);
    expect(feed.ctx.state.scroll).toBe(maxScroll(feed));
  });

  it("stops at the start when the anchored words would land above it", () => {
    const feed = createFeed({ width: "split", scroll: 30 });
    expect(contentAt(feed).id).toBe("assistant-1");

    reflow(feed, "full");

    expect(feed.ctx.state.scroll).toBe(0);
  });

  it("clamps to the native top inset on iOS and keeps its start", () => {
    const clamped = createFeed({ os: "ios", width: "split", scroll: -barInset + 30 });
    reflow(clamped, "full");
    expect(clamped.ctx.state.scroll).toBe(-barInset);

    const atStart = createFeed({ os: "ios", width: "full", scroll: -barInset });
    reflow(atStart, "split");
    expect(atStart.ctx.state.scroll).toBe(-barInset);

    const reading = createFeed({ os: "ios", width: "full" });
    scrollToContent(reading, "assistant-7", 0.3);
    reflow(reading, "split");
    expect(contentAt(reading).id).toBe("assistant-7");
    expect(contentAt(reading).fraction).toBeCloseTo(0.3, 6);
  });

  it("converges across the fixed-size pass, row measurements and a late media measurement", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-9", 0.2);
    capture(feed);

    measurePass(feed, "split", (row) => row.fixed === true);
    measurePass(feed, "split");
    expect(contentAt(feed).id).toBe("assistant-9");
    expect(contentAt(feed).fraction).toBeCloseTo(0.2, 6);

    const settledAdjustments = feed.adjustments.length;
    measurePass(feed, "split");
    expect(feed.adjustments, "a pass with no size change does not move the feed").toHaveLength(
      settledAdjustments,
    );

    feed.ctx.state.sizesKnown.set("html-8", 640);
    measurePass(feed, "split", () => false);
    expect(contentAt(feed).id).toBe("assistant-9");
    expect(contentAt(feed).fraction).toBeCloseTo(0.2, 6);
  });

  it("keeps the reflow anchor through a size cache clear", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    feed.width = "split";
    const { clearCaches } = feed.internals.createImperativeHandle(feed.ctx, () => {});

    capture(feed);
    const anchor = feed.ctx.state.visibleContentAnchor;
    clearCaches({ mode: "sizes" });

    expect(feed.ctx.state.visibleContentAnchor).toBe(anchor);
    expect(contentAt(feed).id).toBe("assistant-7");
    expect(contentAt(feed).fraction).toBeCloseTo(0.6, 6);
    expect(feed.adjustments.length, "the pass moved the feed").toBeGreaterThan(0);
    expect(feed.ctx.state.ignoreScrollFromMVCP, "and armed no MVCP echo filter").toBeUndefined();
    expect(feed.timers.has("ignoreScrollFromMVCP")).toBe(false);
  });

  it("still anchors the first visible row on a size cache clear without a reflow", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    feed.ctx.state.triggerCalculateItemsInView = () => {};
    const { clearCaches } = feed.internals.createImperativeHandle(feed.ctx, () => {});

    clearCaches({ mode: "sizes" });

    expect(feed.ctx.state.visibleContentAnchor).toMatchObject({ sizeOnly: true });
    expect(feed.ctx.state.visibleContentAnchor?.reflow).toBeUndefined();
  });

  it("drops the reflow anchor once the user scrolls", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-3", 0.5);
    capture(feed);

    nativeScroll(feed, feed.ctx.state.scroll + 40);

    expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("holds the reflow anchor through native geometry settlements and sub-dp rounding", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");
    const anchor = feed.ctx.state.visibleContentAnchor;

    // A row above grows by 100 and the native geometry event settles part of the way there.
    feed.ctx.state.sizesKnown.set("assistant-1", 1500);
    relayout(feed.ctx, "split", () => false);
    nativeScroll(feed, feed.ctx.state.scroll + 60, true);
    expect(feed.ctx.state.visibleContentAnchor, "settling toward the held words").toBe(anchor);

    feed.internals.prepareMVCP(feed.ctx, false, "item-size")?.();
    nativeScroll(feed, feed.ctx.state.scroll + 0.4);
    expect(feed.ctx.state.visibleContentAnchor, "rounding of the adjusted offset").toBe(anchor);

    // A late measurement still lands on the held words.
    feed.ctx.state.sizesKnown.set("assistant-3", 1000);
    measurePass(feed, "split", () => false);
    expect(contentAt(feed).id).toBe("assistant-7");
    expect(contentAt(feed).fraction).toBeCloseTo(0.6, 6);
  });

  it("drops the reflow anchor on a scroll away from the held words with a geometry change", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");

    nativeScroll(feed, feed.ctx.state.scroll + 40, true);

    expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("drops the reflow anchor on slow scrolls that are not drags", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");
    const held = feed.ctx.state.scroll;

    nativeScroll(feed, held + 1.5);
    expect(feed.ctx.state.visibleContentAnchor, "within rounding of the held offset").toBeDefined();
    nativeScroll(feed, held + 3);
    expect(feed.ctx.state.visibleContentAnchor, "past rounding of the held offset").toBeUndefined();

    // A later measurement does not snap the feed back to the words held before.
    feed.ctx.state.sizesKnown.set("assistant-1", 1500);
    measurePass(feed, "split", () => false);
    expect(feed.ctx.state.scroll).toBe(held + 3);
  });

  it("holds the reflow anchor when Android clamps to the new end", () => {
    const feed = createFeed({ width: "split" });
    scrollToContent(feed, "assistant-9", 0.6);
    reflow(feed, "full");
    expect(feed.ctx.state.scroll).toBe(maxScroll(feed));
    const anchor = feed.ctx.state.visibleContentAnchor;

    nativeScroll(feed, maxScroll(feed) - 0.33);

    expect(feed.ctx.state.visibleContentAnchor).toBe(anchor);
  });

  it("drops the reflow anchor on a small scroll while the user drags or flings", () => {
    const dragging = createFeed({ width: "full" });
    scrollToContent(dragging, "assistant-3", 0.5);
    capture(dragging);
    dragging.ctx.state.isDragging = true;
    nativeScroll(dragging, dragging.ctx.state.scroll + 0.4);
    expect(dragging.ctx.state.visibleContentAnchor).toBeUndefined();

    const flinging = createFeed({ width: "full" });
    scrollToContent(flinging, "assistant-3", 0.5);
    capture(flinging);
    flinging.ctx.state.isMomentumScrolling = true;
    nativeScroll(flinging, flinging.ctx.state.scroll + 30, true);
    expect(flinging.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("lets the first events of a drag through right after a reflow adjustment", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    capture(feed);
    // An adjustment from outside the reflow (no item-size source) still filters MVCP echoes.
    const adjust = feed.internals.prepareMVCP(feed.ctx, false);
    feed.width = "split";
    relayout(feed.ctx, "split");
    adjust?.();
    const { lt, gt } = feed.ctx.state.ignoreScrollFromMVCP ?? {};
    expect(feed.timers.has("ignoreScrollFromMVCP")).toBe(true);
    const dragged = lt !== undefined ? lt - 40 : gt! + 40;

    feed.ctx.state.isDragging = true;
    feed.internals.stopIgnoringScrollFromMVCP(feed.ctx.state);
    nativeScroll(feed, dragged);

    expect(feed.ctx.state.scroll).toBe(dragged);
    expect(feed.timers.has("ignoreScrollFromMVCP")).toBe(false);
    expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("ends the MVCP echo filter with the reflow anchor when the user scrolls away", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    capture(feed);
    const adjust = feed.internals.prepareMVCP(feed.ctx, false);
    feed.width = "split";
    relayout(feed.ctx, "split");
    adjust?.();
    const { lt } = feed.ctx.state.ignoreScrollFromMVCP ?? {};
    expect(feed.timers.has("ignoreScrollFromMVCP")).toBe(true);

    // Away from the held words, in the direction the filter lets through.
    nativeScroll(feed, feed.ctx.state.scroll + (lt !== undefined ? 40 : -40));

    expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
    expect(feed.ctx.state.ignoreScrollFromMVCP).toBeUndefined();
    expect(feed.timers.has("ignoreScrollFromMVCP")).toBe(false);
  });

  it("does not anchor while the user drags or flings", () => {
    for (const gesture of ["isDragging", "isMomentumScrolling"] as const) {
      const feed = createFeed({ width: "full" });
      scrollToContent(feed, "assistant-3", 0.5);
      feed.ctx.state[gesture] = true;

      capture(feed);

      expect(feed.ctx.state.visibleContentAnchor, gesture).toBeUndefined();
    }
  });

  it("holds the reflow anchor while a streaming turn updates rows under the same keys", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");
    const anchor = feed.ctx.state.visibleContentAnchor;

    const streamed = thread.map((row) =>
      row.id === "user-10" ? { ...row, height: { split: 400, full: 300 } } : { ...row },
    );
    setData(feed.ctx, streamed);
    measurePass(feed, "split", undefined, true);

    expect(feed.ctx.state.visibleContentAnchor).toBe(anchor);
    expect(contentAt(feed).id).toBe("assistant-7");
    expect(contentAt(feed).fraction).toBeCloseTo(0.6, 6);
  });

  it("holds the place in dp while the anchored message streams below the line being read", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");
    const { state } = feed.ctx;
    const lineInMessage = () =>
      state.scroll -
      startOffset(feed) +
      readingOffset -
      state.positions[state.indexByKey.get("assistant-7")!]!;
    const held = lineInMessage();
    expect(held).toBeCloseTo(0.6 * 1600, 6);

    const grow = (sizes: Record<string, number>) => {
      setData(
        feed.ctx,
        state.props.data.map((row) =>
          sizes[row.id] ? { ...row, height: { ...row.height, split: sizes[row.id]! } } : { ...row },
        ),
      );
      measurePass(feed, "split", undefined, true);
    };
    grow({ "assistant-7": 2000 });
    expect(state.visibleContentAnchor?.reflow?.fixedOffset).toBeCloseTo(held, 6);
    expect(lineInMessage(), "the message grew below the line").toBeCloseTo(held, 6);

    grow({ "assistant-3": 1000, "assistant-7": 2400 });
    expect(contentAt(feed).id).toBe("assistant-7");
    expect(lineInMessage(), "a row above grew too").toBeCloseTo(held, 6);
  });

  it("keeps the fraction through a data change that arrives before the rows rewrap", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    capture(feed);

    // Another row streams in before the anchored message reports its new width.
    setData(
      feed.ctx,
      thread.map((row) =>
        row.id === "user-10" ? { ...row, height: { split: 400, full: 300 } } : { ...row },
      ),
    );
    measurePass(feed, "full", (row) => row.id === "user-10", true);
    expect(feed.ctx.state.visibleContentAnchor?.reflow?.fixedOffset).toBeUndefined();

    feed.width = "split";
    measurePass(feed, "split");

    expect(contentAt(feed).id).toBe("assistant-7");
    expect(contentAt(feed).fraction).toBeCloseTo(0.6, 6);
  });

  it("does not follow new or growing end rows after a reflow while not following the end", () => {
    const feed = createFeed({ width: "full", isAtEnd: true });
    feed.ctx.state.scroll = maxScroll(feed);
    reflow(feed, "split");
    const resting = feed.ctx.state.scroll;
    expect(resting).toBe(maxScroll(feed));

    // The last message grows, then a new one arrives.
    setData(
      feed.ctx,
      thread.map((row) =>
        row.id === "user-10" ? { ...row, height: { split: 400, full: 300 } } : { ...row },
      ),
    );
    measurePass(feed, "split", undefined, true);
    expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
    expect(feed.ctx.state.scroll).toBe(resting);

    setData(feed.ctx, [
      ...feed.ctx.state.props.data,
      { id: "user-11", height: { split: 140, full: 90 } },
    ]);
    measurePass(feed, "split", undefined, true);
    expect(feed.ctx.state.scroll).toBe(resting);
    expect(maxScroll(feed)).toBeGreaterThan(resting);

    // Before the rows rewrap, a new end row ends the end anchor too.
    const appended = createFeed({ width: "full", isAtEnd: true });
    appended.ctx.state.scroll = maxScroll(appended);
    capture(appended);
    setData(appended.ctx, [...thread, { id: "user-11", height: { split: 140, full: 90 } }]);
    appended.internals.prepareMVCP(appended.ctx, true);
    expect(appended.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("holds the words read under the old app bar on the line of the new one", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-3", 0.4);
    const taller = barInset + 40;

    // The width and the app bar change in the same commit.
    feed.internals.captureReflowAnchor(
      feed.ctx,
      { topOffset: barInset, position: 0.5 },
      { topOffset: taller, position: 0.5 },
    );
    feed.width = "split";
    measurePass(feed, "split");

    const offset = readingOffsetFor(scrollLength, composerInset, taller);
    expect(contentAt(feed, offset).id).toBe("assistant-3");
    expect(contentAt(feed, offset).fraction).toBeCloseTo(0.4, 6);
  });

  it("re-centers on a new reading area only when it differs from the held one", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-7", 0.6);
    reflow(feed, "split");
    const passes: CalculateOptions[] = [];
    const runPass = feed.ctx.state.triggerCalculateItemsInView;
    feed.ctx.state.triggerCalculateItemsInView = (options) => {
      passes.push(options);
      runPass(options);
    };

    feed.internals.setReflowAnchorArea(feed.ctx, { topOffset: barInset, position: 0.5 });
    expect(passes, "the area the anchor already holds").toHaveLength(0);

    const taller = barInset + 40;
    feed.internals.setReflowAnchorArea(feed.ctx, { topOffset: taller, position: 0.5 });
    expect(passes).toHaveLength(1);
    const offset = readingOffsetFor(scrollLength, composerInset, taller);
    expect(contentAt(feed, offset).id).toBe("assistant-7");
    expect(contentAt(feed, offset).fraction).toBeCloseTo(0.6, 6);
  });

  it("re-centers late header and inset changes through the real calculateItemsInView", () => {
    const reflowed = (viewabilityInsetEnd?: number) => {
      const feed = createFeed({ width: "full" });
      feed.ctx.state.viewabilityInsetEnd = viewabilityInsetEnd;
      scrollToContent(feed, "assistant-7", 0.6);
      reflow(feed, "split");
      withRealCalculateItemsInView(feed);
      feed.ctx.state.triggerCalculateItemsInView({});
      expect(feed.ctx.state.scrollForNextCalculateItemsInView, "a cached range").toBeDefined();
      return { feed, handle: feed.internals.createImperativeHandle(feed.ctx, () => {}) };
    };
    const expectHeld = (feed: Feed, offset: number) => {
      expect(contentAt(feed, offset).id).toBe("assistant-7");
      expect(contentAt(feed, offset).fraction).toBeCloseTo(0.6, 6);
    };

    const header = reflowed();
    header.feed.internals.setHeaderSize(header.feed.ctx, barInset + 36);
    expectHeld(header.feed, readingOffset);

    const composer = reflowed();
    composer.handle.reportContentInset({ bottom: composerInset - 24 });
    expectHeld(composer.feed, readingOffsetFor(scrollLength, composerInset - 24));

    const keyboard = reflowed(composerInset);
    keyboard.handle.reportViewabilityInsetEndInternal(composerInset + 40);
    expectHeld(keyboard.feed, readingOffsetFor(scrollLength, composerInset + 40));
  });

  it("drops the reflow anchor when its row is removed or another list is shown", () => {
    const removed = createFeed({ width: "full" });
    scrollToContent(removed, "assistant-7", 0.6);
    capture(removed);
    setData(
      removed.ctx,
      thread.filter((row) => row.id !== "assistant-7"),
    );
    removed.internals.prepareMVCP(removed.ctx, true);
    expect(removed.ctx.state.visibleContentAnchor).toBeUndefined();

    const switched = createFeed({ width: "full" });
    scrollToContent(switched, "assistant-7", 0.6);
    capture(switched);
    switched.ctx.state.freshDataTransitionEpoch += 1;
    switched.internals.prepareMVCP(switched.ctx, true);
    expect(switched.ctx.state.visibleContentAnchor).toBeUndefined();

    const emptied = createFeed({ width: "full", isAtEnd: true });
    emptied.ctx.state.scroll = maxScroll(emptied);
    capture(emptied);
    setData(emptied.ctx, []);
    emptied.internals.prepareMVCP(emptied.ctx, true);
    expect(emptied.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("does not anchor while another list's data is being shown", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-3", 0.5);
    feed.ctx.state.freshDataTransitionEpoch += 1;

    capture(feed);

    expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("returns to the same place after split, fullscreen and split again", () => {
    const feed = createFeed({ width: "split" });
    scrollToContent(feed, "assistant-3", 0.65);
    const startScroll = feed.ctx.state.scroll;

    reflow(feed, "full");
    reflow(feed, "split");
    reflow(feed, "full");
    reflow(feed, "split");

    expect(feed.ctx.state.scroll).toBeCloseTo(startScroll, 6);
    expect(contentAt(feed).fraction).toBeCloseTo(0.65, 6);
  });

  it("does not anchor before the initial scroll lands or during a programmatic scroll", () => {
    const landing = createFeed({ width: "full" });
    landing.ctx.state.didFinishInitialScroll = false;
    capture(landing);
    expect(landing.ctx.state.visibleContentAnchor).toBeUndefined();

    const scrolling = createFeed({ width: "full" });
    scrolling.ctx.state.scrollingTo = { index: 3 };
    capture(scrolling);
    expect(scrolling.ctx.state.visibleContentAnchor).toBeUndefined();
  });

  it("anchors on the new width after a transient unknown width", () => {
    const { advanceReflowKey } = android;
    const previous: ReflowKeyRef = { current: { dataKey: "thread-a", reflowKey: "800:m" } };

    expect(advanceReflowKey(previous, undefined, "thread-a"), "width unknown mid fold").toBe(false);
    expect(previous.current.reflowKey).toBe("800:m");
    expect(advanceReflowKey(previous, "400:m", "thread-a"), "the narrow width arrives").toBe(true);
    expect(advanceReflowKey(previous, "400:m", "thread-a"), "an unrelated render").toBe(false);

    const first: ReflowKeyRef = { current: { dataKey: "thread-a", reflowKey: undefined } };
    expect(advanceReflowKey(first, "800:m", "thread-a"), "the first known width").toBe(false);
    expect(first.current.reflowKey).toBe("800:m");
  });

  it("does not reflow across a switch to another list", () => {
    const { advanceReflowKey } = android;
    const previous: ReflowKeyRef = { current: { dataKey: "thread-a", reflowKey: "800:m" } };

    expect(advanceReflowKey(previous, "400:m", "thread-b"), "another thread at another width").toBe(
      false,
    );
    expect(advanceReflowKey(previous, "400:m", "thread-b"), "its next render").toBe(false);
    expect(advanceReflowKey(previous, "800:m", "thread-b"), "it then widens").toBe(true);
  });
});

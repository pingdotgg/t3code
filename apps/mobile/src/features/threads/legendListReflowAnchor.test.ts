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
  /** The row's host views, top to bottom, summing to its height. */
  readonly blocks?: ReadonlyArray<Readonly<Record<Width, number>>>;
}

interface ReflowContent {
  readonly key: string;
  readonly element: HostView;
  readonly fraction: number;
  readonly inRowOffset: number;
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
    readonly content?: ReflowContent;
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
  reflowLengthBeforeLayout?: number;
  containerItemKeys: Map<string, number>;
  enableScrollForNextCalculateItemsInView?: boolean;
  scrollForNextCalculateItemsInView?: object;
  triggerCalculateItemsInView: (options: CalculateOptions) => void;
  props: { data: Row[] };
}

interface FeedCtx {
  readonly values: Map<string, unknown>;
  readonly state: FeedState;
  viewRefs?: Map<number, { readonly current: HostView }>;
}

type HostLayout = () => { readonly top: number; readonly height: number; readonly width?: number };

// The slice of React Native's DOM APIs the list reads from a container's host views.
class HostView {
  mounted = true;
  reads = 0;
  readonly children: HostView[] = [];
  constructor(
    private readonly layout: HostLayout,
    private readonly parent?: HostView,
  ) {}
  append(layout: HostLayout): HostView {
    const child = new HostView(layout, this);
    this.children.push(child);
    return child;
  }
  get isConnected(): boolean {
    return this.mounted && (this.parent?.isConnected ?? true);
  }
  getBoundingClientRect() {
    this.reads += 1;
    return this.layout();
  }
  contains(other: HostView): boolean {
    return other === this || (other.parent !== undefined && this.contains(other.parent));
  }
}

interface CaptureOptions {
  readonly topOffset?: number;
  readonly bottomOffset?: number;
  readonly position?: number;
  readonly scrollLength?: number;
}

interface ReflowKeyRef {
  current: { readonly dataKey: unknown; readonly reflowKey: unknown };
}

interface ListInternals {
  readonly captureReflowAnchor: (
    ctx: FeedCtx,
    readingArea: CaptureOptions,
    targetArea?: CaptureOptions,
    content?: ReflowContent,
  ) => void;
  readonly findReflowContent: (
    ctx: FeedCtx,
    readingArea: CaptureOptions,
  ) => ReflowContent | undefined;
  readonly getReflowCaptureArea: (ctx: FeedCtx, area: CaptureOptions) => CaptureOptions;
  readonly calculateItemsInView: (ctx: FeedCtx, options: CalculateOptions) => void;
  readonly noteReflowRowMeasured: (state: FeedState, itemKey: string) => void;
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
  readonly handleScrollBeginDrag: (ctx: FeedCtx, event: object) => void;
  readonly advanceReflowKey: (
    previousRef: ReflowKeyRef,
    reflowKey: unknown,
    dataKey: unknown,
  ) => boolean;
  readonly commitReflowKey: (
    ctx: FeedCtx,
    previousRef: ReflowKeyRef,
    reflowKey: unknown,
    dataKey: unknown,
    isFirstLocal: boolean,
    previousArea: CaptureOptions,
    reflowArea: CaptureOptions,
    reflowContent?: ReflowContent,
  ) => boolean;
}

const internalNames = [
  "captureReflowAnchor",
  "findReflowContent",
  "getReflowCaptureArea",
  "calculateItemsInView",
  "noteReflowRowMeasured",
  "prepareMVCP",
  "createImperativeHandle",
  "updateScroll",
  "setHeaderSize",
  "handleLayout",
  "handleScrollBeginDrag",
  "advanceReflowKey",
  "commitReflowKey",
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
    viewRefs: undefined as Map<number, { readonly current: HostView }> | undefined,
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
      reflowLengthBeforeLayout: undefined as number | undefined,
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

// An assistant reply whose opening paragraph keeps its 200 dp at both widths while the paragraphs
// below it rewrap: 1,200 dp in the split pane, 600 dp full screen.
const reply: Row = {
  id: "reply-7",
  height: { split: 1200, full: 600 },
  blocks: [
    { split: 200, full: 200 },
    { split: 1000, full: 400 },
  ],
};
// A report whose intro rewraps above a code block that keeps its 400 dp.
const report: Row = {
  id: "report-9",
  height: { split: 1900, full: 1200 },
  blocks: [
    { split: 600, full: 300 },
    { split: 400, full: 400 },
    { split: 900, full: 500 },
  ],
};
const passageThread = thread.map((row) =>
  row.id === "assistant-7" ? reply : row.id === "assistant-9" ? report : row,
);

// Each row's container and blocks (a row without blocks is one native markdown view), laid out at
// `host.width`, which the commit that changes the width moves ahead of the list's measurements.
// `overlay` adds a view spanning the row; `sideBadge` adds a narrow floating control crossing the line.
function mountHostViews(feed: Feed, { overlay = false, sideBadge = false } = {}) {
  const { ctx } = feed;
  const { state, values } = ctx;
  const host = { width: feed.width };
  const views = new Map<string, { readonly row: HostView; readonly blocks: HostView[] }>();
  const viewRefs = new Map<number, { readonly current: HostView }>();
  const rowWidth = () => (host.width === "full" ? 800 : 400);
  state.containerItemKeys = new Map();
  state.props.data.forEach((row, index) => {
    const blocks = row.blocks ?? [row.height];
    const height = () => blocks.reduce((sum, block) => sum + block[host.width], 0);
    const top = () => state.positions[state.indexByKey.get(row.id)!]! - state.scroll;
    const rowView = new HostView(() => ({ top: top(), height: height(), width: rowWidth() }));
    if (overlay) rowView.append(() => ({ top: top(), height: height(), width: rowWidth() }));
    if (sideBadge) rowView.append(() => ({ top: top() + 68, height: 28, width: 28 }));
    const blockViews = blocks.map((block, blockIndex) =>
      rowView.append(() => ({
        top: top() + blocks.slice(0, blockIndex).reduce((sum, b) => sum + b[host.width], 0),
        height: block[host.width],
        width: rowWidth(),
      })),
    );
    viewRefs.set(index, { current: rowView });
    state.containerItemKeys.set(row.id, index);
    values.set(`containerItemKey${index}`, row.id);
    views.set(row.id, { row: rowView, blocks: blockViews });
  });
  ctx.viewRefs = viewRefs;
  return { host, views };
}

const readingArea = { topOffset: barInset, position: 0.5 };

// The render that changes the width reads the passage under the line, its commit lays the host
// views out at the new width, then the capture effect runs and the rows re-measure.
function reflowWithHostViews(feed: Feed, host: { width: Width }, width: Width) {
  const content = feed.internals.findReflowContent(feed.ctx, readingArea);
  host.width = width;
  feed.internals.captureReflowAnchor(feed.ctx, readingArea, readingArea, content);
  feed.width = width;
  measurePass(feed, width);
  return content;
}

// How far into the row the middle of the reading area is, in dp.
function lineInRow(feed: Feed, id: string) {
  const { state } = feed.ctx;
  return (
    state.scroll - startOffset(feed) + readingOffset - state.positions[state.indexByKey.get(id)!]!
  );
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

  it.each(["android", "ios"] as const)(
    "lets the first events of a drag through right after a reflow adjustment (%s)",
    (os) => {
      const feed = createFeed({ os, width: "full" });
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

      feed.internals.handleScrollBeginDrag(feed.ctx, {});
      nativeScroll(feed, dragged);

      expect(feed.ctx.state.scroll).toBe(dragged);
      expect(feed.timers.has("ignoreScrollFromMVCP")).toBe(false);
      expect(feed.ctx.state.visibleContentAnchor).toBeUndefined();
    },
  );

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

  it("holds a line in an unchanged opening paragraph at its dp offset, not its row fraction", () => {
    const feed = createFeed({ width: "split", data: passageThread });
    const { host, views } = mountHostViews(feed, { overlay: true, sideBadge: true });
    scrollToContent(feed, reply.id, 80 / 1200);

    const content = reflowWithHostViews(feed, host, "full");

    expect(
      content?.fraction,
      "read from the opening paragraph, not the overlay or narrow side badge",
    ).toBeCloseTo(0.4);
    expect(contentAt(feed).id).toBe(reply.id);
    expect(lineInRow(feed, reply.id)).toBeCloseTo(80, 6);

    // Scroll settlement reuses the cached content offset without repeating synchronous DOM reads.
    const readsBeforeSettlement = views.get(reply.id)!.blocks[0]!.reads;
    nativeScroll(feed, feed.ctx.state.scroll + 0.5);
    expect(views.get(reply.id)!.blocks[0]!.reads).toBe(readsBeforeSettlement);

    // Without host views to read, the row fraction is all there is: 80 of 1,200 dp is 40 of 600.
    const unread = createFeed({ width: "split", data: passageThread });
    scrollToContent(unread, reply.id, 80 / 1200);
    reflow(unread, "full");
    expect(lineInRow(unread, reply.id)).toBeCloseTo(40, 6);
  });

  it("follows a code block down as the paragraphs above it in the message rewrap", () => {
    const feed = createFeed({ width: "full", data: passageThread });
    const { host } = mountHostViews(feed);
    // 100 dp into the code block, which starts 300 dp into the report.
    scrollToContent(feed, report.id, 400 / 1200);

    reflowWithHostViews(feed, host, "split");

    // The intro grew from 300 to 600 dp; the row fraction would land at 633 dp, in the intro.
    expect(lineInRow(feed, report.id)).toBeCloseTo(700, 6);
  });

  it("falls back to the row fraction when the passage cannot be read or is gone", () => {
    // A fold laid the host views out before the render that reads them.
    const ahead = createFeed({ width: "split", data: passageThread });
    const aheadHost = mountHostViews(ahead).host;
    scrollToContent(ahead, reply.id, 80 / 1200);
    aheadHost.width = "full";
    expect(ahead.internals.findReflowContent(ahead.ctx, readingArea)).toBeUndefined();
    reflow(ahead, "full");
    expect(lineInRow(ahead, reply.id)).toBeCloseTo(40, 6);

    // The paragraph remounts after the commit (a streaming edit re-keys it).
    const remounted = createFeed({ width: "split", data: passageThread });
    const { host, views } = mountHostViews(remounted);
    scrollToContent(remounted, reply.id, 80 / 1200);
    const content = remounted.internals.findReflowContent(remounted.ctx, readingArea);
    host.width = "full";
    remounted.internals.captureReflowAnchor(remounted.ctx, readingArea, readingArea, content);
    views.get(reply.id)!.blocks[0]!.mounted = false;
    remounted.width = "full";
    measurePass(remounted, "full");
    expect(remounted.ctx.state.visibleContentAnchor?.reflow?.content).toBeUndefined();
    expect(lineInRow(remounted, reply.id)).toBeCloseTo(40, 6);
  });

  it("gives the passage up to a recycled container, and holds its dp place through streaming", () => {
    const recycled = createFeed({ width: "split", data: passageThread });
    const recycledHost = mountHostViews(recycled).host;
    scrollToContent(recycled, reply.id, 80 / 1200);
    reflowWithHostViews(recycled, recycledHost, "full");
    // Another row's container now shows the reply; the held view belongs to the old one.
    recycled.ctx.state.containerItemKeys.set(reply.id, 0);
    recycled.ctx.values.set("containerItemKey0", reply.id);
    measurePass(recycled, "full");
    expect(recycled.ctx.state.visibleContentAnchor?.reflow?.content).toBeUndefined();
    expect(lineInRow(recycled, reply.id)).toBeCloseTo(40, 6);

    const streaming = createFeed({ width: "split", data: passageThread });
    const { host, views } = mountHostViews(streaming);
    scrollToContent(streaming, reply.id, 80 / 1200);
    reflowWithHostViews(streaming, host, "full");
    // The reply streams on below the line, then re-keys its opening paragraph.
    setData(
      streaming.ctx,
      streaming.ctx.state.props.data.map((row) =>
        row.id === reply.id ? { ...row, height: { ...row.height, full: 900 } } : { ...row },
      ),
    );
    measurePass(streaming, "full", undefined, true);
    expect(streaming.ctx.state.visibleContentAnchor?.reflow?.fixedOffset).toBeCloseTo(80, 6);
    views.get(reply.id)!.blocks[0]!.mounted = false;
    measurePass(streaming, "full", () => false);
    expect(lineInRow(streaming, reply.id)).toBeCloseTo(80, 6);

    // A single growing markdown host-view (streaming appended below the reading line) must hold
    // its settled dp offset (300 dp) instead of rescaling by the host view's fraction (450 dp).
    const singleHostRow: Row = { id: "single-md", height: { split: 1200, full: 600 } };
    const singleData = thread.map((row) => (row.id === "assistant-7" ? singleHostRow : row));
    const growing = createFeed({ width: "split", data: singleData });
    const growingHost = mountHostViews(growing).host;
    scrollToContent(growing, singleHostRow.id, 0.5);
    reflowWithHostViews(growing, growingHost, "full");
    expect(lineInRow(growing, singleHostRow.id)).toBeCloseTo(300, 6);

    // Grow the host view (as Fabric does during commit) before prepareMVCP locks fixedOffset.
    (singleHostRow.height as { full: number }).full = 900;
    setData(
      growing.ctx,
      growing.ctx.state.props.data.map((row) =>
        row.id === singleHostRow.id ? { ...row, height: { split: 1200, full: 900 } } : { ...row },
      ),
    );
    measurePass(growing, "full", undefined, true);
    expect(growing.ctx.state.visibleContentAnchor?.reflow?.fixedOffset).toBeCloseTo(300, 6);
    expect(growing.ctx.state.visibleContentAnchor?.reflow?.content).toBeUndefined();
    expect(lineInRow(growing, singleHostRow.id)).toBeCloseTo(300, 6);
  });

  it("reads committed keys without mutating idCache when data prepends in the same render", () => {
    const feed = createFeed({ width: "split", data: passageThread });
    mountHostViews(feed);
    scrollToContent(feed, reply.id, 80 / 1200);
    const idCacheBefore = [...feed.ctx.state.idCache];

    // Simulate render-time data prepend before useLayoutEffect recalculates positions and indexByKey.
    feed.ctx.state.props.data = [
      { id: "prepended-0", height: { split: 100, full: 80 } },
      ...feed.ctx.state.props.data,
    ];
    const content = feed.internals.findReflowContent(feed.ctx, readingArea);

    expect(content?.key).toBe(reply.id);
    expect(feed.ctx.state.idCache).toEqual(idCacheBefore);
  });

  it("falls back safely if a host view throws or reports a non-finite rect", () => {
    const feed = createFeed({ width: "split", data: passageThread });
    const { host, views } = mountHostViews(feed);
    scrollToContent(feed, reply.id, 80 / 1200);
    const content = feed.internals.findReflowContent(feed.ctx, readingArea);
    host.width = "full";
    feed.internals.captureReflowAnchor(feed.ctx, readingArea, readingArea, content);
    views.get(reply.id)!.blocks[0]!.getBoundingClientRect = () => {
      throw new Error("detached host view");
    };
    feed.width = "full";
    measurePass(feed, "full");
    expect(feed.ctx.state.visibleContentAnchor?.reflow?.content).toBeUndefined();
    expect(lineInRow(feed, reply.id)).toBeCloseTo(40, 6);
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

  it("reads the line from the pane height on screen when the fold lays the list out first", () => {
    const feed = createFeed({ width: "full" });
    scrollToContent(feed, "assistant-3", 0.4);
    const previous: ReflowKeyRef = { current: { dataKey: "thread-a", reflowKey: "800:m" } };

    feed.internals.handleLayout(feed.ctx, { x: 0, y: 0, width: 400, height: 600 }, () => {});
    // Intermediate commits before the new reflowKey arrives must not drop the pre-fold height.
    expect(
      feed.internals.commitReflowKey(
        feed.ctx,
        previous,
        undefined,
        "thread-a",
        false,
        readingArea,
        readingArea,
      ),
    ).toBe(false);
    expect(feed.ctx.state.reflowLengthBeforeLayout).toBe(scrollLength);

    expect(
      feed.internals.commitReflowKey(
        feed.ctx,
        previous,
        "400:m",
        "thread-a",
        false,
        readingArea,
        readingArea,
      ),
    ).toBe(true);
    expect(feed.ctx.state.reflowLengthBeforeLayout).toBeUndefined();
    feed.width = "split";
    measurePass(feed, "split");

    expect(contentAt(feed, readingOffsetFor(600)).id).toBe("assistant-3");
    expect(contentAt(feed, readingOffsetFor(600)).fraction).toBeCloseTo(0.4, 6);

    // An independent height-only layout (same width) must not leave a stale pre-layout height.
    const resized = createFeed({ width: "full" });
    resized.internals.handleLayout(resized.ctx, { x: 0, y: 0, width: 800, height: 600 }, () => {});
    expect(resized.ctx.state.reflowLengthBeforeLayout).toBeUndefined();
    scrollToContent(resized, "assistant-3", 0.4, readingOffsetFor(600));
    const resizedPrev: ReflowKeyRef = { current: { dataKey: "thread-a", reflowKey: "800:m" } };
    resized.internals.commitReflowKey(
      resized.ctx,
      resizedPrev,
      "400:m",
      "thread-a",
      false,
      readingArea,
      readingArea,
    );
    resized.width = "split";
    measurePass(resized, "split");
    expect(contentAt(resized, readingOffsetFor(600)).id).toBe("assistant-3");
    expect(contentAt(resized, readingOffsetFor(600)).fraction).toBeCloseTo(0.4, 6);

    // A user drag after a fold invalidates the saved pre-fold height.
    const dragged = createFeed({ width: "full" });
    dragged.internals.handleLayout(dragged.ctx, { x: 0, y: 0, width: 400, height: 600 }, () => {});
    expect(dragged.ctx.state.reflowLengthBeforeLayout).toBe(scrollLength);
    dragged.internals.handleScrollBeginDrag(dragged.ctx, {});
    expect(dragged.ctx.state.reflowLengthBeforeLayout).toBeUndefined();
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

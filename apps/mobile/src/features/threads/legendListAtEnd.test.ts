import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import type { LegendListRef } from "@legendapp/list/react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
} from "./threadFeedEndFollow";
import { createThreadEndScroll } from "./threadEndScroll.android";

const require = NodeModule.createRequire(import.meta.url);

interface ListInternals {
  readonly checkAtBottom: (ctx: unknown) => void;
  readonly createImperativeHandle: (ctx: unknown) => LegendListRef;
  readonly doMaintainScrollAtEnd: (ctx: unknown) => boolean;
  readonly onScroll: (ctx: unknown, event: unknown) => void;
}

// The end checks are internal to the patched bundle; expose them from the native build.
function loadPatchedListInternals(platform: "android" | "ios"): ListInternals {
  const webBundlePath = require.resolve("@legendapp/list/react-native");
  const bundlePath = NodePath.join(NodePath.dirname(webBundlePath), "react-native.js");
  const source = `${NodeFS.readFileSync(bundlePath, "utf8")}\nmodule.exports.internals = { checkAtBottom, createImperativeHandle, doMaintainScrollAtEnd, onScroll };`;
  const inert: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
    apply: () => inert,
    construct: () => inert,
  });
  const withInertFallback = (target: object) =>
    new Proxy(target, {
      get: (object, key) => (key in object ? Reflect.get(object, key) : inert),
    });
  const reactNative = withInertFallback({ Platform: withInertFallback({ OS: platform }) });
  const module = { exports: {} as { internals?: ListInternals } };
  NodeVM.compileFunction(source, ["exports", "require", "module"], { filename: bundlePath })(
    module.exports,
    (id: string) => (id === "react-native" ? reactNative : inert),
    module,
  );
  const internals = module.exports.internals;
  if (!internals) throw new Error(`list internals not found in ${bundlePath}`);
  return internals;
}

const { checkAtBottom } = loadPatchedListInternals("ios");

// iPhone 17 Pro thread feed: header inset 116, composer inset 142.5, rows 693.29,
// so the end rests at -38.21 and the start at -116.
const scrollLength = 874;
const insetTop = 116;
const insetBottom = 142.5;
const contentSize = 835.79;

function createFeedList(scroll: number, rowsLength = contentSize - insetBottom) {
  const values = new Map<string, unknown>([["totalSize", rowsLength]]);
  const ctx = {
    values,
    listeners: new Map(),
    scrollAxisGap: 0,
    state: {
      queuedInitialLayout: true,
      didFinishInitialScroll: true,
      scroll,
      scrollLength,
      scheduledWork: { cancel: () => {}, has: () => false },
      props: {
        data: [{}],
        contentInset: { top: insetTop, bottom: insetBottom },
        maintainScrollAtEnd: THREAD_FEED_MAINTAIN_SCROLL_AT_END,
        maintainScrollAtEndThreshold: THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
        onEndReachedThreshold: 0.5,
      },
    },
  };
  return { ctx, values };
}

function isAtEnd(scroll: number, rowsLength?: number) {
  const { ctx, values } = createFeedList(scroll, rowsLength);
  checkAtBottom(ctx);
  return values.get("isAtEnd");
}

describe("patched LegendList end detection in the thread feed", () => {
  it("does not report the start edge as the end when content overflows below the header inset", () => {
    expect(isAtEnd(contentSize - scrollLength)).toBe(true);
    expect(isAtEnd(-insetTop, 758 - insetBottom), "content that exactly fits").toBe(true);

    expect(
      isAtEnd(-insetTop),
      "a feed pulled to its start edge (scroll -116) is 77.8pt from its end",
    ).toBe(false);
    expect(isAtEnd(-114), "a feed just below its start edge is 75.8pt from its end").toBe(false);
  });
});

describe("Android thread end scroll", () => {
  it("keeps the list following the end while it confirms an opening feed landed", () => {
    const { createImperativeHandle, doMaintainScrollAtEnd, onScroll } =
      loadPatchedListInternals("android");
    const { ctx, values } = createFeedList(1200, 2000);
    const scrollToEnd = vi.fn();
    const frame = vi.fn();
    const timers = new Set<string>();
    Object.assign(ctx.state, {
      didContainersLayout: true,
      refScroller: { current: { scrollToEnd, scrollTo: () => {} } },
      scrollHistory: [],
      scrollLength: 800,
      scrollPending: 1200,
      scrollAdjustHandler: { getAdjust: () => 0, commitPendingAdjust: () => {} },
      // Cancelling the list's scroll holds following off until this timer runs.
      scheduledWork: {
        cancel: (key: string) => timers.delete(key),
        has: (key: string) => timers.has(key),
        timeout: (_run: () => void, _delay: number, key: string) => timers.add(key),
        frame,
      },
    });
    Object.assign(ctx.state.props, { contentInset: { top: 0, bottom: 0 } });
    values.set("isFollowingEnd", true);
    const list = createImperativeHandle(ctx);
    const scroll = createThreadEndScroll();

    // The list has recorded the end, but no native event has confirmed it yet.
    scroll.request(list);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(
      list.getState().isFollowingEnd,
      "an opening feed stays hidden only while following",
    ).toBe(true);

    onScroll(ctx, { nativeEvent: { contentOffset: { x: 0, y: 1200 } } });
    scroll.onScroll(list, 1200);
    values.set("totalSize", 2100);
    doMaintainScrollAtEnd(ctx);
    expect(frame, "output right after landing").toHaveBeenCalledWith(
      expect.any(Function),
      "maintainScrollAtEnd",
    );
  });

  it("retries a clamped scroll until the native view reaches the current end or the reader takes over", () => {
    let contentLength = 2000;
    const scrollToEnd = vi.fn();
    const list = {
      getNativeScrollRef: () => ({ scrollToEnd }),
      getState: () => ({ contentLength, scrollLength: 800 }),
    } as unknown as LegendListRef;
    const scroll = createThreadEndScroll();

    scroll.request(list);
    scroll.onContentSizeChange(list);
    expect(scrollToEnd).toHaveBeenCalledTimes(2);

    contentLength = 2300;
    scroll.onScroll(list, 1200);
    scroll.onContentSizeChange(list);
    expect(scrollToEnd, "content grew before the old end was reached").toHaveBeenCalledTimes(3);

    scroll.onScroll(list, 1500);
    scroll.onContentSizeChange(list);
    expect(scrollToEnd, "landed").toHaveBeenCalledTimes(3);

    scroll.onScroll(list, 300);
    const settle = scroll.trackListScroll();
    scroll.onContentSizeChange(list);
    expect(scrollToEnd, "the list's own scroll is still running").toHaveBeenCalledTimes(3);
    settle(list);
    expect(scrollToEnd, "the list's own scroll stopped short").toHaveBeenCalledTimes(4);

    const settleAfterDrag = scroll.trackListScroll();
    scroll.cancel();
    settleAfterDrag(list);
    scroll.onContentSizeChange(list);
    expect(scrollToEnd, "reader took over").toHaveBeenCalledTimes(4);
  });
});

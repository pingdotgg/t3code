import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import {
  THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
} from "./threadFeedEndFollow";

const require = NodeModule.createRequire(import.meta.url);

interface ListInternals {
  readonly checkAtBottom: (ctx: unknown) => void;
  readonly recordUserScrollRelease: (ctx: unknown) => void;
  readonly settleUserScroll: (ctx: unknown) => void;
}

// The end checks are internal to the patched bundle; expose them from the native build as seen on iOS.
function loadPatchedListInternals(): ListInternals {
  const webBundlePath = require.resolve("@legendapp/list/react-native");
  const bundlePath = NodePath.join(NodePath.dirname(webBundlePath), "react-native.js");
  const source = `${NodeFS.readFileSync(bundlePath, "utf8")}\nmodule.exports.internals = { checkAtBottom, recordUserScrollRelease, settleUserScroll };`;
  const inert: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
    apply: () => inert,
    construct: () => inert,
  });
  const withInertFallback = (target: object) =>
    new Proxy(target, {
      get: (object, key) => (key in object ? Reflect.get(object, key) : inert),
    });
  const reactNative = withInertFallback({ Platform: withInertFallback({ OS: "ios" }) });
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

const { checkAtBottom, recordUserScrollRelease, settleUserScroll } = loadPatchedListInternals();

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

  describe("after a drag settles while rows grow", () => {
    const rowLength = 200;
    const rowCount = 10;
    const growth = 200;

    function settleAfterGrowth(options: { distanceFromEnd: number; grownRow: number }) {
      const rows = Array.from({ length: rowCount }, (_, index) => ({ id: `row-${index}` }));
      const positions = rows.map((_, index) => index * rowLength);
      const rowsLength = rowCount * rowLength;
      const { ctx, values } = createFeedList(
        rowsLength + insetBottom - scrollLength - options.distanceFromEnd,
        rowsLength,
      );
      const state = {
        ...ctx.state,
        props: { ...ctx.state.props, data: rows, keyExtractor: (row: { id: string }) => row.id },
        idCache: [] as string[],
        indexByKey: new Map(rows.map((row, index) => [row.id, index])),
        positions,
        sizes: new Map(rows.map((row) => [row.id, rowLength])),
        sizesKnown: new Map(rows.map((row) => [row.id, rowLength])),
        refScroller: { current: null },
        pendingMaintainScrollAtEnd: false,
      };
      const list = { ...ctx, state };

      recordUserScrollRelease(list);
      const grownId = rows[options.grownRow]!.id;
      state.sizes.set(grownId, rowLength + growth);
      state.sizesKnown.set(grownId, rowLength + growth);
      for (let index = options.grownRow + 1; index < rowCount; index++) positions[index]! += growth;
      values.set("totalSize", rowsLength + growth);
      // The platform keeps visible content in place, so growth above the viewport moves the offset.
      if (positions[options.grownRow]! + rowLength <= state.scroll) state.scroll += growth;
      settleUserScroll(list);

      return values.get("isFollowingEnd");
    }

    it("keeps following when output streams in below a reader released at the end", () => {
      expect(settleAfterGrowth({ distanceFromEnd: 0, grownRow: rowCount - 1 })).toBe(true);
    });

    it("does not follow when rows above a reader in the history grow", () => {
      expect(settleAfterGrowth({ distanceFromEnd: 150, grownRow: 0 })).toBe(false);
    });
  });
});

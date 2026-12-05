import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { createRef, type CSSProperties, type Ref } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const ROW_HEIGHT = 80;

interface TestRow {
  readonly id: string;
  readonly height: number;
}

function stubWebKitTouchCallout(supported: boolean) {
  const original = CSS.supports.bind(CSS);
  CSS.supports = ((property: string, value?: string) => {
    if (property === "-webkit-touch-callout") return supported;
    return value === undefined ? original(property) : original(property, value);
  }) as typeof CSS.supports;
  return {
    [Symbol.dispose]() {
      CSS.supports = original;
    },
  };
}

function Rows({
  ref,
  items,
  swapRow30Key = false,
  contentContainerStyle,
  scrollElement,
}: {
  readonly ref: Ref<LegendListRef>;
  readonly items: ReadonlyArray<TestRow>;
  readonly swapRow30Key?: boolean;
  readonly contentContainerStyle?: CSSProperties;
  readonly scrollElement?: HTMLElement | null | undefined;
}) {
  return (
    <LegendList
      ref={ref}
      data={items}
      extraData={swapRow30Key}
      keyExtractor={(item) => item.id}
      estimatedItemSize={ROW_HEIGHT}
      maintainVisibleContentPosition={{ data: true, size: true }}
      {...(contentContainerStyle === undefined ? {} : { contentContainerStyle })}
      {...(scrollElement === undefined ? {} : { scrollElement })}
      renderItem={({ item }) => (
        <div
          key={swapRow30Key && item.id === "row-30" ? "replaced" : "initial"}
          data-row={item.id}
          style={{ height: item.height }}
        />
      )}
      style={{ height: 400 }}
    />
  );
}

function parseHeldTranslate(value: string): number {
  const match = /^0px\s+(-?[\d.]+)px$/.exec(value.trim());
  return match ? -Number(match[1]) : 0;
}

async function mountScrolledTo(
  offset: number,
  heightOf: (index: number) => number,
  options?: {
    readonly webkitTouchCallout?: boolean;
    readonly contentContainerStyle?: CSSProperties;
    readonly scrollElement?: HTMLElement | null | undefined;
  },
) {
  await using stack = new AsyncDisposableStack();
  stack.use(stubWebKitTouchCallout(options?.webkitTouchCallout ?? true));
  const listRef = createRef<LegendListRef>();
  let items: ReadonlyArray<TestRow> = Array.from({ length: 60 }, (_, index) => ({
    id: `row-${index}`,
    height: heightOf(index),
  }));
  let swapRow30Key = false;
  let scrollElement = options?.scrollElement;
  const contentContainerStyle = options?.contentContainerStyle;

  const renderElement = () => (
    <Rows
      ref={listRef}
      items={items}
      swapRow30Key={swapRow30Key}
      {...(contentContainerStyle === undefined ? {} : { contentContainerStyle })}
      {...(scrollElement === undefined ? {} : { scrollElement })}
    />
  );

  const screen = stack.use(await render(renderElement()));
  const query = (selector: string) => {
    const element = screen.container.querySelector<HTMLElement>(selector);
    if (!element) throw new Error(`${selector} is not rendered.`);
    return element;
  };
  const content = () => query(".legend-list-content-container");
  const scroller = () => content().parentElement!;
  const row = (id: string) => query(`[data-row="${id}"]`);
  const rowTop = (index: number | string) =>
    row(typeof index === "number" ? `row-${index}` : index).getBoundingClientRect().top;

  if (scrollElement === undefined) {
    await vi.waitFor(() => expect(rowTop(0)).toBe(scroller().getBoundingClientRect().top));
    await act(() => listRef.current?.scrollToOffset({ offset, animated: false }));
    await vi.waitFor(() => expect(scroller().scrollTop).toBe(offset));
  }

  const environment = stack.move();
  return {
    listRef,
    content,
    scroller,
    row: (index: number) => row(`row-${index}`),
    rowTop,
    rowBottom: (index: number) => row(`row-${index}`).getBoundingClientRect().bottom,
    held: () => parseHeldTranslate(content().style.translate),
    async setRowHeight(rowIndex: number, height: number) {
      items = items.map((item, index) => (index === rowIndex ? { ...item, height } : item));
      await screen.rerender(renderElement());
    },
    async prependRows(count: number, height = ROW_HEIGHT) {
      const prepended = Array.from({ length: count }, (_, index) => ({
        id: `prepended-${index}`,
        height,
      }));
      items = [...prepended, ...items];
      await screen.rerender(renderElement());
    },
    async setScrollElement(next: HTMLElement | null | undefined) {
      scrollElement = next;
      await screen.rerender(renderElement());
    },
    async replaceRow30() {
      swapRow30Key = true;
      await screen.rerender(renderElement());
    },
    growRow28By(extra: number) {
      return this.setRowHeight(28, ROW_HEIGHT + extra);
    },
    touch(
      type: "touchstart" | "touchend",
      touchOptions?: {
        readonly target?: EventTarget;
        readonly changedIds?: ReadonlyArray<number>;
        readonly activeIds?: ReadonlyArray<number>;
      },
    ) {
      const target = touchOptions?.target ?? scroller();
      const changedIds = touchOptions?.changedIds ?? [1];
      const activeIds = touchOptions?.activeIds ?? (type === "touchstart" ? changedIds : []);
      target.dispatchEvent(
        Object.assign(new Event(type, { bubbles: true }), {
          changedTouches: changedIds.map((identifier) => ({ identifier, target })),
          touches: activeIds.map((identifier) => ({ identifier, target })),
        }),
      );
    },
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

function mountScrolledToRow30(options?: {
  readonly webkitTouchCallout?: boolean;
  readonly contentContainerStyle?: CSSProperties;
  readonly scrollElement?: HTMLElement | null | undefined;
}) {
  return mountScrolledTo(30 * ROW_HEIGHT, () => ROW_HEIGHT, options);
}

describe("LegendList size corrections during an iOS touch scroll", () => {
  it("applies corrections at once on non-iOS browsers even during touch", async () => {
    await using list = await mountScrolledToRow30({ webkitTouchCallout: false });
    const scrollTop = list.scroller().scrollTop;
    const anchorTop = list.rowTop(31);

    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.growRow28By(300);

    await vi.waitFor(() =>
      expect(list.scroller().scrollTop).toBeGreaterThanOrEqual(scrollTop + 300),
    );
    expect(list.content().style.translate).toBe("");
    expect(list.rowTop(31)).toBeCloseTo(anchorTop, 0);
  });

  it("scrolls by the correction at once when no touch or user scroll is active", async () => {
    await using list = await mountScrolledToRow30();
    const scrollTop = list.scroller().scrollTop;
    const anchorTop = list.rowTop(31);

    await list.growRow28By(300);

    await vi.waitFor(() =>
      expect(list.scroller().scrollTop).toBeGreaterThanOrEqual(scrollTop + 300),
    );
    expect(list.content().style.translate).toBe("");
    expect(list.rowTop(31)).toBeCloseTo(anchorTop, 0);
  });

  it("holds the correction in translate until the touch scroll ends", async () => {
    await using list = await mountScrolledToRow30();
    const scrollTop = list.scroller().scrollTop;
    const anchorTop = list.rowTop(31);

    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.growRow28By(300);

    await vi.waitFor(() => expect(list.held()).toBeGreaterThanOrEqual(300));
    expect(list.scroller().scrollTop).toBe(scrollTop);
    expect(list.rowTop(31)).toBe(anchorTop);
    const held = list.held();

    // Momentum continues after the finger lifts; scrollend marks the end of the scroll.
    list.touch("touchend");
    expect(list.scroller().scrollTop).toBe(scrollTop);
    list.scroller().dispatchEvent(new Event("scrollend"));

    expect(list.scroller().scrollTop).toBeCloseTo(scrollTop + held, 0);
    expect(list.content().style.translate).toBe("");
    expect(list.rowTop(31)).toBeCloseTo(anchorTop, 0);
  });

  it("applies the held correction at touchend when the touch was a tap", async () => {
    await using list = await mountScrolledToRow30();
    const scrollTop = list.scroller().scrollTop;

    list.touch("touchstart");
    await list.growRow28By(120);
    await vi.waitFor(() => expect(list.held()).toBe(120));

    list.touch("touchend");

    expect(list.scroller().scrollTop).toBe(scrollTop + 120);
    expect(list.content().style.translate).toBe("");
  });

  it("holds until all fingers on the scroller lift", async () => {
    await using list = await mountScrolledToRow30();
    const scrollTop = list.scroller().scrollTop;

    list.touch("touchstart", { changedIds: [1], activeIds: [1] });
    list.touch("touchstart", { changedIds: [2], activeIds: [1, 2] });
    await list.growRow28By(120);
    await vi.waitFor(() => expect(list.held()).toBe(120));

    list.touch("touchend", { changedIds: [1], activeIds: [2] });
    expect(list.scroller().scrollTop).toBe(scrollTop);
    expect(list.held()).toBe(120);

    list.touch("touchend", { changedIds: [2], activeIds: [] });
    expect(list.scroller().scrollTop).toBe(scrollTop + 120);
    expect(list.content().style.translate).toBe("");
  });

  it("ends the hold when a finger's original element is replaced before touchend", async () => {
    await using list = await mountScrolledToRow30();
    const scrollTop = list.scroller().scrollTop;
    const originalRow = list.row(30);

    list.touch("touchstart", { target: originalRow, changedIds: [1], activeIds: [1] });
    await list.replaceRow30();
    expect(originalRow.isConnected).toBe(false);

    await list.growRow28By(120);
    await vi.waitFor(() => expect(list.held()).toBe(120));

    list.touch("touchend", { target: originalRow, changedIds: [1], activeIds: [] });
    expect(list.scroller().scrollTop).toBe(scrollTop + 120);
    expect(list.content().style.translate).toBe("");
  });

  it("holds corrections when iOS WebKit emits user scroll events without a preceding touchstart", async () => {
    await using list = await mountScrolledToRow30();
    const scroller = list.scroller();

    // Setting scrollTop in Chromium fires scrollend immediately on the next frame, unlike an
    // ongoing iOS WebKit momentum coast. Hold off Chromium's synthetic scrollend until the coast ends.
    let coasting = true;
    const blockSyntheticScrollEnd = (event: Event) => {
      if (coasting) event.stopImmediatePropagation();
    };
    scroller.addEventListener("scrollend", blockSyntheticScrollEnd, { capture: true });

    try {
      scroller.scrollTop -= 60;
      scroller.dispatchEvent(new Event("scroll"));
      const scrolledTop = scroller.scrollTop;
      const anchorTop = list.rowTop(31);

      await list.growRow28By(240);
      await vi.waitFor(() => expect(list.held()).toBeGreaterThanOrEqual(240));
      expect(scroller.scrollTop).toBe(scrolledTop);
      expect(list.rowTop(31)).toBe(anchorTop);

      const held = list.held();
      coasting = false;
      scroller.dispatchEvent(new Event("scrollend"));
      expect(scroller.scrollTop).toBeCloseTo(scrolledTop + held, 0);
      expect(list.content().style.translate).toBe("");
      expect(list.rowTop(31)).toBeCloseTo(anchorTop, 0);
    } finally {
      scroller.removeEventListener("scrollend", blockSyntheticScrollEnd, { capture: true });
    }
  });

  it("preserves caller-supplied contentContainerStyle transform across taps and held corrections", async () => {
    await using list = await mountScrolledToRow30({
      contentContainerStyle: { transform: "translateX(2px)" },
    });
    expect(list.content().style.transform).toBe("translateX(2px)");

    // Tap with zero correction must not erase the caller's transform.
    list.touch("touchstart");
    list.touch("touchend");
    expect(list.content().style.transform).toBe("translateX(2px)");

    // Held correction uses independent CSS translate and leaves transform intact on flush.
    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.growRow28By(120);
    await vi.waitFor(() => expect(list.held()).toBeGreaterThanOrEqual(120));
    expect(list.content().style.transform).toBe("translateX(2px)");

    list.touch("touchend");
    list.scroller().dispatchEvent(new Event("scrollend"));
    expect(list.content().style.translate).toBe("");
    expect(list.content().style.transform).toBe("translateX(2px)");
  });

  it("keeps the reader's position when prepending rows during a touch near the bottom", async () => {
    await using list = await mountScrolledTo(4350, () => ROW_HEIGHT);
    const anchorTop = list.rowTop(56);

    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.prependRows(10, ROW_HEIGHT);

    await vi.waitFor(() => expect(list.held()).toBeGreaterThanOrEqual(800));
    expect(list.rowTop(56)).toBeCloseTo(anchorTop, 0);

    list.touch("touchend");
    list.scroller().dispatchEvent(new Event("scrollend"));
    expect(list.content().style.translate).toBe("");
    expect(list.scroller().scrollTop).toBeCloseTo(4350 + 800, 0);
    expect(list.rowTop(56)).toBeCloseTo(anchorTop, 0);
  });

  it("enables touch scroll hold after switching from external to internal scrolling", async () => {
    await using list = await mountScrolledToRow30({ scrollElement: null });
    await list.setScrollElement(undefined);

    await vi.waitFor(() =>
      expect(list.rowTop(0)).toBe(list.scroller().getBoundingClientRect().top),
    );
    await act(() =>
      list.listRef.current?.scrollToOffset({ offset: 30 * ROW_HEIGHT, animated: false }),
    );
    await vi.waitFor(() => expect(list.scroller().scrollTop).toBe(30 * ROW_HEIGHT));

    const scrollTop = list.scroller().scrollTop;
    const anchorTop = list.rowTop(31);

    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.growRow28By(300);

    await vi.waitFor(() => expect(list.held()).toBeGreaterThanOrEqual(300));
    expect(list.scroller().scrollTop).toBe(scrollTop);
    expect(list.rowTop(31)).toBeCloseTo(anchorTop, 0);
  });

  it("settles without jumping at scrollTop 0 so row 0 becomes reachable", async () => {
    await using list = await mountScrolledToRow30();
    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.growRow28By(300);
    await vi.waitFor(() => expect(list.held()).toBeGreaterThanOrEqual(300));
    const held = list.held();

    const viewportTop = list.scroller().getBoundingClientRect().top;
    list.scroller().scrollTop = 0;
    // Reaching scrollTop 0 transfers the held offset into scrollTop without jumping content.
    await vi.waitFor(() => {
      expect(list.content().style.translate).toBe("");
      expect(list.scroller().scrollTop).toBeCloseTo(held, 0);
    });

    // Now the remaining `held` pixels above can be scrolled cleanly to row 0.
    list.scroller().scrollTop = 0;
    await vi.waitFor(() => expect(list.rowTop(0)).toBe(viewportTop));
  });

  it("reaches the last row while a correction is held, without a jump when it settles", async () => {
    await using list = await mountScrolledToRow30();
    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.growRow28By(300);
    await vi.waitFor(() => expect(list.held()).toBeGreaterThanOrEqual(300));

    const viewportBottom = list.scroller().getBoundingClientRect().bottom;
    list.scroller().scrollTop = list.scroller().scrollHeight;
    await vi.waitFor(() => expect(list.rowBottom(59)).toBeCloseTo(viewportBottom, 0));

    list.touch("touchend");
    list.scroller().dispatchEvent(new Event("scrollend"));
    expect(list.rowBottom(59)).toBeCloseTo(viewportBottom, 0);
  });

  it("reaches the last row when a held shrink settles at the bottom", async () => {
    await using list = await mountScrolledTo(4400, (index) => (index === 50 ? 380 : ROW_HEIGHT));
    list.touch("touchstart");
    list.scroller().dispatchEvent(new Event("scroll"));
    await list.setRowHeight(50, ROW_HEIGHT);
    await vi.waitFor(() => expect(list.held()).toBeLessThanOrEqual(-300));

    const viewportBottom = list.scroller().getBoundingClientRect().bottom;
    list.scroller().scrollTop = list.scroller().scrollHeight;

    await vi.waitFor(() => {
      expect(list.content().style.translate).toBe("");
      expect(list.rowBottom(59)).toBeCloseTo(viewportBottom, 0);
    });
  });
});

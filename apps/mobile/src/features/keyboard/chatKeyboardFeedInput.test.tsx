import { act } from "react";
import { createRoot } from "react-dom/client";
import type { LayoutChangeEvent } from "react-native";
import type { KeyboardChatScrollViewProps, NativeEvent } from "react-native-keyboard-controller";
import { expect, it, vi } from "vite-plus/test";

const FEED_TAG = 7;
const INPUT_TAG = 42;
const COMPOSER_TAG = 43;

type Shared<T> = { value: T };
type FocusedInput = {
  target: number;
  parentScrollViewTarget: number;
  layout: { contentY: number; height: number };
};
type KeyboardHandler = {
  onStart: (event: NativeEvent) => void;
  onInteractive?: (event: NativeEvent) => void;
  onEnd: (event: NativeEvent) => void;
};

const native = vi.hoisted(() => ({
  handler: null as KeyboardHandler | null,
  input: { value: null } as Shared<FocusedInput | null>,
  scroll: { value: 0 } as Shared<number>,
  layout: { value: { width: 466, height: 678 } } as Shared<{ width: number; height: number }>,
  size: { value: { width: 466, height: 2000 } } as Shared<{ width: number; height: number }>,
}));

// Exercises the patched iOS hook with only Reanimated and native scroll/focus hooks replaced.
vi.mock("react-native-reanimated", () => ({
  useSharedValue: <T,>(value: T): Shared<T> => ({ value }),
}));
vi.mock("react-native-keyboard-controller/src/hooks", () => ({
  useKeyboardHandler: (handler: KeyboardHandler) => {
    native.handler = handler;
  },
  useReanimatedFocusedInput: () => ({ input: native.input }),
}));
vi.mock("react-native-keyboard-controller/src/utils/findNodeHandle", () => ({
  findNodeHandle: () => FEED_TAG,
}));
vi.mock("react-native-keyboard-controller/src/components/hooks/useScrollState", () => ({
  default: () => ({
    layout: native.layout,
    size: native.size,
    offset: native.scroll,
    onLayout: () => {},
    onContentSizeChange: () => {},
  }),
}));

// Metro bundles the library source; a literal import would also make tsc check
// that source against this app's React Native types, which it does not satisfy.
const chatKeyboardSource =
  "react-native-keyboard-controller/src/components/KeyboardChatScrollView/useChatKeyboard/index.ios";
const { useChatKeyboard } = (await import(
  chatKeyboardSource
)) as typeof import("react-native-keyboard-controller/lib/typescript/components/KeyboardChatScrollView/useChatKeyboard/index.ios");

type LiftBehavior = NonNullable<KeyboardChatScrollViewProps["keyboardLiftBehavior"]>;
type Header = Pick<KeyboardChatScrollViewProps, "contentInset" | "obscuredStartInset">;

// The header props ThreadFeed passes: a native top inset on iOS 26+, a list-header spacer before.
const nativeInset = (top: number): Header => ({ contentInset: { top }, obscuredStartInset: top });
const headerSpacer = (top: number): Header => ({ obscuredStartInset: top });

const liftBehaviors: readonly LiftBehavior[] = ["always", "whenAtEnd", "persistent", "never"];

// Composer padding 80 and a 678pt feed viewport by default (2000pt content).
// `inputTop` is the field's initial top relative to the viewport at `restOffset`.
function renderFeed(options: {
  restOffset: number;
  inputTop: number;
  inputHeight?: number;
  keyboardLiftBehavior?: LiftBehavior;
  header?: Header;
  viewportHeight?: number;
  contentHeight?: number;
}) {
  const {
    restOffset,
    inputTop,
    inputHeight = 40,
    keyboardLiftBehavior = "whenAtEnd",
    header = nativeInset(80),
    viewportHeight = 678,
    contentHeight = 2000,
  } = options;
  native.layout.value = { width: 466, height: viewportHeight };
  native.size.value = { width: 466, height: contentHeight };
  native.scroll.value = restOffset;
  let contentY = restOffset + inputTop;
  let contentOffsetY: Shared<number> | undefined;

  function Harness() {
    const chat = useChatKeyboard({ current: {} } as never, {
      inverted: false,
      keyboardLiftBehavior,
      freeze: { value: false } as never,
      offset: 0,
      blankSpace: { value: 0 } as never,
      extraContentPadding: { value: 80 } as never,
      adjustedInsetCompensation: 0,
      adjustedStartInsetCompensation: 0,
      ...header,
    });
    chat.onLayout({} as LayoutChangeEvent);
    contentOffsetY = chat.contentOffsetY;
    return null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Harness />));

  const setFocused = (target: number) => {
    native.input.value =
      target === INPUT_TAG
        ? {
            target: INPUT_TAG,
            parentScrollViewTarget: FEED_TAG,
            layout: { contentY, height: inputHeight },
          }
        : {
            target,
            parentScrollViewTarget: -1,
            layout: { contentY: 0, height: 40 },
          };
  };

  const transition = (height: number, target: number) => {
    setFocused(target);
    const event: NativeEvent = { height, progress: height > 0 ? 1 : 0, duration: 250, target };
    native.handler!.onStart(event);
    native.scroll.value = contentOffsetY!.value;
    native.handler!.onEnd(event);
    return contentOffsetY!.value;
  };

  return {
    openInput: (height = 300) => transition(height, INPUT_TAG),
    openComposer: (height = 300) => transition(height, COMPOSER_TAG),
    hide: () => transition(0, INPUT_TAG),
    cancelInteractiveDrag: (height = 300) => {
      native.handler!.onInteractive?.({
        height: Math.round(height / 2),
        progress: 0.5,
        duration: 0,
        target: INPUT_TAG,
      });
      native.handler!.onInteractive?.({
        height,
        progress: 1,
        duration: 0,
        target: INPUT_TAG,
      });
      native.handler!.onEnd({ height, progress: 1, duration: 250, target: INPUT_TAG });
    },
    interactiveDrag: (height = 120) => {
      native.handler!.onInteractive?.({
        height,
        progress: height / 300,
        duration: 0,
        target: INPUT_TAG,
      });
    },
    interactiveHide: (targetScroll: number) => {
      native.scroll.value = targetScroll;
      native.handler!.onInteractive?.({
        height: 120,
        progress: 0.4,
        duration: 0,
        target: INPUT_TAG,
      });
      const event: NativeEvent = { height: 0, progress: 0, duration: 250, target: INPUT_TAG };
      native.handler!.onStart(event);
      native.handler!.onEnd(event);
      return native.scroll.value;
    },
    growAboveBy: (delta: number) => {
      native.size.value = {
        width: native.size.value.width,
        height: native.size.value.height + delta,
      };
      native.scroll.value += delta;
      contentY += delta;
    },
    [Symbol.dispose]: () => {
      native.input.value = null;
      act(() => root.unmount());
    },
  };
}

it("keeps an already-visible feed input completely still when switching from the composer to a taller secure keyboard", () => {
  // iPhone Pro Max geometry: viewport 932, composer padding 80, header 100.
  // Secret input sits at y=600 at rest; composer opens (300pt) lifting feed to y=300;
  // tapping the secret input raises a taller 345pt secure keyboard (visibleBottom = 932 - 425 = 507).
  using feed = renderFeed({
    restOffset: 1148,
    inputTop: 600,
    inputHeight: 54,
    viewportHeight: 932,
    contentHeight: 2000,
    header: nativeInset(100),
  });

  const composerOffset = feed.openComposer(300);
  const secretOffset = feed.openInput(345);
  const resizedOffset = feed.openInput(300);
  const closedOffset = feed.hide();

  expect(composerOffset).toBe(1448);
  expect(secretOffset).toBe(1448);
  expect(resizedOffset).toBe(1448);
  expect(closedOffset).toBe(1148);
});

it.each(liftBehaviors)(
  "scrolls a covered feed input only far enough to clear the keyboard and returns cleanly on hide (%s)",
  (behavior) => {
    // Viewport 678, header 80, composer 80, keyboard 300 -> visibleBottom = 298.
    // Input at y=468, height=40 -> bottom=508 -> delta = 508 - 298 = 210 (not full 300).
    using feed = renderFeed({
      restOffset: 1402,
      inputTop: 468,
      keyboardLiftBehavior: behavior,
    });

    expect([feed.openInput(300), feed.hide()]).toEqual([1612, 1402]);
  },
);

it.each(liftBehaviors)(
  "keeps an already-visible feed input still on open and hide (%s)",
  (behavior) => {
    using feed = renderFeed({
      restOffset: 1402,
      inputTop: 200,
      keyboardLiftBehavior: behavior,
    });

    expect([feed.openInput(300), feed.hide()]).toEqual([1402, 1402]);
  },
);

it.each([
  ...liftBehaviors.flatMap((behavior) =>
    [nativeInset(80), headerSpacer(80)].map((header) => ({
      name: `moves a partly hidden input below the header (${behavior}, ${header.contentInset ? "native inset" : "header spacer"})`,
      behavior,
      header,
      restOffset: 1322,
      inputTop: 60,
      expected: [1302, 1322],
    })),
  ),
  {
    name: "leaves a short feed resting at its top inset alone for an input in view",
    behavior: "whenAtEnd" as const,
    header: nativeInset(100),
    restOffset: -100,
    inputTop: 150,
    contentHeight: 300,
    expected: [-100, -100],
  },
])("$name, then returns the feed to its offset", (row) => {
  using feed = renderFeed({
    restOffset: row.restOffset,
    inputTop: row.inputTop,
    keyboardLiftBehavior: row.behavior,
    header: row.header,
    ...("contentHeight" in row ? { contentHeight: row.contentHeight } : {}),
  });

  expect([feed.openInput(300), feed.hide()]).toEqual(row.expected);
});

it("still lifts a refocused feed input after end-following content expands while dismissed", () => {
  // Reproduces the stale-measurement regression where content grows by 400pt while dismissed,
  // preserving screen Y (468) while shifting both scroll (1402 -> 1802) and contentY (+400).
  using feed = renderFeed({
    restOffset: 1402,
    inputTop: 468,
    keyboardLiftBehavior: "whenAtEnd",
  });

  expect([feed.openInput(300), feed.hide()]).toEqual([1612, 1402]);

  feed.growAboveBy(400);

  expect([feed.openInput(300), feed.hide()]).toEqual([2012, 1802]);
});

it("returns cleanly when focus moves from an unlifted composer to a feed input", () => {
  using feed = renderFeed({
    restOffset: 500,
    inputTop: 500,
    keyboardLiftBehavior: "whenAtEnd",
  });

  expect([feed.openComposer(300), feed.openInput(300), feed.hide()]).toEqual([500, 742, 500]);
});

it("still lifts the composer by the full keyboard height after focusing a feed input at the end", () => {
  using feed = renderFeed({
    restOffset: 1402,
    inputTop: 468,
    keyboardLiftBehavior: "whenAtEnd",
  });

  expect([feed.openInput(300), feed.openComposer(300), feed.hide()]).toEqual([1612, 1702, 1402]);
});

it("handles interactive dismissal without stranding later feed-input focus", () => {
  using feed = renderFeed({
    restOffset: 1402,
    inputTop: 468,
    keyboardLiftBehavior: "whenAtEnd",
  });

  expect(feed.openInput(300)).toBe(1612);
  expect(feed.interactiveHide(1402)).toBe(1402);
  expect([feed.openInput(300), feed.hide()]).toEqual([1612, 1402]);
});

it("still handles a taller keyboard resize and restores on hide after a canceled interactive drag", () => {
  using feed = renderFeed({
    restOffset: 1402,
    inputTop: 468,
    keyboardLiftBehavior: "whenAtEnd",
  });

  expect(feed.openInput(300)).toBe(1612);
  feed.interactiveDrag(120);
  // Drag canceled and keyboard resizes taller (345pt -> visibleBottom drops by 45pt).
  expect(feed.openInput(345)).toBe(1657);
  expect(feed.hide()).toBe(1402);
});

it("restores on an ordinary hide after a canceled interactive drag settles back at full height", () => {
  using feed = renderFeed({
    restOffset: 500,
    inputTop: 500,
    keyboardLiftBehavior: "whenAtEnd",
  });

  expect(feed.openInput(300)).toBe(742);
  feed.cancelInteractiveDrag(300);
  expect(feed.hide()).toBe(500);
});

it.each(["persistent", "never"] as const)(
  "uncovers a newly focused feed input even when switching to a shorter keyboard (%s)",
  (behavior) => {
    // Viewport 678, composer 80. Composer opens at 345pt, then focus moves to a
    // feed input whose keyboard is 330pt (visibleBottom = 678 - 410 = 268).
    // With input at contentY = 500 + 249 = 749 (never) or 1402 + 249 = 1651 (persistent):
    // at current scroll, inputTop = 249, bottom = 289 -> 21pt covered -> shifts by +21.
    const restOffset = behavior === "persistent" ? 600 : 1402;
    const composerLift = behavior === "persistent" ? 345 : 0;
    using feed = renderFeed({
      restOffset,
      inputTop: composerLift + 249,
      keyboardLiftBehavior: behavior,
    });

    expect(feed.openComposer(345)).toBe(restOffset + composerLift);
    expect(feed.openInput(330)).toBe(restOffset + composerLift + 21);
    expect(feed.hide()).toBe(restOffset + composerLift);
  },
);

it("preserves a persistent composer lift when focusing an already-visible feed input before hiding", () => {
  using feed = renderFeed({
    restOffset: 600,
    inputTop: 500,
    keyboardLiftBehavior: "persistent",
  });

  expect(feed.openComposer(300)).toBe(900);
  // Now input sits at y = 200 (visible between 80 and 298).
  expect(feed.openInput(300)).toBe(900);
  expect(feed.hide()).toBe(900);
});

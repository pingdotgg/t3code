import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { HistorySwipeNavigation } from "./HistorySwipeNavigation";

const navigateHistory = vi.hoisted(() => vi.fn());
vi.mock("../navigationHistory", () => ({ canNavigateHistory: () => true, navigateHistory }));

function swipe(target: Element, deltaX: number) {
  for (const delta of [deltaX, 0]) {
    target.dispatchEvent(new WheelEvent("wheel", { deltaX: delta, bubbles: true, composed: true }));
  }
}

describe("HistorySwipeNavigation", () => {
  it.each([
    ["scrolling left inside a shadow-root scroller keeps the thread", "shadow", 100, -130, false],
    ["scrolling right inside a shadow-root scroller keeps the thread", "shadow", 100, 130, false],
    [
      "scrolling after a shadow scroller remount keeps the thread",
      "shadow-remount",
      100,
      130,
      false,
    ],
    ["scrolling left inside a scroller keeps the thread", "light", 100, -130, false],
    ["scrolling at a shadow-root scroller's left edge keeps the thread", "shadow", 0, -130, false],
    [
      "scrolling at a shadow-root scroller's right edge keeps the thread",
      "shadow",
      800,
      130,
      false,
    ],
    ["scrolling at a scroller's left edge keeps the thread", "light", 0, -130, false],
    ["scrolling at a scroller's right edge keeps the thread", "light", 800, 130, false],
    ["scrolling over a preview panel keeps the thread", "preview-panel", 0, -130, false],
    ["scrolling over a desktop preview keeps the thread", "preview-viewport", 0, 130, false],
    ["scrolling over a streamed preview keeps the thread", "server-browser", 0, -130, false],
    ["swiping back over a panel without overflow navigates", "none", 0, -130, true],
    ["a swipe that started in a closed dialog keeps the thread", "closed-dialog", 0, -130, false],
    ["swiping back over an open alert dialog keeps the thread", "alertdialog", 0, -130, false],
  ] as const)("%s", async (_name, scroller, scrollLeft, deltaX, navigates) => {
    navigateHistory.mockReset();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await using screen = await render(<HistorySwipeNavigation />);
    const panel = screen.container.appendChild(document.createElement("div"));
    const root = scroller.startsWith("shadow") ? panel.attachShadow({ mode: "open" }) : panel;
    const viewport = root.appendChild(document.createElement("div"));
    const noOverflow = !scroller.startsWith("shadow") && scroller !== "light";
    if (scroller === "preview-panel") panel.setAttribute("data-preview-panel-mode", "inline");
    if (scroller === "preview-viewport") panel.setAttribute("data-preview-viewport", "tab");
    if (scroller === "server-browser") panel.setAttribute("data-server-browser-surface", "tab");
    if (scroller === "alertdialog") panel.setAttribute("role", "alertdialog");
    viewport.style.cssText = `width: 200px; overflow-x: ${noOverflow ? "visible" : "auto"}`;
    const content = viewport.appendChild(document.createElement("div"));
    content.style.cssText = `height: 20px; width: ${noOverflow ? 100 : 1000}px`;
    viewport.scrollLeft = scrollLeft;

    if (scroller === "closed-dialog") {
      panel.setAttribute("role", "dialog");
      content.dispatchEvent(new WheelEvent("wheel", { deltaX: -1, bubbles: true, composed: true }));
      panel.remove();
      screen.container.appendChild(viewport);
    }

    if (scroller === "shadow-remount") {
      content.dispatchEvent(new WheelEvent("wheel", { deltaX: 1, bubbles: true, composed: true }));
      const replacement = viewport.cloneNode(true) as HTMLDivElement;
      viewport.replaceWith(replacement);
      replacement.scrollLeft = scrollLeft;
      swipe(replacement, deltaX);
    } else {
      swipe(content, deltaX);
    }

    expect(navigateHistory).toHaveBeenCalledTimes(navigates ? 1 : 0);
  });

  it.each([
    [
      "a macOS trackpad swipe opening with one native pixel at 299% zoom navigates",
      1.2 ** 6,
      [[-1 / 1.2 ** 6, 1], ...Array.from({ length: 6 }, () => [-60 / 1.2 ** 6, 60] as const)],
      true,
    ],
    [
      "a macOS trackpad swipe opening on a wheel-notch multiple navigates",
      1,
      [
        [-40, 120],
        [-60, 180],
        [-60, 180],
      ],
      true,
    ],
    [
      "slow macOS mouse wheel notches keep the thread",
      1,
      [
        [-40, 120],
        [-40, 120],
        [-40, 120],
      ],
      false,
    ],
    [
      "two mouse wheel notches at 120% zoom keep the thread",
      1.2,
      [
        [-100, 99],
        [-100, 99],
      ],
      false,
    ],
  ] as const)("%s", async (_name, zoomFactor, events, navigates) => {
    navigateHistory.mockReset();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    using _bridge = stubGlobal("desktopBridge", {
      getWindowZoomFactor: () => zoomFactor,
      onTrackpadScrollBegin: () => () => {},
      onTrackpadScrollEnd: () => () => {},
    });
    await using screen = await render(<HistorySwipeNavigation />);
    const target = screen.container.appendChild(document.createElement("div"));
    for (const [deltaX, wheelDeltaX] of [...events, [0, 0]]) {
      const init = { deltaX, wheelDeltaX, bubbles: true };
      target.dispatchEvent(new WheelEvent("wheel", init));
    }
    expect(navigateHistory).toHaveBeenCalledTimes(navigates ? 1 : 0);
  });

  it("a horizontal mouse wheel tick off macOS keeps the thread", async () => {
    navigateHistory.mockReset();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    await using screen = await render(<HistorySwipeNavigation />);
    const content = screen.container.appendChild(document.createElement("div"));
    content.style.cssText = "height: 20px; width: 100px";

    swipe(content, -120);

    expect(navigateHistory).not.toHaveBeenCalled();
  });

  it.each([
    ["Shift-scroll keeps the thread", [[-130, true]]],
    [
      "pressing Shift during a swipe cancels navigation",
      [
        [-130, false],
        [-1, true],
      ],
    ],
    [
      "releasing Shift during a scroll keeps the thread",
      [
        [-1, true],
        [-130, false],
      ],
    ],
  ] as const)("%s", async (_name, events) => {
    navigateHistory.mockReset();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await using screen = await render(<HistorySwipeNavigation />);
    for (const [deltaX, shiftKey] of [...events, [0, false] as const]) {
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX, shiftKey, bubbles: true }));
    }
    expect(navigateHistory).not.toHaveBeenCalled();
  });

  // A vertical scroll 15° off vertical.
  const drift = Array.from({ length: 30 }, () => [-4, 15] as const);
  it.each([
    [
      "a vertical scroll that starts slightly diagonally keeps the thread",
      [[-5, 3], ...drift],
      false,
    ],
    [
      "a swipe that leans diagonally for two events navigates",
      [
        [-5, 3],
        [-2, 2],
        [-150, 0],
      ],
      true,
    ],
    ["a single diagonal event past the trigger keeps the thread", [[-130, 100]], false],
  ] as const)("%s", async (_name, events, navigates) => {
    navigateHistory.mockReset();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await using screen = await render(<HistorySwipeNavigation />);
    const panel = screen.container.appendChild(document.createElement("div"));
    for (const [deltaX, deltaY] of [...events, [0, 0] as const]) {
      panel.dispatchEvent(
        new WheelEvent("wheel", { deltaX, deltaY, bubbles: true, composed: true }),
      );
    }

    expect(navigateHistory).toHaveBeenCalledTimes(navigates ? 1 : 0);
  });

  function stubTrackpadBridge() {
    let onBegin: (() => void) | undefined;
    let onEnd: (() => void) | undefined;
    const bridge = stubGlobal("desktopBridge", {
      getWindowZoomFactor: () => 1,
      onTrackpadScrollBegin: (listener: () => void) => {
        onBegin = listener;
        return () => {
          onBegin = undefined;
        };
      },
      onTrackpadScrollEnd: (listener: () => void) => {
        onEnd = listener;
        return () => {
          onEnd = undefined;
        };
      },
    });
    return {
      begin: () => onBegin?.(),
      end: () => onEnd?.(),
      [Symbol.dispose]: () => bridge[Symbol.dispose](),
    };
  }

  function swipeIndicator(container: HTMLElement) {
    const overlay = container.querySelector<HTMLElement>('[aria-hidden="true"]');
    const pill = overlay?.firstElementChild as HTMLElement | null;
    return { overlay, pill };
  }

  it("does not stick the indicator on a trailing wheel after scroll end or when scroll end never arrives", async () => {
    navigateHistory.mockReset();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    using trackpad = stubTrackpadBridge();
    await using screen = await render(<HistorySwipeNavigation />);
    using _timers = fakeTimers();

    // Trailing passive wheel buffered past gestureScrollEnd stays ignored and does not stick.
    await act(() => {
      trackpad.begin();
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX: -20, bubbles: true }));
    });
    expect(swipeIndicator(screen.container).pill?.style.opacity).toBe("1");
    await act(() => {
      trackpad.end();
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX: -20, bubbles: true }));
    });
    expect(swipeIndicator(screen.container).pill?.style.opacity).toBe("0");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(swipeIndicator(screen.container).overlay).toBeNull();

    // A later swipe still navigates normally.
    await act(() => {
      trackpad.begin();
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX: -130, bubbles: true }));
      trackpad.end();
    });
    expect(navigateHistory).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(swipeIndicator(screen.container).overlay).toBeNull();

    // If scroll end never arrives, the idle watchdog hides and unmounts without navigating.
    await act(() => {
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX: -130, bubbles: true }));
    });
    expect(swipeIndicator(screen.container).pill?.style.opacity).toBe("1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    expect(swipeIndicator(screen.container).overlay).toBeNull();
    expect(navigateHistory).toHaveBeenCalledTimes(1);
  });

  it("keeps a vertical scroll ignored on delayed scroll begin and recovers after a dropped scroll end", async () => {
    navigateHistory.mockReset();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    using trackpad = stubTrackpadBridge();
    await using screen = await render(<HistorySwipeNavigation />);
    using _timers = fakeTimers();

    // Delayed scroll-begin after the first vertical wheel must not un-ignore the current scroll.
    await act(() => {
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaY: 30, bubbles: true }));
      trackpad.begin();
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX: -130, bubbles: true }));
    });
    expect(swipeIndicator(screen.container).overlay).toBeNull();
    expect(navigateHistory).not.toHaveBeenCalled();

    // Resting fingers keep the scroll open, so drifting sideways afterwards stays rejected.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    await act(() => {
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX: -130, bubbles: true }));
    });
    expect(swipeIndicator(screen.container).overlay).toBeNull();

    // A second scroll-begin after a dropped scroll-end starts a fresh gesture instead of swallowing it.
    await act(() => {
      trackpad.begin();
      screen.container.dispatchEvent(new WheelEvent("wheel", { deltaX: -130, bubbles: true }));
      trackpad.end();
    });
    expect(navigateHistory).toHaveBeenCalledTimes(1);
  });
});

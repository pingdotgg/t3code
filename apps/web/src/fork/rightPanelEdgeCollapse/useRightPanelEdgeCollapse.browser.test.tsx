import "~/index.css";

import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { PreviewPanelShell } from "~/components/preview/PreviewPanelShell";
import { usePreviewPanelInlineSize } from "~/hooks/usePreviewPanelInlineSize";
import { RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";

import { act, fakeTimers, render, type Screen } from "../../../test/render";
import { useRightPanelClosePreview } from "./closePreview";
import { useRightPanelEdgeCollapse } from "./useRightPanelEdgeCollapse";

const KEY = "test:edge-collapse-width";
const OTHER_KEY = "test:edge-collapse-width:other";
const START_WIDTH = 500;
// A 1280px viewport caps the panel at 1200 - 360 = 840px in this 1200px row.
const ROW_WIDTH = 1200;

interface HarnessProps {
  readonly storageKey?: string;
  /** Whether the callbacks close or maximize the panel, as ChatView's do. */
  readonly applies?: boolean;
  readonly onClosePanel: () => void;
  readonly onMaximizePanel: () => void;
}

function Harness(props: HarnessProps) {
  const [open, setOpen] = useState(true);
  const [maximized, setMaximized] = useState(false);
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const widthStorageKey = props.storageKey ?? KEY;
  const closePreview = useRightPanelClosePreview(widthStorageKey);
  const { inlineSize, surfaceHidden } = useRightPanelEdgeCollapse({
    inlineSize: usePreviewPanelInlineSize({ container: row, widthStorageKey }),
    container: row,
    widthStorageKey,
    enabled: open && !maximized,
    onClosePanel: () => {
      props.onClosePanel();
      if (props.applies ?? true) setOpen(false);
    },
    onMaximizePanel: () => {
      props.onMaximizePanel();
      if (props.applies ?? true) setMaximized(true);
    },
  });
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <button type="button" onClick={() => setMaximized(false)}>
        Restore
      </button>
      <button type="button" onClick={() => setMaximized(true)}>
        Maximize
      </button>
      <button type="button" onClick={() => setOpen(false)}>
        Close
      </button>
      <div ref={setRow} style={{ display: "flex", width: ROW_WIDTH, height: 300 }}>
        {/* As ChatView's chat column does, give the whole row to a maximized panel. */}
        <div style={maximized ? { flex: "none", width: 0 } : { flex: "1 1 0", minWidth: 0 }} />
        <PreviewPanelShell mode="inline" open={open} maximized={maximized} inlineSize={inlineSize}>
          <div data-testid="surface-visible">{String(open && !surfaceHidden)}</div>
          <div data-testid="close-preview">{String(closePreview)}</div>
        </PreviewPanelShell>
      </div>
    </>
  );
}

function pointer(target: EventTarget, type: string, x: number) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      button: type === "pointermove" ? -1 : 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: 100,
    }),
  );
}

// Each test fakes timers after mounting, so a drag frame runs only when advanced.
const nextFrame = () => act(() => vi.advanceTimersToNextFrame());

/** Saves the starting width under both keys for one test. */
function seedWidths(): Disposable {
  localStorage.setItem(KEY, String(START_WIDTH));
  localStorage.setItem(OTHER_KEY, String(START_WIDTH));
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(KEY);
      localStorage.removeItem(OTHER_KEY);
    },
  };
}

async function setup(props: Partial<HarnessProps> = {}) {
  await page.viewport(1280, 800);
  const callbacks = { onClosePanel: vi.fn(), onMaximizePanel: vi.fn() };
  const element = (overrides: Partial<HarnessProps> = {}) => (
    <Harness {...callbacks} {...props} {...overrides} />
  );
  const screen = await render(element(), { router: false });
  const host = screen.container.querySelector<HTMLElement>("[data-preview-panel-mode]")!;
  const handle = screen.container.querySelector<HTMLElement>('[role="separator"]')!;
  const surfaceVisible = () =>
    screen.container.querySelector('[data-testid="surface-visible"]')?.textContent;
  const closePreview = () =>
    screen.container.querySelector('[data-testid="close-preview"]')?.textContent;
  // Synthetic drag events have no active browser pointer to capture.
  vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
  const startX = handle.getBoundingClientRect().left;
  const drag = {
    // `width` is the panel width the pointer asks for; the handle sits on the panel's left edge.
    async start() {
      await act(() => pointer(handle, "pointerdown", startX));
    },
    async moveTo(width: number) {
      pointer(handle, "pointermove", startX + START_WIDTH - width);
      await nextFrame();
    },
    async release(width: number) {
      await act(() => pointer(handle, "pointerup", startX + START_WIDTH - width));
    },
  };
  const rerender = (overrides: Partial<HarnessProps>) => screen.rerender(element(overrides));
  return { screen, host, handle, drag, callbacks, rerender, surfaceVisible, closePreview };
}

function expectRestingPanel(host: HTMLElement, width: number) {
  expect(host.style.width).toBe(`var(${RESIZABLE_WIDTH_PROPERTY})`);
  expect(host.style.borderLeftWidth).toBe("");
  expect(host.style.transitionProperty).toBe("");
  expect(host.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe(`${width}px`);
  expect(host.getBoundingClientRect().width).toBe(width);
}

async function click(screen: Screen, name: string) {
  const button = screen.getByRole("button", { name }).element() as HTMLButtonElement;
  await act(() => button.click());
}

describe("useRightPanelEdgeCollapse", () => {
  it("resizes and saves the width between the edges", async () => {
    using _storage = seedWidths();
    const { screen, host, drag, callbacks, surfaceVisible } = await setup();
    await using _screen = screen;
    using _timers = fakeTimers();
    expectRestingPanel(host, START_WIDTH);

    await drag.start();
    await drag.moveTo(600);
    expect(host.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe("600px");
    expect(surfaceVisible()).toBe("true");
    await drag.release(600);

    expect(localStorage.getItem(KEY)).toBe("600");
    expectRestingPanel(host, 600);
    expect(surfaceVisible()).toBe("true");
    expect(callbacks.onClosePanel).not.toHaveBeenCalled();
    expect(callbacks.onMaximizePanel).not.toHaveBeenCalled();
  });

  it("closes past the right edge, hides hosted surfaces during preview, and reopens at the pre-drag width", async () => {
    using _storage = seedWidths();
    const { screen, host, drag, callbacks, surfaceVisible, closePreview } = await setup();
    await using _screen = screen;
    using _timers = fakeTimers();

    await drag.start();
    await drag.moveTo(50);
    expect(host.style.width).toBe("0px");
    expect(host.style.borderLeftWidth).toBe("0px");
    expect(host.getBoundingClientRect().width).toBe(0);
    expect(surfaceVisible()).toBe("false");
    expect(closePreview()).toBe("true");

    await drag.moveTo(200);
    expect(host.style.width).toBe(`var(${RESIZABLE_WIDTH_PROPERTY})`);
    expect(host.getBoundingClientRect().width).toBe(360);
    expect(surfaceVisible()).toBe("true");
    expect(closePreview()).toBe("false");

    await drag.moveTo(50);
    expect(surfaceVisible()).toBe("false");
    expect(closePreview()).toBe("true");
    await drag.release(50);
    expect(callbacks.onClosePanel).toHaveBeenCalledOnce();
    expect(callbacks.onMaximizePanel).not.toHaveBeenCalled();
    expect(host.style.width).toBe("0px");
    expect(surfaceVisible()).toBe("false");
    expect(closePreview()).toBe("false");
    expect(host.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe(`${START_WIDTH}px`);
    expect(localStorage.getItem(KEY)).toBe(String(START_WIDTH));

    await click(screen, "Reopen");
    expectRestingPanel(host, START_WIDTH);
    expect(surfaceVisible()).toBe("true");
  });

  it("maximizes past the left edge and restores the width it had before the drag", async () => {
    using _storage = seedWidths();
    const { screen, host, drag, callbacks, surfaceVisible } = await setup();
    await using _screen = screen;
    using _timers = fakeTimers();

    await drag.start();
    await drag.moveTo(ROW_WIDTH - 40);
    expect(host.style.width).toBe("100%");
    expect(host.getBoundingClientRect().width).toBe(ROW_WIDTH);
    expect(surfaceVisible()).toBe("true");

    await drag.moveTo(900);
    expect(host.style.width).toBe(`var(${RESIZABLE_WIDTH_PROPERTY})`);
    expect(host.getBoundingClientRect().width).toBe(840);

    await drag.moveTo(ROW_WIDTH - 40);
    await drag.release(ROW_WIDTH - 40);
    expect(callbacks.onMaximizePanel).toHaveBeenCalledOnce();
    expect(callbacks.onClosePanel).not.toHaveBeenCalled();
    expect(host.dataset.previewPanelMaximized).toBe("true");
    expect(host.getBoundingClientRect().width).toBe(ROW_WIDTH);
    expect(host.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe(`${START_WIDTH}px`);
    expect(localStorage.getItem(KEY)).toBe(String(START_WIDTH));

    await click(screen, "Restore");
    expectRestingPanel(host, START_WIDTH);
  });

  it("reverts a close or maximize preview when the pointer is cancelled or the window blurs", async () => {
    using _storage = seedWidths();
    const { screen, host, handle, drag, callbacks, surfaceVisible, closePreview } = await setup();
    await using _screen = screen;
    using _timers = fakeTimers();

    await drag.start();
    await drag.moveTo(50);
    expect(surfaceVisible()).toBe("false");
    expect(closePreview()).toBe("true");
    await act(() => pointer(handle, "pointercancel", 0));
    expectRestingPanel(host, START_WIDTH);
    expect(surfaceVisible()).toBe("true");
    expect(closePreview()).toBe("false");

    await drag.start();
    await drag.moveTo(ROW_WIDTH - 40);
    await act(() => window.dispatchEvent(new Event("blur")));
    expectRestingPanel(host, START_WIDTH);

    await drag.release(ROW_WIDTH - 40);
    expect(callbacks.onClosePanel).not.toHaveBeenCalled();
    expect(callbacks.onMaximizePanel).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(String(START_WIDTH));
  });

  it("abandons the drag when the panel switches width keys", async () => {
    using _storage = seedWidths();
    const { screen, host, drag, callbacks, rerender, surfaceVisible, closePreview } = await setup();
    await using _screen = screen;
    using _timers = fakeTimers();

    await drag.start();
    await drag.moveTo(50);
    expect(surfaceVisible()).toBe("false");
    expect(closePreview()).toBe("true");
    await rerender({ storageKey: OTHER_KEY });
    expectRestingPanel(host, START_WIDTH);
    expect(surfaceVisible()).toBe("true");
    expect(closePreview()).toBe("false");
    // Switching back to the original key confirms the old key was cleared too.
    await rerender({ storageKey: KEY });
    expect(closePreview()).toBe("false");

    await drag.release(50);
    expect(callbacks.onClosePanel).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(String(START_WIDTH));
    expect(localStorage.getItem(OTHER_KEY)).toBe(String(START_WIDTH));
  });

  it("abandons the drag and keeps the new state when a shortcut maximizes or closes the panel", async () => {
    using _storage = seedWidths();
    const { screen, host, drag, callbacks, surfaceVisible } = await setup();
    await using _screen = screen;
    using _timers = fakeTimers();

    await drag.start();
    await drag.moveTo(50);
    await click(screen, "Maximize");
    expect(host.dataset.previewPanelMaximized).toBe("true");
    expect(host.getBoundingClientRect().width).toBe(ROW_WIDTH);
    expect(surfaceVisible()).toBe("true");
    await drag.release(50);
    await click(screen, "Restore");
    expectRestingPanel(host, START_WIDTH);

    await drag.start();
    await drag.moveTo(ROW_WIDTH - 40);
    await click(screen, "Close");
    expect(host.style.width).toBe("0px");
    expect(host.dataset.workspaceUnavailable).toBe("true");
    await drag.release(ROW_WIDTH - 40);
    await click(screen, "Reopen");
    expectRestingPanel(host, START_WIDTH);

    expect(callbacks.onClosePanel).not.toHaveBeenCalled();
    expect(callbacks.onMaximizePanel).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(String(START_WIDTH));
  });

  it("gives the width and surface visibility back when the close callback leaves the panel open", async () => {
    using _storage = seedWidths();
    const { screen, host, drag, callbacks, surfaceVisible, closePreview } = await setup({
      applies: false,
    });
    await using _screen = screen;
    using _timers = fakeTimers();

    await drag.start();
    await drag.moveTo(50);
    expect(surfaceVisible()).toBe("false");
    expect(closePreview()).toBe("true");
    await drag.release(50);
    expect(callbacks.onClosePanel).toHaveBeenCalledOnce();
    expect(surfaceVisible()).toBe("true");
    expect(closePreview()).toBe("false");
    await nextFrame();
    expectRestingPanel(host, START_WIDTH);
  });

  it("measures edge zones from the rendered width if grabbed mid-opening animation", async () => {
    using _storage = seedWidths();
    const { screen, host, handle, callbacks } = await setup();
    await using _screen = screen;
    using _timers = fakeTimers();

    // Simulate an opening animation currently halfway open at 220px toward START_WIDTH (500px).
    host.style.width = "220px";
    const rightEdge = host.getBoundingClientRect().right;
    const midX = handle.getBoundingClientRect().left;
    expect(host.getBoundingClientRect().width).toBe(220);

    await act(() => pointer(handle, "pointerdown", midX));
    // Drag to 50px from the right edge (170px right of midX).
    pointer(handle, "pointermove", rightEdge - 50);
    await nextFrame();
    expect(host.getBoundingClientRect().width).toBe(0);

    await act(() => pointer(handle, "pointerup", rightEdge - 50));
    expect(callbacks.onClosePanel).toHaveBeenCalledOnce();
    expect(localStorage.getItem(KEY)).toBe(String(START_WIDTH));
  });
});

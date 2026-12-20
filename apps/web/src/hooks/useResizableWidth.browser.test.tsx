import type { CSSProperties } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { FileExplorerPane } from "~/components/files/FileExplorerPane";
import { act, render } from "../../test/render";
import {
  RESIZABLE_HEIGHT_PROPERTY,
  useResizableDimension,
  useResizableWidth,
} from "./useResizableWidth";

const STORAGE_KEY = "test:responsive-panel-width";
const HEIGHT_STORAGE_KEY = "test:responsive-panel-height";
const PANE_WIDTH_KEY = "test:file-explorer-pane-width";
const PANE_HEIGHT_KEY = "test:file-explorer-pane-height";

function Panel({ defaultWidth }: { defaultWidth: number }) {
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey: STORAGE_KEY,
    defaultWidth,
    minWidth: 160,
    maxWidth: 560,
    edge: "left",
  });
  return (
    <>
      <button onClick={() => setWidth(350)}>{width}</button>
      <div role="separator" style={{ width: 8, height: 40 }} {...handlers} />
    </>
  );
}

function VerticalPanel({ defaultHeight }: { defaultHeight: number }) {
  const { size, setSize, handlers } = useResizableDimension({
    storageKey: HEIGHT_STORAGE_KEY,
    defaultSize: defaultHeight,
    minSize: 120,
    maxSize: 520,
    edge: "top",
    cssProperty: RESIZABLE_HEIGHT_PROPERTY,
  });
  return (
    <div style={{ [RESIZABLE_HEIGHT_PROPERTY]: `${size}px` } as CSSProperties}>
      <button onClick={() => setSize(280)}>{size}</button>
      <div role="separator" style={{ width: 40, height: 8 }} {...handlers} />
    </div>
  );
}

describe("useResizableWidth", () => {
  it("follows a responsive default until the user saves a width", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={320} />, { router: false });
      expect(screen.container.textContent).toBe("320");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("200");

      await act(() => screen.container.querySelector("button")!.click());
      await screen.rerender(<Panel defaultWidth={180} />);
      expect(screen.container.textContent).toBe("350");

      await screen.unmount();
      await using restored = await render(<Panel defaultWidth={200} />, { router: false });
      expect(restored.container.textContent).toBe("350");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("resizes vertically along the top edge via pointer drag and persists height", async () => {
    const previous = localStorage.getItem(HEIGHT_STORAGE_KEY);
    localStorage.removeItem(HEIGHT_STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<VerticalPanel defaultHeight={260} />, { router: false });
      expect(screen.container.textContent).toBe("260");
      await screen.rerender(<VerticalPanel defaultHeight={180} />);
      expect(screen.container.textContent).toBe("180");

      const separator = screen.container.querySelector<HTMLElement>('[role="separator"]')!;
      // Real pointer capture requires an active browser pointer; mock only the capture methods.
      separator.setPointerCapture = () => {};
      separator.hasPointerCapture = () => true;
      separator.releasePointerCapture = () => {};

      // Dragging the top edge upward (decreasing clientY) increases height.
      await act(() => {
        separator.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 20,
            clientY: 300,
          }),
        );
        separator.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 20,
            clientY: 220,
          }),
        );
        separator.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 20,
            clientY: 220,
          }),
        );
      });
      expect(screen.container.textContent).toBe("260");
      expect(localStorage.getItem(HEIGHT_STORAGE_KEY)).toBe("260");

      await screen.unmount();
      await using restored = await render(<VerticalPanel defaultHeight={180} />, { router: false });
      expect(restored.container.textContent).toBe("260");
    } finally {
      if (previous === null) localStorage.removeItem(HEIGHT_STORAGE_KEY);
      else localStorage.setItem(HEIGHT_STORAGE_KEY, previous);
    }
  });

  it("isolates storage keys, preserves children, and cancels mid-drag when FileExplorerPane flips orientation", async () => {
    const previousWidth = localStorage.getItem(PANE_WIDTH_KEY);
    const previousHeight = localStorage.getItem(PANE_HEIGHT_KEY);
    localStorage.removeItem(PANE_WIDTH_KEY);
    localStorage.removeItem(PANE_HEIGHT_KEY);

    function Harness({
      orientation,
      containerWidth = 700,
    }: {
      orientation: "vertical" | "horizontal";
      containerWidth?: number;
    }) {
      return (
        <div
          style={{
            display: "flex",
            flexDirection: orientation === "vertical" ? "column" : "row",
            width: `${containerWidth}px`,
            height: "600px",
          }}
        >
          <div style={{ flex: 1, minHeight: 0, minWidth: 0 }} />
          <FileExplorerPane
            resizable
            orientation={orientation}
            storageKey={orientation === "vertical" ? PANE_HEIGHT_KEY : PANE_WIDTH_KEY}
            defaultWidth={240}
            defaultHeight={220}
          >
            <input aria-label="Explorer draft" defaultValue="keep-me" />
          </FileExplorerPane>
        </div>
      );
    }

    const mockCapture = (el: HTMLElement) => {
      el.setPointerCapture = () => {};
      el.hasPointerCapture = () => true;
      el.releasePointerCapture = () => {};
    };

    try {
      await using screen = await render(<Harness orientation="vertical" />, { router: false });
      const input = screen.container.querySelector<HTMLInputElement>("input")!;
      input.value = "edited-filter";

      const verticalSeparator = screen.container.querySelector<HTMLElement>('[role="separator"]')!;
      expect(verticalSeparator.getAttribute("aria-valuenow")).toBe("220");
      mockCapture(verticalSeparator);

      await act(() => {
        verticalSeparator.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 20,
            clientY: 300,
          }),
        );
        verticalSeparator.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 20,
            clientY: 240,
          }),
        );
        verticalSeparator.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 20,
            clientY: 240,
          }),
        );
      });
      expect(localStorage.getItem(PANE_HEIGHT_KEY)).toBe("280");
      expect(localStorage.getItem(PANE_WIDTH_KEY)).toBeNull();

      // Switch to horizontal: keeps child mounted, uses horizontal default, never leaks vertical height.
      await screen.rerender(<Harness orientation="horizontal" />);
      expect(screen.container.querySelector<HTMLInputElement>("input")?.value).toBe(
        "edited-filter",
      );
      const horizontalSeparator =
        screen.container.querySelector<HTMLElement>('[role="separator"]')!;
      expect(horizontalSeparator.getAttribute("aria-valuenow")).toBe("240");
      expect(localStorage.getItem(PANE_WIDTH_KEY)).toBeNull();

      mockCapture(horizontalSeparator);
      await act(() => {
        horizontalSeparator.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 2,
            clientX: 400,
            clientY: 20,
          }),
        );
        horizontalSeparator.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            button: 0,
            pointerId: 2,
            clientX: 350,
            clientY: 20,
          }),
        );
        horizontalSeparator.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            pointerId: 2,
            clientX: 350,
            clientY: 20,
          }),
        );
      });
      expect(localStorage.getItem(PANE_WIDTH_KEY)).toBe("290");
      expect(localStorage.getItem(PANE_HEIGHT_KEY)).toBe("280");

      // Switch back to vertical: restores saved height.
      await screen.rerender(<Harness orientation="vertical" />);
      const restoredVerticalSeparator =
        screen.container.querySelector<HTMLElement>('[role="separator"]')!;
      await vi.waitFor(() =>
        expect(restoredVerticalSeparator.getAttribute("aria-valuenow")).toBe("280"),
      );

      // Start dragging vertically, then flip orientation mid-drag without releasing.
      mockCapture(restoredVerticalSeparator);
      await act(() => {
        restoredVerticalSeparator.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 3,
            clientX: 20,
            clientY: 300,
          }),
        );
        restoredVerticalSeparator.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            button: 0,
            pointerId: 3,
            clientX: 20,
            clientY: 200,
          }),
        );
      });
      expect(document.body.style.cursor).toBe("row-resize");

      await screen.rerender(<Harness orientation="horizontal" />);
      expect(document.body.style.cursor).toBe("");
      expect(document.body.style.userSelect).toBe("");
      expect(localStorage.getItem(PANE_HEIGHT_KEY)).toBe("280");
      expect(localStorage.getItem(PANE_WIDTH_KEY)).toBe("290");
    } finally {
      if (previousWidth === null) localStorage.removeItem(PANE_WIDTH_KEY);
      else localStorage.setItem(PANE_WIDTH_KEY, previousWidth);
      if (previousHeight === null) localStorage.removeItem(PANE_HEIGHT_KEY);
      else localStorage.setItem(PANE_HEIGHT_KEY, previousHeight);
    }
  });
});

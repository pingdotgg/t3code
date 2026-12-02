import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "./useResizableWidth";

const STORAGE_KEY = "test:responsive-panel-width";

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

function BoundedPanel({ maxWidth }: { maxWidth: number }) {
  const { width } = useResizableWidth({
    storageKey: STORAGE_KEY,
    defaultWidth: 540,
    minWidth: 360,
    maxWidth,
    edge: "left",
  });
  return <span>{width}</span>;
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

  it("keeps the default responsive after a stationary click and persists an actual drag", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={240} />, { router: false });
      await screen.getByRole("separator").click();
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
      await screen.rerender(<Panel defaultWidth={256} />);
      expect(screen.container.textContent).toBe("256");

      const handle = screen.container.querySelector<HTMLElement>('[role="separator"]')!;
      // Synthetic drag events have no active browser pointer to capture.
      using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      const { cursor, userSelect } = document.body.style;
      const expectBodyStyles = () => {
        expect(document.body.style.cursor).toBe(cursor);
        expect(document.body.style.userSelect).toBe(userSelect);
      };
      const startSelection = () =>
        screen.container.dispatchEvent(
          new Event("selectstart", { bubbles: true, cancelable: true }),
        );
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
      });
      expectBodyStyles();
      expect(getComputedStyle(handle).cursor).toBe("col-resize");
      expect(startSelection()).toBe(false);
      await screen.rerender(<Panel defaultWidth={280} />);
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 500 }));
      });
      expectBodyStyles();
      expect(handle.style.cursor).toBe("");
      expect(startSelection()).toBe(true);
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
      expect(screen.container.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe("280px");

      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
        handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 0 }));
      });
      await vi.waitFor(() =>
        expect(screen.container.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe("560px"),
      );
      expectBodyStyles();
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 450 }));
      });
      expectBodyStyles();
      expect(localStorage.getItem(STORAGE_KEY)).toBe("330");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("330");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("restores selection and the handle cursor when unmounted during a drag", async () => {
    // This hook only needs browser storage and React; no navigation is involved.
    await using screen = await render(<Panel defaultWidth={320} />, { router: false });
    const handle = screen.container.querySelector<HTMLElement>('[role="separator"]')!;
    handle.style.setProperty("cursor", "crosshair", "important");
    // Synthetic drag events have no active browser pointer to capture.
    using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
    const startSelection = () =>
      document.body.dispatchEvent(new Event("selectstart", { bubbles: true, cancelable: true }));
    handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    expect(getComputedStyle(handle).cursor).toBe("col-resize");
    expect(startSelection()).toBe(false);

    const editor = document.createElement("div");
    editor.contentEditable = "true";
    const editorText = document.createTextNode("composer text");
    editor.append(editorText);
    screen.container.append(editor);
    expect(
      editorText.dispatchEvent(new Event("selectstart", { bubbles: true, cancelable: true })),
    ).toBe(true);

    await screen.unmount();
    expect(handle.style.cursor).toBe("crosshair");
    expect(handle.style.getPropertyPriority("cursor")).toBe("important");
    expect(startSelection()).toBe(true);
  });

  it("returns to the saved width when the bounds widen again", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.setItem(STORAGE_KEY, "850");
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<BoundedPanel maxWidth={700} />, { router: false });
      expect(screen.container.textContent).toBe("700");
      await screen.rerender(<BoundedPanel maxWidth={640} />);
      expect(screen.container.textContent).toBe("640");
      await screen.rerender(<BoundedPanel maxWidth={1120} />);
      expect(screen.container.textContent).toBe("850");
      expect(localStorage.getItem(STORAGE_KEY)).toBe("850");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });
});

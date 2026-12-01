import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import { observeSelectionActions, SELECTION_MULTI_CLICK_INTERVAL_MS } from "./selectionActions";

describe("observeSelectionActions", () => {
  it.each([
    { immediateMultiClick: false, nextFrame: [], afterInterval: [[{ x: 40, y: 12 }]] },
    { immediateMultiClick: true, nextFrame: [[null]], afterInterval: [[null]] },
  ])(
    "double-click with immediateMultiClick=$immediateMultiClick",
    ({ immediateMultiClick, nextFrame, afterInterval }) => {
      using stack = new DisposableStack();
      const element = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
        e.remove(),
      );
      stack.use(fakeTimers());
      const onSelection = vi.fn();
      const actions = observeSelectionActions({
        element,
        immediateMultiClick,
        onSelection,
        onDismiss: () => {},
      });
      stack.defer(() => actions.dispose());

      element.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0 }),
      );
      element.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          button: 0,
          detail: 2,
          clientX: 40,
          clientY: 12,
        }),
      );

      vi.advanceTimersByTime(20);
      expect(onSelection.mock.calls).toEqual(nextFrame);
      vi.advanceTimersByTime(SELECTION_MULTI_CLICK_INTERVAL_MS - 21);
      expect(onSelection.mock.calls).toEqual(nextFrame);
      vi.advanceTimersByTime(50);
      expect(onSelection.mock.calls).toEqual(afterInterval);
    },
  );

  it("consumes Escape only while an action element is shown", () => {
    using stack = new DisposableStack();
    const pane = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const element = pane.appendChild(document.createElement("div"));
    const child = element.appendChild(document.createElement("div"));
    const action = stack.adopt(document.body.appendChild(document.createElement("button")), (e) =>
      e.remove(),
    );
    let actionElement: HTMLElement | null = action;
    const onDismiss = vi.fn(() => {
      actionElement = null;
    });

    const received: Array<{ target: "pane" | "document" | "window"; defaultPrevented: boolean }> =
      [];
    const record = (target: "pane" | "document" | "window") => (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        received.push({ target, defaultPrevented: event.defaultPrevented });
      }
    };
    const onPaneKeyDown = record("pane");
    const onDocumentKeyDown = record("document");
    const onWindowKeyDown = record("window");
    pane.addEventListener("keydown", onPaneKeyDown);
    document.addEventListener("keydown", onDocumentKeyDown);
    window.addEventListener("keydown", onWindowKeyDown);
    stack.defer(() => {
      pane.removeEventListener("keydown", onPaneKeyDown);
      document.removeEventListener("keydown", onDocumentKeyDown);
      window.removeEventListener("keydown", onWindowKeyDown);
    });

    const actions = observeSelectionActions({
      element,
      getActionElement: () => actionElement,
      onSelection: () => {},
      onDismiss,
    });
    stack.defer(() => actions.dispose());

    const dispatchEscape = (target: EventTarget, preventDefault = false) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      if (preventDefault) event.preventDefault();
      target.dispatchEvent(event);
      return event;
    };

    const innerFirst = dispatchEscape(child);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenLastCalledWith("cancel");
    expect(innerFirst.defaultPrevented).toBe(true);
    expect(received).toEqual([]);

    const innerSecond = dispatchEscape(child);
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(innerSecond.defaultPrevented).toBe(false);
    expect(received).toEqual([
      { target: "pane", defaultPrevented: false },
      { target: "document", defaultPrevented: false },
      { target: "window", defaultPrevented: false },
    ]);

    received.length = 0;
    onDismiss.mockClear();
    actionElement = action;
    dispatchEscape(child, true);
    expect(onDismiss).not.toHaveBeenCalled();

    received.length = 0;
    const bodyFirst = dispatchEscape(document.body);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenLastCalledWith("cancel");
    expect(bodyFirst.defaultPrevented).toBe(true);
    expect(received.filter((entry) => entry.target === "window")).toEqual([]);

    received.length = 0;
    const bodySecond = dispatchEscape(document.body);
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(bodySecond.defaultPrevented).toBe(false);
    expect(received.filter((entry) => entry.target === "window")).toEqual([
      { target: "window", defaultPrevented: false },
    ]);
  });
});

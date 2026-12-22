import { describe, expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../test/render";
import { observeSelectionActions } from "./selectionActions";

describe("observeSelectionActions", () => {
  it("consumes Escape only while an action element is shown", () => {
    using stack = new DisposableStack();
    // A side chat pane listens around the viewport; the main chat listens on the window.
    const pane = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const element = pane.appendChild(document.createElement("div"));
    let actionElement: HTMLElement | null = document.createElement("button");
    const onDismiss = vi.fn(() => {
      actionElement = null;
    });
    const actions = observeSelectionActions({
      element,
      getActionElement: () => actionElement,
      onSelection: () => {},
      onDismiss,
    });
    stack.defer(() => actions.dispose());
    const reached: string[] = [];
    const onPane = () => reached.push("pane");
    const onWindow = () => reached.push("window");
    pane.addEventListener("keydown", onPane);
    window.addEventListener("keydown", onWindow);
    stack.defer(() => {
      pane.removeEventListener("keydown", onPane);
      window.removeEventListener("keydown", onWindow);
    });
    const escape = (target: EventTarget) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(escape(element)).toBe(true);
    expect(reached).toEqual([]);
    expect(escape(element)).toBe(false);
    expect(reached).toEqual(["pane", "window"]);

    reached.length = 0;
    actionElement = document.createElement("button");
    expect(escape(document.body)).toBe(true);
    expect(reached).toEqual([]);
    expect(onDismiss).toHaveBeenCalledTimes(3);
  });

  it("shows the actions after a touch long press that ends without a mouseup", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const shown = Promise.withResolvers<void>();
    const onSelection = vi.fn(() => shown.resolve());
    const actions = observeSelectionActions({ element, onSelection, onDismiss: () => {} });
    stack.defer(() => actions.dispose());
    const pointer = (type: string) =>
      element.dispatchEvent(
        new PointerEvent(type, { pointerType: "touch", isPrimary: true, bubbles: true }),
      );

    // iOS Safari selects the word while the finger is down and sends no compatibility mouse events.
    pointer("pointerdown");
    actions.selectionChanged();
    // A browser taking the touch over for native selection sends these, Android Chrome on every long press.
    element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    pointer("pointercancel");
    // The on-screen keyboard closes when the selection takes focus from the composer.
    window.dispatchEvent(new Event("resize"));
    expect(actions.pending).toBe(true);
    actions.selectionChanged();
    pointer("pointerup");

    expect(actions.pending).toBe(true);
    await shown.promise;
    expect(onSelection).toHaveBeenCalledWith(null);
  });

  it("shows the actions after an iOS selection handle drag", () => {
    using _timers = fakeTimers();
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const onSelection = vi.fn();
    const actions = observeSelectionActions({ element, onSelection, onDismiss: () => {} });
    stack.defer(() => actions.dispose());

    // Recorded in iOS 27 Safari: a handle drag sends neither pointerup nor mouseup.
    element.dispatchEvent(
      new PointerEvent("pointerdown", { pointerType: "touch", isPrimary: true, bubbles: true }),
    );
    actions.selectionChanged();
    // The pane can still scroll under a handle held at its edge, after the last selection change.
    element.dispatchEvent(new Event("scroll"));
    expect(actions.pending).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(onSelection).toHaveBeenCalled();
  });
});

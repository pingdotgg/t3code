import { describe, expect, it, vi } from "vite-plus/test";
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
    let shown = Promise.withResolvers<void>();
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
    pointer("pointerup");

    expect(actions.pending).toBe(true);
    await shown.promise;
    expect(onSelection).toHaveBeenCalledWith(null);

    // Dragging a selection handle sends no pointerup either.
    shown = Promise.withResolvers<void>();
    pointer("pointerdown");
    actions.selectionChanged();
    await shown.promise;
    expect(onSelection).toHaveBeenCalledTimes(2);

    // Android Chrome opens its menu and cancels the pointer once the long press selects text.
    shown = Promise.withResolvers<void>();
    pointer("pointerdown");
    pointer("contextmenu");
    actions.selectionChanged();
    pointer("pointercancel");
    await shown.promise;
    expect(onSelection).toHaveBeenCalledTimes(3);

    // A hardware keyboard selection has no native menu to stay clear of.
    expect(actions.touch).toBe(true);
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true }));
    expect(actions.touch).toBe(false);
  });
});

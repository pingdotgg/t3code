import { describe, expect, it, vi } from "vite-plus/test";
import { observeSelectionActions, resolveSelectionToolbarPosition } from "./selectionActions";

describe("resolveSelectionToolbarPosition", () => {
  const bounds = { left: 300, top: 50, right: 1100, bottom: 750 };
  const place = (selection: { top: number; bottom: number }) =>
    resolveSelectionToolbarPosition({
      bounds,
      selection,
      anchorLeft: 380,
      size: { width: 220, height: 38 },
      viewport: { width: 1440, height: 900 },
    });

  it("keeps one left edge and sits above the selection, or below it without room above", () => {
    expect(place({ top: 208, bottom: 270 })).toEqual({ x: 380, y: 164 });
    expect(place({ top: 309, bottom: 349 })).toEqual({ x: 380, y: 265 });
    expect(place({ top: 60, bottom: 100 })).toEqual({ x: 380, y: 106 });
    expect(place({ top: -400, bottom: 1200 })).toEqual({ x: 380, y: 58 });
  });
});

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
});

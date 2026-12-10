import { describe, expect, it, vi } from "vite-plus/test";
import { observeSelectionActions, resolveSelectionToolbarPosition } from "./selectionActions";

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

describe("resolveSelectionToolbarPosition", () => {
  const place = (release: { x: number; y: number } | null) =>
    resolveSelectionToolbarPosition({
      bounds: { left: 300, top: 50, right: 1000, bottom: 650 },
      viewport: { width: 1280, height: 720 },
      selection: { top: 120, bottom: 500 },
      anchorLeft: 310,
      release,
      size: { width: 220, height: 38 },
    });

  it("puts the first action under the release point and falls back to above the selection", () => {
    // A downward drag lets go at the bottom; the actions follow the cursor, not the first line.
    expect(place({ x: 700, y: 500 })).toEqual({ x: 684, y: 486 });
    // Near an edge the actions stay inside the timeline.
    expect(place({ x: 700, y: 640 })).toEqual({ x: 684, y: 604 });
    expect(place({ x: 990, y: 300 })).toEqual({ x: 772, y: 286 });
    expect(place(null)).toEqual({ x: 310, y: 76 });
  });
});

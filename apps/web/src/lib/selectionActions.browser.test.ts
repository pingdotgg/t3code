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

  it("shows the actions again when the window regains focus with the same selection", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("p")), (e) =>
      e.remove(),
    );
    element.textContent = "Selected reply text";
    let shown = false;
    const actions = observeSelectionActions({
      element,
      restoreAfterScroll: true,
      onSelection: () => {
        shown = window.getSelection()?.toString() === "Selected reply text";
      },
      onDismiss: () => {
        shown = false;
      },
    });
    stack.defer(() => actions.dispose());
    stack.defer(() => window.getSelection()?.removeAllRanges());
    element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
    window.getSelection()?.selectAllChildren(element);
    element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    await expect.poll(() => shown).toBe(true);

    window.dispatchEvent(new FocusEvent("blur"));
    window.dispatchEvent(new FocusEvent("focus"));

    expect(window.getSelection()?.toString()).toBe("Selected reply text");
    await expect.poll(() => shown).toBe(true);
  });

  it("keeps the actions while a scroller that does not hold the selection scrolls", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const reply = element.appendChild(document.createElement("p"));
    reply.textContent = "Selected reply text";
    // A running command's output follows its own end beside the reply.
    const output = element.appendChild(document.createElement("div"));
    output.style.cssText = "height: 40px; overflow: auto";
    output.appendChild(document.createElement("div")).style.height = "400px";
    let shown = false;
    const actions = observeSelectionActions({
      element,
      restoreAfterScroll: true,
      onSelection: () => {
        shown = true;
      },
      onDismiss: () => {
        shown = false;
      },
    });
    stack.defer(() => actions.dispose());
    stack.defer(() => window.getSelection()?.removeAllRanges());
    reply.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
    window.getSelection()?.selectAllChildren(reply);
    reply.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }));
    reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    await expect.poll(() => shown).toBe(true);

    const scrolled = new Promise((resolve) =>
      output.addEventListener("scroll", resolve, { once: true }),
    );
    output.scrollTop = output.scrollHeight;
    await scrolled;

    expect(shown).toBe(true);
  });
});

describe("resolveSelectionToolbarPosition", () => {
  const size = { width: 200, height: 36 };
  it.each([
    { where: "on the selected line", selection: { top: 300, bottom: 320 }, y: 310 },
    { where: "just below the selected line", selection: { top: 300, bottom: 320 }, y: 330 },
    { where: "just above a selection at the bottom", selection: { top: 740, bottom: 780 }, y: 720 },
    { where: "at the end of a full-height selection", selection: { top: 0, bottom: 790 }, y: 780 },
  ])("keeps the toolbar off the cursor when a drag ends $where", ({ selection, y }) => {
    const release = { x: 400, y };
    const position = resolveSelectionToolbarPosition({
      bounds: { left: 0, top: 0, right: 1000, bottom: 800 },
      viewport: { width: 1000, height: 800 },
      selection,
      anchorLeft: 100,
      release,
      size,
    });

    expect(release.x).toBeGreaterThan(position.x);
    expect(release.x).toBeLessThan(position.x + size.width);
    expect(release.y < position.y || release.y > position.y + size.height).toBe(true);
    expect(position.y).toBeGreaterThanOrEqual(0);
    expect(position.y + size.height).toBeLessThanOrEqual(800);
  });
});

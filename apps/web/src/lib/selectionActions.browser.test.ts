import { describe, expect, it, vi } from "vite-plus/test";
import { observeSelectionActions, type SelectionRelease } from "./selectionActions";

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

  it("follows an iOS Safari long press and handle drag, then a mouse drag", async () => {
    using stack = new DisposableStack();
    const element = stack.adopt(document.body.appendChild(document.createElement("p")), (e) =>
      e.remove(),
    );
    element.textContent = "Selected reply text";
    const text = element.firstChild!;
    const selection = window.getSelection()!;
    let shown: string | null = null;
    let placement: { release: SelectionRelease | null; touchClearance: number } | null = null;
    const actions = observeSelectionActions({
      element,
      canHandleTouchSelection: () => true,
      onSelection: (release, touchClearance) => {
        shown = selection.toString();
        placement = { release, touchClearance };
      },
      onDismiss: () => {
        shown = null;
      },
    });
    stack.defer(() => actions.dispose());
    document.addEventListener("selectionchange", actions.selectionChanged);
    stack.defer(() => {
      document.removeEventListener("selectionchange", actions.selectionChanged);
      selection.removeAllRanges();
    });
    const select = async (end: number) => {
      const changed = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      selection.setBaseAndExtent(text, 0, text, end);
      await changed;
    };
    const touch = { pointerType: "touch", isPrimary: true, bubbles: true };

    // Safari sends no contextmenu, pointercancel or mouseup for the long press.
    element.dispatchEvent(new PointerEvent("pointerdown", touch));
    await select(8);
    element.dispatchEvent(new PointerEvent("pointerup", touch));
    await expect.poll(() => shown).toBe("Selected");

    // It never reports the end of a press on a handle.
    element.dispatchEvent(new PointerEvent("pointerdown", touch));
    await select(14);
    await expect.poll(() => shown).toBe("Selected reply");

    // A mouse drag that follows still waits for its release and opens there.
    const mouse = { pointerType: "mouse", isPrimary: true, bubbles: true };
    element.dispatchEvent(new PointerEvent("pointerdown", mouse));
    await select(19);
    expect(actions.pending).toBe(false);
    element.dispatchEvent(new PointerEvent("pointerup", mouse));
    element.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, detail: 1, clientX: 120, clientY: 40 }),
    );
    await expect.poll(() => shown).toBe("Selected reply text");
    expect(placement).toEqual({ release: { x: 120, y: 40 }, touchClearance: 0 });
  });
});

import { SELECTION_CHANGED_METHOD } from "./protocol.ts";

// Report a selection once the pointer is released. Clears go out at once, and so do focus leaving
// the page (the host sees no frame-to-frame focus move), Escape, contextmenu, and scrolls that
// move the selection.
export function listenForSelection() {
  let pointerDown = false;
  let pendingReport = false;
  let cleared = true;
  const postSelection = (params) => {
    window.parent.postMessage({ jsonrpc: "2.0", method: SELECTION_CHANGED_METHOD, params }, "*");
  };
  const clearSelection = () => {
    if (!cleared) {
      cleared = true;
      postSelection({ text: "" });
    }
  };
  const reportSelection = () => {
    const selection = getSelection();
    const active = document.activeElement;
    const text = selection && selection.rangeCount ? selection.toString() : "";
    if (
      !text.trim() ||
      (active && (active.isContentEditable || /^(?:INPUT|TEXTAREA)$/.test(active.tagName)))
    ) {
      clearSelection();
      return;
    }
    if (pointerDown) {
      pendingReport = true;
      return;
    }
    const range = selection.getRangeAt(selection.rangeCount - 1);
    const rects = Array.from(range.getClientRects()).filter(
      (rect) => rect.width > 0 && rect.height > 0,
    );
    const bounds = range.getBoundingClientRect();
    const rect = rects.at(-1) ?? bounds;
    cleared = false;
    postSelection({
      text,
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      bounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom },
    });
  };
  const endPointer = (event) => {
    if (!event.isPrimary) return;
    pointerDown = false;
    if (pendingReport) {
      pendingReport = false;
      reportSelection();
    }
  };
  document.addEventListener("selectionchange", () => {
    pendingReport = false;
    reportSelection();
  });
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary) return;
      clearSelection();
      if (event.button === 0) pointerDown = true;
    },
    true,
  );
  window.addEventListener("pointerup", endPointer, true);
  window.addEventListener("pointercancel", endPointer, true);
  window.addEventListener(
    "pointermove",
    (event) => {
      if (
        pointerDown &&
        event.isPrimary &&
        event.pointerType === "mouse" &&
        (event.buttons & 1) === 0
      )
        endPointer(event);
    },
    true,
  );
  window.addEventListener("blur", () => {
    pointerDown = false;
    pendingReport = false;
    clearSelection();
  });
  window.addEventListener("contextmenu", clearSelection, true);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) clearSelection();
  });
  window.addEventListener(
    "scroll",
    (event) => {
      if (cleared) return;
      const selection = getSelection();
      const target = event.target;
      if (
        selection &&
        selection.rangeCount &&
        target &&
        target.nodeType &&
        !selection.getRangeAt(selection.rangeCount - 1).intersectsNode(target)
      )
        return;
      clearSelection();
    },
    true,
  );
}

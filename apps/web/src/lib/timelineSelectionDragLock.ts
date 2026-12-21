// Keeps a downward drag selection that starts in a timeline out of the composer below it,
// including the contenteditable draft. Text in the composer stays selectable otherwise.
export const TIMELINE_SELECTION_DRAG_LOCK_CLASS =
  "data-timeline-selection-drag:select-none data-timeline-selection-drag:[&_*]:select-none!";

const cleanupByElement = new WeakMap<HTMLElement, () => void>();

export function lockSelectionDuringTimelineDrag(element: HTMLElement | null, ownerWindow: Window) {
  if (!element) return;
  cleanupByElement.get(element)?.();
  element.setAttribute("data-timeline-selection-drag", "");
  const clear = () => {
    element.removeAttribute("data-timeline-selection-drag");
    ownerWindow.removeEventListener("pointerup", clear, true);
    ownerWindow.removeEventListener("pointercancel", clear, true);
    ownerWindow.removeEventListener("dragstart", clear, true);
    ownerWindow.removeEventListener("blur", clear);
    if (cleanupByElement.get(element) === clear) cleanupByElement.delete(element);
  };
  cleanupByElement.set(element, clear);
  ownerWindow.addEventListener("pointerup", clear, true);
  ownerWindow.addEventListener("pointercancel", clear, true);
  ownerWindow.addEventListener("dragstart", clear, true);
  ownerWindow.addEventListener("blur", clear);
}

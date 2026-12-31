import { isModelPickerOpen } from "~/modelPickerVisibility";

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (isModelPickerOpen(target.ownerDocument)) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
    return true;
  }
  if (
    target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') !==
    null
  ) {
    return true;
  }
  if (
    target === target.ownerDocument.body &&
    target.ownerDocument.querySelector('[role="dialog"], [role="alertdialog"]') !== null
  ) {
    return true;
  }
  return false;
}

/** Enter or Space on a focused button or link, which activates it. */
export function isControlActivation(event: {
  readonly key: string;
  readonly target: EventTarget | null;
}): boolean {
  if (event.key !== "Enter" && event.key !== " ") return false;
  return event.target instanceof Element && event.target.closest("button, a[href]") !== null;
}

/** Not a click on a control inside the element, nor one React bubbles up from a menu it opened. */
export function isOwnClick(event: {
  readonly target: EventTarget | null;
  readonly currentTarget: Element;
}): boolean {
  return (
    event.target instanceof Element &&
    event.currentTarget.contains(event.target) &&
    event.target.closest("button, a[href]") === null
  );
}

/** Takes keyboard focus from a control, such as the toggle that opened the view, but not from typing. */
export function focusUnlessTyping(element: HTMLElement | null): void {
  if (!element || isEditableTarget(element.ownerDocument.activeElement)) return;
  element.focus({ preventScroll: true });
}

/** Takes keyboard focus only when nothing has it, so the chat composer keeps it. */
export function focusIfNothingFocused(element: HTMLElement | null): void {
  if (!element) return;
  const active = element.ownerDocument.activeElement;
  if (active === null || active === element.ownerDocument.body) {
    element.focus({ preventScroll: true });
  }
}

import { useEffect, type RefObject } from "react";

const INSIDE_PICKER_OR_TRIGGER = "[data-composer-drawer-layer], [data-composer-attach-trigger]";
const DIALOG = '[role="dialog"], [role="alertdialog"]';

/**
 * The picker is portaled out of the composer, so the composer cannot see focus or clicks leave
 * it: this closes it on a pointer-down or focus outside it and the paperclip, and on Escape
 * pressed in the composer. The editor is refocused only after a Tab out of the picker, so a
 * popup that takes focus (the paperclip menu) keeps it.
 */
export function useNotePickerDismiss({
  open,
  composerFormRef,
  dismiss,
}: {
  open: boolean;
  composerFormRef: RefObject<HTMLElement | null>;
  dismiss: (focusEditor: boolean) => void;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to document pointer, focus and key events while the portaled picker is open
  useEffect(() => {
    if (!open) return;
    const isOutside = (target: EventTarget | null) =>
      target instanceof Element && target.closest(INSIDE_PICKER_OR_TRIGGER) === null;
    let leftByTab = false;
    const onPointerDown = (event: PointerEvent) => {
      leftByTab = false;
      if (isOutside(event.target)) dismiss(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isOutside(event.target)) return;
      dismiss(
        leftByTab && !(event.target instanceof Element && event.target.closest(DIALOG) !== null),
      );
    };
    const onKeyDown = (event: KeyboardEvent) => {
      leftByTab = event.key === "Tab";
      if (event.key !== "Escape" || event.isComposing) return;
      if (!isOutside(event.target) || !(event.target instanceof Node)) return;
      if (!composerFormRef.current?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, composerFormRef, dismiss]);
}

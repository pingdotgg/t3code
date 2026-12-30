interface Pointer {
  readonly pointerId: number;
  readonly pointerType: string;
}

interface Move extends Pointer {
  readonly buttons: number;
  readonly currentTarget?: EventTarget | null;
}

// Pens that dispatched their own pointerdown are real contacts, never a mouse press's moves.
const pressedPens = new Set<number>();

/** Records pen contacts in a document; a thread pop-out's must be tracked as well as this page's. */
export function trackPenPresses(doc: Document) {
  const lift = (event: PointerEvent) => pressedPens.delete(event.pointerId);
  doc.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "pen") pressedPens.add(event.pointerId);
    },
    { capture: true },
  );
  doc.addEventListener("pointerup", lift, { capture: true });
  doc.addEventListener("pointercancel", lift, { capture: true });
}

if (typeof document !== "undefined") trackPenPresses(document);

/**
 * Whether a move belongs to the press. WSLg's X11 reports a mouse press and release as `mouse` but
 * every move between them as a `pen` with another id and no pointerdown of its own, so such a
 * pressed pen move counts toward a mouse press. An element holding the press's capture also
 * captures the pen until the press ends.
 */
export function isPressMove(press: Pointer, move: Move): boolean {
  if (move.pointerId === press.pointerId) return true;
  if (press.pointerType !== "mouse" || move.pointerType !== "pen" || (move.buttons & 1) === 0) {
    return false;
  }
  if (pressedPens.has(move.pointerId)) return false;
  const target = move.currentTarget;
  if (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.hasPointerCapture(press.pointerId) &&
    !target.hasPointerCapture(move.pointerId)
  ) {
    captureUntilRelease(target, press.pointerId, move.pointerId);
  }
  return true;
}

function captureUntilRelease(target: Element, pressId: number, moveId: number) {
  try {
    target.setPointerCapture(moveId);
  } catch {
    return;
  }
  const doc = target.ownerDocument;
  const release = (event: PointerEvent) => {
    if (event.pointerId !== pressId) return;
    doc.removeEventListener("pointerup", release, { capture: true });
    doc.removeEventListener("pointercancel", release, { capture: true });
    try {
      target.releasePointerCapture(moveId);
    } catch {}
  };
  doc.addEventListener("pointerup", release, { capture: true });
  doc.addEventListener("pointercancel", release, { capture: true });
}

/**
 * Mouse-down handler for a text field in the title bar: a click puts the caret where it was pressed.
 * In macOS fullscreen on a display above the main one, Electron follows a press near the window's
 * top edge with one false move far away, which selects text as a drag would, even when canceled.
 */
export function keepCaretAtPress(event: {
  readonly button: number;
  readonly detail: number;
  readonly shiftKey: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly currentTarget: HTMLInputElement;
}) {
  if (event.button !== 0 || event.detail !== 1 || event.shiftKey) return;
  const { clientX, clientY, currentTarget: field } = event;
  const doc = field.ownerDocument;
  const caret = doc.caretPositionFromPoint?.(clientX, clientY);
  if (caret?.offsetNode !== field) return;
  const { offset } = caret;
  const { scrollLeft } = field;
  const press = new AbortController();
  doc.addEventListener(
    "mousemove",
    (move) => {
      if (move.target === field) return;
      // Pressed on selected text, the false move would start dragging it. A real drag starts inside.
      field.addEventListener("dragstart", (drag) => drag.preventDefault(), {
        signal: press.signal,
      });
    },
    { capture: true, once: true, signal: press.signal },
  );
  doc.addEventListener(
    "mouseup",
    (release) => {
      press.abort();
      if (release.clientX !== clientX || release.clientY !== clientY) return;
      field.setSelectionRange(offset, offset);
      field.scrollLeft = scrollLeft;
    },
    { capture: true, once: true },
  );
}

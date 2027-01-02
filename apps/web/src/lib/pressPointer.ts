import { isElementOfAnyWindow } from "./ownerWindow";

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
export function trackPenPresses(doc: Document): () => void {
  const down = (event: PointerEvent) => {
    if (event.pointerType === "pen") pressedPens.add(event.pointerId);
  };
  const lift = (event: PointerEvent) => pressedPens.delete(event.pointerId);
  doc.addEventListener("pointerdown", down, { capture: true });
  doc.addEventListener("pointerup", lift, { capture: true });
  doc.addEventListener("pointercancel", lift, { capture: true });
  return () => {
    doc.removeEventListener("pointerdown", down, { capture: true });
    doc.removeEventListener("pointerup", lift, { capture: true });
    doc.removeEventListener("pointercancel", lift, { capture: true });
  };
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
    isElementOfAnyWindow(target) &&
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

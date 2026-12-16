import { type PointerEvent, useState } from "react";

export interface ResizeBounds {
  readonly min: number;
  readonly max: number;
}

interface ResizeSession {
  size: number;
  edge: "left" | "right" | "bottom";
  /** The first `resize` argument is clamped; the second retains pointer intent. */
  bounds: ResizeBounds;
  resize: (size: number, rawSize: number) => number;
  cancelOnInterrupt?: boolean;
  finish: (size: number, moved: boolean) => void;
  cleanup?: (committed: boolean) => void;
}

function clampToBounds(size: number, bounds: ResizeBounds): number {
  return Math.max(bounds.min, Math.min(bounds.max, size));
}

interface ActiveDrag<T extends HTMLElement> {
  session: ResizeSession;
  target: T;
  pointerId: number;
  startPosition: number;
  pendingPosition: number;
  size: number;
  moved: boolean;
  frame: number | null;
  onBlur: () => void;
}

function position(event: PointerEvent, session: ResizeSession) {
  return session.edge === "bottom" ? event.clientY : event.clientX;
}

function createResizeDrag<T extends HTMLElement>() {
  let drag: ActiveDrag<T> | null = null;

  const flush = () => {
    const active = drag;
    if (!active) return;
    const delta =
      (active.pendingPosition - active.startPosition) * (active.session.edge === "left" ? -1 : 1);
    if (Math.abs(delta) > 2) active.moved = true;
    const rawSize = active.session.size + delta;
    active.size = active.session.resize(clampToBounds(rawSize, active.session.bounds), rawSize);
  };

  const finish = (commit: boolean) => {
    const active = drag;
    if (!active) return;
    if (active.frame !== null) cancelAnimationFrame(active.frame);
    // The handle's own window: a thread pop-out is another one.
    const doc = active.target.ownerDocument;
    doc.defaultView?.removeEventListener("blur", active.onBlur);
    if (commit) flush();
    // Release can synchronously dispatch lostpointercapture.
    drag = null;
    try {
      if (active.target.hasPointerCapture(active.pointerId)) {
        active.target.releasePointerCapture(active.pointerId);
      }
    } catch {}
    doc.body.style.removeProperty("cursor");
    doc.body.style.removeProperty("user-select");
    active.session.cleanup?.(commit);
    if (commit) active.session.finish(active.size, active.moved);
  };

  const end = (event: PointerEvent<T>, usePosition: boolean) => {
    const active = drag;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    if (usePosition) active.pendingPosition = position(event, active.session);
    finish(usePosition || !active.session.cancelOnInterrupt);
  };

  return {
    ref: (node: T | null) => (node === null ? undefined : () => finish(false)),
    cancel: () => finish(false),
    refresh(bounds?: ResizeBounds) {
      if (!drag) return;
      if (bounds) drag.session.bounds = bounds;
      flush();
    },
    begin(event: PointerEvent<T>, start: (event: PointerEvent<T>) => ResizeSession | null) {
      if (event.button !== 0 || drag) return;
      const session = start(event);
      if (!session) return;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        session.cleanup?.(false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const onBlur = () => finish(!session.cancelOnInterrupt);
      const doc = event.currentTarget.ownerDocument;
      doc.defaultView?.addEventListener("blur", onBlur);
      drag = {
        session,
        target: event.currentTarget,
        pointerId: event.pointerId,
        startPosition: position(event, session),
        pendingPosition: position(event, session),
        size: session.size,
        moved: false,
        frame: null,
        onBlur,
      };
      doc.body.style.cursor = session.edge === "bottom" ? "row-resize" : "col-resize";
      doc.body.style.userSelect = "none";
    },
    onPointerMove(event: PointerEvent<T>) {
      const active = drag;
      if (!active || active.pointerId !== event.pointerId) return;
      event.preventDefault();
      active.pendingPosition = position(event, active.session);
      if (Math.abs(active.pendingPosition - active.startPosition) > 2) active.moved = true;
      if (active.frame !== null) return;
      active.frame = requestAnimationFrame(() => {
        active.frame = null;
        flush();
      });
    },
    onPointerUp: (event: PointerEvent<T>) => end(event, true),
    onPointerCancel: (event: PointerEvent<T>) => end(event, false),
    onLostPointerCapture: (event: PointerEvent<T>) => end(event, false),
  };
}

/**
 * A pointer drag that resizes along one edge. The session `start` returns owns
 * everything the drag needs, so options read at pointer-down hold for the whole
 * drag. Attach `ref` to the handle so unmounting it abandons the drag.
 */
export function useResizeDrag<T extends HTMLElement>(
  start: (event: PointerEvent<T>) => ResizeSession | null,
) {
  // Created once: `ref` must keep its identity, or a re-render mid-drag would run its cleanup.
  const [drag] = useState(createResizeDrag<T>);
  const { begin, ...rest } = drag;
  return { ...rest, onPointerDown: (event: PointerEvent<T>) => begin(event, start) };
}

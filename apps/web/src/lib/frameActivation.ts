// Exclude activation left by input elsewhere in T3 or in another embedded frame.
const PAGE_ACTIVATION_MS = 5_000;

// Frame input does not bubble here. A page can refocus itself, and input inside
// another iframe activates the top-level window without firing host input events,
// so require pointer presence on this frame and no recent activity in host UI or
// any other iframe before returning "frame".
let lastHostInputAt = Number.NEGATIVE_INFINITY;
let hoveredFrame: WeakRef<HTMLIFrameElement> | null = null;
let lastFrame: WeakRef<HTMLIFrameElement> | null = null;
let lastFrameAt = Number.NEGATIVE_INFINITY;
let prevFrame: WeakRef<HTMLIFrameElement> | null = null;
let prevFrameAt = Number.NEGATIVE_INFINITY;

function noteFrame(frame: HTMLIFrameElement) {
  const now = performance.now();
  if (lastFrame?.deref() === frame) {
    lastFrameAt = now;
    return;
  }
  prevFrame = lastFrame;
  prevFrameAt = lastFrameAt;
  lastFrame = new WeakRef(frame);
  lastFrameAt = now;
}

function otherFrameActivityAt(frame: HTMLIFrameElement): number {
  if (lastFrame !== null && lastFrame.deref() !== frame) return lastFrameAt;
  if (prevFrame !== null && prevFrame.deref() !== frame) return prevFrameAt;
  return Number.NEGATIVE_INFINITY;
}

if (typeof window !== "undefined") {
  const noteHost = () => {
    lastHostInputAt = performance.now();
  };
  if (navigator.userActivation?.isActive) noteHost();
  for (const type of ["pointerdown", "pointerup", "touchend", "keydown"] as const) {
    window.addEventListener(type, noteHost, true);
  }
  document.addEventListener(
    "pointerover",
    (event) => {
      if (event.target instanceof HTMLIFrameElement) {
        hoveredFrame = new WeakRef(event.target);
        noteFrame(event.target);
      }
    },
    true,
  );
  document.addEventListener(
    "pointerout",
    (event) => {
      if (event.target instanceof HTMLIFrameElement) {
        if (hoveredFrame?.deref() === event.target) hoveredFrame = null;
        noteFrame(event.target);
      }
    },
    true,
  );
  const noteFocusedFrame = () => {
    if (document.activeElement instanceof HTMLIFrameElement) {
      noteFrame(document.activeElement);
    }
  };
  window.addEventListener("blur", noteFocusedFrame);
  document.addEventListener("focusin", noteFocusedFrame, true);
  document.addEventListener("focusout", noteFocusedFrame, true);
}

/**
 * Where the reader's current activation may have come from: input inside this sandboxed frame,
 * possibly input elsewhere in T3 or another frame (recent, or without host-verifiable pointer
 * presence on this frame), or none at all.
 */
export function frameActivation(frame: HTMLIFrameElement | null): "frame" | "maybe-host" | "none" {
  if (frame === null || document.activeElement !== frame || !navigator.userActivation?.isActive) {
    return "none";
  }
  const now = performance.now();
  if (
    now - lastHostInputAt < PAGE_ACTIVATION_MS ||
    now - otherFrameActivityAt(frame) < PAGE_ACTIVATION_MS
  ) {
    return "maybe-host";
  }
  const pointerOnFrame = hoveredFrame?.deref() === frame || frame.matches(":hover");
  return pointerOnFrame ? "frame" : "maybe-host";
}

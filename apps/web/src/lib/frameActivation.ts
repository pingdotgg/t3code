// Exclude activation left by input elsewhere in T3.
const PAGE_ACTIVATION_MS = 5_000;

// Frame input does not bubble here. A page can refocus itself, so focus
// alone cannot exclude activation from input elsewhere in T3.
let lastHostInputAt = Number.NEGATIVE_INFINITY;
if (typeof window !== "undefined") {
  const note = () => {
    lastHostInputAt = performance.now();
  };
  if (navigator.userActivation?.isActive) note();
  for (const type of ["pointerdown", "pointerup", "touchend", "keydown"] as const) {
    window.addEventListener(type, note, true);
  }
}

/**
 * Where the reader's current activation may have come from: input inside this sandboxed frame,
 * possibly input elsewhere in T3 (recent, while the frame holds focus), or none at all.
 */
export function frameActivation(frame: HTMLIFrameElement | null): "frame" | "maybe-host" | "none" {
  if (frame === null || document.activeElement !== frame || !navigator.userActivation?.isActive) {
    return "none";
  }
  return performance.now() - lastHostInputAt >= PAGE_ACTIVATION_MS ? "frame" : "maybe-host";
}

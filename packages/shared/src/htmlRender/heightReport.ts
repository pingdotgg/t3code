const ANSWER_MS = 100;
const LOOP_MS = 1000;
const LOOP_RETURNS = 3;

// A page that sizes itself from the frame height answers each resize with a new height, so
// the frame and the chat around it never settle. When it flips between two heights or keeps
// answering for a second, hold the larger height until the width changes or the page rests.
export function createHeightReport() {
  let last: number | undefined;
  let previous: number | undefined;
  let frameAtReport: number | undefined;
  let changedAt = -Infinity;
  let loopStart = 0;
  let returns = 0;
  let heldWidth: number | undefined;

  return function next(
    height: number,
    viewport: { readonly width: number; readonly height: number },
    now: number,
  ): number | undefined {
    if (height === last) return undefined;
    const sinceChange = now - changedAt;
    changedAt = now;
    const wasHeld = heldWidth !== undefined;
    if (wasHeld) {
      if (sinceChange < LOOP_MS && viewport.width === heldWidth) return undefined;
      heldWidth = undefined;
    }
    // The frame took the last report and the page changed in answer.
    const answer = !wasHeld && sinceChange < ANSWER_MS && viewport.height !== frameAtReport;
    if (!answer) {
      loopStart = now;
      returns = 0;
    } else if (height === previous) {
      returns++;
    }
    if (last !== undefined && (returns >= LOOP_RETURNS || now - loopStart >= LOOP_MS)) {
      heldWidth = viewport.width;
      const held = Math.max(last, previous ?? 0);
      if (held === last) return undefined;
      height = held;
    }
    previous = last;
    last = height;
    frameAtReport = viewport.height;
    return height;
  };
}

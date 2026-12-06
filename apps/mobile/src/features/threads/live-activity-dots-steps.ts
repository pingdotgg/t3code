export const LIVE_DOTS_STEP_MS = 180;
export const LIVE_DOTS_GRID_COLUMNS = 3;

// Cells of a 3x3 grid, one per dot, read left to right and top to bottom.
export const LIVE_DOTS_FRAMES: ReadonlyArray<readonly [number, number, number]> = [
  [0, 4, 8],
  [1, 4, 6],
  [2, 3, 7],
  [5, 1, 6],
  [8, 4, 0],
  [7, 3, 2],
  [6, 1, 5],
  [3, 4, 2],
];

/**
 * One timer for every mounted indicator, running only while at least one is animating, so a list
 * of working chats costs the same as a single chat.
 */
export function createSharedTicker(
  stepMs: number,
  frameCount: number,
  onFrame: (frame: number) => void,
): { retain(): () => void } {
  let holders = 0;
  let frame = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    retain() {
      holders += 1;
      if (holders === 1) {
        timer = setInterval(() => {
          frame = (frame + 1) % frameCount;
          onFrame(frame);
        }, stepMs);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders -= 1;
        if (holders === 0) clearInterval(timer);
      };
    },
  };
}

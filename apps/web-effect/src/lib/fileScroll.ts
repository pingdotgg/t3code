import * as Effect from "effect/Effect";

// apps/web's REVEAL_MAX_ATTEMPTS: frames a restore waits for the file to be tall enough.
const RESTORE_FRAMES = 30;
const LIMIT = 100;

interface SavedScroll {
  readonly scrollTop: number;
}

// apps/web's codeScrollPositions: for the page's life, as a file's view unmounts when its tab,
// the thread or the dialog changes.
const positions = new Map<string, SavedScroll>();

const remember = (key: string, saved: SavedScroll) => {
  positions.delete(key);
  positions.set(key, saved);
  const oldest = positions.keys().next();
  if (positions.size > LIMIT && !oldest.done) positions.delete(oldest.value);
};

/**
 * apps/web's useFileLineReveal scroll memory: `scroller` goes back to where `key`'s file was
 * read, unless a line reveal is pending, which owns the position. `restored` is whether it does;
 * `revealed` tells it the view was asked for another line.
 */
export const keepFileScroll = Effect.fn("keepFileScroll")(function* (
  scroller: HTMLElement,
  key: string | undefined,
  revealLine: number,
) {
  const saved = key === undefined ? undefined : positions.get(key);
  const restored = saved !== undefined && saved.scrollTop > 0 && revealLine <= 0;
  let restoring = restored;
  let frame: number | undefined;
  const restore = (attempt: number) => {
    frame = requestAnimationFrame(() => {
      frame = undefined;
      // The user scrolled first.
      if (!scroller.isConnected || scroller.scrollTop !== 0 || saved === undefined) {
        restoring = false;
        return;
      }
      const fits = scroller.scrollHeight - scroller.clientHeight >= saved.scrollTop;
      if (!fits && attempt < RESTORE_FRAMES) return restore(attempt + 1);
      scroller.scrollTop = saved.scrollTop;
      restoring = false;
    });
  };
  // Scroll events are cheap to save on; by the time this is released, the rows may be gone.
  const onScroll = () => {
    if (restoring || key === undefined) return;
    remember(key, { scrollTop: scroller.scrollTop });
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      scroller.addEventListener("scroll", onScroll, { passive: true });
      if (restoring) restore(0);
    }),
    () =>
      Effect.sync(() => {
        scroller.removeEventListener("scroll", onScroll);
        if (frame !== undefined) cancelAnimationFrame(frame);
      }),
  );
  return {
    restored,
    revealed: (_line: number) => {
      restoring = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
});

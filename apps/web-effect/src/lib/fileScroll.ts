import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";

// apps/web's REVEAL_MAX_ATTEMPTS: frames a restore waits for the file to be tall enough.
const RESTORE_FRAMES = 30;
const LIMIT = 100;

interface SavedScroll {
  readonly scrollTop: number;
  /** The line reveal the user scrolled away from, so the file comes back where they left it. */
  readonly revealed: number;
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

/** apps/web's previewPositionKey: the open workspace file per environment and thread. */
export const filePositionKey = (
  environmentId: string,
  threadId: string,
  cwd: string,
  relativePath: string,
) => JSON.stringify([environmentId, threadId, cwd, relativePath]);

/**
 * A line link was opened again: its reveal is a new request, as apps/web's next request id, so
 * the file goes to the line rather than back to where it was read.
 */
export const ForgetFileReveal = Command.make(
  "ForgetFileReveal",
  { args: { key: Schema.String } },
  ({ key }) =>
    Effect.sync(() => {
      const saved = positions.get(key);
      if (saved !== undefined) positions.set(key, { ...saved, revealed: 0 });
      return Component.noop;
    }),
);

/**
 * apps/web's useFileLineReveal scroll memory: `scroller` goes back to where `key`'s file was
 * read, unless a line reveal is pending, which owns the position. A reveal the user scrolled away
 * from stays handled when the file comes back. `restored` is whether it goes back; `revealed`
 * tells it the view was asked for another line.
 */
export const keepFileScroll = Effect.fn("keepFileScroll")(function* (
  scroller: HTMLElement,
  key: string | undefined,
  revealLine: number,
) {
  const saved = key === undefined ? undefined : positions.get(key);
  let line = revealLine;
  const restored =
    saved !== undefined && saved.scrollTop > 0 && (line <= 0 || saved.revealed === line);
  let restoring = restored;
  // The user took the position over from the reveal; a reveal-driven scroll leaves it pending.
  let tookOver = restored;
  let touched = false;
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
    if (touched) tookOver = true;
    remember(key, { scrollTop: scroller.scrollTop, revealed: tookOver ? line : 0 });
  };
  const onInput = () => {
    touched = true;
  };
  const inputs = ["wheel", "touchstart", "pointerdown", "keydown"];
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      scroller.addEventListener("scroll", onScroll, { passive: true });
      for (const type of inputs) scroller.addEventListener(type, onInput, { passive: true });
      if (restoring) restore(0);
    }),
    () =>
      Effect.sync(() => {
        scroller.removeEventListener("scroll", onScroll);
        for (const type of inputs) scroller.removeEventListener(type, onInput);
        if (frame !== undefined) cancelAnimationFrame(frame);
      }),
  );
  return {
    restored,
    revealed: (next: number) => {
      line = next;
      tookOver = false;
      touched = false;
      restoring = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
});

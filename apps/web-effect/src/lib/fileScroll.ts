import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";

// apps/web's REVEAL_MAX_ATTEMPTS: frames a restore waits for the file to be tall enough.
const RESTORE_FRAMES = 30;
const LIMIT = 100;

interface SavedScroll {
  readonly scrollTop: number;
  /**
   * The first line in view and how far the view is past its top, as apps/web saves it: a view
   * shown again estimates its wrapped rows' heights anew, so the offset alone misses the line.
   * Null before its rows render; `offset` is then from the top of the file.
   */
  readonly line: number | null;
  readonly offset: number;
  /** The line reveal the user scrolled away from, so the file comes back where they left it. */
  readonly revealed: number;
}

/** A file view's rows, each `[data-content] [data-line]`, and how it brings a line into view. */
export interface FileRows {
  readonly root: () => ParentNode | null;
  /** Brings a line that may not be rendered yet to the top; a view that renders all rows has none. */
  readonly scrollToLine?: (line: number) => void;
}

const lineRow = (rows: FileRows, line: number) =>
  rows.root()?.querySelector<HTMLElement>(`[data-content] [data-line="${line}"]`) ?? null;

const readingPosition = (scroller: HTMLElement, rows: FileRows | undefined) => {
  const viewportTop = scroller.getBoundingClientRect().top;
  for (const row of rows?.root()?.querySelectorAll<HTMLElement>("[data-content] [data-line]") ??
    []) {
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom > viewportTop) {
      return { line: Number(row.dataset["line"]), offset: viewportTop - top };
    }
  }
  return { line: null, offset: scroller.scrollTop };
};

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
 * tells it the view was asked for another line, and `drawn` that it rendered.
 */
export const keepFileScroll = Effect.fn("keepFileScroll")(function* (
  scroller: HTMLElement,
  key: string | undefined,
  revealLine: number,
  rows?: FileRows,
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
  let saveFrame: number | undefined;
  // Rows measured as they arrive move the line again, so it is placed until it stays put.
  const settle = (savedLine: number, offset: number, attempt: number) => {
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (!scroller.isConnected || touched || rows === undefined) {
        restoring = false;
        return;
      }
      const row = lineRow(rows, savedLine);
      if (row === null) {
        // The file lost the line since, or the view hasn't drawn it.
        if (attempt < RESTORE_FRAMES && rows.scrollToLine !== undefined) {
          rows.scrollToLine(savedLine);
          return settle(savedLine, offset, attempt + 1);
        }
        restoring = false;
        return;
      }
      const rect = row.getBoundingClientRect();
      // A wider panel or wrapping turned off makes the row shorter than the saved offset.
      const shift =
        rect.top - scroller.getBoundingClientRect().top + Math.min(offset, rect.height - 1);
      if (Math.abs(shift) < 1 || attempt >= RESTORE_FRAMES) {
        restoring = false;
        return;
      }
      scroller.scrollTop += shift;
      settle(savedLine, offset, attempt + 1);
    });
  };
  const restore = (attempt: number) => {
    frame = requestAnimationFrame(() => {
      frame = undefined;
      // The user scrolled first.
      if (!scroller.isConnected || scroller.scrollTop !== 0 || saved === undefined) {
        restoring = false;
        return;
      }
      if (saved.line !== null && rows !== undefined) {
        // The view draws its rows from its first frame; until then there is no line to go to.
        if (
          rows.root()?.querySelector("[data-content] [data-line]") == null &&
          attempt < RESTORE_FRAMES
        ) {
          return restore(attempt + 1);
        }
        rows.scrollToLine?.(saved.line);
        return settle(saved.line, saved.offset, 0);
      }
      const fits = scroller.scrollHeight - scroller.clientHeight >= saved.scrollTop;
      if (!fits && attempt < RESTORE_FRAMES) return restore(attempt + 1);
      scroller.scrollTop = saved.scrollTop;
      restoring = false;
    });
  };
  // By the time this is released the rows may be gone, so the place is read as the view scrolls:
  // once a frame, as reading rows lays them out.
  const save = () => {
    saveFrame = undefined;
    if (restoring || key === undefined || !scroller.isConnected) return;
    // A closing dialog hides its file before the view unmounts, which reads a scroll of 0; the
    // panel it moves to takes the last read instead, as apps/web.
    if (scroller.getClientRects().length === 0) return;
    if (touched) tookOver = true;
    const position =
      scroller.scrollTop === 0 ? { line: null, offset: 0 } : readingPosition(scroller, rows);
    remember(key, { scrollTop: scroller.scrollTop, ...position, revealed: tookOver ? line : 0 });
  };
  const queueSave = () => {
    if (restoring || key === undefined || saveFrame !== undefined) return;
    saveFrame = requestAnimationFrame(save);
  };
  const onInput = () => {
    touched = true;
  };
  const inputs = ["wheel", "touchstart", "pointerdown", "keydown"];
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      scroller.addEventListener("scroll", queueSave, { passive: true });
      for (const type of inputs) scroller.addEventListener(type, onInput, { passive: true });
      if (restoring) restore(0);
    }),
    () =>
      Effect.sync(() => {
        scroller.removeEventListener("scroll", queueSave);
        for (const type of inputs) scroller.removeEventListener(type, onInput);
        if (frame !== undefined) cancelAnimationFrame(frame);
        if (saveFrame !== undefined) cancelAnimationFrame(saveFrame);
        // Rows are placed by then; a view already taken off the page keeps the last read.
        if (saveFrame !== undefined || scroller.isConnected) save();
      }),
  );
  return {
    restored,
    /**
     * The view placed its rows. It goes on placing rows it measured after a scroll without
     * scrolling, so the place is read again; a dialog's hidden view can't read it at release.
     */
    drawn: queueSave,
    revealed: (next: number) => {
      line = next;
      tookOver = false;
      touched = false;
      restoring = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
});

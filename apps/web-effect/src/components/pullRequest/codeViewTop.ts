import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

// The Code tab's sticky file header (h-8), as apps/web's StyledDiffCodeView diffHeaderHeight.
const STICKY_HEADER_HEIGHT = 32;
// The virtual list's own "scrolling ended" delay.
const SETTLE_MS = 100;
// Frames a placed file gets to draw its saved line before the offset stands in for it.
const LINE_FRAMES = 30;
// Still frames after which a file the list cannot bring to the top, near the end, is placed anyway.
const STILL_FRAMES = 6;

export const CodeTopLine = Schema.Struct({
  lineNumber: Schema.Number,
  side: Schema.Literals(["additions", "deletions"]),
});
export type CodeTopLine = typeof CodeTopLine.Type;

/**
 * Where the Code tab was scrolled: the file under the sticky header, how far its top is above
 * the viewport's, and the first line the user could read. Rows drawn after a remount, such as
 * review threads, can move the offset; the line stays put, as apps/web's saved position.
 */
export const CodeTop = Schema.Struct({
  path: Schema.String,
  offset: Schema.Number,
  line: Schema.NullOr(CodeTopLine),
});
export type CodeTop = typeof CodeTop.Type;

export const sameCodeTop = Schema.toEquivalence(Schema.NullOr(CodeTop));

const fileItems = (scroller: HTMLElement) =>
  scroller.querySelectorAll<HTMLElement>("[data-slot=virtual-list-item][data-key]");

const fileItem = (scroller: HTMLElement, path: string) => {
  for (const item of fileItems(scroller)) if (item.dataset.key === path) return item;
  return null;
};

const diffRoot = (item: HTMLElement) => item.querySelector("diffs-container")?.shadowRoot ?? null;

// A split diff's old pane holds context rows too; they belong to the deletions side.
const rowSide = (row: Element): CodeTopLine["side"] =>
  row.getAttribute("data-line-type") === "change-deletion" ||
  row.closest("[data-deletions]") !== null
    ? "deletions"
    : "additions";

// Looks under whatever covers the diff, such as a menu still open over it.
function hitRow(root: ShadowRoot, bounds: DOMRect, y: number, selector: string) {
  // A split diff's midpoint is the gap between its panes; try the new pane, then the old.
  for (const fraction of [0.5, 0.75, 0.25]) {
    for (const hit of root.elementsFromPoint(bounds.left + bounds.width * fraction, y)) {
      const row = hit.closest(selector);
      if (row) return row;
    }
  }
  return null;
}

/** apps/web's topLine: the file and first line under the sticky header, by hit tests. */
export function measureCodeTop(scroller: HTMLElement): CodeTop | null {
  const viewportTop = scroller.getBoundingClientRect().top;
  const y = viewportTop + STICKY_HEADER_HEIGHT + 1;
  for (const item of fileItems(scroller)) {
    const bounds = item.getBoundingClientRect();
    const path = item.dataset.key;
    if (path === undefined || bounds.top > y || bounds.bottom <= y) continue;
    const offset = Math.round(viewportTop - bounds.top);
    const root = diffRoot(item);
    let row = root === null ? null : hitRow(root, bounds, y, "[data-line]");
    if (root !== null && row === null) {
      const separator = hitRow(root, bounds, y, "[data-separator]");
      if (separator !== null) {
        row = hitRow(root, bounds, separator.getBoundingClientRect().bottom + 1, "[data-line]");
      }
    }
    // A row cut by the header is not the first one the user could read.
    const next = row?.nextElementSibling;
    if (row && row.getBoundingClientRect().top < y - 1 && next?.hasAttribute("data-line")) {
      row = next;
    }
    const lineNumber = Number(row?.getAttribute("data-line"));
    if (!row || !Number.isInteger(lineNumber)) return { path, offset, line: null };
    return { path, offset, line: { lineNumber, side: rowSide(row) } };
  }
  return null;
}

const lineRow = (item: HTMLElement, { lineNumber, side }: CodeTopLine) => {
  const rows = diffRoot(item)?.querySelectorAll(`[data-code] [data-line="${lineNumber}"]`) ?? [];
  for (const row of rows) if (rowSide(row) === side) return row;
  return null;
};

/**
 * Follows the Code tab's place on its file list's wrapper: reports the top once each scroll
 * settles, and puts a `restore` back. The list brings the restored file to the top; this puts
 * its saved line right under the header, or its offset when the line is not drawn. While a
 * restore waits, the list's own scrolling is not reported; the user's input ends the wait.
 */
export const trackCodeTop = <A extends { readonly restore: CodeTop | null }>(
  node: HTMLElement,
  initial: A,
  changes: Stream.Stream<A>,
  /**
   * A scroll not reported yet as the list unmounts, or as `moved` says it now shows another
   * place, such as a scope change: the message may not land, so `save` keeps it for `at`.
   */
  leave?: {
    readonly save: (top: CodeTop, at: A) => void;
    readonly moved: (from: A, to: A) => boolean;
  },
) =>
  Stream.callback<CodeTop>((queue) =>
    Effect.gen(function* () {
      if (typeof window === "undefined") return;
      let args = initial;
      let restore = initial.restore;
      // The model clears its restore only once this reports, so a finished one can still arrive.
      let given = initial.restore;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      let frame: number | undefined;
      let lineFrames = 0;
      let stillFrames = 0;
      let reported: CodeTop | null = null;
      // The place after the last scrolled frame, until a report sends it.
      let unreported: CodeTop | null = null;
      let measureFrame: number | undefined;
      const scroller = () => node.querySelector<HTMLElement>("[data-diff-scroll]");

      const report = () => {
        const current = scroller();
        if (restore !== null || current === null) return;
        unreported = null;
        const top = measureCodeTop(current);
        if (top === null || sameCodeTop(top, reported)) return;
        reported = top;
        Queue.offerUnsafe(queue, top);
      };
      // A list unmounts its rows before this is released, so the place is read as it scrolls.
      const measureLater = () => {
        if (measureFrame !== undefined || leave === undefined) return;
        measureFrame = requestAnimationFrame(() => {
          measureFrame = undefined;
          const current = scroller();
          if (restore === null && current !== null) unreported = measureCodeTop(current);
        });
      };
      const settleLater = () => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(report, SETTLE_MS);
      };
      const finish = () => {
        restore = null;
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
        settleLater();
      };

      const place = () => {
        frame = undefined;
        const current = scroller();
        const item = restore === null || current === null ? null : fileItem(current, restore.path);
        if (restore === null || current === null || item === null) return;
        const viewportTop = current.getBoundingClientRect().top;
        const itemTop = item.getBoundingClientRect().top;
        // The list is still bringing the file up.
        if (
          Math.abs(itemTop - viewportTop) > 1 &&
          lineFrames === 0 &&
          stillFrames++ < STILL_FRAMES
        ) {
          frame = requestAnimationFrame(place);
          return;
        }
        const row = restore.line === null ? null : lineRow(item, restore.line);
        if (row !== null) {
          current.scrollTop += row.getBoundingClientRect().top - viewportTop - STICKY_HEADER_HEIGHT;
          finish();
          return;
        }
        if (restore.line !== null && lineFrames++ < LINE_FRAMES) {
          // A file the list did not bring up, as a list kept across a remount, draws its lines
          // only near the viewport: the offset alone lands wrong while the files above settle.
          if (Math.abs(itemTop - viewportTop) > 1) current.scrollTop += itemTop - viewportTop;
          frame = requestAnimationFrame(place);
          return;
        }
        current.scrollTop += itemTop - viewportTop + restore.offset;
        finish();
      };
      const resume = () => {
        if (restore !== null && frame === undefined) frame = requestAnimationFrame(place);
      };

      const onScroll = () => {
        stillFrames = 0;
        if (restore === null) {
          measureLater();
          settleLater();
        } else resume();
      };
      const onInput = () => {
        if (restore !== null) finish();
      };
      // apps/web's leave(): the place the user left. A report the model has not given back as
      // its restore may not land either, as the list unmounts before its message is handled.
      const flushLeave = () => {
        clearTimeout(settleTimer);
        if (measureFrame !== undefined) cancelAnimationFrame(measureFrame);
        measureFrame = undefined;
        const left = unreported ?? reported;
        if (left !== null && !sameCodeTop(left, args.restore)) leave?.save(left, args);
        unreported = null;
      };
      const inputs = ["wheel", "touchstart", "keydown", "pointerdown"];
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          // Scroll events do not bubble, but they pass the wrapper on their way down.
          node.addEventListener("scroll", onScroll, { capture: true, passive: true });
          for (const type of inputs) node.addEventListener(type, onInput, { passive: true });
          // Files and pages arrive as items; the restored one may only now be in the list.
          const observer = new MutationObserver(resume);
          observer.observe(node, { childList: true, subtree: true });
          resume();
          return observer;
        }),
        (observer) =>
          Effect.sync(() => {
            observer.disconnect();
            node.removeEventListener("scroll", onScroll, { capture: true });
            for (const type of inputs) node.removeEventListener(type, onInput);
            if (frame !== undefined) cancelAnimationFrame(frame);
            flushLeave();
          }),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          // The list stays mounted but now shows another place; the old one's report would
          // land under the new one.
          if (leave?.moved(args, next)) {
            flushLeave();
            reported = null;
          }
          args = next;
          // A place this reported coming back as the one to restore is where the list already is.
          const echoed = sameCodeTop(next.restore, reported);
          if (sameCodeTop(next.restore, given) || echoed) {
            given = next.restore;
            return;
          }
          given = next.restore;
          restore = next.restore;
          lineFrames = 0;
          stillFrames = 0;
          if (restore === null) finish();
          else resume();
        }),
      ).pipe(Effect.forkScoped);
    }),
  );

export const TrackCodeTop = Mount.makeStream(
  "TrackPullRequestCodeTop",
  { args: { restore: Schema.NullOr(CodeTop) } },
  (node: HTMLElement, initial, changes) => trackCodeTop(node, initial, changes),
);

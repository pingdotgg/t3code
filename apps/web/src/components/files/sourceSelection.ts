import { isElementOfAnyWindow } from "~/lib/ownerWindow";

interface Point {
  readonly node: Node;
  readonly offset: number;
}

interface Ends {
  readonly anchor: number;
  readonly focus: number;
}

/** Every row a virtualized file can show, mounted or not, in the order the browser copies them. */
export interface SourceRows {
  readonly text: string;
  /** Where each line starts in `text`, ending with the start after a final line break. */
  readonly lineStarts: () => readonly number[];
  /** The zero-based line of `text` a mounted row shows, if any. */
  readonly lineOf: (row: HTMLElement) => number | undefined;
  /** Tells files of one viewer apart, whose text can be the same. */
  readonly owner?: object;
}

/** The rows the virtualizer has mounted: a split diff has a run of them in each column. */
interface Mounted {
  readonly rows: readonly HTMLElement[];
  readonly lines: readonly number[];
  readonly start: number;
  readonly end: number;
}

/** Lines break where the renderer breaks them: at `\n`, `\r\n`, and a lone `\r`. */
export function fileRows(text: string): SourceRows {
  let starts: number[] | undefined;
  return {
    text,
    lineStarts: () => {
      if (starts) return starts;
      starts = [0];
      for (const match of text.matchAll(/\r\n|\r|\n/g)) {
        starts.push(match.index + match[0].length);
      }
      return starts;
    },
    lineOf: (row) => Number(row.dataset.line) - 1,
  };
}

function isEditableElement(node: EventTarget) {
  return (
    isElementOfAnyWindow(node) &&
    (node.matches("input, textarea") || (node as HTMLElement).isContentEditable)
  );
}

export function isEditableTarget(event: Event) {
  return event.composedPath().some(isEditableElement);
}

export function isEditableOrSearchTarget(event: Event) {
  return event
    .composedPath()
    .some(
      (node) =>
        isEditableElement(node) ||
        (isElementOfAnyWindow(node) && node.matches("[data-search-panel]")),
    );
}

/** The index of the last value that is not above `target`, or -1. */
function lastAtMost(sorted: readonly number[], target: number) {
  let low = -1;
  let high = sorted.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (sorted[middle]! <= target) low = middle;
    else high = middle - 1;
  }
  return low;
}

function sameRange(a: StaticRange | undefined, b: StaticRange | undefined) {
  if (!a || !b) return a === b;
  return (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}

function rowOf(node: Node) {
  const element = isElementOfAnyWindow(node) ? node : node.parentElement;
  return element?.closest<HTMLElement>("[data-line]") ?? null;
}

/**
 * A text selection in a virtualized file, kept as offsets into the file's text.
 * The browser's own selection can only reach mounted rows: an end whose row unmounts
 * collapses onto whatever is still there, so the offsets outlive it and are drawn back
 * onto the rows after every render.
 */
export class SourceSelection {
  #rows = fileRows("");
  #ends: Ends | undefined;
  #pressed = false;
  /** A press that places a caret, where a collapsed selection is the click's and never a kept one. */
  #clicking = false;
  /**
   * The browser's selection as last left: by a render during a press when nothing was drawn over it,
   * or (`clippedByRender`) as drawn clipped to the mounted rows, which must not be read back as the ends.
   */
  #parked:
    | { readonly range: StaticRange | undefined; readonly clippedByRender: boolean }
    | undefined;

  #use(rows: SourceRows) {
    const same = rows.text === this.#text && rows.owner === this.#rows.owner;
    this.#rows = rows;
    if (same) return;
    this.#ends = undefined;
    this.#parked = undefined;
  }

  get #text() {
    return this.#rows.text;
  }

  get #starts() {
    return this.#rows.lineStarts();
  }

  #lineEnd(line: number) {
    const next = this.#starts[line + 1];
    if (next === undefined) return this.#text.length;
    return this.#text.startsWith("\r\n", next - 2) ? next - 2 : next - 1;
  }

  #lineAt(offset: number) {
    return Math.max(0, lastAtMost(this.#starts, offset));
  }

  #mounted(root: ShadowRoot): Mounted | undefined {
    const rows = [...root.querySelectorAll<HTMLElement>("[data-line]")];
    const lines: number[] = [];
    for (const row of rows) {
      const line = this.#rows.lineOf(row);
      if (line === undefined || this.#starts[line] === undefined) return undefined;
      lines.push(line);
    }
    const first = lines[0];
    const last = lines.at(-1);
    if (first === undefined || last === undefined) return undefined;
    return { rows, lines, start: this.#starts[first]!, end: this.#lineEnd(last) };
  }

  /** The offset itself when its row is mounted, else the nearest mounted one before it, or the first. */
  #project(offset: number, mounted: Mounted) {
    const line = this.#lineAt(offset);
    const mountedLine = mounted.lines[lastAtMost(mounted.lines, line)];
    if (mountedLine === undefined) return mounted.start;
    return Math.min(offset, this.#lineEnd(mountedLine));
  }

  /** `inRow` is false for a point between rows, which is where an unmounted row leaves one. */
  #offsetOf(point: Point, side: "start" | "end", mounted: Mounted) {
    const row = rowOf(point.node);
    const range = document.createRange();
    if (row) {
      const line = this.#rows.lineOf(row) ?? 0;
      range.setStart(row, 0);
      range.setEnd(point.node, point.offset);
      const start = this.#starts[line] ?? this.#text.length;
      return {
        inRow: true,
        offset: Math.min(start + range.toString().length, this.#lineEnd(line)),
      };
    }
    range.setStart(point.node, point.offset);
    const { rows } = mounted;
    const near =
      side === "start"
        ? rows.find((candidate) => range.comparePoint(candidate, 0) >= 0)
        : rows.findLast(
            (candidate) => range.comparePoint(candidate, candidate.childNodes.length) <= 0,
          );
    const offset = near
      ? side === "start"
        ? this.#starts[this.#rows.lineOf(near)!]!
        : this.#lineEnd(this.#rows.lineOf(near)!)
      : side === "start"
        ? mounted.end
        : mounted.start;
    return { inRow: false, offset };
  }

  #pointAt(offset: number, mounted: Mounted): Point {
    const clamped = this.#project(offset, mounted);
    const line = this.#lineAt(clamped);
    const row = mounted.rows[lastAtMost(mounted.lines, line)];
    if (!row) return { node: mounted.rows[0]!, offset: 0 };
    let column = clamped - this.#starts[line]!;
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.nodeValue?.length ?? 0;
      if (column <= length) return { node, offset: column };
      column -= length;
    }
    return { node: row, offset: row.childNodes.length };
  }

  /**
   * Reads the browser's selection into the offsets. An end resting on the edge of the
   * mounted rows keeps its offset when that offset lies past the edge, and a render
   * (`afterRender`) keeps every end its unmounted row left between rows.
   */
  #read(root: ShadowRoot, afterRender: boolean) {
    const selection = root.ownerDocument.getSelection();
    let range: StaticRange | undefined;
    try {
      range = selection?.getComposedRanges({ shadowRoots: [root] })[0];
    } catch {
      // Engines without composed ranges keep their own selection and copy.
      this.#ends = undefined;
      return undefined;
    }
    const parked = this.#parked;
    if (
      parked?.clippedByRender &&
      (sameRange(range, parked.range) || (afterRender && !this.#pressed))
    ) {
      return this.#mounted(root);
    }
    if (parked?.clippedByRender) this.#parked = undefined;
    if (range && !(root.contains(range.startContainer) && root.contains(range.endContainer))) {
      this.#ends = undefined;
      return undefined;
    }
    const mounted = this.#mounted(root);
    if (!mounted) return undefined;
    if (!afterRender && this.#parked && sameRange(range, this.#parked.range)) return mounted;
    if (!selection || !range) {
      if (!afterRender) this.#ends = undefined;
      return mounted;
    }
    const start = this.#offsetOf(
      { node: range.startContainer, offset: range.startOffset },
      "start",
      mounted,
    );
    const end = this.#offsetOf(
      { node: range.endContainer, offset: range.endOffset },
      "end",
      mounted,
    );
    const backward = selection.direction === "backward";
    const previous = this.#ends;
    // Select All spans the shadow tree, so it holds every mounted row from outside them.
    const holdsEveryRow =
      !start.inRow && !end.inRow && start.offset === mounted.start && end.offset === mounted.end;
    if (!afterRender && holdsEveryRow) {
      this.#ends = { anchor: 0, focus: this.#text.length };
      return mounted;
    }
    const keeps = (now: typeof start, was: number | undefined) =>
      was !== undefined &&
      (now.inRow ? now.offset !== was && now.offset === this.#project(was, mounted) : afterRender);
    const anchor = backward ? end : start;
    const focus = backward ? start : end;
    const keepsAnchor = keeps(anchor, previous?.anchor);
    const keepsFocus = keeps(focus, previous?.focus);
    // A click collapses the selection, and it is a new one unless both ends were already there.
    const collapsed = start.offset === end.offset && start.inRow && end.inRow;
    if (collapsed && (this.#clicking || !(keepsAnchor && keepsFocus))) {
      this.#ends = { anchor: start.offset, focus: start.offset };
      return mounted;
    }
    this.#ends = {
      anchor: keepsAnchor ? previous!.anchor : anchor.offset,
      focus: keepsFocus ? previous!.focus : focus.offset,
    };
    return mounted;
  }

  /** Call when the browser's selection changes. */
  sync(root: ShadowRoot, rows: SourceRows) {
    this.#use(rows);
    this.#read(root, false);
  }

  #draw(root: ShadowRoot, mounted: Mounted | undefined) {
    this.#parked = undefined;
    if (!mounted || !this.#ends) return;
    const anchor = this.#pointAt(this.#ends.anchor, mounted);
    const focus = this.#pointAt(this.#ends.focus, mounted);
    const selection = root.ownerDocument.getSelection();
    const range = selection?.getComposedRanges({ shadowRoots: [root] })[0];
    const clipped = [this.#ends.anchor, this.#ends.focus].some(
      (offset) => this.#project(offset, mounted) !== offset,
    );
    if (this.#pressed && anchor.node === focus.node && anchor.offset === focus.offset) {
      // Chromium stops extending a drag once a script collapses its selection, so a drag whose
      // ends are both unmounted keeps what the browser has left of it.
      this.#parked = { range, clippedByRender: false };
      return;
    }
    const [start, end] = selection?.direction === "backward" ? [focus, anchor] : [anchor, focus];
    if (
      range?.startContainer === start.node &&
      range.startOffset === start.offset &&
      range.endContainer === end.node &&
      range.endOffset === end.offset
    ) {
      if (clipped) this.#parked = { range, clippedByRender: true };
      return;
    }
    selection?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
    if (clipped) {
      // A projected endpoint can become an interior point when its DOM row survives the next render.
      this.#parked = {
        range: selection?.getComposedRanges({ shadowRoots: [root] })[0],
        clippedByRender: true,
      };
    }
  }

  /** Call after rows mount or unmount, to draw the selection onto the rows now there. */
  render(root: ShadowRoot, rows: SourceRows) {
    this.#use(rows);
    if (this.#ends) this.#draw(root, this.#read(root, true));
  }

  press(extending: boolean) {
    this.#pressed = true;
    this.#clicking = !extending;
    if (!extending) this.#parked = undefined;
  }

  release(root: ShadowRoot, rows: SourceRows) {
    if (!this.#pressed) return;
    this.#use(rows);
    const mounted = this.#read(root, false);
    this.#pressed = false;
    this.#clicking = false;
    if (this.#ends?.anchor === 0 && this.#ends.focus === this.#text.length) {
      const selection = root.ownerDocument.getSelection();
      const range = selection?.getComposedRanges({ shadowRoots: [root] })[0];
      // Redrawing Select All's range here would cancel the click that clears it.
      if (range && !rowOf(range.startContainer) && !rowOf(range.endContainer)) return;
    }
    this.#draw(root, mounted);
  }

  /** The 1-based inclusive line range of the current non-collapsed selection, or `null`. */
  selectedLineRange(
    root: ShadowRoot,
    rows: SourceRows,
  ): { readonly startLine: number; readonly endLine: number } | null {
    this.#use(rows);
    this.#read(root, false);
    if (!this.#ends) return null;
    const start = Math.min(this.#ends.anchor, this.#ends.focus);
    const end = Math.max(this.#ends.anchor, this.#ends.focus);
    if (start === end) return null;
    const startLineIndex = this.#lineAt(start);
    let endLineIndex = this.#lineAt(end);
    // Ending right at column 0 of a later line covers up through the previous line's break.
    if (endLineIndex > startLineIndex && end === this.#starts[endLineIndex]) {
      endLineIndex -= 1;
    }
    return {
      startLine: startLineIndex + 1,
      endLine: Math.max(startLineIndex, endLineIndex) + 1,
    };
  }

  /** Drops the selection, but not a press that may be starting the next one. */
  forget() {
    this.#ends = undefined;
    this.#parked = undefined;
  }

  /** Clears the tracked selection offsets without touching the document text cache. */
  clear() {
    this.forget();
    this.#pressed = false;
    this.#clicking = false;
  }

  /** Call before the file's last rows unmount, which takes the browser's selection with them. */
  park() {
    if (this.#ends) this.#parked = { range: undefined, clippedByRender: true };
  }

  /**
   * The text to copy when the browser's own copy would miss part of it, else `undefined`.
   * Without a `root` the file has no mounted rows, so the browser has nothing to copy.
   */
  copy(root: ShadowRoot | undefined, rows: SourceRows) {
    this.#use(rows);
    const mounted = root && this.#read(root, false);
    if ((root && !mounted) || !this.#ends) return undefined;
    const start = Math.min(this.#ends.anchor, this.#ends.focus);
    const end = Math.max(this.#ends.anchor, this.#ends.focus);
    if (start === end) return undefined;
    const whole = start === 0 && end === this.#text.length;
    if (mounted && !whole && this.#holds(start, end, mounted)) return undefined;
    return this.#text.slice(start, end);
  }

  #holds(start: number, end: number, mounted: Mounted) {
    if (this.#project(start, mounted) !== start || this.#project(end, mounted) !== end) {
      return false;
    }
    const first = this.#lineAt(start);
    const last = this.#lineAt(end);
    const mountedLines = lastAtMost(mounted.lines, last) - lastAtMost(mounted.lines, first);
    return mountedLines === last - first;
  }
}

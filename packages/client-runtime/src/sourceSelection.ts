/** `instanceof Element` for an element of any window, such as a thread pop-out's. */
function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}

interface Point {
  readonly node: Node;
  readonly offset: number;
}

interface Ends {
  readonly anchor: number;
  readonly focus: number;
}

/**
 * Every row a virtualized file can show, mounted or not, in the order the browser copies them.
 * An offset is a line and a column in one number. Offsets grow from line to line, but only
 * `slice` has to know the lines between them.
 */
export interface SourceRows {
  /** The line a mounted row shows, if any. */
  readonly lineOf: (row: HTMLElement) => number | undefined;
  readonly lineAt: (offset: number) => number;
  readonly startOf: (line: number) => number | undefined;
  /** The end of a mounted row's text, before its line break. */
  readonly endOf: (row: HTMLElement) => number;
  /** The end of the last line, after its line break. */
  readonly end: number;
  /** Whether two mounted lines have every row between them mounted. */
  readonly sameRun: (first: number, last: number) => boolean;
  readonly slice: (start: number, end: number) => string;
  /** Whether offsets into `other` still mean the same here. */
  readonly isSame: (other: SourceRows) => boolean;
}

/** The rows the virtualizer has mounted: a split diff has a run of them in each column. */
interface Mounted {
  readonly rows: NodeListOf<HTMLElement>;
  readonly start: number;
  readonly end: number;
}

interface FileRows extends SourceRows {
  readonly text: string;
}

/** The last index a test holds for, or -1, where it holds for every index before that one. */
function lastIndexWhere(length: number, holds: (index: number) => boolean) {
  let low = -1;
  let high = length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (holds(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Lines break where the renderer breaks them: at `\n`, `\r\n`, and a lone `\r`. */
export function fileRows(text: string): FileRows {
  let cached: number[] | undefined;
  const lineStarts = () => {
    if (cached) return cached;
    cached = [0];
    for (const match of text.matchAll(/\r\n|\r|\n/g)) cached.push(match.index + match[0].length);
    return cached;
  };
  const lineOf = (row: HTMLElement) => Number(row.dataset.line) - 1;
  return {
    text,
    lineOf,
    lineAt: (offset) => {
      const starts = lineStarts();
      return Math.max(
        0,
        lastIndexWhere(starts.length, (line) => starts[line]! <= offset),
      );
    },
    startOf: (line) => lineStarts()[line],
    endOf: (row) => {
      const next = lineStarts()[lineOf(row) + 1];
      if (next === undefined) return text.length;
      return text.startsWith("\r\n", next - 2) ? next - 2 : next - 1;
    },
    end: text.length,
    sameRun: () => true,
    slice: (start, end) => text.slice(start, end),
    isSame: (other) => "text" in other && other.text === text,
  };
}

interface SelectedRange {
  readonly startContainer: Node;
  readonly startOffset: number;
  readonly endContainer: Node;
  readonly endOffset: number;
  readonly backward: boolean;
}

function ownSelection(root: ShadowRoot) {
  return (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.();
}

/** Safari before 17 does not tell what is selected inside a shadow tree. */
function reportsSelection(root: ShadowRoot) {
  const selection = root.ownerDocument.getSelection();
  return typeof selection?.getComposedRanges === "function" || ownSelection(root) != null;
}

/**
 * The browser's selection with its ends in the shadow tree, `undefined` when there is none, or
 * `null` when the engine does not tell. Chromium before 137 has no composed ranges, but its shadow
 * roots have a selection of their own.
 */
export function readRange(root: ShadowRoot): SelectedRange | undefined | null {
  const selection = root.ownerDocument.getSelection();
  if (!selection) return undefined;
  if (typeof selection.getComposedRanges === "function") {
    let range: StaticRange | undefined;
    try {
      range = selection.getComposedRanges({ shadowRoots: [root] })[0];
    } catch {
      // Safari 17 takes the roots as arguments.
      const compose = selection.getComposedRanges as unknown as (
        this: Selection,
        ...roots: ShadowRoot[]
      ) => StaticRange[];
      range = compose.call(selection, root)[0];
    }
    if (!range) return undefined;
    const { startContainer, startOffset, endContainer, endOffset } = range;
    const backward = selection.direction === "backward";
    return { startContainer, startOffset, endContainer, endOffset, backward };
  }
  const own = ownSelection(root);
  const inner = own ?? selection;
  if (inner.rangeCount === 0) return own ? undefined : null;
  // Copied, because this range follows the selection.
  const { startContainer, startOffset, endContainer, endOffset, collapsed } = inner.getRangeAt(0);
  if (!own && !root.contains(startContainer)) return null;
  const backward =
    !collapsed && inner.anchorNode === endContainer && inner.anchorOffset === endOffset;
  return { startContainer, startOffset, endContainer, endOffset, backward };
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

function sameRange(a: SelectedRange | undefined, b: SelectedRange | undefined) {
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

/** The node and offset of a column in a row's text. */
function pointInRow(row: HTMLElement, column: number): Point {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let left = column;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.nodeValue?.length ?? 0;
    if (left <= length) return { node, offset: left };
    left -= length;
  }
  return { node: row, offset: row.childNodes.length };
}

/** The column of a row's text at a place on screen, for engines that only tell for the page. */
function columnAt(row: HTMLElement, length: number, x: number, y: number) {
  const range = row.ownerDocument.createRange();
  const before = (column: number) => {
    const start = pointInRow(row, column);
    const end = pointInRow(row, column + 1);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const box = [...range.getClientRects()].at(-1);
    if (!box) return true;
    return box.bottom <= y || (box.top <= y && (box.left + box.right) / 2 <= x);
  };
  return lastIndexWhere(length, before) + 1;
}

/**
 * An end drawn at a node, or, because its row is not mounted, before a child of the code: one of
 * its columns, or none for an end after them all. Those stay while rows come and go.
 */
type DrawnEnd = Node | number;

/** A selection as last drawn. Rows that mount between its ends need no drawing of their own. */
interface Drawn {
  readonly code: Element;
  readonly first: ChildNode | null;
  readonly last: ChildNode | null;
  readonly anchor: DrawnEnd;
  readonly focus: DrawnEnd;
}

/** The first and last mounted row of a column, without a walk over the others. */
function edgeRows(column: Element) {
  const content = column.querySelector(":scope > [data-content]");
  let first = content?.firstElementChild;
  while (first && !first.matches("[data-line]")) first = first.nextElementSibling;
  let last = content?.lastElementChild;
  while (last && !last.matches("[data-line]")) last = last.previousElementSibling;
  return first && last ? { first: first as HTMLElement, last: last as HTMLElement } : undefined;
}

/**
 * A text selection in a virtualized file, kept as offsets into the file's text.
 * The browser's own selection can only reach mounted rows: an end whose row unmounts
 * collapses onto whatever is still there, so the offsets outlive it and are drawn back
 * onto the rows after every render.
 */
export class SourceSelection {
  #rows: SourceRows = fileRows("");
  #ends: Ends | undefined;
  #drawn: Drawn | undefined;
  /** Where a press began, for a drag whose start the engine does not report or loses. */
  #origin: number | undefined;
  #pressed = false;
  /** A press that places a caret, where a collapsed selection is the click's and never a kept one. */
  #clicking = false;
  /**
   * The browser's selection as last left: by a render during a press when nothing was drawn over it,
   * or (`clippedByRender`) as drawn clipped to the mounted rows, which must not be read back as the ends.
   */
  #parked:
    | { readonly range: SelectedRange | undefined; readonly clippedByRender: boolean }
    | undefined;

  #use(rows: SourceRows) {
    const same = rows.isSame(this.#rows);
    this.#rows = rows;
    if (!same) this.forget();
  }

  #mounted(root: ShadowRoot): Mounted | undefined {
    const rows = root.querySelectorAll<HTMLElement>("[data-line]");
    const first = rows[0];
    const last = rows[rows.length - 1];
    if (!first || !last) return undefined;
    const start = this.#startOf(first);
    if (start === undefined) return undefined;
    return { rows, start, end: this.#rows.endOf(last) };
  }

  #startOf(row: HTMLElement) {
    const line = this.#rows.lineOf(row);
    return line === undefined ? undefined : this.#rows.startOf(line);
  }

  /** The index of the mounted row that shows a line, else of the nearest one before it, or -1. */
  #indexOf(line: number, { rows }: Mounted) {
    return lastIndexWhere(rows.length, (index) => (this.#rows.lineOf(rows[index]!) ?? 0) <= line);
  }

  /** The offset itself when its row is mounted, else the nearest mounted one before it, or the first. */
  #project(offset: number, mounted: Mounted) {
    const row = mounted.rows[this.#indexOf(this.#rows.lineAt(offset), mounted)];
    return row ? Math.min(offset, this.#rows.endOf(row)) : mounted.start;
  }

  /** `inRow` is false for a point between rows, which is where an unmounted row leaves one. */
  #offsetOf(point: Point, side: "start" | "end", mounted: Mounted) {
    const row = rowOf(point.node);
    const range = document.createRange();
    if (row) {
      range.setStart(row, 0);
      range.setEnd(point.node, point.offset);
      const start = this.#startOf(row) ?? this.#rows.end;
      return {
        inRow: true,
        point,
        offset: Math.min(start + range.toString().length, this.#rows.endOf(row)),
      };
    }
    range.setStart(point.node, point.offset);
    const rows = [...mounted.rows];
    const near =
      side === "start"
        ? rows.find((candidate) => range.comparePoint(candidate, 0) >= 0)
        : rows.findLast(
            (candidate) => range.comparePoint(candidate, candidate.childNodes.length) <= 0,
          );
    const offset = near
      ? side === "start"
        ? this.#startOf(near)!
        : this.#rows.endOf(near)
      : side === "start"
        ? mounted.end
        : mounted.start;
    return { inRow: false, point, offset };
  }

  #pointAt(offset: number, mounted: Mounted): Point {
    const clamped = this.#project(offset, mounted);
    const row = mounted.rows[this.#indexOf(this.#rows.lineAt(clamped), mounted)];
    if (!row) return { node: mounted.rows[0]!, offset: 0 };
    return pointInRow(row, clamped - this.#startOf(row)!);
  }

  /** The offset at a place on screen. Only a drag's end may be `nearest`, its start is on a row. */
  #offsetAt(root: ShadowRoot, { clientX, clientY }: PointerEvent, nearest: boolean) {
    const hit = root.elementFromPoint(clientX, clientY);
    let row = hit && root.contains(hit) ? rowOf(hit) : null;
    if (!row && nearest) {
      const rows = [...root.querySelectorAll<HTMLElement>("[data-line]")];
      row =
        rows.findLast((candidate) => {
          const box = candidate.getBoundingClientRect();
          return box.top <= clientY && box.left <= clientX;
        }) ??
        rows[0] ??
        null;
    }
    const start = row ? this.#startOf(row) : undefined;
    if (!row || start === undefined) return undefined;
    return start + columnAt(row, this.#rows.endOf(row) - start, clientX, clientY);
  }

  /**
   * Reads the browser's selection into the offsets. An end resting on the edge of the
   * mounted rows keeps its offset when that offset lies past the edge, and a render
   * (`afterRender`) keeps every end its unmounted row left between rows.
   */
  #read(root: ShadowRoot, afterRender: boolean) {
    const range = readRange(root);
    if (range === null) {
      // `press` and `release` follow the pointer instead, and drawing would end its drag.
      if (this.#pressed) return undefined;
      // A selection in the file is reported as one around the element that shows it, and one in a
      // text field not at all.
      const { activeElement } = root.ownerDocument;
      const anchor = root.ownerDocument.getSelection()?.anchorNode;
      if (
        (anchor?.isConnected && !anchor.contains(root.host)) ||
        (activeElement && isEditableElement(activeElement))
      ) {
        this.forget();
      }
      return this.#mounted(root);
    }
    const caret =
      range?.startContainer === range?.endContainer && range?.startOffset === range?.endOffset;
    // With both ends off screen the browser has only a caret, and a press is what moves it for good.
    if (caret && !this.#pressed && this.#ends && this.#drawn?.anchor === this.#drawn?.focus) {
      if (typeof this.#drawn?.anchor === "number") return this.#mounted(root);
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
    // Between presses a render only moves the browser's ends, by taking their rows away.
    if (!mounted || (afterRender && !this.#pressed)) return mounted;
    if (!afterRender && this.#parked && sameRange(range, this.#parked.range)) return mounted;
    if (!range) {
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
    const { backward } = range;
    const drawn = this.#drawn;
    this.#drawn = undefined;
    const previous = this.#ends;
    // Select All spans the shadow tree, so it holds every mounted row from outside them.
    const holdsEveryRow =
      !start.inRow && !end.inRow && start.offset === mounted.start && end.offset === mounted.end;
    if (!afterRender && holdsEveryRow) {
      this.#ends = { anchor: 0, focus: this.#rows.end };
      return mounted;
    }
    const keeps = (now: typeof start, was: number | undefined, drawnAt: DrawnEnd | undefined) => {
      if (was === undefined) return false;
      if (now.inRow) return now.offset !== was && now.offset === this.#project(was, mounted);
      return afterRender || (now.point.node === drawn?.code && now.point.offset === drawnAt);
    };
    const anchor = backward ? end : start;
    const focus = backward ? start : end;
    const keepsAnchor = keeps(anchor, previous?.anchor, drawn?.anchor);
    const keepsFocus = keeps(focus, previous?.focus, drawn?.focus);
    if (drawn && (keepsAnchor || keepsFocus)) {
      this.#drawn = {
        ...drawn,
        anchor: keepsAnchor ? drawn.anchor : anchor.point.node,
        focus: keepsFocus ? drawn.focus : focus.point.node,
      };
    }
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

  /** Whether text is selected, not only a caret placed. */
  get held() {
    return this.#ends !== undefined && this.#ends.anchor !== this.#ends.focus;
  }

  /**
   * Call on `beforecopy`. WebKit sends no `copy` for a caret, which is all the browser has of a
   * selection whose rows are scrolled away, unless this event is cancelled.
   */
  allowCopy(event: Event) {
    if (this.held && !isEditableOrSearchTarget(event)) event.preventDefault();
  }

  /** Selects the whole file, whatever part of it the browser can select or report. */
  selectAll(root: ShadowRoot, code: Element, rows: SourceRows) {
    this.#use(rows);
    root.ownerDocument.getSelection()?.selectAllChildren(code);
    this.#ends = { anchor: 0, focus: rows.end };
    this.#drawn = undefined;
    this.#parked = { range: readRange(root) ?? undefined, clippedByRender: true };
  }

  /** Call when the browser's selection changes. */
  sync(root: ShadowRoot, rows: SourceRows) {
    this.#use(rows);
    this.#read(root, false);
  }

  /** The child of the code an offset comes before, if its row is not mounted. */
  #edgeOf(offset: number, code: Element) {
    for (const [index, column] of [...code.children].entries()) {
      const rows = edgeRows(column);
      if (!rows) continue;
      if (offset < (this.#startOf(rows.first) ?? 0)) return index;
      if (offset <= this.#rows.endOf(rows.last)) return undefined;
    }
    return code.childNodes.length;
  }

  /** Whether what was drawn still shows the selection, which is so for most of a scroll. */
  #isDrawn(root: ShadowRoot) {
    const drawn = this.#drawn;
    if (!drawn || !this.#ends || this.#pressed) return false;
    const { code } = drawn;
    if (!root.contains(code) || code.firstChild !== drawn.first || code.lastChild !== drawn.last) {
      return false;
    }
    const holds = (end: DrawnEnd, offset: number) =>
      typeof end === "number" ? this.#edgeOf(offset, code) === end : end.isConnected;
    return holds(drawn.anchor, this.#ends.anchor) && holds(drawn.focus, this.#ends.focus);
  }

  #place(offset: number, code: Element, mounted: Mounted) {
    const edge = this.#edgeOf(offset, code);
    if (edge !== undefined) return { point: { node: code, offset: edge }, end: edge };
    const point = this.#pointAt(offset, mounted);
    return { point, end: point.node };
  }

  #draw(root: ShadowRoot, mounted: Mounted | undefined) {
    this.#parked = undefined;
    this.#drawn = undefined;
    const code = mounted?.rows[0]?.closest("pre");
    if (!mounted || !code || !this.#ends) return;
    const anchorPlace = this.#place(this.#ends.anchor, code, mounted);
    const focusPlace = this.#place(this.#ends.focus, code, mounted);
    const { point: anchor } = anchorPlace;
    const { point: focus } = focusPlace;
    const selection = root.ownerDocument.getSelection();
    const range = readRange(root) ?? undefined;
    const clipped = typeof anchorPlace.end === "number" || typeof focusPlace.end === "number";
    if (this.#pressed && anchor.node === focus.node && anchor.offset === focus.offset) {
      // Chromium stops extending a drag once a script collapses its selection, so a drag whose
      // ends are both unmounted keeps what the browser has left of it.
      this.#parked = { range, clippedByRender: false };
      return;
    }
    const { firstChild: first, lastChild: last } = code;
    this.#drawn = { code, first, last, anchor: anchorPlace.end, focus: focusPlace.end };
    const [start, end] = range?.backward ? [focus, anchor] : [anchor, focus];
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
        range: readRange(root) ?? undefined,
        clippedByRender: true,
      };
    }
  }

  /** Call after rows mount or unmount, to draw the selection onto the rows now there. */
  render(root: ShadowRoot, rows: SourceRows) {
    this.#use(rows);
    if (this.#ends && !this.#isDrawn(root)) this.#draw(root, this.#read(root, true));
  }

  press(event: PointerEvent, root: ShadowRoot | undefined, rows: SourceRows) {
    const extending = event.button !== 0 || event.shiftKey;
    this.#pressed = true;
    this.#clicking = !extending;
    if (!extending) this.#parked = undefined;
    this.#origin = undefined;
    if (!root || event.button !== 0) return;
    this.#use(rows);
    this.#origin = extending ? this.#ends?.anchor : this.#offsetAt(root, event, false);
    if (!extending && !reportsSelection(root)) this.#ends = undefined;
  }

  /**
   * Call at the end of a press. Takes a drag's ends from where the pointer went if the engine does
   * not report them, or if it lost the start when its row unmounted, as WebKit does.
   */
  follow(event: PointerEvent, root: ShadowRoot, rows: SourceRows) {
    this.#use(rows);
    const anchor = this.#origin;
    this.#origin = undefined;
    if (anchor === undefined || event.type !== "pointerup") return;
    const range = readRange(root);
    if (range !== null) {
      const code = root.querySelector("pre");
      if (!code || this.#edgeOf(anchor, code) === undefined) return;
      const line = this.#ends && rows.lineAt(this.#ends.anchor);
      if (line === rows.lineAt(anchor)) return;
    }
    const focus = this.#offsetAt(root, event, true);
    if (focus === undefined) return;
    this.#ends = { anchor, focus };
    this.#drawn = undefined;
    this.#parked = { range: range ?? undefined, clippedByRender: true };
  }

  release(event: PointerEvent, root: ShadowRoot, rows: SourceRows) {
    if (!this.#pressed) return;
    this.follow(event, root, rows);
    const mounted = this.#read(root, false);
    this.#pressed = false;
    this.#clicking = false;
    if (this.#ends?.anchor === 0 && this.#ends.focus === this.#rows.end) {
      const range = readRange(root);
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
    const startLineIndex = this.#rows.lineAt(start);
    let endLineIndex = this.#rows.lineAt(end);
    // Ending right at column 0 of a later line covers up through the previous line's break.
    if (endLineIndex > startLineIndex && end === this.#rows.startOf(endLineIndex)) {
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
    this.#drawn = undefined;
  }

  /** Drops the selection and any press. */
  clear() {
    this.forget();
    this.endPress();
  }

  endPress() {
    this.#origin = undefined;
    this.#pressed = false;
    this.#clicking = false;
  }

  /** Call before the file's last rows unmount, which takes the browser's selection with them. */
  park() {
    this.#drawn = undefined;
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
    const whole = start === 0 && end === this.#rows.end;
    if (mounted && !whole && this.#holds(start, end, mounted)) return undefined;
    return this.#rows.slice(start, end);
  }

  #holds(start: number, end: number, mounted: Mounted) {
    if (this.#project(start, mounted) !== start || this.#project(end, mounted) !== end) {
      return false;
    }
    return this.#rows.sameRun(this.#rows.lineAt(start), this.#rows.lineAt(end));
  }
}

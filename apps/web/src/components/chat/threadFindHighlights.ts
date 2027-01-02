import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { useEffect, useEffectEvent, useRef } from "react";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";

import { observeResize } from "~/lib/observeResize";

const THREAD_FIND_HIGHLIGHT_NAME = "t3-thread-find";
const THREAD_FIND_ACTIVE_HIGHLIGHT_NAME = "t3-thread-find-active";

const THREAD_FIND_TEXT_SELECTOR = "[data-thread-find-text]";
/** A message body with its own height limit, which find scrolls to reach a match. */
export const THREAD_FIND_SCROLL_SELECTOR = "[data-thread-find-scroll]";
const THREAD_FIND_IGNORE_SELECTOR = "[data-thread-find-ignore]";

interface ThreadFindRange {
  readonly rowId: string;
  readonly occurrence: number;
  readonly range: Range;
}

interface FindRunNode {
  readonly node: Node;
  readonly start: number;
  readonly end: number;
  /** The DOM offset of each character of the node's shown text, when the two differ in length. */
  readonly domOffsets: readonly number[] | null;
}

/** A stretch of shown text that a phrase can match inside, with the text nodes that hold it. */
export interface FindRun {
  readonly text: string;
  readonly nodes: readonly FindRunNode[];
}

const COLLAPSIBLE_SPACE = /[ \t\n\r\f]/;

// Spaces collapse unless white-space preserves them; a detached element has no style and collapses.
const collapsesSpaces = (element: Element | null) =>
  element !== null && !/^(pre|pre-wrap|break-spaces)$/.test(getComputedStyle(element).whiteSpace);

// A text node's shown text: line breaks read as spaces, and collapsed space runs as one space.
function shownText(value: string, collapse: boolean, afterSpace: boolean) {
  if (!collapse && !value.includes("\r\n")) {
    return { text: value.replace(/\n/g, " "), domOffsets: null };
  }
  let text = "";
  const domOffsets: number[] = [];
  let space = afterSpace;
  for (let index = 0; index < value.length; index++) {
    const domOffset = index;
    let char = value[index]!;
    if (char === "\r" && value[index + 1] === "\n") {
      index++;
      char = "\n";
    }
    if (collapse && COLLAPSIBLE_SPACE.test(char)) {
      if (space) continue;
      space = true;
      char = " ";
    } else {
      space = false;
      if (char === "\n") char = " ";
    }
    text += char;
    domOffsets.push(domOffset);
  }
  domOffsets.push(value.length);
  return { text, domOffsets: text.length === value.length ? null : domOffsets };
}

/**
 * One element's shown text as runs. A phrase can cross inline elements but not blocks.
 * `collapseSpaces` reads whitespace runs as the one space the browser shows.
 */
export function collectFindRuns(
  scope: Element,
  collapseSpaces = false,
  includeMath = false,
): FindRun[] {
  const runs: FindRun[] = [];
  let text = "";
  let afterSpace = false;
  let nodes: FindRunNode[] = [];
  const flush = () => {
    if (nodes.length > 0) runs.push({ text, nodes });
    text = "";
    afterSpace = false;
    nodes = [];
  };
  const visit = (node: Node, inPre = false) => {
    const element = node.nodeType === 1 ? (node as Element) : null;
    const math = includeMath && element?.hasAttribute("data-markdown-math") === true;
    if (node.nodeType === 3 || math) {
      const standaloneDisplay =
        math &&
        element.getAttribute("data-markdown-math") === "display" &&
        element.parentElement?.tagName.toLowerCase() !== "p";
      if (standaloneDisplay) flush();
      const value = math
        ? (element.getAttribute("data-thread-find-math") ??
          element.querySelector("svg")?.getAttribute("aria-label") ??
          "")
        : (node.nodeValue ?? "");
      const parts = math && value.includes("\u001e") ? value.split("\u001e") : [value];
      for (let index = 0; index < parts.length; index++) {
        if (index > 0) flush();
        const part = parts[index]!;
        if (part.length > 0 || !math) {
          const start = text.length;
          const canCollapse = collapseSpaces && !inPre;
          const collapse =
            canCollapse &&
            (/[\t\r\f]|[ \n]{2}/.test(part) ||
              (afterSpace && COLLAPSIBLE_SPACE.test(part[0] ?? ""))) &&
            collapsesSpaces(node.parentElement);
          const shown = inPre
            ? { text: part, domOffsets: null }
            : shownText(part, collapse, afterSpace);
          // Checking the accumulated text would make V8 flatten the whole run for each token.
          if (canCollapse && shown.text.length > 0) afterSpace = shown.text.endsWith(" ");
          text += shown.text;
          nodes.push({ node, start, end: text.length, domOffsets: math ? null : shown.domOffsets });
        }
      }
      if (standaloneDisplay) flush();
      return;
    }
    if (element?.matches("svg")) return;
    if (element?.matches(`${THREAD_FIND_IGNORE_SELECTOR}, [role="toolbar"], .sr-only`)) {
      flush();
      return;
    }
    const tag = element?.tagName.toLowerCase() ?? "";
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    // A highlighted code block can have thousands of short token spans. Walk the
    // sibling chain directly instead of asking every node for a live NodeList.
    for (let child = node.firstChild; child; child = child.nextSibling) {
      visit(child, inPre || tag === "pre");
    }
    if (block) flush();
  };
  visit(scope);
  flush();
  return runs;
}

/** The DOM range of `length` characters at `offset` of a run's text. */
export function findRunRange(run: FindRun, offset: number, length: number): Range | null {
  const { nodes } = run;
  // The first node from `from` whose end is past `position`, or at it when `inclusive`.
  const nodeAt = (position: number, from: number, inclusive: boolean) => {
    let low = from;
    let high = nodes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const { end } = nodes[mid]!;
      if (inclusive ? end >= position : end > position) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const startIndex = nodeAt(offset, 0, false);
  const endIndex = nodeAt(offset + length, startIndex, true);
  const start = nodes[startIndex];
  const end = nodes[endIndex];
  if (!start || !end) return null;
  const domOffset = (entry: FindRunNode, position: number) =>
    entry.domOffsets?.[position - entry.start] ?? position - entry.start;
  const range = new Range();
  if (start.node.nodeType === 1) range.setStartBefore(start.node);
  else range.setStart(start.node, domOffset(start, offset));
  if (end.node.nodeType === 1) range.setEndAfter(end.node);
  else range.setEnd(end.node, domOffset(end, offset + length));
  let math: HTMLElement[] | null = null;
  for (let index = startIndex; index <= endIndex; index++) {
    const node = nodes[index]!.node;
    if (node.nodeType === 1) (math ??= []).push(node as HTMLElement);
  }
  if (math) mathByRange.set(range, math);
  return range;
}

export function collectThreadFindRanges(container: HTMLElement, query: string): ThreadFindRange[] {
  if (query.length === 0) return [];

  const ranges: ThreadFindRange[] = [];
  const occurrenceByRowId = new Map<string, number>();

  for (const scope of container.querySelectorAll(THREAD_FIND_TEXT_SELECTOR)) {
    if (scope.parentElement?.closest(THREAD_FIND_TEXT_SELECTOR)) continue;
    const rowId = scope.closest("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id");
    if (!rowId) continue;
    for (const run of collectFindRuns(scope, false, true)) {
      const lengths: number[] = [];
      const offsets = findThreadSearchOccurrences(run.text, query, lengths);
      for (const [index, offset] of offsets.entries()) {
        const range = findRunRange(run, offset, lengths[index]!);
        if (!range) continue;
        const occurrence = occurrenceByRowId.get(rowId) ?? 0;
        ranges.push({ rowId, occurrence, range });
        occurrenceByRowId.set(rowId, occurrence + 1);
      }
    }
  }
  return ranges;
}

const FOLD_SELECTOR = "[hidden], [data-thread-find-fold]";

export const rangeElement = (node: Node): Element | null =>
  node.nodeType === 1 ? (node as Element) : node.parentElement;

function foldsHiding(range: Range, container: HTMLElement): Element[] {
  const folds: Element[] = [];
  for (
    let fold = rangeElement(range.startContainer)?.closest(FOLD_SELECTOR);
    fold && container.contains(fold);
    fold = fold.parentElement?.closest(FOLD_SELECTOR)
  ) {
    if (
      fold.hasAttribute("hidden") ||
      range.getBoundingClientRect().bottom > fold.getBoundingClientRect().bottom
    )
      folds.push(fold);
  }
  return folds;
}

/**
 * Where a match is in its row, for choosing the first one in view. A match without a box, or in a
 * `[hidden]` fold, is where the nearest rendered element around it is. The fold comes first:
 * Chromium gives text in `hidden="until-found"` the box it would have if the fold were open.
 */
export function findMatchRect(range: Range, row: Element): DOMRect {
  const start = rangeElement(range.startContainer);
  let fold: Element | null = null;
  for (let element = start; element && element !== row; element = element.parentElement) {
    if (element.hasAttribute("hidden")) fold = element;
  }
  if (!fold && range.getClientRects().length > 0) return range.getBoundingClientRect();
  let box = fold ? fold.parentElement : start;
  while (box && box !== row && box.getClientRects().length === 0) box = box.parentElement;
  return (box ?? row).getBoundingClientRect();
}

/** Asks the folds hiding a match to open; true when the match was hidden. */
export function revealFolded(range: Range, container: HTMLElement): boolean {
  const folds = foldsHiding(range, container);
  for (const fold of folds) fold.dispatchEvent(new Event("beforematch"));
  return folds.length > 0;
}

function affectsSearchableText(record: MutationRecord): boolean {
  if (record.type === "attributes") return true;
  const target =
    record.target.nodeType === 1 ? (record.target as Element) : record.target.parentElement;
  if (target?.closest(THREAD_FIND_TEXT_SELECTOR)) return true;
  const touchesScope = (node: Node) =>
    node.nodeType === 1 &&
    ((node as Element).matches(THREAD_FIND_TEXT_SELECTOR) ||
      (node as Element).querySelector(THREAD_FIND_TEXT_SELECTOR) !== null);
  return [...record.addedNodes, ...record.removedNodes].some(touchesScope);
}

export function useThreadFindHighlights(input: {
  readonly container: HTMLElement | null;
  readonly query: string;
  readonly activeRowId: string | null;
  readonly activeOccurrence: number;
  readonly navigationId: number;
  readonly onActiveRange: (range: Range | null) => void;
}): void {
  const { container, query, activeRowId, activeOccurrence, navigationId, onActiveRange } = input;

  const paintRef = useRef<ReturnType<typeof makeThreadFindHighlightPainter> | null>(null);
  // The observer repaints with whichever match is selected when text changes.
  const readSelection = useEffectEvent(() => ({
    activeRowId,
    activeOccurrence,
    navigationId,
    onActiveRange,
  }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paints CSS Highlight ranges for the query, repainting on DOM mutations, and clears them on cleanup
  useEffect(() => {
    const view = container?.ownerDocument.defaultView;
    const highlights = view?.CSS.highlights;
    if (!container || !query || !highlights || !view?.Highlight) {
      readSelection().onActiveRange(null);
      return;
    }

    const cache = new Map<Element, readonly ThreadFindRange[]>();
    const paint = makeThreadFindHighlightPainter(container);
    paintRef.current = paint;
    const repaint = () => {
      const rows = new Set(container.querySelectorAll("[data-timeline-row-id]"));
      const ranges: ThreadFindRange[] = [];
      for (const row of rows) {
        let matches = cache.get(row);
        if (
          !matches ||
          matches.some(
            ({ range }) => !row.contains(range.startContainer) || !row.contains(range.endContainer),
          )
        ) {
          matches = collectThreadFindRanges(row as HTMLElement, query);
          cache.set(row, matches);
        }
        for (const match of matches) ranges.push(match);
      }
      for (const row of cache.keys()) if (!rows.has(row)) cache.delete(row);
      paint.update(cache, ranges, readSelection());
    };
    let frame: number | null = null;
    let dirty = false;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (dirty) repaint();
        else paint.place(cache);
        dirty = false;
      });
    };
    // The painted zone reaches a screen past the viewport, so it need not follow every frame.
    let scrollTimer: number | null = null;
    const onScroll = (event: Event) => {
      if (scrollTimer !== null) return;
      // Code blocks and command output scroll inside their row, which stays where it is.
      const target = event.target as Element;
      if (target.closest("[data-timeline-row-id]") && !target.matches(THREAD_FIND_SCROLL_SELECTOR))
        return;
      scrollTimer = view.setTimeout(() => {
        scrollTimer = null;
        schedule();
      }, 100);
    };
    const observer = new MutationObserver((mutations) => {
      // Ignore timer and status mutations outside searchable text and folds.
      const relevant = mutations.filter(affectsSearchableText);
      if (relevant.length === 0) return;
      for (const mutation of relevant) {
        const target =
          mutation.target.nodeType === 1
            ? (mutation.target as Element)
            : mutation.target.parentElement;
        const row = target?.closest("[data-timeline-row-id]");
        if (row) cache.delete(row);
        // A hidden wrapper around rows changes their runs, which are cached with their matches.
        if (mutation.attributeName === "hidden" && target)
          for (const cached of cache.keys()) if (target.contains(cached)) cache.delete(cached);
      }
      dirty = true;
      schedule();
    });
    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "data-wrap",
        "hidden",
        "data-thread-find-fold",
        "data-timeline-row-id",
        "data-thread-find-text",
        "data-thread-find-ignore",
        "data-thread-find-math",
      ],
    });
    // The list inside the container scrolls, and scroll events do not bubble.
    container.addEventListener("scroll", onScroll, { capture: true, passive: true });
    const stopResize = observeResize(container, schedule);
    // Revealing the first match can synchronously mount or recycle list rows.
    repaint();
    return () => {
      observer.disconnect();
      stopResize();
      container.removeEventListener("scroll", onScroll, { capture: true });
      if (scrollTimer !== null) view.clearTimeout(scrollTimer);
      if (frame !== null) cancelAnimationFrame(frame);
      cache.clear();
      paint.clear();
      paintRef.current = null;
      highlights.delete(THREAD_FIND_HIGHLIGHT_NAME);
      highlights.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
    };
  }, [container, query]);

  // onActiveRange is read at paint time: its identity follows the caller's
  // layout inputs, and repainting the active highlight for those is wasted work.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- repaints the active CSS Highlight range when the selected match changes
  useEffect(() => {
    paintRef.current?.select({
      activeRowId,
      activeOccurrence,
      navigationId,
      onActiveRange: readSelection().onActiveRange,
    });
  }, [activeOccurrence, activeRowId, navigationId]);
}

type ThreadFindSelection = Pick<
  Parameters<typeof useThreadFindHighlights>[0],
  "activeRowId" | "activeOccurrence" | "navigationId" | "onActiveRange"
>;

interface TextRun {
  readonly start: number;
  end: number;
  readonly box: Element;
  readonly item: Node | null;
  readonly ordered: boolean;
  readonly hidden: boolean;
}

const INLINE_DISPLAYS = new Set(["inline", "contents"]);
const textRunsByMatches = new WeakMap<readonly ThreadFindRange[], readonly TextRun[]>();

// Splits a row's matches into runs that each lie in one inline formatting context,
// where a later match is never higher on screen. Cells, flex and grid items, and
// inline blocks each start a run, since their text can sit beside earlier text.
function textRuns(row: Element, matches: readonly ThreadFindRange[]): readonly TextRun[] {
  const cached = textRunsByMatches.get(matches);
  if (cached) return cached;
  const displays = new Map<Element, string>();
  const displayOf = (element: Element) => {
    let display = displays.get(element);
    if (display === undefined) {
      display = getComputedStyle(element).display;
      displays.set(element, display);
    }
    return display;
  };
  const columns = new Map<Element, boolean>();
  const inColumns = (element: Element): boolean => {
    let multicol = columns.get(element);
    if (multicol === undefined) {
      const style = getComputedStyle(element);
      multicol =
        style.columnCount !== "auto" ||
        style.columnWidth !== "auto" ||
        (element !== row && element.parentElement !== null && inColumns(element.parentElement));
      columns.set(element, multicol);
    }
    return multicol;
  };
  const runs: TextRun[] = [];
  let text: Node | null = null;
  for (const [index, { range }] of matches.entries()) {
    const last = runs.at(-1);
    if (last && range.startContainer.nodeType === 3 && range.startContainer === text) {
      last.end = index + 1;
      continue;
    }
    const parent = rangeElement(range.startContainer);
    if (!parent) continue;
    text = range.startContainer.nodeType === 3 ? range.startContainer : null;
    let box = parent;
    while (box !== row && box.parentElement && INLINE_DISPLAYS.has(displayOf(box)))
      box = box.parentElement;
    // Text directly inside a flex or grid container is an anonymous item of its own.
    const item = /flex|grid/.test(displayOf(box)) ? text : null;
    const hidden = parent.closest("[hidden]") !== null;
    if (last?.end === index && last.box === box && last.item === item && last.hidden === hidden) {
      last.end = index + 1;
      continue;
    }
    runs.push({ start: index, end: index + 1, box, item, hidden, ordered: !inColumns(box) });
  }
  textRunsByMatches.set(matches, runs);
  return runs;
}

// Blink rebuilds every registered highlight Range on any DOM or style change, so
// only matches within a screen of the viewport are painted; the active one always is.
function matchesInZone(
  row: Element,
  matches: readonly ThreadFindRange[],
  zone: { top: number; bottom: number },
  shown: Set<Range>,
): void {
  const rowBox = row.getBoundingClientRect();
  if (matches.length === 0 || rowBox.bottom < zone.top || rowBox.top > zone.bottom) return;
  const intersects = (rect: DOMRect) => rect.bottom >= zone.top && rect.top <= zone.bottom;
  for (const run of textRuns(row, matches)) {
    if (run.hidden) continue;
    const boxes = run.box.getClientRects();
    if (boxes.length === 0 || ![...boxes].some(intersects)) continue;
    if (!run.ordered) {
      for (let index = run.start; index < run.end; index++)
        if (intersects(matches[index]!.range.getBoundingClientRect()))
          shown.add(matches[index]!.range);
      continue;
    }
    const firstShown = (index: number, high: number): [number, DOMRect | null] => {
      for (; index < high; index++) {
        const rect = matches[index]!.range.getBoundingClientRect();
        if (rect.height > 0) return [index, rect];
      }
      return [high, null];
    };
    const firstWhere = (isPast: (rect: DOMRect) => boolean) => {
      let low = run.start;
      let high = run.end;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const [probe, rect] = firstShown(mid, high);
        if (!rect || isPast(rect)) high = mid;
        else low = probe + 1;
      }
      return low;
    };
    const end = firstWhere((rect) => rect.top > zone.bottom);
    for (let index = firstWhere((rect) => rect.bottom >= zone.top); index < end; index++)
      shown.add(matches[index]!.range);
  }
}

const mathByRange = new WeakMap<Range, readonly HTMLElement[]>();

// Formulas take a wrapper tint instead of ::highlight, which paints over SVG glyphs.
export function splitMathRange(range: Range) {
  const math = mathByRange.get(range);
  if (!math) return { text: [range], math: [] as readonly HTMLElement[] };
  if (range.startContainer === range.endContainer && range.endOffset - range.startOffset === 1) {
    return { text: [] as Range[], math };
  }
  const text: Range[] = [];
  let rest = range.cloneRange();
  for (const element of math) {
    rest.setEndBefore(element);
    if (!rest.collapsed) text.push(rest);
    rest = range.cloneRange();
    rest.setStartAfter(element);
  }
  if (!rest.collapsed) text.push(rest);
  return { text, math };
}

function makeThreadFindHighlightPainter(container: HTMLElement) {
  const view = container.ownerDocument.defaultView ?? window;
  const inactive = new view.Highlight();
  const active = new view.Highlight();
  const zoned = new Set<Range>();
  const windows = new Map<Element, Set<Range>>();
  const rangesByRow = new Map<string, Range[]>();
  const inactiveParts = new Map<Range, ReturnType<typeof splitMathRange>>();
  const mathCounts = new Map<HTMLElement, number>();
  const activeMath = new Set<HTMLElement>();
  let selected: Range | null = null;
  const opened = new WeakSet<Element>();
  let shownKey: string | null = null;
  view.CSS.highlights.set(THREAD_FIND_HIGHLIGHT_NAME, inactive);
  view.CSS.highlights.set(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME, active);
  const syncMath = (element: HTMLElement) => {
    if (activeMath.has(element)) element.dataset.threadFindMatch = "active";
    else if (mathCounts.get(element)) element.dataset.threadFindMatch = "match";
    else delete element.dataset.threadFindMatch;
  };
  const paintInactive = (range: Range, on: boolean) => {
    const parts = on
      ? inactiveParts.has(range)
        ? null
        : splitMathRange(range)
      : inactiveParts.get(range);
    if (!parts) return;
    if (on) inactiveParts.set(range, parts);
    else inactiveParts.delete(range);
    for (const part of parts.text)
      if (on) inactive.add(part);
      else inactive.delete(part);
    for (const element of parts.math) {
      const next = (mathCounts.get(element) ?? 0) + (on ? 1 : -1);
      if (next > 0) mathCounts.set(element, next);
      else mathCounts.delete(element);
      syncMath(element);
    }
  };
  const clearActive = () => {
    active.clear();
    for (const element of activeMath) {
      activeMath.delete(element);
      syncMath(element);
    }
  };
  const show = (range: Range) => {
    zoned.add(range);
    if (range !== selected && foldsHiding(range, container).length === 0)
      paintInactive(range, true);
  };
  const hide = (range: Range) => {
    zoned.delete(range);
    paintInactive(range, false);
  };
  const place = (rows: ReadonlyMap<Element, readonly ThreadFindRange[]>) => {
    const viewport = container.getBoundingClientRect();
    const zone = { top: viewport.top - viewport.height, bottom: viewport.bottom + viewport.height };
    for (const [row, previous] of windows) {
      if (rows.has(row)) continue;
      for (const range of previous) hide(range);
      windows.delete(row);
    }
    for (const [row, matches] of rows) {
      const shown = new Set<Range>();
      matchesInZone(row, matches, zone, shown);
      const previous = windows.get(row);
      if (previous) for (const range of previous) if (!shown.has(range)) hide(range);
      for (const range of shown) if (!previous?.has(range)) show(range);
      windows.set(row, shown);
    }
  };
  const select = (selection: ThreadFindSelection) => {
    let next =
      selection.activeRowId === null
        ? null
        : (rangesByRow.get(selection.activeRowId)?.[selection.activeOccurrence] ?? null);
    // Without a range, Find never marks the visual as revealed and scrolls back on every timeline update.
    if (!next && selection.activeRowId !== null) {
      const visual = container.querySelector(
        `[data-timeline-row-id="${CSS.escape(selection.activeRowId)}"] [data-thread-find-visual]`,
      );
      if (visual) {
        next = container.ownerDocument.createRange();
        next.selectNode(visual);
      }
    }
    if (selected && selected !== next && zoned.has(selected)) {
      if (foldsHiding(selected, container).length === 0) paintInactive(selected, true);
    }
    selected = next;
    clearActive();
    if (next) paintInactive(next, false);
    const key = `${selection.navigationId}:${selection.activeRowId}:${selection.activeOccurrence}`;
    const folds = next ? foldsHiding(next, container) : [];
    // Once the selected match is shown, only folds find never opened (a row that folds itself
    // after mounting) open again; one the user closes stays closed until the next navigation.
    for (const fold of folds) {
      if (shownKey === key && opened.has(fold)) continue;
      opened.add(fold);
      fold.dispatchEvent(new Event("beforematch"));
    }
    if (folds.length > 0) {
      selection.onActiveRange(null);
    } else {
      if (next) {
        const parts = splitMathRange(next);
        for (const part of parts.text) active.add(part);
        for (const element of parts.math) {
          activeMath.add(element);
          syncMath(element);
        }
        shownKey = key;
      }
      selection.onActiveRange(next);
    }
  };
  const update = (
    rows: ReadonlyMap<Element, readonly ThreadFindRange[]>,
    ranges: readonly ThreadFindRange[],
    selection: ThreadFindSelection,
  ) => {
    rangesByRow.clear();
    for (const match of ranges) {
      const row = rangesByRow.get(match.rowId) ?? [];
      row[match.occurrence] = match.range;
      rangesByRow.set(match.rowId, row);
    }
    place(rows);
    select(selection);
  };
  const clear = () => {
    clearActive();
    for (const range of inactiveParts.keys()) paintInactive(range, false);
  };
  return { update, place, select, clear };
}

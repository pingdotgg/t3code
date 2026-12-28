import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

interface FindRunNode {
  readonly node: Node;
  readonly start: number;
  readonly end: number;
  /** The DOM offset of each character of the node's shown text, when the two differ in length. */
  readonly domOffsets: ReadonlyArray<number> | null;
}

/** A stretch of shown text that a phrase can match inside, with the text nodes that hold it. */
export interface FindRun {
  readonly text: string;
  readonly nodes: ReadonlyArray<FindRunNode>;
}

const COLLAPSIBLE_SPACE = /[ \t\n\r\f]/;
// apps/web's THREAD_FIND_MATH_SEGMENT_SEPARATOR: a formula's text split where Markdown breaks it.
const MATH_SEGMENT_SEPARATOR = "\u001e";

const mathByRange = new WeakMap<Range, ReadonlyArray<HTMLElement>>();

/**
 * apps/web's splitMathRange: a match's text parts, which `::highlight` paints, and the formulas it
 * covers, which take a wrapper tint instead, as a highlight through their SVG hides glyphs.
 */
export function splitMathRange(range: Range): {
  readonly text: ReadonlyArray<Range>;
  readonly math: ReadonlyArray<HTMLElement>;
} {
  const math = mathByRange.get(range);
  if (!math) return { text: [range], math: [] };
  const text: Array<Range> = [];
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

// Spaces collapse unless white-space preserves them; a detached element has no style and collapses.
const collapsesSpaces = (element: Element | null) =>
  element !== null && !/^(pre|pre-wrap|break-spaces)$/.test(getComputedStyle(element).whiteSpace);

// A text node's shown text: line breaks read as spaces, and collapsed space runs as one space.
function shownText(value: string, collapse: boolean, afterSpace: boolean) {
  let text = "";
  const domOffsets: Array<number> = [];
  let space = afterSpace;
  for (let index = 0; index < value.length; index++) {
    const domOffset = index;
    let char = value.charAt(index);
    if (char === "\r" && value.charAt(index + 1) === "\n") {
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
 * One element's shown text as runs, as apps/web's: a phrase can cross inline elements, not blocks.
 * `collapseSpaces` reads whitespace runs as the one space the browser shows.
 */
export function collectFindRuns(
  scope: Element,
  collapseSpaces = false,
  includeMath = false,
): Array<FindRun> {
  const runs: Array<FindRun> = [];
  let text = "";
  let nodes: Array<FindRunNode> = [];
  const flush = () => {
    if (nodes.length > 0) runs.push({ text, nodes });
    text = "";
    nodes = [];
  };
  const visit = (node: Node, inPre: boolean) => {
    // apps/web: a typeset formula reads as its text, and a match in it covers the whole formula.
    if (includeMath && node instanceof Element && node.hasAttribute("data-markdown-math")) {
      const standaloneDisplay =
        node.getAttribute("data-markdown-math") === "display" &&
        node.parentElement?.tagName.toLowerCase() !== "p";
      if (standaloneDisplay) flush();
      const value =
        node.getAttribute("data-thread-find-math") ??
        node.querySelector("svg")?.getAttribute("aria-label") ??
        "";
      const parts = value.split(MATH_SEGMENT_SEPARATOR);
      for (const [index, part] of parts.entries()) {
        if (index > 0) flush();
        if (part.length === 0) continue;
        const start = text.length;
        text += part.replace(/\s+/g, " ");
        nodes.push({ node, start, end: text.length, domOffsets: null });
      }
      if (standaloneDisplay) flush();
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      const start = text.length;
      const afterSpace = text.endsWith(" ");
      const collapse =
        collapseSpaces &&
        !inPre &&
        (/[\t\r\f]|[ \n]{2}/.test(value) ||
          (afterSpace && COLLAPSIBLE_SPACE.test(value.charAt(0)))) &&
        collapsesSpaces(node.parentElement);
      if (inPre || (!collapse && !value.includes("\r\n"))) {
        text += inPre ? value : value.replace(/\n/g, " ");
        nodes.push({ node, start, end: text.length, domOffsets: null });
      } else {
        const shown = shownText(value, collapse, afterSpace);
        text += shown.text;
        nodes.push({ node, start, end: text.length, domOffsets: shown.domOffsets });
      }
      return;
    }
    const element = node instanceof Element ? node : null;
    if (element?.matches("svg")) return;
    if (element?.matches('[data-thread-find-ignore], [role="toolbar"], .sr-only')) {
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
  visit(scope, false);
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
      const end = nodes[mid]?.end ?? 0;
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
  if (start.node.nodeType === Node.ELEMENT_NODE) range.setStartBefore(start.node);
  else range.setStart(start.node, domOffset(start, offset));
  if (end.node.nodeType === Node.ELEMENT_NODE) range.setEndAfter(end.node);
  else range.setEnd(end.node, domOffset(end, offset + length));
  let math: Array<HTMLElement> | null = null;
  for (let index = startIndex; index <= endIndex; index++) {
    const node = nodes[index]?.node;
    if (node instanceof HTMLElement && !math?.includes(node)) (math ??= []).push(node);
  }
  if (math) mathByRange.set(range, math);
  return range;
}

/**
 * The query's ranges in one scope's text runs, as apps/web collectThreadFindRanges. Whitespace in
 * the query matches any run of it, as a message search snippet collapses it.
 */
export function findRangesIn(scope: Element, query: string, includeMath = false): Array<Range> {
  const ranges: Array<Range> = [];
  for (const run of collectFindRuns(scope, false, includeMath)) {
    const lengths: Array<number> = [];
    const offsets = findThreadSearchOccurrences(run.text, query, lengths);
    for (const [index, offset] of offsets.entries()) {
      const range = findRunRange(run, offset, lengths[index] ?? query.length);
      if (range) ranges.push(range);
    }
  }
  return ranges;
}

// apps/web threadFindHighlights: what hides a match is a `hidden` element or a collapsed fold
// that clips it. `beforematch` does not bubble, so each fold gets its own.
const FOLD_SELECTOR = "[hidden], [data-thread-find-fold]";

/**
 * Where a match is in its row, for choosing the first one in view. A match without a box, or in a
 * `[hidden]` fold, is where the nearest rendered element around it is. The fold comes first:
 * Chromium gives text in `hidden="until-found"` the box it would have if the fold were open.
 */
export function findMatchRect(range: Range, row: Element): DOMRect {
  const start =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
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
  let hidden = false;
  const first =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  for (
    let fold = first?.closest(FOLD_SELECTOR);
    fold && container.contains(fold);
    fold = fold.parentElement?.closest(FOLD_SELECTOR)
  ) {
    if (
      fold.hasAttribute("hidden") ||
      range.getBoundingClientRect().bottom > fold.getBoundingClientRect().bottom
    ) {
      fold.dispatchEvent(new Event("beforematch"));
      hidden = true;
    }
  }
  return hidden;
}

import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";

/**
 * A text node's offset for `offset` characters into its searchable text: each CRLF outside `pre`
 * is one space there but two code units in the node, as apps/web's threadFindHighlights.
 */
export function findTextNodeOffset(value: string, offset: number): number {
  let raw = offset;
  for (let index = value.indexOf("\r\n"); index !== -1 && index < raw;) {
    raw++;
    index = value.indexOf("\r\n", index + 2);
  }
  return raw;
}

interface FindRunNode {
  readonly node: Node;
  readonly start: number;
  readonly end: number;
  readonly crlf: boolean;
}

/** A stretch of shown text that a phrase can match inside, with the text nodes that hold it. */
export interface FindRun {
  readonly text: string;
  readonly nodes: ReadonlyArray<FindRunNode>;
}

/** One element's shown text as runs, as apps/web's: a phrase can cross inline elements, not blocks. */
export function collectFindRuns(scope: Element): Array<FindRun> {
  const runs: Array<FindRun> = [];
  let text = "";
  let nodes: Array<FindRunNode> = [];
  const flush = () => {
    if (nodes.length > 0) runs.push({ text, nodes });
    text = "";
    nodes = [];
  };
  const visit = (node: Node, inPre: boolean) => {
    const element = node instanceof Element ? node : null;
    if (element?.matches("svg")) return;
    if (element?.matches('[data-thread-find-ignore], [role="toolbar"]')) {
      flush();
      return;
    }
    const tag = element?.tagName.toLowerCase() ?? "";
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      const start = text.length;
      text += inPre ? value : value.replace(/\r?\n/g, " ");
      nodes.push({ node, start, end: text.length, crlf: !inPre && value.includes("\r\n") });
    }
    for (const child of node.childNodes) visit(child, inPre || tag === "pre");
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
  const start = nodes[startIndex];
  const end = nodes[nodeAt(offset + length, startIndex, true)];
  if (!start || !end) return null;
  const domOffset = (entry: FindRunNode, position: number) =>
    entry.crlf
      ? findTextNodeOffset(entry.node.nodeValue ?? "", position - entry.start)
      : position - entry.start;
  const range = new Range();
  range.setStart(start.node, domOffset(start, offset));
  range.setEnd(end.node, domOffset(end, offset + length));
  return range;
}

// apps/web threadFindHighlights: what hides a match is a `hidden` element or a collapsed fold
// that clips it. `beforematch` does not bubble, so each fold gets its own.
const FOLD_SELECTOR = "[hidden], [data-thread-find-fold]";

/** Asks the folds hiding a match to open; true when the match was hidden. */
export function revealFolded(range: Range, container: HTMLElement): boolean {
  let hidden = false;
  for (
    let fold = range.startContainer.parentElement?.closest(FOLD_SELECTOR);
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

import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";

/**
 * apps/web wordsHast's populateMathSearchText: each formula carries, as `data-thread-find-math`,
 * the text the server searches for it, which is its Markdown read with math off.
 */

// apps/web's THREAD_FIND_MATH_SEGMENT_SEPARATOR, which findRuns splits a formula's text at.
const SEGMENT_SEPARATOR = "\u001e";
const MARKDOWN_SYNTAX = /[\\*_~&<`[\]!@:|\r\n]|www\./i;
// Non-CJK Unicode Po punctuation keeps CommonMark/GFM/CJK flanking identical to `$`, `\`, `)`, `]`.
const MARKER_BOUND = "⁜";
const MARKER_OPEN = "⁝";
const MARKER_CLOSE = "⁞";
const MARKER_DIGITS = ["⁘", "⁙", "⁚", "⁛"] as const;
const PENDING_ATTRIBUTE = "data-find-math-pending";

interface Pending {
  readonly markdown: string;
  readonly breaks: boolean;
  /** Words' HTML for Markdown with math off, in the message's other options. */
  readonly render: (markdown: string) => string;
}

const pending = new WeakMap<Element, Pending>();

interface Target {
  readonly element: HTMLElement;
  readonly start: number;
  readonly end: number;
  readonly raw: string;
}

const formulasIn = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>("[data-markdown-math]")].flatMap((element) => {
    const start = Number(element.dataset.mathStart);
    const end = Number(element.dataset.mathEnd);
    return Number.isInteger(start) && Number.isInteger(end) && start < end
      ? [{ element, start, end }]
      : [];
  });

const texOf = (element: HTMLElement) =>
  (element.querySelector("svg")?.getAttribute("aria-label") ?? "").trim();

/**
 * Gives `node`'s formulas, drawn from `markdown`, their source as their find text, or a fenced
 * block's TeX. One whose source holds Markdown syntax needs a second parse, which waits for
 * `resolveFindMath`, as apps/web parses it only while find is open.
 */
export function tagFindMath(
  node: HTMLElement,
  markdown: string,
  options: Omit<Pending, "markdown">,
) {
  let needsParse = false;
  for (const element of node.querySelectorAll<HTMLElement>("[data-markdown-math]")) {
    element.dataset.threadFindMath = texOf(element);
  }
  for (const { element, start, end } of formulasIn(node)) {
    const raw = markdown.slice(start, end);
    if (/^(?:`{3,}|~{3,})/.test(raw)) continue;
    element.dataset.threadFindMath = raw;
    if (MARKDOWN_SYNTAX.test(raw)) needsParse = true;
  }
  if (!needsParse) return;
  pending.set(node, { markdown, ...options });
  node.setAttribute(PENDING_ATTRIBUTE, "");
}

/** Runs the second parse `tagFindMath` left for formulas in `scope`, before find reads them. */
export function resolveFindMath(scope: Element) {
  const nodes = scope.hasAttribute(PENDING_ATTRIBUTE)
    ? [scope]
    : [...scope.querySelectorAll(`[${PENDING_ATTRIBUTE}]`)];
  for (const node of nodes) {
    node.removeAttribute(PENDING_ATTRIBUTE);
    const work = pending.get(node);
    pending.delete(node);
    if (work !== undefined) parseSearchText(node, work);
  }
}

function encodeMarker(fence: string, kind: string, index: number): string {
  let digits = "";
  let value = index;
  do {
    digits = MARKER_DIGITS[value % 4]! + digits;
    value = Math.floor(value / 4);
  } while (value > 0);
  return `${fence}${kind}${digits}${fence}`;
}

function decodeMarkerIndex(digits: string): number {
  let value = 0;
  for (let index = 0; index < digits.length; index++) {
    value = value * 4 + (digits.charCodeAt(index) - 0x2058);
  }
  return value;
}

function parseSearchText(node: Element, { markdown, breaks, render }: Pending) {
  const targets: Array<Target> = formulasIn(node)
    .map((formula) => ({ ...formula, raw: markdown.slice(formula.start, formula.end) }))
    .filter((target) => !/^(?:`{3,}|~{3,})/.test(target.raw))
    .sort((left, right) => left.start - right.start);
  const disjoint: Array<Target> = [];
  let previousEnd = 0;
  for (const target of targets) {
    if (target.start < previousEnd) continue;
    disjoint.push(target);
    previousEnd = target.end;
  }

  let fence = MARKER_BOUND;
  while (markdown.includes(fence)) fence += MARKER_BOUND;
  let marked = "";
  let cursor = 0;
  for (const [index, target] of disjoint.entries()) {
    marked += markdown.slice(cursor, target.start);
    marked += encodeMarker(fence, MARKER_OPEN, index);
    marked += target.raw;
    marked += encodeMarker(fence, MARKER_CLOSE, index);
    cursor = target.end;
  }
  marked += markdown.slice(cursor);

  // Parsed inert, as the drawn message is.
  const template = document.createElement("template");
  template.innerHTML = render(marked);

  const markerRe = new RegExp(`${fence}([⁝⁞])([⁘-⁛]+)${fence}`, "g");
  const results: Array<string | undefined> = Array.from({ length: disjoint.length });
  const sawOpen = new Uint8Array(disjoint.length);
  const sawClose = new Uint8Array(disjoint.length);
  let active = -1;
  let segments: Array<string> = [];
  let text = "";
  let crossedBlock = false;

  const resetActive = () => {
    active = -1;
    segments = [];
    text = "";
    crossedBlock = false;
  };
  const flushActive = () => {
    if (active < 0) return;
    crossedBlock = true;
    if (text.trim()) segments.push(text);
    text = "";
  };
  const appendText = (chunk: string, inPre: boolean) => {
    if (active < 0 || chunk.length === 0) return;
    if (inPre) {
      text += chunk;
    } else if (breaks && /[\r\n]/.test(chunk)) {
      const [first, ...rest] = chunk.split(/\r\n|\r|\n/);
      text += first!;
      for (const line of rest) {
        flushActive();
        text = ` ${line}`;
      }
    } else {
      text += chunk.replace(/\r\n|\r|\n/g, " ");
    }
  };
  const visit = (current: Node, inPre: boolean) => {
    if (current.nodeType === Node.TEXT_NODE) {
      const value = current.nodeValue ?? "";
      if (!value.includes(fence)) {
        appendText(value, inPre);
        return;
      }
      let offset = 0;
      for (const match of value.matchAll(markerRe)) {
        if (match.index > offset) appendText(value.slice(offset, match.index), inPre);
        const index = decodeMarkerIndex(match[2]!);
        if (index < disjoint.length) {
          if (match[1] === MARKER_OPEN) {
            sawOpen[index] = 1;
            resetActive();
            active = index;
          } else {
            sawClose[index] = 1;
            if (active === index) {
              if (crossedBlock ? text.trim() : text.length > 0) segments.push(text);
              results[index] = segments.join(SEGMENT_SEPARATOR);
            }
            resetActive();
          }
        }
        offset = match.index + match[0].length;
      }
      if (offset < value.length) appendText(value.slice(offset), inPre);
      return;
    }
    if (!(current instanceof Element)) return;
    const tag = current.tagName.toLowerCase();
    if (current.classList.contains("sr-only") || tag === "script" || tag === "style") return;
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flushActive();
    const outer = active;
    const children = tag === "template" ? (current as HTMLTemplateElement).content : current;
    for (const child of children.childNodes) visit(child, inPre || tag === "pre");
    if (block) flushActive();
    // An unescaped pipe splits cells, and a row drops extra cells, closing marker included.
    if (tag === "tr" && active >= 0 && active !== outer) {
      results[active] = segments.join(SEGMENT_SEPARATOR);
      resetActive();
    }
  };
  for (const child of template.content.childNodes) visit(child, false);

  for (const [index, target] of disjoint.entries()) {
    const result = results[index];
    if (result !== undefined) target.element.dataset.threadFindMath = result;
    else if (!sawOpen[index] && !sawClose[index]) target.element.dataset.threadFindMath = "";
  }
}

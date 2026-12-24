import type { Heading, Link, Paragraph, Root, RootContent, TableCell, Text } from "mdast";
import type { Processor, Transformer } from "unified";
import {
  mayRunUrlIntoScriptPunctuation,
  SCRIPT_PUNCTUATION,
  scriptPunctuationAfterAscii,
} from "./markdownLinks.ts";

/**
 * GFM runs a bare URL on until whitespace, so Chinese, Japanese, and Arabic punctuation joins it,
 * along with the rest of the sentence and any `**` that should have closed around it. A URL that is
 * ASCII up to such a mark ends there. Unicode earlier in the URL means the mark may belong to it, so it stays.
 */
function scriptPunctuationIndex(link: Link): number {
  const label = link.children.length === 1 ? link.children[0] : undefined;
  if (label?.type !== "text" || !/^https?:\/\//i.test(link.url)) return -1;
  if (link.url !== label.value && link.url !== `http://${label.value}`) return -1;
  return scriptPunctuationAfterAscii(label.value);
}

/** GFM's text pass links bare URLs without positions; its tokenizer's links span their URL. */
export function isBareLink(link: Link, source: string): boolean {
  const start = link.position?.start.offset;
  const end = link.position?.end.offset;
  const label = link.children[0];
  return (
    !link.position ||
    (start !== undefined &&
      end !== undefined &&
      label?.type === "text" &&
      source.slice(start, end) === label.value)
  );
}

/** Source offsets of the marks that tokenized bare URLs run past. */
function scriptPunctuationOffsets(node: RootContent, source: string): number[] {
  if (node.type === "link") {
    const index = scriptPunctuationIndex(node);
    const start = node.position?.start.offset;
    return index > 0 && start !== undefined && isBareLink(node, source) ? [start + index] : [];
  }
  return "children" in node && node.type !== "linkReference"
    ? (node.children as RootContent[]).flatMap((child) => scriptPunctuationOffsets(child, source))
    : [];
}

const hasReference = (node: RootContent): boolean =>
  node.type === "linkReference" ||
  node.type === "imageReference" ||
  node.type === "footnoteReference" ||
  ("children" in node && (node.children as RootContent[]).some(hasReference));

/** How many of the ascending numbers are below `value`. */
function countBelow(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Parses the block's text again with a tab before each mark. The tab ends the URL as a space would,
 * so emphasis around the URL closes and later URLs and code get their own nodes. The tabs are then
 * dropped and positions mapped back to the source. Returns false and leaves the block alone when its
 * text would parse differently on its own, as a quote's continuation lines do.
 */
function reparseAtScriptPunctuation(
  processor: Processor,
  block: Paragraph | Heading | TableCell,
  source: string,
  offsets: number[],
): boolean {
  // A task item's paragraph starts at its checkbox; its first child starts after it.
  const from = block.children[0]?.position?.start;
  const to = block.children.at(-1)?.position?.end;
  if (from?.offset === undefined || to?.offset === undefined || hasReference(block)) return false;
  const base = from.offset;
  const text = source.slice(base, to.offset);
  // A tab is the marker, a quote's `>` on a later line would read as a new quote, a list's
  // indentation would join a code span, and only a table unescapes `\|` in code.
  if (
    text.includes("\t") ||
    /[\r\n][ ]*>/.test(text) ||
    (/[\r\n] /.test(text) && text.includes("`")) ||
    (block.type === "tableCell" && text.includes("\\|"))
  ) {
    return false;
  }
  const marks = offsets.map((offset) => offset - base);
  // Each pass finds the next URL in a run with no spaces, like `http://a，http://b，http://c`.
  for (let attempt = 0; attempt < 16; attempt++) {
    marks.sort((a, b) => a - b);
    const tabs = marks.map((mark, index) => mark + index);
    const unmarked = (offset: number) => offset - countBelow(tabs, offset);
    const marked = [0, ...marks]
      .map((start, index) => text.slice(start, marks[index] ?? text.length))
      .join("\t");
    const [paragraph, ...rest] = (processor.parse(marked) as Root).children;
    if (paragraph?.type !== "paragraph" || rest.length > 0) return false;
    const more = scriptPunctuationOffsets(paragraph, marked);
    if (more.length > 0) {
      marks.push(...more.map(unmarked));
      continue;
    }

    let tabCount = 0;
    const moved = new Set<object>();
    const restore = (node: RootContent): boolean => {
      for (const point of node.position ? [node.position.start, node.position.end] : []) {
        const offset = point.offset;
        if (offset === undefined || moved.has(point)) continue;
        moved.add(point);
        const tabsOnLine = countBelow(tabs, offset) - countBelow(tabs, offset - point.column + 1);
        point.column = (point.line === 1 ? from.column - 1 : 0) + point.column - tabsOnLine;
        point.line += from.line - 1;
        point.offset = base + unmarked(offset);
      }
      if (node.type === "text") {
        tabCount += node.value.split("\t").length - 1;
        node.value = node.value.replaceAll("\t", "");
      } else if (
        ("value" in node && node.value.includes("\t")) ||
        ("url" in node && node.url.includes("\t"))
      ) {
        return false;
      }
      if (!("children" in node)) return true;
      const children = node.children as RootContent[];
      if (!children.every(restore)) return false;
      node.children = children.filter(
        (child) => child.type !== "text" || child.value !== "",
      ) as typeof node.children;
      return true;
    };
    if (!restore(paragraph) || tabCount !== tabs.length) return false;
    block.children = paragraph.children;
    return true;
  }
  return false;
}

/** Ends the bare URLs a reparse could not, and those GFM's text pass linked after emphasis. */
function splitAtScriptPunctuation(node: RootContent, source: string) {
  if (!("children" in node) || node.type === "link" || node.type === "linkReference") return;
  const children = node.children as RootContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "link") {
      splitAtScriptPunctuation(child, source);
      continue;
    }
    const at = isBareLink(child, source) ? scriptPunctuationIndex(child) : -1;
    const label = child.children[0];
    if (at < 0 || label?.type !== "text") continue;
    // GFM drops trailing punctuation from a URL except `)`s that open the run and close an earlier
    // `(`, so `a(b_)` ends at `b` as in GFM; remarkKeepAutolinkSuffixes restores `_` and `~`.
    const text = label.value.slice(0, at);
    let length = text.search(/[!"'),*.:;?_~]*$/);
    const opens = text.split("(").length - 1;
    let closes = text.slice(0, length).split(")").length - 1;
    while (text[length] === ")" && closes < opens) {
      length++;
      closes++;
    }
    const tail: Text = { type: "text", value: label.value.slice(length) };
    const next = children[index + 1];
    const start = child.position?.start;
    if (child.position && start?.offset !== undefined) {
      const end = {
        line: start.line,
        column: start.column + length,
        offset: start.offset + length,
      };
      tail.position = { start: end, end: child.position.end };
      child.position = { start, end };
      label.position = { start, end };
    }
    child.url = child.url.slice(0, child.url.length - label.value.length + length);
    label.value = label.value.slice(0, length);
    if (next?.type === "text" && tail.position && next.position) {
      next.value = tail.value + next.value;
      next.position = { start: tail.position.start, end: next.position.end };
    } else children.splice(index + 1, 0, tail);
    index++;
  }
}

// A URL that ends plainly and has only words from the mark to the next whitespace swallowed no
// Markdown and no other URL, so splitting it gives what a reparse would.
const PLAIN_AFTER_MARK = new RegExp(
  `(?<=[a-zA-Z0-9/])(?:${SCRIPT_PUNCTUATION.source}|[\\p{L}\\p{M}\\p{N}])+(?!\\S)`,
  "uy",
);

const isPlainFrom = (source: string, offset: number): boolean => {
  PLAIN_AFTER_MARK.lastIndex = offset;
  return PLAIN_AFTER_MARK.test(source);
};

export function remarkEndAutolinksAtScriptPunctuation(this: Processor): Transformer<Root> {
  return (tree, file) => {
    // Positions skip a leading BOM, so the source they index must too.
    const source = String(file).replace(/^\uFEFF/, "");
    if (!mayRunUrlIntoScriptPunctuation(source)) return;
    const visit = (node: RootContent) => {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        const offsets = scriptPunctuationOffsets(node, source);
        if (!offsets.every((offset) => isPlainFrom(source, offset)))
          reparseAtScriptPunctuation(this, node, source, offsets);
        splitAtScriptPunctuation(node, source);
      } else if ("children" in node) {
        (node.children as RootContent[]).forEach(visit);
      }
    };
    tree.children.forEach(visit);
  };
}

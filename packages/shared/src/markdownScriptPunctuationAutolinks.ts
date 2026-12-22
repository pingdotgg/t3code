import type { Heading, Link, Paragraph, Root, RootContent, TableCell } from "mdast";
import type { Processor, Transformer } from "unified";
import { SCRIPT_PUNCTUATION, scriptPunctuationAfterAscii } from "./markdownLinks.ts";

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

// The next URL of a bare link's label after a mark: GFM starts one after anything but a letter.
// A backtick or bracket up to its end may open code or a link label, which only a parse can tell.
const LATER_URL = /[^`[\]]*?(?<![a-z])(https?:\/\/[!-Z\\^_a-~]*)(?![!-~])/iy;

/**
 * The URLs that follow the mark at `mark` in a bare link's label, as `http://a，http://b，c` has
 * one. Each has the mark that ends it, or -1 when it runs to the end of the label.
 */
function laterUrls(label: string, mark: number): Array<{ from: number; mark: number }> {
  const urls: Array<{ from: number; mark: number }> = [];
  while (mark >= 0) {
    LATER_URL.lastIndex = mark;
    const url = LATER_URL.exec(label)?.[1];
    if (url === undefined) break;
    const end = LATER_URL.lastIndex;
    mark = SCRIPT_PUNCTUATION.test(label.charAt(end)) ? end : -1;
    urls.push({ from: end - url.length, mark });
  }
  return urls;
}

/** Source offsets of the marks that tokenized bare URLs run past. */
function scriptPunctuationOffsets(node: RootContent, source: string): number[] {
  if (node.type === "link") {
    const index = scriptPunctuationIndex(node);
    const start = node.position?.start.offset;
    const label = node.children[0];
    if (index <= 0 || start === undefined || label?.type !== "text" || !isBareLink(node, source))
      return [];
    const later = laterUrls(label.value, index).filter((url) => url.mark >= 0);
    return [index, ...later.map((url) => url.mark)].map((mark) => start + mark);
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
  // A pass marks every URL of a run with no spaces, like `http://a，http://b，http://c`, up to
  // code or a link label; the next pass finds the URLs after it.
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

/** How much of each of `urls`, which start a URL and hold no whitespace, GFM links on its own. */
function linkedLengths(processor: Processor, urls: readonly string[]): number[] {
  // One parse for the whole run, a paragraph per URL.
  const paragraphs = (processor.parse(urls.join("\n\n")) as Root).children;
  return urls.map((_, index) => {
    const paragraph = paragraphs.length === urls.length ? paragraphs[index] : undefined;
    const link = paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
    const from = paragraph?.position?.start.offset;
    const end = link?.type === "link" ? link.position?.end.offset : undefined;
    const linkedFromStart = from !== undefined && link?.position?.start.offset === from;
    return linkedFromStart && end !== undefined ? end - from : 0;
  });
}

/**
 * Ends the bare URLs a reparse could not, and those GFM's text pass linked after emphasis. The
 * URLs after the first one in the run are linked too, and the rest stays text.
 */
function splitAtScriptPunctuation(processor: Processor, node: RootContent, source: string) {
  if (!("children" in node) || node.type === "link" || node.type === "linkReference") return;
  const children = node.children as RootContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "link") {
      splitAtScriptPunctuation(processor, child, source);
      continue;
    }
    const at = isBareLink(child, source) ? scriptPunctuationIndex(child) : -1;
    const label = child.children[0];
    if (at < 0 || label?.type !== "text") continue;
    const run = label.value;
    // GFM drops trailing punctuation from a URL except `)`s that open the run and close an earlier
    // `(`, so `a(b_)` ends at `b` as in GFM; remarkKeepAutolinkSuffixes restores `_` and `~`.
    const text = run.slice(0, at);
    let length = text.search(/[!"'),*.:;?_~]*$/);
    const opens = text.split("(").length - 1;
    let closes = text.slice(0, length).split(")").length - 1;
    while (text[length] === ")" && closes < opens) {
      length++;
      closes++;
    }
    const origin = child.position?.start;
    const runEnd = child.position?.end;
    const positionOf = (from: number, to: number) => {
      if (origin?.offset === undefined || !runEnd) return undefined;
      const point = (at: number) =>
        at === run.length
          ? runEnd
          : { line: origin.line, column: origin.column + at, offset: origin.offset! + at };
      return { start: point(from), end: point(to) };
    };
    const pieces: RootContent[] = [];
    let cursor = length;
    const textTo = (to: number) => {
      const position = positionOf(cursor, to);
      if (to > cursor) pieces.push({ type: "text", value: run.slice(cursor, to), position });
    };
    const later = laterUrls(run, at);
    const lengths = linkedLengths(
      processor,
      later.map(({ from, mark }) => run.slice(from, mark < 0 ? undefined : mark)),
    );
    for (const [urlIndex, { from }] of later.entries()) {
      const to = from + lengths[urlIndex]!;
      if (to === from) continue;
      textTo(from);
      const position = positionOf(from, to);
      const value = run.slice(from, to);
      pieces.push({
        type: "link",
        title: null,
        url: value,
        children: [{ type: "text", value, position }],
        position,
      });
      cursor = to;
    }
    textTo(run.length);
    child.url = child.url.slice(0, child.url.length - run.length + length);
    label.value = run.slice(0, length);
    const position = positionOf(0, length);
    if (position) {
      child.position = position;
      label.position = position;
    }
    children.splice(index + 1, 0, ...pieces);
    index += pieces.length;
  }
}

export function remarkEndAutolinksAtScriptPunctuation(this: Processor): Transformer<Root> {
  return (tree, file) => {
    // Positions skip a leading BOM, so the source they index must too.
    const source = String(file).replace(/^\uFEFF/, "");
    if (!SCRIPT_PUNCTUATION.test(source)) return;
    const visit = (node: RootContent) => {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        const offsets = scriptPunctuationOffsets(node, source);
        if (offsets.length > 0) reparseAtScriptPunctuation(this, node, source, offsets);
        splitAtScriptPunctuation(this, node, source);
      } else if ("children" in node) {
        (node.children as RootContent[]).forEach(visit);
      }
    };
    tree.children.forEach(visit);
  };
}

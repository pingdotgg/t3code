import type { Heading, Link, Paragraph, Root, RootContent, TableCell, Text } from "mdast";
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

/** Source offsets of the marks that tokenized bare URLs run past. */
function scriptPunctuationOffsets(node: RootContent, source: string): number[] {
  if (node.type === "link") {
    const label = node.children[0];
    let index = scriptPunctuationIndex(node);
    const start = node.position?.start.offset;
    if (index <= 0 || start === undefined || label?.type !== "text" || !isBareLink(node, source))
      return [];
    const offsets: number[] = [];
    for (let cursor = 0; index > 0;) {
      offsets.push(start + cursor + index);
      const tail = label.value.slice((cursor += index));
      const next = tail.search(/(?:https?:\/\/|www\.)/i);
      if (next < 0) break;
      cursor += next;
      index = scriptPunctuationAfterAscii(tail.slice(next));
      // The mark may sit in code, a tag or a link label, which only the next parse can tell.
      if (/[`<[]|\]\(/.test(tail.slice(0, next + Math.max(index, 0)))) break;
    }
    return offsets;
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
 * text would parse differently on its own, as a list's indented code span does.
 */
function reparseAtScriptPunctuation(
  processor: Processor,
  block: Paragraph | Heading | TableCell,
  source: string,
  offsets: number[],
  quoteDepth: number,
): boolean {
  // A task item's paragraph starts at its checkbox; its first child starts after it.
  const from = block.children[0]?.position?.start;
  const to = block.children.at(-1)?.position?.end;
  if (from?.offset === undefined || to?.offset === undefined || hasReference(block)) return false;
  const base = from.offset;
  const text = source.slice(base, to.offset);
  const hasQuoteLines = /[\r\n][ \t]*>/.test(text);
  // A `>` this far in, as under a list item, would continue the paragraph instead of the quote.
  const deepQuoteLines = hasQuoteLines && /[\r\n](?:[ ]{0,3}>)*(?:[ ]{4}|[ ]*\t)[ \t]*>/.test(text);
  const inQuote = block.type === "paragraph" && quoteDepth > 0 && hasQuoteLines && !deepQuoteLines;
  // Code spans keep the indentation that the block's container would have taken off.
  const indentedCode =
    text.includes("`") && /[\r\n](?:[ \t]|(?:>[ ]?)*>(?:[ ]{2,}|[ ]?\t))/.test(text);
  if ((hasQuoteLines && !inQuote) || indentedCode) return false;
  // Only a table unescapes `\|` in code.
  const inTable = block.type === "tableCell" && text.includes("\\|");
  const hasTab = text.includes("\t");
  const prefix = inTable ? "| " : inQuote ? "> ".repeat(quoteDepth) : "";
  const shift = prefix.length;
  const quoteWrappers = Array.from({ length: quoteDepth }, () => "blockquote");
  const marks = offsets.map((offset) => offset - base);
  // Each pass finds the next URL in a run with no spaces, like `http://a，http://b，http://c`.
  for (let attempt = 0; attempt < 16; attempt++) {
    marks.sort((a, b) => a - b);
    const tabs = marks.map((mark, index) => mark + index);
    const unmarked = (offset: number) => offset - shift - countBelow(tabs, offset - shift);
    const marked = [0, ...marks]
      .map((start, index) => text.slice(start, marks[index] ?? text.length))
      .join("\t");
    const wrapped = inTable ? `${prefix}${marked} |\n| - |` : `${prefix}${marked}`;
    const wrappers = inTable ? ["table", "tableRow"] : prefix ? quoteWrappers : [];
    let parent: Root | RootContent = processor.parse(wrapped) as Root;
    for (const type of [...wrappers, inTable ? "tableCell" : "paragraph"]) {
      const child: RootContent | undefined =
        "children" in parent && parent.children.length === 1 ? parent.children[0] : undefined;
      if (child?.type !== type) return false;
      parent = child;
    }
    const paragraph = parent as Paragraph | TableCell;
    const more = scriptPunctuationOffsets(paragraph, wrapped);
    if (more.length > 0) {
      marks.push(...more.map(unmarked));
      continue;
    }

    let tabCount = 0;
    const moved = new Set<object>();
    const restore = (node: RootContent): boolean => {
      const start = node.position ? node.position.start.offset! - shift : -1;
      const end = node.position ? node.position.end.offset! - shift : -1;
      // Marker tabs inside the node, or -1 for the nodes GFM's text pass leaves without positions.
      const added = node.position ? countBelow(tabs, end) - countBelow(tabs, start) : -1;
      for (const point of node.position ? [node.position.start, node.position.end] : []) {
        const offset = point.offset;
        if (offset === undefined || moved.has(point)) continue;
        moved.add(point);
        const column = point.line === 1 ? point.column - shift : point.column;
        const at = offset - shift;
        const tabsOnLine = countBelow(tabs, at) - countBelow(tabs, at - column + 1);
        point.column = (point.line === 1 ? from.column - 1 : 0) + column - tabsOnLine;
        point.line += from.line - 1;
        point.offset = base + unmarked(offset);
      }
      if (node.type === "text" && added !== 0 && node.value.includes("\t")) {
        const found = node.value.split("\t").length - 1;
        if (found === added || (!hasTab && added < 0)) {
          tabCount += found;
          node.value = node.value.replaceAll("\t", "");
        } else if (added > 0 && marked.slice(start, end) === node.value) {
          // The source has tabs of its own here, so drop only the markers.
          const isMarker = (at: number) => tabs[countBelow(tabs, at)] === at;
          node.value = node.value.replace(/\t/g, (tab, index: number) =>
            isMarker(start + index) ? "" : tab,
          );
          tabCount += added;
        } else return false;
      } else if (node.type !== "text" && added !== 0) {
        const field = "value" in node ? node.value : "url" in node ? node.url : undefined;
        if (field?.includes("\t")) return false;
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
    children.splice(index + 1, 0, tail);
    index++;
  }
}

export function remarkEndAutolinksAtScriptPunctuation(this: Processor): Transformer<Root> {
  return (tree, file) => {
    // Positions skip a leading BOM, so the source they index must too.
    const source = String(file).replace(/^\uFEFF/, "");
    if (!SCRIPT_PUNCTUATION.test(source)) return;
    let quoteDepth = 0;
    const visit = (node: RootContent) => {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        const offsets = scriptPunctuationOffsets(node, source);
        if (offsets.length > 0) reparseAtScriptPunctuation(this, node, source, offsets, quoteDepth);
        splitAtScriptPunctuation(node, source);
      } else if ("children" in node) {
        if (node.type === "blockquote") quoteDepth++;
        (node.children as RootContent[]).forEach(visit);
        if (node.type === "blockquote") quoteDepth--;
      }
    };
    tree.children.forEach(visit);
  };
}

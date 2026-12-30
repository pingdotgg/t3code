import type { RootContent } from "mdast";
import { mayContainMath, parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import {
  hasRightToLeftLetter,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";

interface SourceRange {
  readonly start: number;
  readonly end: number;
}

function maskRanges(text: string, ranges: ReadonlyArray<SourceRange>, character: string): string {
  let offset = 0;
  const parts: string[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const start = Math.max(offset, range.start);
    const end = Math.min(text.length, range.end);
    if (start >= end) continue;
    parts.push(
      text.slice(offset, start),
      text.slice(start, end).replace(/[^\r\n\u2029]/g, character),
    );
    offset = end;
  }
  return parts.join("") + text.slice(offset);
}

// Native editors need the code block boundaries before the first RTL character arrives.
export function needsComposerParagraphDirections(text: string) {
  return hasRightToLeftLetter(text) || /```|~~~|\$\$/.test(text);
}

export function composerParagraphDirections(text: string, chips: ReadonlyArray<SourceRange>) {
  let prose = text;
  const codeBlocks: Array<SourceRange & { open: boolean }> = [];
  if (needsComposerParagraphDirections(text)) {
    const source = maskRanges(text, chips, "\ufffc").replaceAll("\u2029", "\n");
    const bomLength = source.startsWith("\ufeff") ? 1 : 0;
    const masks = Array.from(
      source.matchAll(/<https?:\/\/[^\s<>]+>|https?:\/\/\S+/gi),
      (match) => ({
        start: match.index,
        end: match.index + match[0].length,
      }),
    );
    // Plain prose needs no Markdown tree. Keep deep quotes off the JS call stack.
    let pending: RootContent[] = [];
    if (/`|~~~| {4}|\t/.test(source) || mayContainMath(source)) {
      try {
        pending = parseMarkdownWithMath(source).children.reverse();
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (
        node.type === "code" ||
        node.type === "inlineCode" ||
        node.type === "math" ||
        node.type === "inlineMath"
      ) {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) continue;
        const range = { start: start + bomLength, end: end + bomLength };
        masks.push(range);
        if (node.type === "code" || node.type === "math") {
          // A closing fence occupies a line beyond the opener and the parsed content.
          const fenced = /^(?:`{3}|~{3}|\$\$)/.test(source.slice(range.start, range.start + 3));
          const contentLines = node.value ? node.value.split(/\r\n|\r|\n/).length : 0;
          const open =
            range.end === text.length &&
            fenced &&
            (/[\r\n]$/.test(source) ||
              node.position!.end.line - node.position!.start.line <= contentLines);
          codeBlocks.push({ ...range, open });
        }
      } else if ("children" in node) {
        for (let index = node.children.length - 1; index >= 0; index--) {
          pending.push(node.children[index]!);
        }
      }
    }
    prose = maskRanges(source, masks, " ");
  }

  let blockIndex = 0;
  let previous: TextDirection = "ltr";
  const paragraphs: Array<SourceRange & { direction: TextDirection; block?: "body" | "end" }> = [];
  const hasTrailingBreak = /[\r\n\u2029]$/.test(text);
  for (const line of text.matchAll(/[^\r\n\u2029]*(?:\r\n|[\r\n\u2029]|$)/g)) {
    const start = line.index;
    const end = start + line[0].length;
    if (start === end && start > 0 && !hasTrailingBreak) break;
    while (
      blockIndex < codeBlocks.length &&
      (codeBlocks[blockIndex]!.end < start ||
        (codeBlocks[blockIndex]!.end === start && start !== end))
    ) {
      blockIndex++;
    }
    const block = codeBlocks[blockIndex];
    if (block && (start < block.end || (start === end && end === block.end)) && block.start < end) {
      paragraphs.push({
        start,
        end,
        direction: "ltr",
        block: end >= block.end && !block.open ? "end" : "body",
      });
      continue;
    }
    previous = textDirection(prose.slice(start, end)) ?? previous;
    paragraphs.push({ start, end, direction: previous });
  }
  return paragraphs;
}

import type { Paragraph, PhrasingContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import {
  hasRightToLeftLetter,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";

export interface LineDirectionEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

interface Line {
  prose: string;
  first?: { readonly start: number; readonly end: number; readonly content: string };
}

// The native renderers read the first mark as the line's direction and leave all three out of copied
// text. Nobody types this sequence, so a mark the author wrote stays.
const LINE_MARK = { ltr: "\u200e\u200f\u200e", rtl: "\u200f\u200e\u200f" } as const;
const LINE_ENDING = /\r\n?|\n/;
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

/** Each line's direction, as in the composer: one without letters continues the line above. */
function lineDirections(lines: ReadonlyArray<string>): Array<TextDirection | undefined> {
  let previous: TextDirection | undefined;
  return lines.map((line) => (previous = textDirection(line) ?? previous));
}

const differ = (directions: ReadonlyArray<TextDirection | undefined>) =>
  directions.includes("rtl") && directions.includes("ltr");

function hasMixedLineDirections(text: string): boolean {
  return differ(lineDirections(text.split(LINE_ENDING)));
}

function plainText(node: PhrasingContent): string {
  if (node.type === "text") return node.value;
  return "children" in node ? node.children.map(plainText).join("") : " ";
}

/**
 * Direction marks that give each line of a sent message's paragraph its own direction in the native
 * renderers, which read a mark that opens a line. Null when its lines all read one way.
 */
export function lineDirectionEdits(
  paragraph: Paragraph,
  source: string,
): ReadonlyArray<LineDirectionEdit> | null {
  const lines: Line[] = [{ prose: "" }];
  const visit = (node: PhrasingContent) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "break") {
      lines.push({ prose: "" });
      return;
    }
    if ("children" in node && node.type !== "link" && node.type !== "linkReference") {
      node.children.forEach(visit);
      return;
    }
    if (node.type !== "text") {
      const line = lines.at(-1)!;
      line.prose += plainText(node);
      const written = source.slice(start, end);
      // The renderer links a bare `www.` or mail address only where a space or line start is before it.
      line.first ??=
        node.type === "link" && !/^[[<]/.test(written)
          ? { start, end, content: `[${written.replace(/[\\[\]*_~`]/g, "\\$&")}](<${node.url}>)` }
          : { start, end: start, content: "" };
      return;
    }
    let offset = start;
    // The value has character references decoded; the source has the offsets.
    const values = node.value.split(LINE_ENDING);
    for (const [index, written] of source
      .slice(start, end)
      .split(/(\r\n?|\n)/)
      .entries()) {
      if (index % 2 === 1) lines.push({ prose: "" });
      else {
        const text = written.trimStart();
        const line = lines.at(-1)!;
        line.prose += values[index / 2] ?? written;
        if (text) {
          const at = offset + written.length - text.length;
          line.first ??= { start: at, end: at, content: "" };
        }
      }
      offset += written.length;
    }
  };
  paragraph.children.forEach(visit);
  const directions = lineDirections(lines.map((line) => line.prose));
  if (!differ(directions)) return null;
  return lines.flatMap(({ first }, index) => {
    const direction = directions[index];
    return first && direction ? [{ ...first, content: LINE_MARK[direction] + first.content }] : [];
  });
}

// A message is prepared again each time its row mounts.
const MAX_PREPARED = 64;
const preparedMessages = new Map<string, string>();

/** A sent message's Markdown with `lineDirectionEdits` made in its top-level paragraphs. */
export function markdownWithLineDirections(markdown: string): string {
  if (!markdown.includes("\n") || !hasRightToLeftLetter(markdown)) return markdown;
  let prepared = preparedMessages.get(markdown);
  if (prepared === undefined) {
    // Only a mixed message is worth a parse. Inline code does not count, as in the parse.
    prepared = hasMixedLineDirections(markdown.replace(/`[^`\n]*`/g, " "))
      ? withLineMarks(markdown)
      : markdown;
    if (preparedMessages.size >= MAX_PREPARED) {
      preparedMessages.delete(preparedMessages.keys().next().value!);
    }
    preparedMessages.set(markdown, prepared);
  }
  return prepared;
}

function withLineMarks(markdown: string): string {
  // The parser leaves a leading byte order mark out of its offsets.
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const tree = parser.parse(source);
  let result = bom;
  let offset = 0;
  for (const block of tree.children) {
    if (block.type !== "paragraph") continue;
    for (const edit of lineDirectionEdits(block, source) ?? []) {
      result += source.slice(offset, edit.start) + edit.content;
      offset = edit.end;
    }
  }
  return result + source.slice(offset);
}

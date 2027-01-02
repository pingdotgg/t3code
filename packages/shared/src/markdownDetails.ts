import type { RootContent } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

export type MarkdownDetailsSegment =
  | { readonly kind: "markdown"; readonly markdown: string; readonly sourceOffset: number }
  | {
      readonly kind: "details";
      /** Plain text, empty when the fold names none. */
      readonly summary: string;
      readonly body: string;
      readonly open: boolean;
      readonly sourceOffset: number;
    };

/** remark-parse omits one initial BOM from its source offsets, so they index the text after it. */
export function splitLeadingBom(markdown: string): readonly [bom: string, source: string] {
  return markdown.startsWith("\uFEFF") ? ["\uFEFF", markdown.slice(1)] : ["", markdown];
}

function decodeCodePoint(codePoint: number, entity: string): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return entity;
  }
  return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|amp|apos|gt|lt|nbsp|quot);/gi,
    (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
      if (decimal) {
        return decodeCodePoint(Number.parseInt(decimal, 10), entity);
      }
      if (hexadecimal) {
        return decodeCodePoint(Number.parseInt(hexadecimal, 16), entity);
      }
      switch (entity.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&apos;":
          return "'";
        case "&gt;":
          return ">";
        case "&lt;":
          return "<";
        case "&nbsp;":
          return "\u00a0";
        case "&quot;":
          return '"';
        default:
          return entity;
      }
    },
  );
}

const HTML_TAG = /<!--[\s\S]*?-->|<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

const REST_OF_LINE_BLANK = /[^\S\r\n]*(?:\r|\n|$)/y;
const BACKTICK_FENCE_INFO = /[^`\r\n]*(?:\r|\n|$)/y;

function isLineStart(content: string, index: number): boolean {
  let pos = index;
  while (pos > 0 && content[pos - 1] === " " && index - pos < 3) pos -= 1;
  return pos === 0 || content[pos - 1] === "\n" || content[pos - 1] === "\r";
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0;
  while (content[index - 1 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

function isFenceOpening(content: string, opening: RegExpExecArray): boolean {
  if (opening[0].length < 3 || !isLineStart(content, opening.index)) return false;
  if (opening[0][0] === "~") return true;
  BACKTICK_FENCE_INFO.lastIndex = opening.index + opening[0].length;
  return BACKTICK_FENCE_INFO.test(content);
}

export function markdownHtmlTags(content: string): RegExpExecArray[] {
  // An HTML block such as <details> can also contain Markdown fences and code spans.
  const codeRanges: Array<{ start: number; end: number }> = [];
  const tags = [...content.matchAll(HTML_TAG)];
  const delimiters = [...content.matchAll(/`+|~{3,}/g)];
  let tagIndex = 0;
  let lastCodeEnd = 0;
  for (let index = 0; index < delimiters.length; index += 1) {
    const opening = delimiters[index]!;
    while (
      tags[tagIndex] &&
      (tags[tagIndex]!.index + tags[tagIndex]![0].length <= opening.index ||
        tags[tagIndex]!.index < lastCodeEnd)
    ) {
      tagIndex += 1;
    }
    if (tags[tagIndex] && opening.index >= tags[tagIndex]!.index) continue;
    const fenced = isFenceOpening(content, opening);
    if (opening[0][0] === "~" && !fenced) continue;
    const escaped = !fenced && isEscaped(content, opening.index);
    const opener = escaped ? opening[0].slice(1) : opening[0];
    if (!opener) continue;
    const openerStart = opening.index + (escaped ? 1 : 0);
    let closingIndex = -1;
    for (let candidate = index + 1; candidate < delimiters.length; candidate += 1) {
      const closing = delimiters[candidate]!;
      if (!fenced && isFenceOpening(content, closing)) break;
      if (!fenced && closing[0] === opener) {
        closingIndex = candidate;
        break;
      }
      if (!fenced || closing[0][0] !== opener[0] || closing[0].length < opener.length) continue;
      REST_OF_LINE_BLANK.lastIndex = closing.index + closing[0].length;
      if (isLineStart(content, closing.index) && REST_OF_LINE_BLANK.test(content)) {
        closingIndex = candidate;
        break;
      }
    }
    if (closingIndex === -1) {
      if (!fenced) continue;
      // An unclosed fence runs to the end of the content, so no later opener matters.
      codeRanges.push({ start: opening.index, end: content.length });
      break;
    }
    const closing = delimiters[closingIndex]!;
    lastCodeEnd = closing.index + closing[0].length;
    codeRanges.push({ start: openerStart, end: lastCodeEnd });
    index = closingIndex;
  }
  // Both lists ascend and the ranges are disjoint, so one cursor walks them together.
  let rangeIndex = 0;
  return tags.filter((tag) => {
    while (codeRanges[rangeIndex] && codeRanges[rangeIndex]!.end <= tag.index) rangeIndex += 1;
    return !(codeRanges[rangeIndex] && tag.index >= codeRanges[rangeIndex]!.start);
  });
}

type OpenFold = { start: number; openTagEnd: number; open: boolean };

const parser = unified().use(remarkParse);
const DETAILS_TAG = /^<(\/?)details\b/i;
const ATTRIBUTE =
  /([^\t\n\f\r <>/][^\t\n\f\r <>/=]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r >]+))?/g;
// A quoted attribute value may hold `>`, as in the tags `markdownHtmlTags` finds.
const SUMMARY = /^\s*<summary\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/summary\s*>/i;
const SUMMARY_INNER_TAG = /<(?:[^>"']|"[^"]*"|'[^']*')*>/g;

/**
 * Splits top-level `<details>` blocks out of chat Markdown so they can render as folds.
 * Tags inside code, or a fold opened inline in a paragraph, stay Markdown. A fold whose
 * closing tag has not streamed yet runs to the end. `scriptNumbers` writes a summary's numeric
 * `<sup>` and `<sub>` as Unicode, before its other tags are dropped.
 */
export function splitMarkdownDetails(
  markdown: string,
  scriptNumbers: (html: string) => string,
): ReadonlyArray<MarkdownDetailsSegment> {
  if (!/<details\b/i.test(markdown)) return [{ kind: "markdown", markdown, sourceOffset: 0 }];

  const [bom] = splitLeadingBom(markdown);
  const folds: Array<OpenFold & { end: number; closeTagLength: number }> = [];
  let depth = 0;
  // Asserted so the scan closure's writes are not narrowed away after the loop.
  let current = null as OpenFold | null;
  // A fold opens only at block level; once open, a tag inside a paragraph can close it.
  const scan = (node: RootContent, inline: boolean) => {
    if (node.type !== "html") {
      if (depth > 0 && "children" in node) {
        for (const child of node.children) scan(child, true);
      }
      return;
    }
    if (node.position?.start.offset === undefined) return;
    const nodeStart = bom.length + node.position.start.offset;
    for (const tag of markdownHtmlTags(node.value)) {
      const details = DETAILS_TAG.exec(tag[0]);
      if (!details || (inline && depth === 0)) continue;
      const start = nodeStart + tag.index;
      if (details[1] !== "/") {
        if (depth === 0) {
          const attributes = tag[0].slice(details[0].length).matchAll(ATTRIBUTE);
          current = {
            start,
            openTagEnd: start + tag[0].length,
            open: Array.from(attributes).some(
              (attribute) => attribute[1]!.toLowerCase() === "open",
            ),
          };
        }
        depth += 1;
      } else if (depth > 0) {
        depth -= 1;
        if (depth === 0 && current) {
          folds.push({ ...current, end: start + tag[0].length, closeTagLength: tag[0].length });
          current = null;
        }
      }
    }
  };
  for (const node of parser.parse(markdown).children) scan(node, false);
  if (current) folds.push({ ...current, end: markdown.length, closeTagLength: 0 });
  if (folds.length === 0) return [{ kind: "markdown", markdown, sourceOffset: 0 }];

  const segments: MarkdownDetailsSegment[] = [];
  let cursor = 0;
  for (const fold of folds) {
    if (fold.start > cursor) {
      segments.push({
        kind: "markdown",
        markdown: markdown.slice(cursor, fold.start),
        sourceOffset: cursor,
      });
    }
    let body = markdown.slice(fold.openTagEnd, fold.end - fold.closeTagLength);
    const summaryTag = SUMMARY.exec(body);
    if (summaryTag) body = body.slice(summaryTag[0].length);
    const summary = summaryTag
      ? decodeHtmlEntities(scriptNumbers(summaryTag[1]!).replace(SUMMARY_INNER_TAG, "")).trim()
      : "";
    segments.push({
      kind: "details",
      summary,
      body,
      open: fold.open,
      sourceOffset: fold.start,
    });
    cursor = fold.end;
  }
  if (cursor < markdown.length) {
    segments.push({ kind: "markdown", markdown: markdown.slice(cursor), sourceOffset: cursor });
  }
  return segments;
}

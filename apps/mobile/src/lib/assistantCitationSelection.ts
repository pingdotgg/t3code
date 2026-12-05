import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { createAssistantTextSelector } from "@t3tools/shared/assistantCitations";
import {
  splitCodexArtifactTemplateMarkdown,
  renderCodexInlineDirectivesAsMarkdown,
} from "@t3tools/shared/codexMarkdownDirectives";
import { splitMarkdownDetails } from "./markdownDetails";
import {
  markdownReferenceDefinitions,
  parseMarkdownDocument,
  withReferenceDefinitions,
  type MarkdownNode,
} from "./markdownDocument";

function renderedText(node: MarkdownNode, restoreMath: (value: string) => string): string {
  if (
    node.type === "definition" ||
    node.type === "image" ||
    node.type === "imageReference" ||
    node.type === "html" ||
    (node.type === "code" && node.lang === "mermaid")
  )
    return "";
  if ("value" in node) return restoreMath(node.value);
  if ("children" in node) {
    const inline =
      node.type === "paragraph" ||
      node.type === "heading" ||
      node.type === "link" ||
      node.type === "linkReference" ||
      node.type === "emphasis" ||
      node.type === "strong" ||
      node.type === "delete" ||
      node.type === "tableCell";
    return node.children
      .map((child) => renderedText(child, restoreMath))
      .filter((text) => text.length > 0)
      .join(inline ? "" : "\n");
  }
  return node.type === "break" ? "\n" : "";
}

// Native markdown restarts selection offsets at each block it renders as its own view.
const OWN_VIEW_BLOCKS = new Set(["code", "table", "blockquote"]);

/**
 * Offsets into `text`: where each block and each native view begins, and the formulas native draws
 * as one character.
 */
interface CitationText {
  readonly text: string;
  readonly blockStarts: ReadonlyArray<number>;
  readonly viewStarts: ReadonlyArray<number>;
  readonly attachments: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

function citationText(markdown: string): CitationText {
  const formulas = markdownMathRanges(markdown);
  let marker = "\ue000t3math";
  while (markdown.includes(marker)) marker += "_";
  const tokens = formulas.map((_, index) => `${marker}${index}\ue001`);
  let cursor = 0;
  let prose = "";
  for (const [index, formula] of formulas.entries()) {
    prose += markdown.slice(cursor, formula.start) + tokens[index];
    cursor = formula.end;
  }
  prose += markdown.slice(cursor);
  const token = new RegExp(`${marker}(\\d+)\ue001`, "g");
  let text = "";
  const blockStarts: number[] = [];
  const viewStarts = [0];
  const attachments: Array<{ start: number; end: number }> = [];
  let ownView = false;
  for (const child of parseMarkdownDocument(prose).children) {
    const tokenized = renderedText(child, (value) => value);
    if (!tokenized) continue;
    if (text) text += "\n";
    const start = text.length;
    blockStarts.push(start);
    let last = 0;
    for (const match of tokenized.matchAll(token)) {
      const formula = formulas[Number(match[1])]!;
      const tex = formula.tex.trim();
      text += tokenized.slice(last, match.index);
      const formulaStart = text.length;
      text += formula.display ? `\\[\n${tex}\n\\]` : `\\(${tex}\\)`;
      attachments.push({ start: formulaStart, end: text.length });
      last = match.index + match[0].length;
    }
    text += tokenized.slice(last);
    const block = text.slice(start);
    const isOwnView =
      OWN_VIEW_BLOCKS.has(child.type) ||
      (child.type === "paragraph" && block.startsWith("\\[\n") && block.endsWith("\n\\]"));
    if (start > 0 && (isOwnView || ownView)) viewStarts.push(start);
    ownView = isOwnView;
  }
  return { text, blockStarts, viewStarts, attachments };
}

/**
 * Whether native's selection start can be `position` in `text`. Formulas map exactly; native text
 * may also hold one extra character per block (Android's starts with one), never fewer.
 */
function isNativeSelectionStart(segment: CitationText, position: number, nativeStart: number) {
  if (segment.attachments.some(({ start, end }) => start < position && position < end))
    return false;
  const native = (offset: number) =>
    segment.attachments.reduce(
      (result, { start, end }) => (end <= offset ? result - (end - start - 1) : result),
      offset,
    );
  const viewStart = segment.viewStarts.findLast((start) => start <= position) ?? 0;
  const expected = native(position) - native(viewStart);
  const boundaries = segment.blockStarts.filter(
    (start) => start > viewStart && start <= position,
  ).length;
  return nativeStart >= expected && nativeStart <= expected + boundaries + 1;
}

/** Maps an offset in the whitespace-collapsed text back to `text`. */
function rawOffset(text: string, collapsed: number): number {
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    if (index > 0 && /\s/.test(text[index]!) && /\s/.test(text[index - 1]!)) continue;
    if (count === collapsed) return index;
    count++;
  }
  return text.length;
}

function citationSegments(
  markdown: string,
  path = "",
  definitions = markdownReferenceDefinitions(markdown),
): Array<CitationText & { path: string }> {
  return splitMarkdownDetails(markdown).flatMap((block, index) => {
    if (block.kind === "details")
      return citationSegments(block.body, `${path}${index}/`, definitions);
    return splitCodexArtifactTemplateMarkdown(block.markdown).flatMap((segment, segmentIndex) =>
      segment.kind === "markdown"
        ? [
            {
              path: `${path}${index}:${segmentIndex}`,
              ...citationText(
                renderCodexInlineDirectivesAsMarkdown(
                  withReferenceDefinitions(segment.markdown, definitions),
                ),
              ),
            },
          ]
        : [],
    );
  });
}

function occurrences(text: string, quote: string): number[] {
  const result: number[] = [];
  for (let index = text.indexOf(quote); index !== -1; index = text.indexOf(quote, index + 1))
    result.push(index);
  return result;
}

/**
 * `selection` is the native selection range. When the quote occurs more than once and exactly one
 * occurrence can start there, it is chosen; otherwise every occurrence is offered.
 */
export function collectMobileAssistantTextSelectors(
  markdown: string,
  path: string,
  text: string,
  selection?: { readonly start: number },
) {
  if (!text.trim()) return [];
  const normalize = (value: string) => value.replace(/\s+/g, " ");
  const quote = normalize(text);
  const segments = citationSegments(markdown).filter((segment) => segment.text.trim().length > 0);
  const segmentIndex = segments.findIndex((segment) => segment.path === path);
  const segment = segments[segmentIndex];
  if (!segment) return [];
  const fullText = normalize(segments.map((entry) => entry.text).join("\n"));
  const throughSegment = segments
    .slice(0, segmentIndex + 1)
    .map((entry) => entry.text)
    .join("\n");
  const offset = normalize(throughSegment).length - normalize(segment.text).length;
  const matches = occurrences(fullText, quote);
  const localMatches = occurrences(normalize(segment.text), quote);
  if (localMatches.length > 20) return [];
  const choices = localMatches.flatMap((localStart) => {
    const start = offset + localStart;
    const index = matches.indexOf(start);
    if (index === -1) return [];
    const selector = createAssistantTextSelector(fullText, start, start + quote.length);
    return selector
      ? [{ localStart, choice: { selector: { ...selector, text }, index, count: matches.length } }]
      : [];
  });
  if (!selection || choices.length < 2) return choices.map(({ choice }) => choice);
  const selected = choices.filter(({ localStart }) =>
    isNativeSelectionStart(segment, rawOffset(segment.text, localStart), selection.start),
  );
  return (selected.length === 1 ? selected : choices).map(({ choice }) => choice);
}

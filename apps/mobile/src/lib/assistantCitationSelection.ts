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

function citationText(markdown: string): { text: string; viewStarts: number[] } {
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
  const restoreMath = (value: string) =>
    value.replace(new RegExp(`${marker}(\\d+)\ue001`, "g"), (_, index: string) => {
      const formula = formulas[Number(index)]!;
      const tex = formula.tex.trim();
      return formula.display ? `\\[\n${tex}\n\\]` : `\\(${tex}\\)`;
    });
  let text = "";
  const viewStarts = [0];
  let ownView = false;
  for (const child of parseMarkdownDocument(prose).children) {
    const block = renderedText(child, restoreMath);
    if (!block) continue;
    const start = text ? text.length + 1 : 0;
    const isOwnView =
      OWN_VIEW_BLOCKS.has(child.type) ||
      (child.type === "paragraph" && block.startsWith("\\[\n") && block.endsWith("\n\\]"));
    if (start > 0 && (isOwnView || ownView)) viewStarts.push(start);
    ownView = isOwnView;
    text = text ? `${text}\n${block}` : block;
  }
  return { text, viewStarts };
}

function citationSegments(
  markdown: string,
  path = "",
  definitions = markdownReferenceDefinitions(markdown),
): Array<{ path: string; text: string; viewStarts: number[] }> {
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
 * `selection` is the native selection range. When the quote occurs more than once, it picks the
 * occurrence nearest to where the user selected; only an exact tie leaves the choice to the user.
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
  const viewStarts = segment.viewStarts.map(
    (start) => normalize(segment.text.slice(0, start)).length,
  );
  const distances = choices.map(({ localStart }) => {
    const viewStart = viewStarts.findLast((start) => start <= localStart) ?? 0;
    return Math.abs(localStart - viewStart - selection.start);
  });
  const nearest = distances.indexOf(Math.min(...distances));
  return distances.lastIndexOf(distances[nearest]!) === nearest
    ? [choices[nearest]!.choice]
    : choices.map(({ choice }) => choice);
}

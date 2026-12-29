import type { Nodes, PhrasingContent } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { foldLatinLowercase } from "./path.ts";

const planParser = unified().use(remarkParse).freeze();

function headingText(line: string): string | null {
  const heading = line.match(/^ {0,3}#{1,6}([ \t].*)?$/s);
  if (!heading) return null;
  const text = heading[1] ?? "";
  return text.replace(/[ \t]#+[ \t]*$/, "").trim();
}

function decodedHeading(node: PhrasingContent, source: string): string {
  if (node.type === "text") return node.value;
  const start = node.position?.start.offset ?? 0;
  const end = node.position?.end.offset ?? start;
  const original = source.slice(start, end);
  return "children" in node
    ? node.children.reduceRight((text, child) => {
        const childStart = (child.position?.start.offset ?? start) - start;
        const childEnd = (child.position?.end.offset ?? start) - start;
        return text.slice(0, childStart) + decodedHeading(child, source) + text.slice(childEnd);
      }, original)
    : original;
}

function isSelfContainedTitle(line: string): boolean {
  return !line.includes("[") && Boolean(headingText(line));
}

function* planHeadings(lines: readonly string[]) {
  const titleLine = lines.findIndex((line) => !/^[ \t]*$/.test(line));
  const first = titleLine >= 0 ? (lines[titleLine] ?? "") : "";
  // Only link references can need later definitions in an ATX title. The body
  // handles ATX summaries itself, but an underlined Summary needs the parser.
  const titleOnly =
    titleLine >= 0 &&
    Boolean(headingText(first)) &&
    (!first.includes("[") || !lines.some((line) => line.includes("]:"))) &&
    lines
      .find((line, index) => index > titleLine && line.trim())
      ?.trim()
      .toLowerCase() !== "summary";
  const source = titleOnly ? lines.slice(0, titleLine + 1) : lines;
  for (const node of planParser.parse(source.join("\n")).children) {
    if (node.type !== "heading" || !node.position) continue;
    const index = node.position.start.line - 1;
    const end = node.position.end.line - 1;
    const heading =
      end > index
        ? lines
            .slice(index, end)
            .map((line) => line.trim())
            .filter(Boolean)
            .join(" ")
        : headingText(lines[index] ?? "");
    if (heading) yield { index, end, text: heading, node };
  }
}

function firstPlanHeading(planMarkdown: string) {
  const markdown = planMarkdown.replace(/^\uFEFF/, "");
  const end = markdown.search(/[\r\n]/);
  const first = end < 0 ? markdown : markdown.slice(0, end);
  const source = isSelfContainedTitle(first) ? first : markdown.replace(/\r\n?/g, "\n");
  const [title] = planHeadings(source.split("\n"));
  return title && { ...title, source };
}

/** Plain-text title with Markdown escapes and character references decoded. */
export function proposedPlanTitle(planMarkdown: string): string | null {
  const title = firstPlanHeading(planMarkdown);
  return (
    title?.node.children
      .map((node) => decodedHeading(node, title.source))
      .join("")
      .replace(/\s*\n\s*/g, " ")
      .trim() || null
  );
}

// Leaves room for ".md" and a browser's " (1)" within a 255-byte file name limit.
const MAX_PLAN_FILE_SEGMENT_BYTES = 240;

function truncateUtf8(input: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of input) {
    const codePoint = char.codePointAt(0) ?? 0;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return input.slice(0, end);
}

/** The file name a plan downloads or saves as: its title, readable in its own script. */
export function proposedPlanFileName(planMarkdown: string): string {
  const slug = foldLatinLowercase(proposedPlanTitle(planMarkdown) ?? "plan")
    .replace(/[`'‘’".,!?()[\]{}\p{Cf}\p{Me}\p{Variation_Selector}]+/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+/, "");
  const sanitized = truncateUtf8(slug, MAX_PLAN_FILE_SEGMENT_BYTES).replace(/-+$/, "");
  // Windows reserves device names even when followed by .md.
  if (/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/.test(sanitized)) return `${sanitized}-plan.md`;
  return `${sanitized || "plan"}.md`;
}

/** The title as authored, for rendering as Markdown. */
export function proposedPlanTitleMarkdown(planMarkdown: string): string | null {
  return firstPlanHeading(planMarkdown)?.text ?? null;
}

/** The separator line is a zero-based index into the returned Markdown. */
export function displayedPlanMarkdown(planMarkdown: string): {
  markdown: string;
  separatorLine?: number;
} {
  const source = planMarkdown.replace(/^\uFEFF/, "");
  const trimmed = source.trimEnd();
  const lines = trimmed.split(/\r\n?|\n/);
  const [title, nextHeading] = planHeadings(trimmed === source ? lines : source.split(/\r\n?|\n/));
  let start = 0;
  let commentStart = -1;
  const preambleBlocks: Array<{ start: number; end: number }> = [];
  for (const line of lines) {
    if (commentStart < 0 && /^ {0,3}<!--/.test(line)) commentStart = start;
    if (commentStart < 0 && line.trim().length > 0 && headingText(line) !== "") break;
    let cursor = 0;
    while (commentStart >= 0) {
      const end = line.indexOf("-->", cursor);
      if (end < 0) break;
      const rest = line.slice(end + 3).trimStart();
      if (rest.startsWith("<!--") && rest.includes("-->", 4)) {
        cursor = line.length - rest.length;
        continue;
      }
      if (preambleBlocks.length > 0 || rest) {
        preambleBlocks.push({ start: commentStart, end: start + 1 });
      }
      commentStart = -1;
    }
    start += 1;
  }
  const firstPreambleBlock = preambleBlocks[0];
  if (!title && firstPreambleBlock) {
    return { markdown: lines.slice(firstPreambleBlock.start).join("\n") };
  }
  const contentStart = start;
  if (title) start = title.end + 1;
  while (lines[start]?.trim().length === 0) {
    start += 1;
  }
  if (headingText(lines[start] ?? "")?.toLowerCase() === "summary") {
    start += 1;
  } else if (nextHeading?.index === start && nextHeading.text.toLowerCase() === "summary") {
    start = nextHeading.end + 1;
  }
  while (lines[start]?.trim().length === 0) {
    start += 1;
  }
  const body = lines.slice(start).join("\n");
  if (title && title.index > contentStart) {
    const beforeLines = lines.slice(firstPreambleBlock?.start ?? contentStart, title.index);
    while (beforeLines.at(-1)?.trim() === "") beforeLines.pop();
    const before = beforeLines.join("\n");
    if (!body) return { markdown: before };
    // A link definition keeps adjacent lists separate even when mobile strips HTML comments.
    // Use a label absent from the plan so the definition cannot resolve an authored reference.
    const usedLabels = new Set(`${before}\n${body}`.match(/\d+/g));
    let label = 0;
    while (usedLabels.has(String(label))) label += 1;
    return {
      markdown: `${before}\n\n[${label}]: <>\n\n${body}`,
      separatorLine: before.split("\n").length + 1,
    };
  }
  if (!firstPreambleBlock) return { markdown: body };
  const preamble = preambleBlocks
    .map(({ start, end }) => lines.slice(start, end).join("\n"))
    .join("\n");
  return { markdown: body ? `${preamble}\n\n${body}` : preamble };
}

export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
  return displayedPlanMarkdown(planMarkdown).markdown;
}

/**
 * The fence that closes the code block still open after `line` (a zero-based index into
 * `markdown`, which uses "\n" line endings), or null when a cut there is outside fenced code.
 */
export function planCodeFenceOpenAfterLine(markdown: string, line: number): string | null {
  const lines = markdown.split("\n");
  const find = (node: Nodes): string | null => {
    const start = node.position?.start;
    const end = node.position?.end;
    if (!start || !end || start.line - 1 > line || end.line - 1 <= line) return null;
    if (node.type === "code") {
      // Container markers before the opener become the indent that keeps the closer inside them.
      const opener = lines[start.line - 1] ?? "";
      const marker = /^(?:`{3,}|~{3,})/.exec(opener.slice(start.column - 1))?.[0];
      return marker ? opener.slice(0, start.column - 1).replace(/[^\s>]/g, " ") + marker : null;
    }
    if (!("children" in node)) return null;
    for (const child of node.children) {
      const fence = find(child);
      if (fence !== null) return fence;
    }
    return null;
  };
  // Block structure through `line` is settled by the next line, so later lines cannot change it.
  return find(planParser.parse(lines.slice(0, line + 2).join("\n")));
}

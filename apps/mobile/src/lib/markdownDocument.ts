import type { Root } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import {
  applyMarkdownEdits,
  decodeHtmlEntities,
  hasParsedMarkdownSource,
  type MarkdownEdit,
  type MarkdownNode,
  markdownParser as parser,
  markdownWithHtml,
  parseMarkdownSource as parse,
  splitLeadingBom,
} from "@t3tools/client-runtime/markdown-html";
import {
  absoluteFilePathMatches,
  inlineCodeFileLinkRegexFor,
  isInlineCodeFileLink,
  mayHaveProseFilePath,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import {
  markdownWithNativeAutolinks,
  mayHoldNativeMath,
  nativeAutolinkEdit,
  needsOwnAutolinkParse,
} from "@t3tools/shared/markdownNativeAutolinks";
import { isWindowsAbsolutePath, isWindowsDrivePath } from "@t3tools/shared/path";
import { mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { mathKind, parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { taskListMarkerOffset } from "@t3tools/shared/markdownTaskEdits";
import { DIRECTION_MARK, hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";

/** Number of native-toggleable GFM task items in `markdown`, matching `markdownTaskMarkerOffset`. */
export function markdownTaskItemCount(markdown: string): number {
  if (!/\[[ xX]\]/.test(markdown)) return 0;
  const [, source] = splitLeadingBom(markdown);
  let count = 0;
  const visit = (node: MarkdownNode) => {
    if (node.type === "listItem") {
      const first = node.children[0];
      const emptyTask =
        first?.type === "paragraph" &&
        /^\[[ xX]\][ \t]*$/.test(
          source.slice(first.position?.start.offset, first.position?.end.offset),
        );
      const start = node.position?.start.offset;
      const offset = start === undefined ? null : taskListMarkerOffset(source, start);
      if (
        (typeof node.checked === "boolean" || emptyTask) &&
        start !== undefined &&
        offset !== null &&
        !/[\r\n]/.test(source.slice(start, offset))
      ) {
        count += 1;
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parse(markdown));
  return count;
}

/** Reference definitions as authored, one line each, so a Windows destination keeps its backslashes. */
export function markdownReferenceDefinitions(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  // Flattened as the renderer does it: a raw HTML block hides the definitions inside it.
  const flattened = markdownWithHtml(markdown);
  const [, source] = splitLeadingBom(flattened);
  const definitions: string[] = [];
  const visit = (node: MarkdownNode, quotes: number) => {
    if (node.type === "definition") {
      // A wrapped definition drops its indent and the enclosing quotes' markers, not a literal ">".
      const wrap = new RegExp(`(?:\\r\\n|\\r|\\n)(?:[ \\t]*>){0,${quotes}}[ \\t]*`, "g");
      definitions.push(
        source.slice(node.position?.start.offset, node.position?.end.offset).replace(wrap, " "),
      );
    }
    if (!("children" in node)) return;
    for (const child of node.children) visit(child, quotes + (node.type === "blockquote" ? 1 : 0));
  };
  visit(parse(flattened), 0);
  return definitions;
}

/**
 * A reply split into folds and cards renders each fragment as its own document, so each one
 * carries the reply's definitions. The first definition of a label wins, so the fragment's own
 * lead: the renderer then prefers them by its own label matching, with none reimplemented here.
 */
export function withReferenceDefinitions(
  fragment: string,
  replyDefinitions: ReadonlyArray<string>,
): string {
  if (replyDefinitions.length === 0 || !fragment.includes("[")) return fragment;
  const definitions = new Set([...markdownReferenceDefinitions(fragment), ...replyDefinitions]);
  return `${[...definitions].join("\n")}\n\n${fragment}`;
}

// Start only at the beginning of a backtick run to avoid retrying every suffix.
const INLINE_CODE_SPAN = /(?<!`)`+([^`]+)(?=`)/g;
const INLINE_CODE_LINE_ENDING = /\r\n|[\r\n]/g;
const INLINE_CODE_SOURCE_CONTINUATION = /(?:\r\n|[\r\n])(?:[ \t]*>[ \t]?)*/g;

/**
 * Whether inline code and prose may hold file paths to link. Each is one check of the whole text
 * that decides for all of it, so text prepared in pieces passes every piece the document's.
 */
export interface FileLinkChecks {
  readonly inlineCode: boolean;
  readonly prose: boolean;
}

/** `markdown` is as `markdownForNativeParsing` returns it. */
export function fileLinkChecks(markdown: string, fileLink: RegExp): FileLinkChecks {
  let inlineCode = false;
  for (const [, code] of markdown.matchAll(INLINE_CODE_SPAN)) {
    if (
      isInlineCodeFileLink(code!.replace(INLINE_CODE_SOURCE_CONTINUATION, " ").trim(), fileLink)
    ) {
      inlineCode = true;
      break;
    }
  }
  // The host's drive path capability is in which inline code pattern the caller chose.
  const drivePaths = fileLink !== inlineCodeFileLinkRegexFor(false);
  return { inlineCode, prose: mayHaveProseFilePath(markdown, drivePaths) };
}

/** Links file paths, and writes bare URLs as `<url>` for md4c (see markdownNativeAutolinks). */
export function markdownWithInlineFileLinks(
  markdown: string,
  fileLink: RegExp,
  documentChecks?: FileLinkChecks,
): string {
  return transformNativeMarkdown(markdown, fileLink, false, true, documentChecks);
}

function transformNativeMarkdown(
  input: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
  autolinks: boolean,
  documentChecks?: FileLinkChecks,
): string {
  // Wrapping URLs in the tree the other edits use saves a parse; only CJK text needs its own.
  const ownAutolinkParse = autolinks && needsOwnAutolinkParse(input);
  const markdown = ownAutolinkParse ? markdownWithNativeAutolinks(input) : input;
  const linkUrls = autolinks && !ownAutolinkParse && /https?:\/\//i.test(markdown);
  const breakTables = tableBreaks && mayHaveTableUnderText(markdown);
  const checks = fileLink ? fileLinkChecks(markdown, fileLink) : undefined;
  const linkFiles =
    checks !== undefined && (checks.inlineCode || documentChecks?.inlineCode === true);
  const linkProseFiles = checks !== undefined && (checks.prose || documentChecks?.prose === true);
  const drivePaths = fileLink !== inlineCodeFileLinkRegexFor(false);
  // The document's checks also reach blocks without the backtick inline code needs, or the
  // separator `absoluteFilePathMatches` needs.
  const mayLinkFiles =
    (linkFiles && markdown.includes("`")) || (linkProseFiles && /[\\/]/.test(markdown));
  if (!mayLinkFiles && !breakTables && !linkUrls) return markdown;
  // Without a tree an earlier pass already parsed, URL-only edits go through the shared rewriter,
  // which reparses only what a streaming reply added.
  if (!linkFiles && !linkProseFiles && !breakTables && !hasParsedMarkdownSource(markdown))
    return markdownWithNativeAutolinks(markdown);
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  const fileEdits: MarkdownEdit[] = [];
  let rewritesPipe = false;
  const visit = (node: MarkdownNode, math = false) => {
    if (linkFiles && node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const code = node.value.replace(INLINE_CODE_LINE_ENDING, " ");
      const escaped = code.replace(/[\\[\]&|]/g, "\\$&");
      if (
        start !== undefined &&
        end !== undefined &&
        fileLink !== undefined &&
        isInlineCodeFileLink(code, fileLink) &&
        parseMarkdownFileLink(code) !== null &&
        !/[<>]/.test(code)
      ) {
        const edit = {
          start,
          end,
          content: `[${escaped}](<${escaped}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
        if (code.includes("|")) rewritesPipe = true;
      }
    } else if (
      linkProseFiles &&
      node.type === "text" &&
      node.position?.start.offset !== undefined
    ) {
      const start = node.position.start.offset;
      const raw = source.slice(start, node.position.end.offset);
      for (const { index, path, href } of absoluteFilePathMatches(raw, drivePaths)) {
        // Source offsets stay valid for paths whose own text needs no Markdown decoding. A drive
        // path's `\` is a separator, never an escape.
        if (raw !== node.value && (isWindowsDrivePath(path) ? /&/ : /[\\&]/).test(path)) continue;
        const escape = (text: string) => text.replace(/[\\[\]&]/g, "\\$&");
        const edit = {
          start: start + index,
          end: start + index + path.length,
          content: `[${escape(path)}](<${escape(href)}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
      }
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node) {
      const inMath = math || (linkUrls && mayHoldNativeMath(node, source));
      node.children.forEach((child, index) => {
        const previous = node.children[index - 1];
        const start = child.position?.start;
        if (
          breakTables &&
          child.type === "table" &&
          previous?.type === "paragraph" &&
          start?.offset !== undefined &&
          previous.position?.end.line === start.line - 1
        ) {
          let lineStart = start.offset;
          while (lineStart > 0 && !/[\r\n]/.test(source[lineStart - 1]!)) lineStart -= 1;
          // Replace only the container prefix, leaving cell edits disjoint from the table break.
          const [, header = "", , ending = "\n", markers = ""] =
            /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(source.slice(lineStart)) ?? [];
          edits.push({
            start: lineStart,
            end: lineStart + header.length,
            content: `${markers.trimEnd()}${ending}${markers}`,
          });
        }
        const urlEdit =
          linkUrls && !inMath && child.type === "link"
            ? nativeAutolinkEdit(child, node.children[index + 1], source)
            : null;
        if (urlEdit) {
          edits.push(urlEdit);
          fileEdits.push(urlEdit);
        }
        visit(child, inMath);
      });
    }
  };
  visit(parse(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  if (breakTables && rewritesPipe)
    return markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits));
  return applyMarkdownEdits(markdown, edits);
}

// A delimiter row such as `|---|:--:|`, possibly inside a blockquote or list item.
function isTableDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const row = line.replace(/^[ \t>]+/, "").trim();
  return row
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function mayHaveTableUnderText(markdown: string): boolean {
  if (!markdown.includes("|")) return false;
  const lines = markdown.split(/\r\n|\r|\n/);
  for (let index = 2; index < lines.length; index += 1) {
    if (isTableDelimiterRow(lines[index]!) && /[^\s>]/.test(lines[index - 2]!)) return true;
  }
  return false;
}

/** md4c starts tables only at paragraph starts; insert breaks to match GFM. */
export function markdownWithTableBreaks(markdown: string): string {
  return transformNativeMarkdown(markdown, undefined, true, false);
}

// `>` covers a destination continued on a blockquote line.
const WINDOWS_DESTINATION = /\](?:\(|:)[\s>]*<?(?:[A-Za-z]:[\\/]|\\\\)/;

interface DestinationToken {
  readonly start: { readonly offset: number };
  readonly end: { readonly offset: number };
}

/**
 * Markdown reads `C:\work\.t3` as `C:\work.t3`. Web keeps authored Windows destinations
 * literally (see `remarkKeepWindowsPaths` in shared), so escape their backslashes to give
 * both parsers here the same path.
 * Expects authored Markdown: already escaped output would be escaped twice.
 */
function markdownWithWindowsPathDestinations(markdown: string): string {
  // Skips the extra parse for the common message that has no Windows destination.
  if (!WINDOWS_DESTINATION.test(markdown)) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits: MarkdownEdit[] = [];
  function record(
    this: { resume(): string; sliceSerialize(token: DestinationToken): string },
    token: DestinationToken,
  ) {
    this.resume();
    const authored = this.sliceSerialize(token);
    if (!isWindowsAbsolutePath(authored) || !authored.includes("\\") || /[<>]/.test(authored))
      return;
    const start = token.start.offset;
    const end = token.end.offset;
    const escaped = authored.replaceAll("\\", "\\\\");
    // A bare destination ends at an unescaped `)`, so wrap it to keep `\)` inside.
    const angled = source[start - 1] === "<";
    edits.push({ start, end, content: angled ? escaped : `<${escaped}>` });
  }
  unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(function (this: Processor) {
      (this.data().fromMarkdownExtensions ??= []).push({
        exit: { resourceDestinationString: record, definitionDestinationString: record },
      });
    })
    .parse(markdown);
  return applyMarkdownEdits(markdown, edits);
}

// Only a bare image paragraph gets a native image slot; a linked one would draw full width.
const isImage = (node: MarkdownNode) => node.type === "image" || node.type === "imageReference";
const isSpace = (node: MarkdownNode) =>
  node.type === "break" || (node.type === "text" && node.value.trim() === "");

/**
 * Native Markdown sizes an image as a block only when it starts its paragraph. These are the
 * images web puts on their own line: one alone on its source line, and the images that end a
 * paragraph after its text, like a screenshot after its caption. A row of those can't sit side
 * by side natively, so each gets its own paragraph.
 */
function markdownWithImageParagraphs(markdown: string): string {
  if (!markdown.includes("![")) return markdown;
  const [, source] = splitLeadingBom(markdown);
  const edits = new Map<number, MarkdownEdit>();
  const split = (start: number, gap: string) => {
    const ending = /\r\n?|\n/.exec(gap)?.[0] ?? "\n";
    edits.set(start, { start, end: start + gap.length, content: ending.repeat(2) });
  };
  for (const block of parse(markdown).children) {
    const blockStart = block.position?.start.offset;
    const blockEnd = block.position?.end.offset;
    if (block.type !== "paragraph" || blockStart === undefined || blockEnd === undefined) continue;
    let trailingStart: number | undefined;
    for (let index = block.children.length - 1; index >= 0; index--) {
      const child = block.children[index]!;
      if (isImage(child)) trailingStart = index;
      else if (!isSpace(child)) break;
    }
    block.children.forEach((child, index) => {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      if (!isImage(child) || start === undefined || end === undefined) return;
      const before = source.slice(blockStart, start);
      const after = source.slice(end, blockEnd);
      const ownsLine = /(?:^|\r|\n)[ \t]*$/.test(before) && /^[ \t]*\\?(?:\r\n?|\n|$)/.test(after);
      if (before.trim() && (ownsLine || (trailingStart !== undefined && index >= trailingStart))) {
        const gap = /[ \t]*(?:\\?(?:\r\n?|\n)[ \t]*)?$/.exec(before)![0];
        split(start - gap.length, gap);
      }
      if (ownsLine && after.trim()) split(end, /^[ \t]*\\?(?:\r\n?|\n)[ \t]*/.exec(after)![0]);
    });
  }
  return applyMarkdownEdits(
    markdown,
    [...edits.values()].sort((a, b) => a.start - b.start),
  );
}

// HTML wrappers can expose Markdown that wasn't in the first AST, so normalize them first.
function normalizedMarkdown(markdown: string): string {
  return markdownWithWindowsPathDestinations(markdownWithHtml(markdown));
}

export function markdownForNativeParsing(markdown: string): string {
  return markdownWithImageParagraphs(normalizedMarkdown(markdown));
}

export function parseMarkdownDocument(markdown: string): Root {
  return parser.parse(normalizedMarkdown(markdown));
}

export function markdownForNativeRendering(
  markdown: string,
  fileLink: RegExp | undefined,
  documentChecks?: FileLinkChecks,
): string {
  return transformNativeMarkdown(
    markdownForNativeParsing(markdown),
    fileLink,
    true,
    true,
    documentChecks,
  );
}

/** Native media slots only cover standalone images; nested file embeds must become links. */
export function markdownWithFileEmbeds(
  markdown: string,
  label: (href: string, standalone: boolean) => string | null,
): { markdown: string; fileHrefs: ReadonlySet<string> } {
  const fileHrefs = new Set<string>();
  if (!markdown.includes("![")) return { markdown, fileHrefs };
  const root = parse(markdown);
  const topLevelBlocks = new Set<MarkdownNode>(root.children);
  const definitions = new Map<string, string>();
  const collect = (node: MarkdownNode) => {
    if (node.type === "definition") {
      const identifier = node.identifier.toUpperCase();
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
    }
    if ("children" in node) node.children.forEach(collect);
  };
  collect(root);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, standalone = false, insideLink = false) => {
    if (node.type === "image" || node.type === "imageReference") {
      const href =
        node.type === "image" ? node.url : definitions.get(node.identifier.toUpperCase());
      const name = href === undefined ? null : label(href, standalone);
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (href !== undefined && name !== null && start !== undefined && end !== undefined) {
        const text = name.replace(/[\\[\]`*_~|&<>]/g, "\\$&");
        const url = href.replace(/[\\&]/g, "\\$&").replace(/</g, "%3C").replace(/>/g, "%3E");
        edits.push({ start, end, content: insideLink ? text : `[${text}](<${url}>)` });
        fileHrefs.add(href);
      }
    }
    if ("children" in node)
      node.children.forEach((child) =>
        visit(
          child,
          node.type === "paragraph" && node.children.length === 1 && topLevelBlocks.has(node),
          insideLink || node.type === "link" || node.type === "linkReference",
        ),
      );
  };
  visit(root);
  return { markdown: applyMarkdownEdits(markdown, edits), fileHrefs };
}

// Like web, an inline formula only counts when the prose around it gives no direction.
function proseText(node: MarkdownNode, skipMath: boolean): string {
  if (node.type === "text") return node.value;
  if (node.type === "inlineCode" || node.type === "code") return " ";
  if (node.type === "math") return ` ${node.value} `;
  if (node.type === "inlineMath") {
    const inline = mathKind(String(node.data?.hProperties?.className)) === "inline";
    return skipMath && inline ? " " : node.value;
  }
  if (!("children" in node)) return "";
  const text = node.children.map((child) => proseText(child, skipMath)).join("");
  return node.type === "paragraph" || node.type === "heading" || node.type === "tableCell"
    ? ` ${text} `
    : text;
}

// The native renderer scans inline code too when it picks a paragraph's direction.
function renderedText(node: MarkdownNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (!("children" in node)) return "";
  return node.children.map(renderedText).join("");
}

// A mark inside `[label]` or `<url>` would break the reference or autolink.
function firstLeafOffset(node: MarkdownNode): number | undefined {
  if (
    !("children" in node) ||
    node.children.length === 0 ||
    node.type === "link" ||
    node.type === "linkReference"
  ) {
    return node.position?.start.offset;
  }
  return firstLeafOffset(node.children[0]!);
}

/**
 * The native renderer gives each paragraph the direction of its first letter, so an Arabic
 * line that opens with an English name renders left to right. Like the web's
 * `rehypeTextDirection`, each top-level block follows the majority of its words, and a
 * paragraph whose first letter disagrees gets a direction mark that the renderer reads first.
 */
export function markdownWithTextDirection(markdown: string, math = false): string {
  // The parser decodes numeric character references, which can spell right-to-left letters.
  if (
    !hasRightToLeftLetter(markdown) &&
    !(markdown.includes("&#") && hasRightToLeftLetter(decodeHtmlEntities(markdown)))
  ) {
    return markdown;
  }
  const edits: MarkdownEdit[] = [];
  const root = math && mayContainMath(markdown) ? parseMarkdownWithMath(markdown) : parse(markdown);
  for (const block of root.children) {
    if (block.type === "code" || block.type === "html") continue;
    const direction =
      textDirection(proseText(block, true)) ?? textDirection(proseText(block, false));
    if (!direction) continue;
    const mark = (node: MarkdownNode) => {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        const offset = firstLeafOffset(node);
        const first = renderedText(node).match(/\p{L}/u)?.[0];
        if (offset !== undefined && first && textDirection(first) !== direction) {
          edits.push({ start: offset, end: offset, content: DIRECTION_MARK[direction] });
        }
        return;
      }
      if ("children" in node) node.children.forEach(mark);
    };
    mark(block);
  }
  return applyMarkdownEdits(markdown, edits);
}

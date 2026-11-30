import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";

export const THREAD_LINK_PROTOCOL = "t3-thread";
const V1_PREFIX = `${THREAD_LINK_PROTOCOL}://v1/`;
const V2_PREFIX = `${THREAD_LINK_PROTOCOL}://v2/`;
const HOSTED_PREFIX = `${DEFAULT_HOSTED_APP_URL}/threads/`;
const HOSTED_SEGMENT = "[A-Za-z0-9_%-]+(?:\\.+[A-Za-z0-9_%-]+)*";
const HOSTED_LINK = `${HOSTED_PREFIX.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}${HOSTED_SEGMENT}/${HOSTED_SEGMENT}`;
const THREAD_HREF = String.raw`t3-thread:\/\/v[12]\/`;
// Unescaped brackets end a label, so consecutive unclosed brackets cannot restart a long scan.
const LABEL = String.raw`(?:\\[^\n]|[^\\[\]\n])*`;
const FLAT_LABEL = new RegExp(`^${LABEL}$`);
const LIST_MARKERS = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*`;
const QUOTE_PREFIX = new RegExp(String.raw`^([ \t]*${LIST_MARKERS})(>(?:[ \t]*>)+)`, "gm");
// Move inter-marker spacing before the quote so fence depth matches and offsets stay intact. A label
// may span \r or U+2028, which multiline `^` follows, so labels and output are read from the original.
const threadLinkSource = (markdown: string) =>
  markdown.replace(QUOTE_PREFIX, (_source, indent: string, quote: string) => {
    const markers = quote.replace(/[ \t]/g, "");
    return indent + " ".repeat(quote.length - markers.length) + markers;
  });
// CommonMark fences start on their own line (optional blockquotes, indentation, or list markers)
// and close on a line with at least as many of the same marker; backtick info strings hold no `.
// Quote markers are compared from the first `>`, so lines may indent them differently.
// Space after the markers is matched only after a `>`: two adjacent `[ \t]*` backtrack quadratically.
const AFTER_QUOTE = String.raw`(?:(?<=>)[ \t]*)?`;
const OPENER_LIST_MARKERS = String.raw`(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,4}(?![ \t]))*`;
const fencedCode = (char: "`" | "~", name: string) => {
  const bq = `${name}Bq`;
  const info = char === "`" ? "[^`\\r\\n]*" : "[^\\r\\n]*";
  const closer = String.raw`[ \t]*\k<${bq}>${AFTER_QUOTE}\k<${name}>${char}*(?!${char})[ \t]*\r?$`;
  return String.raw`^[ \t]*${OPENER_LIST_MARKERS}(?<${bq}>(?:>(?:[ \t]*>)*)?)(?:(?<=>)[ \t]{0,4}(?![ \t])${OPENER_LIST_MARKERS})?(?<${name}>${char}{3,}(?!${char}))${info}(?=\r?$)(?:(?:\r\n?|\n)(?!${closer})[ \t]*\k<${bq}>[^\r\n]*)*(?:(?:\r\n?|\n)${closer})?`;
};
// A code span may wrap lines until its paragraph ends: a blank line, heading, list item, fence, rule,
// setext underline, HTML comment, or deeper blockquote.
const SPAN_BREAK_LINE =
  /[ \t>]*(?:\r?$|#{1,6}(?:[ \t]|\r?$)|(?:[-*+]|\d{1,9}[.)])[ \t]|`{3,}[^`\r\n]*\r?$|~{3,})/my;
const LINE_PREFIX = /([ \t]*)(>|(?:[-*+]|\d{1,9}[.)])[ \t]+)?/y;
const QUOTE_CONTINUATION = /([ \t]*)>/y;
const LEADING_SPACE = /^[ \t]*/;
const THEMATIC_BREAK = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const SETEXT_UNDERLINE = /^(?:-+|=+)[ \t]*\r?$/;
const FENCE_OPENER = /^(`{3,}(?=[^`\r\n]*\r?$)|~{3,})/;
const BACKTICK_FENCE_CLOSER = /^`+[ \t]*\r?$/;
const TILDE_FENCE_CLOSER = /^~+[ \t]*\r?$/;
const RAW_HTML_OPENER = /^<(?:script|pre|style|textarea)(?=[\s>]|$)/i;
const RAW_HTML_CLOSER = /<\/(?:script|pre|style|textarea)>/i;
const HTML_COMMENT_CLOSER = /-->/;
// Earlier alternatives claim text so later ones cannot match inside it: an escaped character opens
// nothing, code is literal, and a link to anywhere else keeps a thread URL in its label or href.
const ESCAPED_CHARACTER = String.raw`\\[!-/:-@[-\`{-~]`;
const LABEL_MARKER = new RegExp(String.raw`${ESCAPED_CHARACTER}|[[\]\n<\`]`, "g");
// A labeled link's destination may be angle-bracketed, as CommonMark allows: [label](<href>).
const THREAD_DESTINATION = String.raw`(?:<(?<angleHref>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>\)|(?<href>${HOSTED_LINK})\)|(?<customHref>${THREAD_HREF}))`;
const PARSED_THREAD_DESTINATION = new RegExp(`^${THREAD_DESTINATION}`);
const LINK_PATTERNS = [
  String.raw`\[(?<label>${LABEL})\]\(${THREAD_DESTINATION}`,
  String.raw`\[${LABEL}\]\((?:<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)`,
  String.raw`<(?<autolink>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>`,
  // After a URL character the hosted link is part of a longer URL, such as a redirect target.
  String.raw`(?<![A-Za-z0-9%/?#=&@+-])(?<bare>${HOSTED_LINK})(?!\.*[\w%/?#-])`,
].join("|");
const THREAD_LINK = new RegExp(`${ESCAPED_CHARACTER}|${LINK_PATTERNS}`, "gm");
const THREAD_LINK_OUTSIDE_CODE = new RegExp(
  [
    ESCAPED_CHARACTER,
    fencedCode("`", "bt"),
    fencedCode("~", "tl"),
    String.raw`(?<spanTicks>\`+)`,
    LINK_PATTERNS,
  ].join("|"),
  "gm",
);

type ContainerBlock =
  | { kind: "html"; closer: RegExp; depth: number; indents: ReadonlyArray<number> }
  | {
      kind: "fence";
      char: "`" | "~";
      length: number;
      depth: number;
      indents: ReadonlyArray<number>;
    };

function columnWidth(text: string, start = 0): number {
  let column = start;
  for (const char of text) column += char === "\t" ? 4 - (column % 4) : 1;
  return column - start;
}

function blockContinuation(line: string, block: ContainerBlock) {
  let offset = 0;
  let column = 0;
  let carriedIndent = 0;
  for (let d = 0; d < block.depth; d++) {
    QUOTE_CONTINUATION.lastIndex = offset;
    const match = QUOTE_CONTINUATION.exec(line);
    if (match === null) return null;
    const prefixIndent = columnWidth(match[1]!, column);
    const indent = carriedIndent + prefixIndent;
    const required = block.indents[d] ?? 0;
    if (indent < required || indent - required > 3) return null;
    offset = QUOTE_CONTINUATION.lastIndex;
    column += prefixIndent + 1;
    carriedIndent = 0;
    if (line[offset] === " " || line[offset] === "\t") {
      const spaceWidth = columnWidth(line[offset]!, column);
      column += spaceWidth;
      carriedIndent = spaceWidth - 1;
      offset++;
    }
  }
  const rest = line.slice(offset);
  const leading = LEADING_SPACE.exec(rest)![0];
  const text = rest.slice(leading.length);
  const indent = carriedIndent + columnWidth(leading, column);
  return text === "" || text === "\r" || indent >= (block.indents[block.depth] ?? 0)
    ? { rest, text, indent }
    : null;
}

function codeSpanLines(markdown: string) {
  const lines: Array<{
    start: number;
    depth: number;
    breaksSpan: boolean;
    inHtmlBlock: boolean;
  }> = [];
  const listIndents: number[] = [];
  let paragraphDepth: number | undefined;
  let block: ContainerBlock | undefined;
  let start = 0;
  for (const rawLine of markdown.split(/(?<=\n)|(?<=\r)(?!\n)/u)) {
    const line = rawLine.replace(/[\r\n]+$/u, "");
    if (block !== undefined) {
      const continuation = blockContinuation(line, block);
      if (continuation !== null) {
        const { rest, text, indent } = continuation;
        lines.push({
          start,
          depth: block.depth,
          breaksSpan: true,
          inHtmlBlock: block.kind === "html",
        });
        if (block.kind === "html") {
          if (block.closer.test(rest)) block = undefined;
        } else {
          const required = block.indents[block.depth] ?? 0;
          const closer = block.char === "`" ? BACKTICK_FENCE_CLOSER : TILDE_FENCE_CLOSER;
          if (
            indent - required <= 3 &&
            closer.test(text) &&
            text.startsWith(block.char.repeat(block.length))
          ) {
            block = undefined;
          }
        }
        paragraphDepth = undefined;
        start += rawLine.length;
        continue;
      }
      block = undefined;
    }
    let offset = 0;
    let column = 0;
    let carriedIndent = 0;
    let depth = 0;
    let hasList = false;
    let listOffset = 0;
    let listTailSpace = 0;
    while (offset < line.length) {
      LINE_PREFIX.lastIndex = offset;
      const prefix = LINE_PREFIX.exec(line);
      if (prefix === null) break;
      const prefixIndent = columnWidth(prefix[1]!, column);
      const indent = carriedIndent + prefixIndent;
      if (
        listOffset === 0 &&
        paragraphDepth === undefined &&
        indent < (listIndents[depth] ?? 0) &&
        !/^[ \t]*\r?$/.test(line)
      ) {
        listIndents.length = depth;
      }
      const containerIndent = listIndents[depth] ?? 0;
      const continuedIndent = indent >= containerIndent ? containerIndent : 0;
      if (prefix[2] === undefined || indent - continuedIndent > 3) break;
      offset = LINE_PREFIX.lastIndex;
      const width = columnWidth(prefix[0], column);
      column += width;
      if (prefix[2] === ">") {
        depth++;
        listOffset = 0;
        listTailSpace = 0;
        carriedIndent = 0;
        if (line[offset] === " " || line[offset] === "\t") {
          const spaceWidth = columnWidth(line[offset]!, column);
          column += spaceWidth;
          carriedIndent = spaceWidth - 1;
          offset++;
        }
      } else {
        const markerWidth = carriedIndent + width;
        listTailSpace = width - prefixIndent - prefix[2]!.trimEnd().length;
        listOffset += listTailSpace > 4 ? markerWidth - listTailSpace + 1 : markerWidth;
        listIndents[depth] = listOffset;
        hasList = true;
        carriedIndent = 0;
        if (listTailSpace > 4) break;
      }
    }
    const content = line.slice(offset);
    const leading = LEADING_SPACE.exec(content)![0];
    const text = content.slice(leading.length);
    const indent = carriedIndent + columnWidth(leading, column);
    const containerIndent = hasList ? 0 : (listIndents[depth] ?? 0);
    const lazy = indent < containerIndent || depth < (paragraphDepth ?? 0);
    const nonCodeIndent =
      listTailSpace > 0 ? listTailSpace <= 4 : (lazy ? indent : indent - containerIndent) <= 3;
    const startsHtmlComment = nonCodeIndent && text.startsWith("<!--");
    const htmlCloser = startsHtmlComment
      ? HTML_COMMENT_CLOSER
      : nonCodeIndent && RAW_HTML_OPENER.test(text)
        ? RAW_HTML_CLOSER
        : null;
    const fenceMatch = nonCodeIndent && htmlCloser === null ? FENCE_OPENER.exec(text) : null;
    // Block boundaries end a paragraph unless indented as code; a lazy line is never an underline.
    const breaksSpan =
      htmlCloser !== null ||
      (!hasList &&
        (lazy ? indent : indent - containerIndent) <= 3 &&
        (THEMATIC_BREAK.test(text) ||
          (paragraphDepth !== undefined && !lazy && SETEXT_UNDERLINE.test(text))));
    const endsParagraph =
      breaksSpan ||
      fenceMatch !== null ||
      /^(?:[ \t\r]*$|[ \t]*#{1,6}(?:[ \t]|$)|[ \t]*`{3,}[^`]*$|[ \t]*~{3,})/.test(content);
    const effectiveDepth = endsParagraph || hasList ? depth : Math.max(depth, paragraphDepth ?? 0);
    lines.push({ start, depth: effectiveDepth, breaksSpan, inHtmlBlock: htmlCloser !== null });
    if ((htmlCloser !== null && !htmlCloser.test(text)) || fenceMatch !== null) {
      const ownIndent = indent < containerIndent ? 0 : (listIndents[depth] ?? 0);
      if (indent < containerIndent) listIndents.length = depth;
      const indents = [...Array.from({ length: depth }, (_, d) => listIndents[d] ?? 0), ownIndent];
      if (htmlCloser !== null) {
        block = { kind: "html", closer: htmlCloser, depth, indents };
      } else {
        const run = fenceMatch![1]!;
        block = { kind: "fence", char: run[0] as "`" | "~", length: run.length, depth, indents };
      }
    }
    paragraphDepth = endsParagraph ? undefined : effectiveDepth;
    start += rawLine.length;
  }
  return lines;
}

function findCodeSpanEnd(
  markdown: string,
  openIndex: number,
  tickCount: number,
  lines: ReturnType<typeof codeSpanLines>,
  lineIndex: number,
): number {
  const openLine = lines[lineIndex]!;
  if (openLine.inHtmlBlock) return -1;
  const openDepth = openLine.depth;
  for (let i = openIndex + tickCount; i < markdown.length; i++) {
    if (markdown[i] === "`") {
      let runEnd = i + 1;
      while (markdown[runEnd] === "`") runEnd++;
      if (runEnd - i === tickCount) return runEnd;
      i = runEnd - 1;
    } else if (i + 1 === lines[lineIndex + 1]?.start) {
      lineIndex++;
      SPAN_BREAK_LINE.lastIndex = i + 1;
      const line = lines[lineIndex]!;
      if (SPAN_BREAK_LINE.test(markdown) || line.breaksSpan || line.depth > openDepth) return -1;
    }
  }
  return -1;
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

/** A v1 link names no environment; the message's own, or a unique match, stands in. */
export interface ThreadLink {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly hosted?: boolean;
}

// Escapes even URL-safe punctuation, so a sentence's closing period never reads as part of an id.
const hostedSegment = (id: string) =>
  encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Opens the thread from anywhere: the hosted app offers the desktop app, the mobile app, or itself. */
export function hostedThreadLink(ref: ScopedThreadRef, origin = DEFAULT_HOSTED_APP_URL): string {
  const path = `/threads/${hostedSegment(ref.environmentId)}/${hostedSegment(ref.threadId)}`;
  return new URL(path, origin).toString();
}

const HOSTED_PATH = new RegExp(`^(${HOSTED_SEGMENT})/(${HOSTED_SEGMENT})$`);

function parseHostedThreadLink(href: string): ThreadLink | null {
  const match = HOSTED_PATH.exec(href.slice(HOSTED_PREFIX.length));
  if (!match) return null;
  try {
    const environmentId = Option.getOrNull(decodeEnvironmentId(decodeURIComponent(match[1]!)));
    const threadId = Option.getOrNull(decodeThreadId(decodeURIComponent(match[2]!)));
    return environmentId === null || threadId === null
      ? null
      : { environmentId, threadId, hosted: true };
  } catch {
    return null;
  }
}

/**
 * The ids as written. Thread ids can hold percent escapes of their own, so they are not decoded,
 * except in a hosted link, which escapes them itself.
 */
export function parseThreadLinkHref(href: string): ThreadLink | null {
  if (href.startsWith(HOSTED_PREFIX)) return parseHostedThreadLink(href);
  if (href.startsWith(V1_PREFIX)) {
    const threadId = Option.getOrNull(decodeThreadId(href.slice(V1_PREFIX.length)));
    return threadId === null ? null : { environmentId: null, threadId };
  }
  if (!href.startsWith(V2_PREFIX)) return null;
  const path = href.slice(V2_PREFIX.length);
  const slash = path.indexOf("/");
  if (slash < 0) return null;
  const environmentId = Option.getOrNull(decodeEnvironmentId(path.slice(0, slash)));
  const threadId = Option.getOrNull(decodeThreadId(path.slice(slash + 1)));
  return environmentId === null || threadId === null ? null : { environmentId, threadId };
}

function percentDecodedThreadLinkId(threadId: ThreadId): ThreadId | null {
  try {
    const decoded = decodeURIComponent(threadId);
    return decoded === threadId ? null : Option.getOrNull(decodeThreadId(decoded));
  } catch {
    return null;
  }
}

/** The threads a link can name, in its own environment or else the message's: as written, then decoded for custom-scheme links. */
export function threadLinkCandidates(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const environmentId = link.environmentId ?? messageEnvironmentId;
  const written = { environmentId, threadId: link.threadId };
  if (link.hosted) return [written];
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  return decodedId === null ? [written] : [written, { environmentId, threadId: decodedId }];
}

/** A v1 link its message's environment lacks opens a unique match elsewhere; a v2 link never does. */
export function guessThreadLinkRef(
  link: ThreadLink,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  if (link.environmentId !== null) return null;
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  for (const threadId of decodedId === null ? [link.threadId] : [link.threadId, decodedId]) {
    let match: ScopedThreadRef | null = null;
    for (const ref of refs) {
      if (ref.threadId !== threadId) continue;
      if (match !== null) return null;
      match = ref;
    }
    if (match !== null) return match;
  }
  return null;
}

// A Markdown destination cannot hold these verbatim. v2 ids are written unescaped, so those links
// become hosted links, which escape; v1 ids may be escaped because their readers also try decoding.
const UNSAFE_HREF = /[\s<>\\\p{Cc}]/u;

function threadLinkHref({ environmentId, threadId }: ThreadLink): string {
  if (environmentId === null) {
    return V1_PREFIX + (UNSAFE_HREF.test(threadId) ? encodeURIComponent(threadId) : threadId);
  }
  // A v2 link splits at its first slash, so an environment id holding one cannot be written there.
  return environmentId.includes("/") || UNSAFE_HREF.test(environmentId + threadId)
    ? hostedThreadLink({ environmentId, threadId })
    : `${V2_PREFIX}${environmentId}/${threadId}`;
}

const linkLabel = (label: string | undefined) =>
  label
    ?.replace(/[[\]\\\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Without a label, an autolink: clients show the thread's current title. */
export function formatThreadLink(ref: ThreadLink, label?: string): string {
  const cleaned = linkLabel(label);
  const href = threadLinkHref(ref);
  const destination = /[()]/.test(href) ? `<${href}>` : href;
  return cleaned ? `[${cleaned}](${destination})` : `<${href}>`;
}

/** What a person copies out of T3 Code: a Markdown link that opens the thread anywhere. */
export function formatHostedThreadLink(
  ref: ScopedThreadRef,
  label: string,
  origin?: string,
): string {
  const href = hostedThreadLink(ref, origin);
  const cleaned = linkLabel(label);
  return cleaned ? `[${cleaned}](${href})` : href;
}

export function hasThreadLinks(markdown: string): boolean {
  return markdown.includes(`${THREAD_LINK_PROTOCOL}://v`) || markdown.includes(HOSTED_PREFIX);
}

/** Every thread the markdown's links can name, so their titles are keyed reads. */
export function threadLinkRefs(
  markdown: string,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const refs = new Map<string, ScopedThreadRef>();
  replaceThreadLinks(markdown, (link) => {
    for (const ref of threadLinkCandidates(link, messageEnvironmentId)) {
      refs.set(`${ref.environmentId}/${ref.threadId}`, ref);
    }
    return undefined;
  });
  return [...refs.values()];
}

const resourceStarts = new WeakMap<Nodes, number>();
const destinationRanges = new WeakMap<Nodes, { start: number; end: number }>();

function recordLinkPositions(this: Processor) {
  (this.data().fromMarkdownExtensions ??= []).push({
    enter: {
      resourceDestination(token) {
        const node = this.stack.at(-1);
        const { start, end } = token;
        if (
          (node?.type === "link" || node?.type === "image") &&
          start.offset !== undefined &&
          end.offset !== undefined
        ) {
          destinationRanges.set(node, { start: start.offset, end: end.offset });
        }
      },
      resource(token) {
        const node = this.stack.at(-1);
        if ((node?.type === "link" || node?.type === "image") && token.start.offset !== undefined) {
          resourceStarts.set(node, token.start.offset);
        }
      },
    },
  });
}

// GFM like the chat renderer, so footnotes and other GFM containers hold prose, not code.
const markdownParser = unified().use(remarkParse).use(remarkGfm).use(recordLinkPositions);
const commonMarkParser = unified().use(remarkParse).use(recordLinkPositions);
const INDENTED_CODE_LINE = /^[ \t>*+\-\d.)]*(?: {4}|\t)/m;
const FENCE_LIKE_LINE = /^[ \t>*+\-\d.)]*(?:`{3}|~{3})/m;
const LIST_ITEM_LINE = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|\r?$)/m;

function mayHaveComplexLabel(markdown: string) {
  if (!markdown.includes("](")) return false;
  const markers = new RegExp(LABEL_MARKER);
  let previousBracket: string | undefined;
  let complex = false;
  for (let match = markers.exec(markdown); match !== null; match = markers.exec(markdown)) {
    const marker = match[0];
    if (marker.length !== 1) continue;
    if (marker === "[" || marker === "]") {
      if (marker === previousBracket) return true;
      if (marker === "]" && markdown[markers.lastIndex] === "(") {
        if (complex) return true;
        previousBracket = undefined;
        continue;
      }
      previousBracket = marker;
    } else if (previousBracket !== undefined) {
      // Line breaks and inline HTML or code can make bracket order alone misleading.
      complex = true;
    }
  }
  return false;
}

function parseMarkdown(markdown: string) {
  // GFM walks the tree recursively. Plain CommonMark can still parse deeply nested input.
  for (const parser of [markdownParser, commonMarkParser]) {
    try {
      return parser.parse(markdown);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return undefined;
}

function parsedLinkSource(markdown: string) {
  // Parse only when an indented line could be code, when a list could end an unclosed fence,
  // when a footnote or link reference definition may appear, or when a label may exceed the flat scanner.
  const scanCode =
    markdown.includes("]:") ||
    INDENTED_CODE_LINE.test(markdown) ||
    (LIST_ITEM_LINE.test(markdown) && FENCE_LIKE_LINE.test(markdown));
  const scanLabels = mayHaveComplexLabel(markdown);
  const source = threadLinkSource(markdown);
  const links = new Map<number, { end: number; href: string | undefined; label: string }>();
  if (!scanCode && !scanLabels) return { source, links, skippedRanges: undefined };

  const root = parseMarkdown(markdown);
  if (!root) return { source, links, skippedRanges: undefined };

  const skippedRanges = scanCode ? new Array<{ start: number; end: number }>() : undefined;
  const pending: Nodes[] = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "definition" ||
      node.type === "linkReference" ||
      node.type === "imageReference"
    ) {
      if (start !== undefined && end !== undefined) skippedRanges?.push({ start, end });
      continue;
    }
    if (scanLabels && (node.type === "link" || node.type === "image")) {
      const resource = resourceStarts.get(node);
      if (start !== undefined && end !== undefined && resource !== undefined) {
        const opening = node.type === "image" ? start + 1 : start;
        const label = markdown.slice(opening + 1, resource - 1);
        if (!FLAT_LABEL.test(label)) {
          // Keep the image's leading !, matching the existing flat-label behavior.
          const range = destinationRanges.get(node);
          const href =
            node.title == null && range
              ? readParsedThreadDestination(markdown.slice(range.start, range.end), node.url)
              : undefined;
          links.set(opening, { end, href, label });
          continue;
        }
      }
    }
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]!);
      }
    }
  }
  return { source: scanCode ? markdown : source, links, skippedRanges };
}

function readDestination(markdown: string, match: RegExpExecArray) {
  const start = match.index + match[0].length - match.groups!.customHref!.length;
  for (let i = start, depth = 0; i < markdown.length; i++) {
    const ch = markdown[i]!;
    if (ch === "\\" && /[!-/:-@[-`{-~]/.test(markdown[i + 1] ?? "")) i++;
    else if (ch === "(") depth++;
    else if (ch === ")" && depth-- === 0)
      return { href: markdown.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: i + 1 };
    else if (/[\s\p{Cc}]/u.test(ch)) {
      const skip = depth === 0 ? /^[ \t]+(?:"[^"\n]*"|'[^'\n]*')\)/.exec(markdown.slice(i)) : null;
      return { href: undefined, end: skip ? i + skip[0].length : match.index + 1 };
    }
  }
  return { href: undefined, end: match.index + 1 };
}

function readParsedThreadDestination(destination: string, decoded: string) {
  // Hosted URLs allow Markdown escapes. Custom-scheme IDs keep their literal spelling.
  if (decoded.startsWith(HOSTED_PREFIX)) return decoded;
  const source = destination + ")";
  const match = PARSED_THREAD_DESTINATION.exec(source);
  return match?.groups?.customHref ? readDestination(source, match).href : match?.groups?.angleHref;
}

/** Rewrites each link outside code `replace` answers for. `label` is a Markdown link's own text. */
export function replaceThreadLinks(
  markdown: string,
  replace: (link: ThreadLink, label: string | undefined) => string | undefined,
): string {
  if (!hasThreadLinks(markdown)) return markdown;
  // A leading BOM is not content: Markdown blocks such as fences start after it.
  if (markdown.startsWith("\uFEFF"))
    return `\uFEFF${replaceThreadLinks(markdown.slice(1), replace)}`;
  // Hermes' matchAll yields matches without `groups`; exec keeps them.
  const { source, links, skippedRanges } = parsedLinkSource(markdown);
  const basePattern = skippedRanges ? THREAD_LINK : THREAD_LINK_OUTSIDE_CODE;
  const pattern = new RegExp(
    links.size ? String.raw`${basePattern.source}|\[` : basePattern.source,
    "gm",
  );
  let result = "";
  let cursor = 0;
  let lines: ReturnType<typeof codeSpanLines> | undefined;
  let lineIndex = 0;
  let rangeIndex = 0;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    while (skippedRanges?.[rangeIndex] && skippedRanges[rangeIndex]!.end <= match.index) {
      rangeIndex++;
    }
    const range = skippedRanges?.[rangeIndex];
    if (range && range.start <= match.index) {
      pattern.lastIndex = range.end;
      continue;
    }
    const spanTicks = match.groups?.spanTicks;
    if (spanTicks !== undefined) {
      lines ??= codeSpanLines(markdown);
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
        lineIndex++;
      const spanEnd = findCodeSpanEnd(markdown, match.index, spanTicks.length, lines, lineIndex);
      if (spanEnd !== -1) pattern.lastIndex = spanEnd;
      continue;
    }
    if (
      (match.groups?.bt !== undefined || match.groups?.tl !== undefined) &&
      markdown.includes("<!--")
    ) {
      lines ??= codeSpanLines(markdown);
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
        lineIndex++;
      if (lines[lineIndex]!.inHtmlBlock) {
        pattern.lastIndex = lines[lineIndex + 1]?.start ?? markdown.length;
        continue;
      }
    }
    const parsed = links.get(match.index);
    let href =
      match.groups?.angleHref ?? match.groups?.href ?? match.groups?.autolink ?? match.groups?.bare;
    if (parsed) ({ href, end: pattern.lastIndex } = parsed);
    else if (match.groups?.customHref)
      ({ href, end: pattern.lastIndex } = readDestination(markdown, match));
    const link = href === undefined ? null : parseThreadLinkHref(href);
    const flatLabel = match.groups?.label;
    const label =
      parsed?.label ??
      (flatLabel && markdown.slice(match.index + 1, match.index + 1 + flatLabel.length));
    const rewritten = link === null ? undefined : replace(link, label);
    if (rewritten === undefined) continue;
    result += markdown.slice(cursor, match.index) + rewritten;
    cursor = pattern.lastIndex;
  }
  return cursor === 0 ? markdown : result + markdown.slice(cursor);
}

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ElementContent } from "hast";
import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";
import { UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";
import { parseUrl } from "./url.ts";

export const THREAD_LINK_PROTOCOL = "t3-thread";
const V1_PREFIX = `${THREAD_LINK_PROTOCOL}://v1/`;
const V2_PREFIX = `${THREAD_LINK_PROTOCOL}://v2/`;
const HOSTED_PREFIX = `${DEFAULT_HOSTED_APP_URL}/threads/`;
const HOSTED_SEGMENT = "[A-Za-z0-9_%-]+(?:\\.+[A-Za-z0-9_%-]+)*";
const HOSTED_LINK = `${HOSTED_PREFIX.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}${HOSTED_SEGMENT}/${HOSTED_SEGMENT}`;
const THREAD_HREF = String.raw`t3-thread:\/\/v[12]\/`;
// Unescaped brackets end a label, so consecutive unclosed brackets cannot restart a long scan.
// Code spans and autolinks bind tighter than brackets, so a label holding ` or < is left to the parser.
const LABEL = String.raw`(?:\\[^\n]|[^\\[\]\n<\`])*`;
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
// setext underline, or deeper blockquote.
const SPAN_BREAK_LINE =
  /[ \t>]*(?:\r?$|#{1,6}(?:[ \t]|\r?$)|(?:[-*+]|\d{1,9}[.)])[ \t]|`{3,}[^`\r\n]*\r?$|~{3,})/my;
const LINE_PREFIX = /([ \t]*)(>|(?:[-*+]|\d{1,9}[.)])[ \t]+)?/y;
const THEMATIC_BREAK = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const SETEXT_UNDERLINE = /^(?:-+|=+)[ \t]*\r?$/;
// Earlier alternatives claim text so later ones cannot match inside it: an escaped character opens
// nothing, code is literal, and a link to anywhere else keeps a thread URL in its label or href.
const ESCAPED_CHARACTER = String.raw`\\[!-/:-@[-\`{-~]`;
const LABEL_MARKER = new RegExp(String.raw`${ESCAPED_CHARACTER}|[[\]\n<\`]`, "g");
// A labeled link's destination may be angle-bracketed, as CommonMark allows: [label](<href>).
const DESTINATION_PADDING = String.raw`[ \t]*(?:(?:\r\n?|\n)[ \t]*)?`;
const DESTINATION_END = String.raw`${DESTINATION_PADDING}\)`;
const PADDED_DESTINATION_END = new RegExp(`^${DESTINATION_END}`);
const THREAD_DESTINATION = String.raw`(?:(?:<(?<angleHref>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>|(?<href>${HOSTED_LINK}))${DESTINATION_END}|(?<customHref>${THREAD_HREF}))`;
const PARSED_THREAD_DESTINATION = new RegExp(`^${THREAD_DESTINATION}`);
const TITLE_BREAK = String.raw`(?:\r\n?|\n)(?![ \t]*(?:\r|\n))`;
const titleChars = (forbidden: string) =>
  String.raw`(?:\\(?:[^\r\n]|(?=\r|\n))|[^${forbidden}\\\r\n]|${TITLE_BREAK})*`;
const LINK_TITLE = String.raw`(?:"${titleChars('"')}"|'${titleChars("'")}'|\(${titleChars("()")}\))`;
const TITLE_SEPARATOR = String.raw`(?=[ \t\r\n])${DESTINATION_PADDING}`;
const LINK_TITLE_END = new RegExp(`^${TITLE_SEPARATOR}${LINK_TITLE}${DESTINATION_END}`);
// GFM autolinks drop these after a URL, so a `?` followed only by them ends a sentence.
const TRAILING_PUNCTUATION = String.raw`?!.,:;*_~'")`;
// A redirect target belongs to the surrounding URL. Do not shorten an unrecognized URL
// to a thread ID just because its first characters match one.
const bareLink = (href: string) =>
  String.raw`(?<![A-Za-z0-9%/?#=&@+-])(?:${href})(?!(?:[${TRAILING_PUNCTUATION}]|&[A-Za-z]+;)*(?:[\w%/#+=@$(-]|&(?![A-Za-z]+;)))`;
// Custom IDs can contain colons and thread IDs can span path segments. Keep sentence punctuation out.
const CUSTOM_SEGMENT = "[A-Za-z0-9_%-]+(?:[.:]+[A-Za-z0-9_%-]+)*";
const CUSTOM_LINK = String.raw`(?<!<|\]\()${THREAD_LINK_PROTOCOL}://(?:v1/|v2/${CUSTOM_SEGMENT}/)${CUSTOM_SEGMENT}(?:/${CUSTOM_SEGMENT})*`;
const BARE_CUSTOM_LINK = new RegExp(bareLink(CUSTOM_LINK), "g");
const MAY_HAVE_BARE_CUSTOM_LINK = new RegExp(CUSTOM_LINK);
const WHOLE_CUSTOM_LINK = new RegExp(`^${CUSTOM_LINK}$`);

/** Plain text nodes only. Markdown source goes through replaceThreadLinks to skip code and links. */
export function bareThreadLinkMatches(text: string) {
  return text.matchAll(BARE_CUSTOM_LINK);
}

function literalEmphasis(node: Nodes | ElementContent, source: string) {
  if (node.type === "emphasis" || node.type === "strong") {
    const start = node.position?.start.offset;
    if (start !== undefined && source[start] === "_")
      return source.slice(start, node.position?.end.offset);
  }
  // Words omits source positions on emphasis. Check the spelling against the source below.
  if (node.type !== "element" || (node.tagName !== "em" && node.tagName !== "strong")) return;
  const [text] = node.children;
  if (node.children.length !== 1 || text?.type !== "text") return;
  const marker = node.tagName === "em" ? "_" : "__";
  return marker + text.value + marker;
}

// Both parsers split thread:_review_:0 into text, emphasis, then text. Keep the
// delimiters inside the ID without consuming emphasis around the entire link.
export function joinThreadLinkEmphasis(children: (Nodes | ElementContent)[], source: string) {
  let write = 0;
  for (let read = 0; read < children.length; read++) {
    const child = children[read]!;
    const previous = children[write - 1];
    const raw = previous?.type === "text" && literalEmphasis(child, source);
    if (raw && previous.type === "text") {
      const prefix = previous.value.lastIndexOf(`${THREAD_LINK_PROTOCOL}://`);
      const href = prefix < 0 ? "" : previous.value.slice(prefix) + raw;
      if (WHOLE_CUSTOM_LINK.test(href) && source.includes(href)) {
        previous.value += raw;
        const next = children[read + 1];
        if (next?.type === "text") {
          previous.value += next.value;
          read++;
        }
        const end = children[read]!.position?.end;
        if (previous.position && end) previous.position.end = end;
        continue;
      }
    }
    if (write !== read) children[write] = child;
    write++;
  }
  if (write < children.length) children.length = write;
}

const LINK_PATTERNS = [
  String.raw`\[(?<label>${LABEL})\]\(${DESTINATION_PADDING}${THREAD_DESTINATION}`,
  // A bare destination is read by readDestination, which balances nested parentheses and escapes.
  String.raw`\[${LABEL}\]\((?:${DESTINATION_PADDING}(?:<[^<>\r\n]*>(?:${TITLE_SEPARATOR}${LINK_TITLE})?${DESTINATION_END}|${LINK_TITLE}${DESTINATION_END}|(?<siteHref>(?=[^\s)])))|${DESTINATION_END})`,
  String.raw`<(?<autolink>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>`,
  `(?<bare>${bareLink(HOSTED_LINK)})`,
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

function codeSpanLines(markdown: string) {
  const lines: Array<{ start: number; depth: number; breaksSpan: boolean }> = [];
  const listIndents: number[] = [];
  let paragraphDepth: number | undefined;
  let start = 0;
  const endings = /\r\n?|\n/g;
  while (start < markdown.length) {
    const ending = endings.exec(markdown);
    const line = markdown.slice(start, ending?.index);
    let offset = 0;
    let depth = 0;
    let hasList = false;
    let listOffset = 0;
    while (offset < line.length) {
      LINE_PREFIX.lastIndex = offset;
      const prefix = LINE_PREFIX.exec(line);
      if (prefix === null) break;
      const indent = prefix[1]!.replace(/\t/g, "    ").length;
      if (
        listOffset === 0 &&
        paragraphDepth === undefined &&
        indent < (listIndents[depth] ?? 0) &&
        line.trim()
      ) {
        listIndents.length = depth;
      }
      const containerIndent = listIndents[depth] ?? 0;
      const continuedIndent = indent >= containerIndent ? containerIndent : 0;
      if (prefix[2] === undefined || indent - continuedIndent > 3) break;
      offset = LINE_PREFIX.lastIndex;
      if (prefix[2] === ">") {
        depth++;
        listOffset = 0;
        if (line[offset] === " " || line[offset] === "\t") offset++;
      } else {
        listOffset += indent + prefix[2]!.replace(/\t/g, "    ").length;
        listIndents[depth] = listOffset;
        hasList = true;
      }
    }
    const content = line.slice(offset);
    const text = content.trimStart();
    const indent = content.slice(0, content.length - text.length).replace(/\t/g, "    ").length;
    const containerIndent = hasList ? 0 : (listIndents[depth] ?? 0);
    const lazy = indent < containerIndent || depth < (paragraphDepth ?? 0);
    // Rules and setext underlines end a paragraph unless indented as code; a lazy line is never an underline.
    const breaksSpan =
      !hasList &&
      (lazy ? indent : indent - containerIndent) <= 3 &&
      (THEMATIC_BREAK.test(text) ||
        (paragraphDepth !== undefined && !lazy && SETEXT_UNDERLINE.test(text)));
    const endsParagraph =
      breaksSpan ||
      /^(?:[ \t\r]*$|[ \t]*#{1,6}(?:[ \t]|$)|[ \t]*`{3,}[^`]*$|[ \t]*~{3,})/.test(content);
    const effectiveDepth = endsParagraph || hasList ? depth : Math.max(depth, paragraphDepth ?? 0);
    lines.push({ start, depth: effectiveDepth, breaksSpan });
    paragraphDepth = endsParagraph ? undefined : effectiveDepth;
    start = ending ? endings.lastIndex : markdown.length;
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
  const openDepth = lines[lineIndex]!.depth;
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

function parseHostedThreadLinkPath(path: string): ThreadLink | null {
  const match = HOSTED_PATH.exec(path);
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

// First path segments the web app or its server serve as something other than `/$env/$thread`.
const NON_THREAD_SEGMENTS = new Set([
  "api",
  "assets",
  "attachments",
  "draft",
  "mcp",
  "oauth",
  "projects",
  "settings",
]);

function parseAppThreadLink(href: string, appOrigins: ReadonlyArray<string>): ThreadLink | null {
  const url = parseUrl(href);
  // Opaque origins all serialize as "null", so they never name an app.
  if (!url || url.origin === "null" || url.search || url.hash) return null;
  if (!appOrigins.some((origin) => parseUrl(origin)?.origin === url.origin)) return null;
  if (url.pathname.startsWith("/threads/")) {
    return parseHostedThreadLinkPath(url.pathname.slice("/threads/".length));
  }
  const path = url.pathname.slice(1);
  return NON_THREAD_SEGMENTS.has(path.slice(0, path.indexOf("/")))
    ? null
    : parseHostedThreadLinkPath(path);
}

/**
 * The ids as written. Thread ids can hold percent escapes of their own, so they are not decoded,
 * except in a hosted link, which escapes them itself. `appOrigins` are origins serving T3 Code
 * (the page's own, a self-hosted server's), whose thread routes are hosted links too.
 */
export function parseThreadLinkHref(
  href: string,
  appOrigins: ReadonlyArray<string> = [],
): ThreadLink | null {
  if (href.startsWith(HOSTED_PREFIX)) {
    return parseHostedThreadLinkPath(href.slice(HOSTED_PREFIX.length));
  }
  if (appOrigins.length > 0 && /^https?:/i.test(href)) return parseAppThreadLink(href, appOrigins);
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

/** A bare link has no Markdown delimiters to disambiguate punctuation in an ID. */
export function bareThreadLinkHref(ref: ScopedThreadRef, hostedAppUrl?: string): string {
  if (hostedAppUrl !== undefined) return hostedThreadLink(ref, hostedAppUrl);
  const href = threadLinkHref(ref);
  return href.startsWith(V2_PREFIX) && !WHOLE_CUSTOM_LINK.test(href) ? hostedThreadLink(ref) : href;
}

// A label is plain text, such as a thread's title: escaped, its brackets, backslashes and inline
// markup show as written. A label already written as Markdown is read with `threadLinkLabelText`.
// Renderers keep escapes inside a drive path literally (`remarkKeepWindowsPaths`), so there
// characters are written as character references instead.
const linkLabel = (label: string | undefined) =>
  label
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/[[\]\\*_`~<&|$]/g, (character, index: number, text: string) =>
      UNFINISHED_DRIVE_PATH.test(text.slice(text.lastIndexOf(" ", index) + 1, index))
        ? `&#${character.charCodeAt(0)};`
        : `\\${character}`,
    );

const LABEL_SYNTAX = /[\\&*_`~<[]/;
const plainText = (node: Nodes): string =>
  node.type === "break"
    ? " "
    : "value" in node
      ? node.value
      : "children" in node
        ? node.children.map(plainText).join("")
        : "alt" in node
          ? (node.alt ?? "")
          : "";

function createLabelParser() {
  return unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsPaths);
}
let labelParser: ReturnType<typeof createLabelParser> | undefined;

/** A written label as the text a Markdown renderer shows: escapes, entities and emphasis resolved. */
export function threadLinkLabelText(label: string): string {
  if (!LABEL_SYNTAX.test(label)) return label;
  // Parsed as link text, as the renderer reads it, so a label starting `#` or `-` stays inline.
  const link = (labelParser ??= createLabelParser()).parse(`[${label}](x)`).children[0];
  const text = link?.type === "paragraph" ? link.children[0] : undefined;
  return text?.type === "link" ? plainText(text) : label;
}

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
function createMarkdownParser() {
  return unified().use(remarkParse).use(remarkGfm).use(recordLinkPositions);
}
function createCommonMarkParser() {
  return unified().use(remarkParse).use(recordLinkPositions);
}
let markdownParser: ReturnType<typeof createMarkdownParser> | undefined;
let commonMarkParser: ReturnType<typeof createCommonMarkParser> | undefined;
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
  for (const parser of [
    (markdownParser ??= createMarkdownParser()),
    (commonMarkParser ??= createCommonMarkParser()),
  ]) {
    try {
      return parser.parse(markdown);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return undefined;
}

// An HTML tag's attribute may hold a backtick, which must not open a code span, or a thread URL,
// which must stay literal. As in CommonMark, escapes and code are read left to right first, so
// only real tags are masked.
const HTML_TAG_SCAN = new RegExp(
  String.raw`${ESCAPED_CHARACTER}|${fencedCode("`", "bt")}|${fencedCode("~", "tl")}|(?<ticks>\`+)|<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\`]+|'[^']*'|"[^"]*"))?)*\s*\/?>`,
  "gm",
);

// Masks whole tags, keeping offsets, line breaks, and the `<` that ends a bare URL touching one.
function maskHtmlTags(markdown: string) {
  if (!/<[A-Za-z][A-Za-z0-9-]*\s/.test(markdown)) return markdown;
  const pattern = new RegExp(HTML_TAG_SCAN);
  let lines: ReturnType<typeof codeSpanLines> | undefined;
  let lineIndex = 0;
  let masked = "";
  let cursor = 0;
  for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
    const ticks = match.groups?.ticks;
    if (ticks !== undefined) {
      lines ??= codeSpanLines(markdown);
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
        lineIndex++;
      const spanEnd = findCodeSpanEnd(markdown, match.index, ticks.length, lines, lineIndex);
      if (spanEnd !== -1) pattern.lastIndex = spanEnd;
    } else if (match[0].startsWith("<") && (match[0].includes("`") || hasThreadLinks(match[0]))) {
      masked += markdown.slice(cursor, match.index) + match[0].replace(/(?!^)[^\r\n]/g, ";");
      cursor = pattern.lastIndex;
    }
  }
  return masked + markdown.slice(cursor);
}

function listMayAffectCode(markdown: string) {
  // Column-one fences cannot belong to list items. Keep the parser for nested fences,
  // code spans that may cross a list boundary, and HTML blocks that may absorb a fence.
  const rest = markdown.replace(/(^|[\r\n])(?:`{3,}|~{3,})/g, "$1");
  return /`|~~~|<(?!t3-thread:\/\/|https?:\/\/)/.test(rest);
}

function parsedLinkSource(markdown: string) {
  const text = maskHtmlTags(markdown);
  // Parse code when an indented line could be code, when a list could end an unclosed fence,
  // or when a footnote or link reference definition may appear.
  const scanCode =
    markdown.includes("]:") ||
    INDENTED_CODE_LINE.test(markdown) ||
    (FENCE_LIKE_LINE.test(markdown) &&
      (text !== markdown || (LIST_ITEM_LINE.test(markdown) && listMayAffectCode(markdown))));
  const scanLabels = mayHaveComplexLabel(markdown);
  const scanBare = MAY_HAVE_BARE_CUSTOM_LINK.test(text);
  const source = threadLinkSource(text);
  const links = new Map<number, { end: number; href: string | undefined; label?: string }>();
  if (!scanCode && !scanLabels && !scanBare)
    return { text, source, links, skippedRanges: undefined };

  const root = parseMarkdown(markdown);
  if (!root) return { text, source, links, skippedRanges: undefined };

  const skippedRanges = scanCode ? new Array<{ start: number; end: number }>() : undefined;
  let lines: ReturnType<typeof codeSpanLines> | undefined;
  let lineIndex = 0;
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
    if (node.type === "html" && skippedRanges && start !== undefined && end !== undefined) {
      // A raw HTML block has no inlineCode nodes; keep the flat scanner's code spans inside it.
      lines ??= codeSpanLines(text);
      // Bounded to the node: a span never leaves its block, and later blocks are not rescanned.
      const block = text.slice(0, end);
      const ticks = new RegExp(String.raw`${ESCAPED_CHARACTER}|\`+`, "g");
      ticks.lastIndex = start;
      for (let match = ticks.exec(block); match; match = ticks.exec(block)) {
        if (match[0][0] !== "`") continue;
        while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
          lineIndex++;
        const spanEnd = findCodeSpanEnd(block, match.index, match[0].length, lines, lineIndex);
        if (spanEnd === -1) continue;
        skippedRanges.push({ start: match.index, end: spanEnd });
        ticks.lastIndex = spanEnd;
      }
      continue;
    }
    // Text node boundaries exclude emphasis delimiters and destinations inside GFM autolinks.
    if (scanBare && node.type === "text" && start !== undefined && end !== undefined) {
      for (const match of bareThreadLinkMatches(markdown.slice(start, end))) {
        const offset = start + match.index;
        links.set(offset, { end: offset + match[0].length, href: match[0] });
      }
    }
    if (node.type === "link" || node.type === "image") {
      if (!scanLabels) continue;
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
        }
      }
      continue;
    }
    if ("children" in node) {
      if (scanBare) joinThreadLinkEmphasis(node.children, markdown);
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]!);
      }
    }
  }
  return { text, source: scanCode ? text : source, links, skippedRanges };
}

function readDestination(markdown: string, match: RegExpExecArray) {
  const start = match.index + match[0].length - (match.groups!.customHref?.length ?? 0);
  for (let i = start, depth = 0; i < markdown.length; i++) {
    const ch = markdown[i]!;
    if (ch === "\\" && /[!-/:-@[-`{-~]/.test(markdown[i + 1] ?? "")) i++;
    // micromark rejects deeper nesting; the cap also bounds rescans of repeated `[x](` openers.
    else if (ch === "(" && ++depth > 32) break;
    else if (ch === ")" && depth-- === 0)
      return { href: markdown.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: i + 1 };
    else if (/[\s\p{Cc}]/u.test(ch)) {
      const padding = depth === 0 ? PADDED_DESTINATION_END.exec(markdown.slice(i)) : null;
      if (padding)
        return {
          href: markdown.slice(start, i).replace(/\\([!-/:-@[-`{-~])/g, "$1"),
          end: i + padding[0].length,
        };
      const skip = depth === 0 ? LINK_TITLE_END.exec(markdown.slice(i)) : null;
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
  const { text, source, links, skippedRanges } = parsedLinkSource(markdown);
  const basePattern = skippedRanges ? THREAD_LINK : THREAD_LINK_OUTSIDE_CODE;
  const pattern = new RegExp(
    links.size ? String.raw`${basePattern.source}|\[|${THREAD_HREF}` : basePattern.source,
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
      lines ??= codeSpanLines(text);
      while (lineIndex + 1 < lines.length && lines[lineIndex + 1]!.start <= match.index)
        lineIndex++;
      const spanEnd = findCodeSpanEnd(text, match.index, spanTicks.length, lines, lineIndex);
      if (spanEnd !== -1) pattern.lastIndex = spanEnd;
      continue;
    }
    const parsed = links.get(match.index);
    let href =
      match.groups?.angleHref ?? match.groups?.href ?? match.groups?.autolink ?? match.groups?.bare;
    if (parsed) ({ href, end: pattern.lastIndex } = parsed);
    else if (match.groups?.customHref)
      ({ href, end: pattern.lastIndex } = readDestination(markdown, match));
    else if (match.groups?.siteHref !== undefined)
      pattern.lastIndex = readDestination(markdown, match).end;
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

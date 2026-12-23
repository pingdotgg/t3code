import type { Element, ElementContent, Root, Text } from "hast";
import {
  init as initWords,
  renderToHtml as wordsRenderToHtml,
  type RenderOptions as WordsRenderOptions,
} from "@pierre/words/core";
import wordsWasm from "@pierre/words/wasm";
import { decodeHTML, decodeHTMLAttribute } from "entities";
import { find, html as htmlSchema, svg as svgSchema } from "property-information";
import { resolveCodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { resolveCodexFileCitationLink } from "@t3tools/shared/codexFileCitations";
import { blankCodexQuestionFences } from "@t3tools/shared/codexQuestionBlocks";
import type { ReferenceAutolink } from "@t3tools/client-runtime/source-control-clients";
import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { resolveChangeRequestMediaUrl } from "@t3tools/client-runtime/pull-request-references";
import {
  dedentIndentedCode,
  expandIndentedCodeTabs,
} from "@t3tools/shared/markdownListIndentation";
import { taskListMarkerOffset } from "@t3tools/shared/markdownTaskEdits";
import {
  GITHUB_ALERT_MARKER,
  GITHUB_ALERT_MARKER_PREFIX,
} from "@t3tools/shared/markdownGithubAlerts";
import { parseUrl } from "@t3tools/shared/url";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import { absoluteFilePathMatches, literalFileLinkLabel } from "@t3tools/shared/markdownLinks";
import {
  rehypeNormalizeLocalFileLinks,
  rehypePreserveImageSourceMeta,
  sanitizeChatHast,
} from "@t3tools/shared/markdownHast";

import { rehypeChipPunctuation } from "../components/chat/markdownChipPunctuation";
import { rehypeHeadingIds } from "../components/chat/markdownFragments";
import { rehypeTextDirection } from "../components/chat/markdownTextDirection";
import { setBareLinkMeasure } from "@t3tools/shared/markdownClipboard";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";

/** What a kind of message adds to chat Markdown. Pass a stable object: renderers cache by it. */
export interface MarkdownExtensions {
  /**
   * A sent user message: a single `~` stays text, and a written list number that breaks the
   * sequence stays, so the bubble shows what the composer showed.
   */
  readonly userMessage?: boolean;
  /** Spaces typed at the start of a line show, as the composer showed them (keepLeadingWhitespace). */
  readonly leadingWhitespace?: boolean;
  /** A saved file's Markdown, which must not load URLs or act: links, images and HTML are text. */
  readonly inert?: boolean;
  /**
   * The whole message flattened to one line of text and math, or `fallback` when empty.
   * `html: "text"` shows raw HTML as its source instead of dropping it.
   */
  readonly preview?: {
    readonly fallback: string;
    readonly maxLength: number;
    readonly html?: "text";
  };
  /** A change request's body: root-relative media resolve on its host, and references link. */
  readonly changeRequest?: {
    readonly provider: string;
    readonly url: string;
    readonly autolinks: ((text: string) => ReadonlyArray<ReferenceAutolink>) | null;
  };
  /** An issue's body: root-relative media resolve on its host, with no other forge formatting. */
  readonly mediaPage?: { readonly provider: string; readonly url: string };
  /** Expand GitHub `:alias:` emoji shortcodes in prose outside code. */
  readonly githubEmoji?: boolean;
  /**
   * Chunked Markdown footnote rendering mode:
   * - `"omit"` hides the per-chunk `<section data-footnotes>`.
   * - `"omit-seeded"` also strips the synthetic leading `<p>` used to seed prior footnote numbers.
   * - `"only"` keeps only the `<section data-footnotes>` element.
   */
  readonly footnotes?: "omit" | "omit-seeded" | "only";
}

export interface WordsHastOptions {
  /** `$…$`, `$$…$$` and `math` code blocks render as SVG. */
  readonly math: boolean;
  /** Soft line breaks render as `<br>`, as remark-breaks does. */
  readonly breaks: boolean;
  /** Raw HTML shows as the text it was written as. */
  readonly escapeHtml: boolean;
  /** `★ Insight ───` blocks render as insight callouts. */
  readonly insights: boolean;
  /** An agent's reply: a Codex question block that ends it renders without its `:::` lines. */
  readonly questions?: boolean;
  readonly localFileLinks?: boolean;
  /** Find is open: formulas carry the text the server searches, which costs a second parse. */
  readonly mathSearch?: boolean;
  readonly extensions: MarkdownExtensions;
}

const CODEX_DIRECTIVES = ["codex-file-citation", "codex-followup", "artifact-template"];

const RAW_HEADING = /<h[12][\s/>]/i;
const HEADING = /^h[1-6]$/;
const VOID = new Set("area base br col embed hr img input link meta source track wbr".split(" "));

// Unlike CommonMark, an HTML parser keeps `=` in an unquoted attribute value (`src=a.png?size=2`).
// As in an HTML parser, an attribute can follow a quoted value directly, and a `/` after a space
// or quote that does not end the tag (`<img src="a" / >`) separates attributes like a space.
const TAG =
  /<(\/?)([a-zA-Z][\w:-]*)((?:(?:(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))+|(?<=["']))[^\t\n\f\r "'>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'<>`]+))?)*)(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))*(\/?)>|<!--(?:-?>|[\s\S]*?-->)|<![^>]*>|<\?[\s\S]*?\?>/g;
const ATTRIBUTE =
  /([^\t\n\f\r "'>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>`]+)))?/g;

// Start tags an HTML parser closes an open `<p>` for, and the elements that scope that search.
const CLOSES_PARAGRAPH = new Set(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp dd dt".split(
    " ",
  ),
);
const PARAGRAPH_SCOPE = new Set([
  "applet",
  "caption",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
  "button",
]);
// HTML special elements stop implicit list item closing, except address, div, and p.
const LIST_ITEM_SCOPE = new Set(
  "applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input li link listing main marquee menu meta nav noembed noframes noscript object ol param plaintext pre script search section select source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp".split(
    " ",
  ),
);

// What a new ruby base or annotation container, or else a new reading or bracket, closes.
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
const RUBY_READINGS = new Set(["rb", "rp", "rt"]);
const isRuby = (node: Root | Element) => node.type === "element" && node.tagName === "ruby";

// Where implicit cell and row closing stops, so a table inside a cell keeps its own.
const TABLE_SCOPE = new Set(["table", "tbody", "thead", "tfoot", "tr"]);
const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"]);
// A caption or column group left open closes at the next row, cell or table part, as in HTML.
const CAPTION_AND_COLGROUP = new Set(["caption", "colgroup"]);
const TABLE_PARTS = new Set("caption col colgroup tbody td tfoot th thead tr".split(" "));

type RenderOptions = Omit<WordsRenderOptions, "frontmatter">;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

let wordsInitAttempted = false;

function renderToHtml(markdown: string, options: RenderOptions, fallback = markdown): Uint8Array {
  // Compiled on the first render, not at startup. Browsers can disable WebAssembly (JIT off by
  // policy, CSP); the render below then throws and falls back.
  if (!wordsInitAttempted) {
    wordsInitAttempted = true;
    try {
      initWords(new WebAssembly.Module(wordsWasm));
    } catch {}
  }
  try {
    return wordsRenderToHtml(markdown, options);
  } catch {
    return encoder.encode(
      `<p>${fallback.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\n", "<br>")}</p>`,
    );
  }
}

const decode = (value: string) => (value.includes("&") ? decodeHTML(value) : value);

function properties(source: string | undefined, inSvg: boolean): Element["properties"] {
  const result: Element["properties"] = {};
  if (!source) return result;
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1]!;
    const info = find(inSvg ? svgSchema : htmlSchema, inSvg ? name : name.toLowerCase());
    if (Object.hasOwn(result, info.property)) continue;
    const raw = match[2] ?? match[3] ?? match[4];
    if (raw === undefined) {
      result[info.property] = info.boolean || info.overloadedBoolean ? true : "";
      continue;
    }
    // Attribute values decode as attributes: `&copy=` in a query stays as written.
    const value = raw.includes("&") ? decodeHTMLAttribute(raw) : raw;
    result[info.property] =
      info.spaceSeparated || info.commaSeparated
        ? value.split(info.commaSeparated ? "," : /\s+/).filter(Boolean)
        : info.boolean
          ? true
          : value;
  }
  return result;
}

interface Tokenized {
  readonly root: Root;
  /** Elements with a `data-sourcepos`, which raw HTML can write too. */
  readonly positioned: Element[];
  /** `<br />` elements followed by `\n`; raw `<br />\n` can match this shape until filtered. */
  readonly hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }>;
}

const markdownHardBreaks = new WeakSet<Element>();

/** Whether `node` is a Markdown hard line break from Words, not a raw HTML `<br>`. */
export function isMarkdownHardBreak(node: ElementContent | undefined): boolean {
  return node?.type === "element" && markdownHardBreaks.has(node);
}

const escapedAlertQuotes = new WeakSet<Element>();

/** Whether `quote` opens with an alert marker its source escaped or entity-encoded. */
export function isEscapedAlertQuote(quote: Element): boolean {
  return escapedAlertQuotes.has(quote);
}

const WRITTEN_ALERT_MARKER = /(?<!\\)\[!(?=(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])/gi;

// A loop, not recursion: raw HTML can nest deeper than the call stack.
function blockquotes(root: Root): Element[] {
  const found: Element[] = [];
  const pending: Array<Root | Element> = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "element" && node.tagName === "blockquote") found.push(node);
    for (let index = node.children.length - 1; index >= 0; index--) {
      const child = node.children[index]!;
      if (child.type === "element") pending.push(child);
    }
  }
  return found;
}

function opensWithAlertMarker(quote: Element): boolean {
  const paragraph = quote.children.find((child) => child.type === "element");
  const first = paragraph?.tagName === "p" ? paragraph.children[0] : undefined;
  return first?.type === "text" && GITHUB_ALERT_MARKER_PREFIX.test(first.value);
}

/**
 * Hast for Words' HTML. Its own markup is well formed; raw HTML closes where its end tags say,
 * and is sanitized afterwards, so a misnested tag can only change structure, never safety.
 */
function tokenize(
  html: string,
  offsetOf: (byte: number) => number,
  rawBreakTag?: string,
): Tokenized {
  const root: Root = { type: "root", children: [] };
  const positioned: Element[] = [];
  const hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }> = [];
  const stack: Array<Root | Element> = [root];
  let svgDepth = 0;
  let last = 0;
  // rehypePreserveBareAnchorPlaceholders: an `<a>` with no attributes that never closes is text.
  // One that does close also closed the attributed anchor it opened in (`nested`), as `<a>` does.
  const anchors: Array<{
    element: Element;
    parent: Root | Element;
    tag: string;
    nested: boolean;
  } | null> = [];
  // Where `anchors` holds attributed ones (`null`), so finding the last is not a scan.
  const links: number[] = [];
  const popAnchor = () => {
    const anchor = anchors.pop();
    if (links.at(-1) === anchors.length) links.pop();
    return anchor;
  };
  // Bare anchors never closed, or closed by a later attributed one: each opening tag stays as text.
  const unclosed = new Map<Element, { tag: string; parent: Root | Element }>();
  // The attributed anchor opened last, which the next attributed `<a>` closes.
  let link: Element | undefined;
  const text = (end: number) => {
    if (end <= last) return;
    const parent = stack.at(-1)!;
    const value = decode(html.slice(last, end));
    const previous = parent.children.at(-1);
    if (previous?.type === "text") previous.value += value;
    else parent.children.push({ type: "text", value } as Text);
  };
  for (const match of html.matchAll(TAG)) {
    text(match.index);
    last = match.index + match[0].length;
    const tagName = match[2]?.toLowerCase();
    if (!tagName) continue;
    // An HTML parser reads `</br>` as `<br>`, without its attributes.
    const endBreak = Boolean(match[1]) && tagName === "br" && svgDepth === 0;
    if (match[1] && !endBreak) {
      const anchor = tagName === "a" ? popAnchor() : undefined;
      if (tagName === "p" && openParagraph(stack) < 0) {
        // A stray `</p>` is an empty paragraph to an HTML parser.
        (stack.at(-1)!.children as ElementContent[]).push({
          type: "element",
          tagName: "p",
          properties: {},
          children: [],
        });
        continue;
      }
      // Any heading end tag closes the open heading, as `<h2>Title</h3>` does in an HTML parser.
      const heading = HEADING.test(tagName);
      const at = stack.findLastIndex(
        (node) =>
          node.type === "element" &&
          (node.tagName === tagName || (heading && HEADING.test(node.tagName))),
      );
      if (at > 0) {
        for (let index = at; index < stack.length; index++) {
          if ((stack[index] as Element).tagName === "svg") svgDepth--;
        }
        stack.length = at;
      }
      if (anchor?.nested) {
        popAnchor();
        const outer = stack.findLastIndex(
          (node) => node.type === "element" && node.tagName === "a",
        );
        if (outer > 0) {
          stack.length = outer;
          anchor.parent.children.splice(anchor.parent.children.indexOf(anchor.element), 1);
          (stack.at(-1)!.children as ElementContent[]).push(anchor.element);
        }
      }
      continue;
    }
    const inSvg = svgDepth > 0 || tagName === "svg";
    // Table parts outside a table are ignored, as in an HTML parser; keeping them traps </p>.
    if (
      !inSvg &&
      TABLE_PARTS.has(tagName) &&
      !stack.some((node) => node.type === "element" && node.tagName === "table")
    ) {
      continue;
    }
    if (!inSvg && (tagName === "li" || tagName === "dd" || tagName === "dt")) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (tagName === "li" ? openTag === "li" : openTag === "dd" || openTag === "dt") {
          stack.length = index;
          break;
        }
        if (LIST_ITEM_SCOPE.has(openTag)) break;
      }
    }
    // A new cell closes the open cell and a new row the open row, as an HTML parser does.
    if (!inSvg && (tagName === "td" || tagName === "th" || tagName === "tr")) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (tagName === "tr" ? openTag === "tr" : openTag === "td" || openTag === "th") {
          stack.length = index;
          break;
        }
        if (CAPTION_AND_COLGROUP.has(openTag)) stack.length = index;
        if (TABLE_SCOPE.has(openTag) || CAPTION_AND_COLGROUP.has(openTag)) break;
      }
    }
    // A new section, caption or column group closes the open section, row and cell in its table.
    if (!inSvg && (TABLE_SECTIONS.has(tagName) || CAPTION_AND_COLGROUP.has(tagName))) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (TABLE_SECTIONS.has(openTag)) stack.length = index;
        // Rows written straight in the table sat in an implicit section, which this closes too.
        else if (openTag === "table") stack.length = index + 1;
        if (TABLE_SECTIONS.has(openTag) || openTag === "table") break;
      }
    }
    // A ruby base, reading or bracket ends the open one inside its ruby, as an HTML parser does.
    if (!inSvg && RUBY_PARTS.has(tagName) && stack.some(isRuby)) {
      const parts = tagName === "rb" || tagName === "rtc" ? RUBY_PARTS : RUBY_READINGS;
      while (parts.has((stack.at(-1) as Element).tagName)) stack.pop();
    }
    if (!inSvg && CLOSES_PARAGRAPH.has(tagName)) {
      const paragraph = openParagraph(stack);
      if (paragraph > 0) stack.length = paragraph;
    }
    // A heading start tag closes the heading it opens in, as `<h1>Title<h2>` does in an HTML parser.
    const current = stack.at(-1)!;
    if (!inSvg && HEADING.test(tagName) && current.type === "element") {
      if (HEADING.test(current.tagName)) stack.length--;
    }
    const attributed = !endBreak && Boolean(match[3]?.trim());
    const outer = !inSvg && attributed && tagName === "a" ? (links.pop() ?? -1) : -1;
    if (outer >= 0) {
      // Bare anchors opened inside the attributed one close with it and stay text.
      for (const anchor of anchors.splice(outer)) {
        if (anchor) unclosed.set(anchor.element, anchor);
      }
      const at = link ? stack.indexOf(link) : -1;
      if (at > 0) stack.length = at;
    }
    const element: Element = {
      type: "element",
      // SVG keeps its children's camelCase names; the svg element itself is `svg` in any case.
      tagName: inSvg && tagName !== "svg" ? match[2]! : tagName,
      properties: properties(endBreak ? undefined : match[3], inSvg),
      children: [],
    };
    const sourcepos = element.properties.dataSourcepos;
    if (typeof sourcepos === "string") {
      delete element.properties.dataSourcepos;
      const [start, end] = sourcepos.split("-").map((byte) => offsetOf(Number(byte)));
      element.position = {
        start: { line: 1, column: start! + 1, offset: start! },
        end: { line: 1, column: end! + 1, offset: end! },
      };
      positioned.push(element);
    }
    const parent = stack.at(-1)!;
    (parent.children as ElementContent[]).push(element);
    if (
      !inSvg &&
      !endBreak &&
      tagName === "br" &&
      html[last] === "\n" &&
      (match[0] === "<br />" || (rawBreakTag !== undefined && match[0] === rawBreakTag))
    ) {
      hardBreaks.push({ element, raw: match[0] !== "<br />" });
    }
    if (tagName === "a") {
      if (attributed && !inSvg) link = element;
      if (attributed) links.push(anchors.length);
      anchors.push(
        attributed ? null : { element, parent, tag: match[0], nested: anchors.at(-1) === null },
      );
    }
    // The HTML parser ignores `/>` on elements that are not void, such as `<a/>`.
    if (!VOID.has(tagName) && (!match[4] || !inSvg)) {
      stack.push(element);
      if (tagName === "svg") svgDepth++;
    }
    // An HTML parser drops the line ending right after `<pre>` and `<listing>`.
    if (!inSvg && (tagName === "pre" || tagName === "listing")) {
      last += /^(?:\r\n?|\n)/.exec(html.slice(last, last + 2))?.[0].length ?? 0;
    }
  }
  text(html.length);
  for (const anchor of anchors) {
    if (anchor) unclosed.set(anchor.element, anchor);
  }
  // One pass per outermost placeholder, so a long chain of them moves each child once.
  for (const [element, { tag, parent }] of unclosed) {
    if (parent.type === "element" && unclosed.has(parent)) continue;
    const flat: ElementContent[] = [{ type: "text", value: tag }];
    const pending = element.children.toReversed();
    element.children = [];
    for (let node = pending.pop(); node; node = pending.pop()) {
      const nested = node.type === "element" ? unclosed.get(node) : undefined;
      if (node.type !== "element" || !nested) {
        flat.push(node);
        continue;
      }
      flat.push({ type: "text", value: nested.tag });
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]!);
      }
      node.children = [];
    }
    const siblings = parent.children as ElementContent[];
    const at = siblings.indexOf(element);
    // Not `splice(...flat)`: a long chain passes more arguments than a call allows.
    if (at >= 0) parent.children = siblings.slice(0, at).concat(flat, siblings.slice(at + 1));
  }
  normalizeRawTables(root);
  // Words ends each block with a newline; hast from remark has none after the last.
  const end = root.children.at(-1);
  if (end?.type === "text") {
    end.value = end.value.replace(/\n$/, "");
    if (end.value.trim() === "") root.children.pop();
  }
  return { root, positioned, hardBreaks };
}

const positionKey = (node: Element) =>
  `${node.tagName.toLowerCase()}:${node.position!.start.offset}-${node.position!.end.offset}`;

/**
 * Words marks neither an underlined heading nor a raw HTML one, so a raw one shows as a heading
 * that escaping the source's HTML takes away or changes.
 */
function hasRawHeading(source: string, options: RenderOptions): boolean {
  if (options.escapeHtml || options.skipHtml || !RAW_HEADING.test(source)) return false;
  const headings = (node: Root | Element): string[] =>
    node.children.flatMap((child) =>
      child.type !== "element"
        ? []
        : child.tagName === "h1" || child.tagName === "h2"
          ? [child.tagName]
          : headings(child),
    );
  const raw = headings(parse(source, options)).join();
  return raw !== headings(parse(source, { ...options, escapeHtml: true })).join();
}

/**
 * Words' HTML for `markdown` as hast. A position marks what Words generated, so raw HTML that
 * writes its own `data-sourcepos` keeps none: Words' elements are those it also writes with raw
 * HTML escaped, and a range claimed more often than that is trusted for none of its claimants.
 */
function parse(markdown: string, options: RenderOptions): Root {
  const offsetOf = utf16Offsets(markdown);
  const render = (escapeHtml?: true) =>
    tokenize(
      decoder.decode(
        renderToHtml(markdown, {
          ...options,
          ...(escapeHtml ? { escapeHtml } : {}),
          sourcePositions: true,
        }),
      ),
      offsetOf,
    );
  const { root, positioned, hardBreaks } = render();
  // Only alert detection asks which breaks are Markdown's, so skip the probe render without a marker.
  if (hardBreaks.length > 0 && markdown.includes("[!")) {
    if (options.escapeHtml || options.skipHtml || !markdown.includes("<br />")) {
      for (const { element } of hardBreaks) markdownHardBreaks.add(element);
    } else {
      const rawBreakTag = `<br data-t3-raw-br-${Math.random().toString(36).slice(2)} />`;
      const probed = tokenize(
        decoder.decode(
          renderToHtml(
            markdown.replaceAll("<br />", rawBreakTag),
            { ...options, sourcePositions: true },
            markdown,
          ),
        ),
        offsetOf,
        rawBreakTag,
      ).hardBreaks;
      for (let index = 0; index < hardBreaks.length; index++) {
        if (probed[index]?.raw === false) markdownHardBreaks.add(hardBreaks[index]!.element);
      }
    }
  }
  const quotes = markdown.includes(">") ? blockquotes(root) : [];
  if (quotes.some(opensWithAlertMarker)) {
    // Escaped and entity-written markers render as the same text. Respelling each marker written
    // as is leaves the block structure alone, so a quote still showing one got it from an escape.
    const probed = blockquotes(
      tokenize(
        decoder.decode(
          renderToHtml(markdown.replace(WRITTEN_ALERT_MARKER, "[\uE000"), {
            ...options,
            sourcePositions: true,
          }),
        ),
        offsetOf,
      ).root,
    );
    quotes.forEach((quote, index) => {
      const twin = probed[index];
      if (twin && opensWithAlertMarker(twin) && opensWithAlertMarker(quote))
        escapedAlertQuotes.add(quote);
    });
  }
  if (!options.escapeHtml && !options.skipHtml && /data-sourcepos/i.test(markdown)) {
    verifyPositions(positioned, render(true).positioned);
  }
  if (options.math && markdown.includes("$")) {
    for (const node of positioned) {
      if (node.tagName !== "a" || !node.position || typeof node.properties.href !== "string")
        continue;
      const value = literalFileLinkLabel(markdown, node.properties.href, node.children);
      if (value !== null) node.children = [{ type: "text", value }];
    }
  }
  return root;
}

function verifyPositions(positioned: Element[], escaped: Element[]) {
  const generated = new Map<string, number>();
  for (const node of escaped) {
    const key = positionKey(node);
    generated.set(key, (generated.get(key) ?? 0) + 1);
  }
  const claimed = new Map<string, number>();
  for (const node of positioned) {
    const key = positionKey(node);
    claimed.set(key, (claimed.get(key) ?? 0) + 1);
  }
  for (const node of positioned) {
    const key = positionKey(node);
    if (claimed.get(key)! > (generated.get(key) ?? 0)) delete node.position;
  }
}

/** The stack index of the `<p>` an HTML parser would close, or -1 when none is in scope. */
function openParagraph(stack: ReadonlyArray<Root | Element>): number {
  for (let index = stack.length - 1; index > 0; index--) {
    const tagName = (stack[index] as Element).tagName;
    if (tagName === "p") return index;
    if (PARAGRAPH_SCOPE.has(tagName)) return -1;
  }
  return -1;
}

/** parse5 puts a raw HTML table's rows in a `<tbody>`; Words' own tables start with `<thead>`. */
function normalizeRawTables(root: Root) {
  // A loop, not recursion: raw HTML can nest deeper than the call stack.
  const pending: Array<Root | Element> = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    for (const child of node.children) if (child.type === "element") pending.push(child);
    if (node.type === "element" && node.tagName === "table") normalizeRawTable(node);
  }
}

function normalizeRawTable(node: Element) {
  const first = node.children.findIndex((child) => isElement(child, "tr"));
  if (first < 0) return;
  const children = node.children.slice(0, first);
  let rows: ElementContent[] | undefined;
  for (const child of node.children.slice(first)) {
    if (isElement(child, "tr")) {
      if (!rows) {
        rows = [];
        children.push({ type: "element", tagName: "tbody", properties: {}, children: rows });
      }
      rows.push(child);
    } else if (rows && child.type === "text" && /^[\t\n\f\r ]*$/.test(child.value)) {
      rows.push(child);
    } else {
      rows = undefined;
      children.push(child);
    }
  }
  node.children = children;
}

// Words leaves these raw in Markdown destinations, where micromark percent-encodes them.
const UNSAFE_URL_CHARACTERS = /[\\[\]`{}|^"<> ]/g;
const normalizeUri = (value: string) =>
  value.replace(UNSAFE_URL_CHARACTERS, (character) => encodeURIComponent(character));

// Words also escapes the brackets delimiting an IPv6 host. Restore only those, not URL data.
const restoreIpv6Host = (href: string) => {
  const restored = href.replace(
    /^(https?:\/\/)%5B([\da-f:.]+)%5D(?=(?::\d+)?(?:[/?#]|$))/i,
    "$1[$2]",
  );
  return restored !== href && parseUrl(restored) ? restored : href;
};

const windowsPath = (url: string) => {
  const path = url.replace(/%5C/gi, "\\");
  return /^[A-Za-z]:[\\/]/.test(path) ? path : undefined;
};

const normalizeDriveSegment = (value: string) => {
  const escaped = value.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
  try {
    decodeURIComponent(escaped);
    return normalizeUri(escaped);
  } catch {
    return normalizeUri(value.replaceAll("%", "%25"));
  }
};

const driveFileUrl = (path: string) =>
  `file:///${path
    .replaceAll("\\", "/")
    .split(/([?#])/)
    .map(normalizeDriveSegment)
    .join("")}`;

const isElement = (node: unknown, tagName?: string): node is Element =>
  (node as Element | undefined)?.type === "element" &&
  (tagName === undefined || (node as Element).tagName === tagName);

const isElementNode = (node: ElementContent): node is Element => node.type === "element";

const isMarkdownImage = (node: unknown): boolean =>
  (isElement(node, "img") && node.position !== undefined) ||
  (isElement(node, "a") &&
    node.position !== undefined &&
    node.children.length === 1 &&
    isMarkdownImage(node.children[0]));

const BREAK: ElementContent = { type: "element", tagName: "br", properties: {}, children: [] };

// Words' math: these elements and presentation attributes, and no links or handlers.
const MATH_ELEMENTS = new Set(["svg", "g", "text", "tspan", "rect", "path"]);
const MATH_PROPERTIES = new Set([
  "xmlns",
  "width",
  "height",
  "viewBox",
  "fill",
  "fontFamily",
  "fontSize",
  "fontStyle",
  "fontWeight",
  "role",
  "ariaLabel",
  "x",
  "y",
  "dx",
  "dy",
  "d",
  "transform",
  "stroke",
  "strokeWidth",
  "textAnchor",
]);
const MATH_STYLE = /^(?:display|vertical-align|overflow|margin|white-space)$/;

function sanitizeMath(node: Element): Element | null {
  if (!MATH_ELEMENTS.has(node.tagName)) return null;
  const properties: Element["properties"] = {};
  for (const [key, value] of Object.entries(node.properties)) {
    if (MATH_PROPERTIES.has(key)) properties[key] = value;
  }
  if (typeof node.properties.style === "string") {
    const style = node.properties.style
      .split(";")
      .filter((rule) => MATH_STYLE.test(rule.split(":")[0]!.trim()))
      .join(";");
    if (style) properties.style = style;
  }
  const children: ElementContent[] = [];
  for (const child of node.children) {
    if (child.type === "text") children.push(child);
    else if (child.type === "element") {
      const clean = sanitizeMath(child);
      if (clean) children.push(clean);
    }
  }
  return { ...node, properties, children };
}

interface StashedMath {
  readonly svg: Element;
  searchText: string;
}

interface Walk {
  /** Words' hast for more Markdown, rendered with the same options. */
  readonly render: (markdown: string) => Root;
  /** Reference definitions for re-rendering `markdown`; its own come first, as the first one wins. */
  readonly definitions: (markdown: string) => string;
  readonly source: string;
  readonly options: WordsHastOptions;
  readonly renderOptions: RenderOptions;
  readonly mathEnabled: boolean;
  readonly math: Map<string, StashedMath>;
  readonly mathEntries: StashedMath[];
  /** A per-render id prefix for math placeholders, which authored ids cannot share. */
  readonly mathKey: string;
  /** What insightSource opened each insight block with, when it opened any. */
  readonly insightMarker: RegExp | null;
  /** Soft breaks apply to headings: breaks are on and every heading is Markdown, not raw HTML. */
  readonly breakHeadings: boolean;
}

/** UTF-16 offsets for the UTF-8 byte offsets in Words' `data-sourcepos`. */
function utf16Offsets(source: string): (byte: number) => number {
  if (!/[^\x00-\x7f]/.test(source)) return (byte) => byte;
  const offsets: number[] = [];
  for (let index = 0; index < source.length; index++) {
    const code = source.codePointAt(index)!;
    const bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    for (let byte = 0; byte < bytes; byte++) offsets.push(index);
    if (code >= 0x10000) index++;
  }
  offsets.push(source.length);
  return (byte) => offsets[byte] ?? source.length;
}

const sourceOf = (node: Element, source: string) =>
  node.position ? source.slice(node.position.start.offset, node.position.end.offset) : "";

const textOf = (node: ElementContent): string =>
  node.type === "text"
    ? node.value
    : node.type === "element"
      ? node.children.map(textOf).join("")
      : "";

/** A directive's attributes, as strings; anything else Words would never write reads as none. */
function directiveAttributes(node: Element): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(node.properties.dataAttributes ?? "{}"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** remarkCodexDirectives: what a directive Words parsed becomes, as the remark plugin builds it. */
function codexDirective(node: Element, walk: Walk, inLink: boolean): ElementContent {
  const name = node.properties.dataDirective;
  const attributes = directiveAttributes(node);
  const asText = (): ElementContent => {
    const value: ElementContent = { type: "text", value: sourceOf(node, walk.source) };
    return node.tagName === "div"
      ? { type: "element", tagName: "p", properties: {}, children: [value] }
      : value;
  };
  if (name === "codex-file-citation") {
    const citation = resolveCodexFileCitationLink(attributes);
    if (!citation || inLink) return asText();
    return {
      type: "element",
      tagName: "a",
      properties: { href: citation.href },
      children: [{ type: "text", value: citation.label }],
      ...(node.position ? { position: node.position } : {}),
    };
  }
  if (name === "codex-followup") {
    if (!attributes.prompt?.trim() || !node.children.map(textOf).join("").trim()) return asText();
    return { type: "element", tagName: "span", properties: {}, children: node.children };
  }
  const template = resolveCodexArtifactTemplate(attributes);
  if (!template) return asText();
  return {
    type: "element",
    tagName: "div",
    properties: {
      dataCodexArtifactTemplate: "true",
      dataArtifactKind: template.artifactKind,
      dataDisplayName: template.displayName,
      ...(template.galleryKind === undefined ? {} : { dataGalleryKind: template.galleryKind }),
      dataSkillDirectory: template.skillDirectory,
      dataSkillName: template.skillName,
    },
    children: [],
  };
}

const INLINE_PREFIX = "t3-markdown-inline-prefix ";

function stripPositions(node: ElementContent) {
  delete node.position;
  if (node.type === "element") node.children.forEach(stripPositions);
}

interface RecoveredLineMap {
  readonly srcStart: number;
  readonly srcEnd: number;
  readonly origStart: number;
}

function buildRecoveredOffsetMap(
  expanded: string,
  dedented: string,
  prefixLength: number,
  walkSource: string,
  codeStart: number,
  codeEnd: number,
): RecoveredLineMap[] | null {
  const expandedTrimmed = expanded.endsWith("\n") ? expanded.slice(0, -1) : expanded;
  const indent = /^ */.exec(expandedTrimmed)![0].length;
  if (indent === 0) return null;
  const expandedLines = expandedTrimmed.split("\n");
  const dedentedLines = dedented.split("\n");
  const origLines: Array<{ start: number; end: number }> = [];
  let cursor = codeStart;
  while (origLines.length < dedentedLines.length) {
    let end = cursor;
    while (end < codeEnd && walkSource[end] !== "\n" && walkSource[end] !== "\r") end++;
    origLines.push({ start: cursor, end });
    if (end >= codeEnd) break;
    cursor = walkSource[end] === "\r" && walkSource[end + 1] === "\n" ? end + 2 : end + 1;
  }
  if (origLines.length < dedentedLines.length) return null;
  const map: RecoveredLineMap[] = [];
  let srcCursor = prefixLength;
  for (let index = 0; index < dedentedLines.length; index++) {
    const dedentedLine = dedentedLines[index]!;
    const expandedLine = expandedLines[index];
    const origLine = origLines[index]!;
    if (expandedLine === undefined) return null;
    if (dedentedLine.length > 0) {
      const leadingStripped = Math.min(indent, /^ */.exec(expandedLine)![0].length);
      const origStart = origLine.end - (expandedLine.length - leadingStripped);
      if (
        origStart < origLine.start ||
        origStart + dedentedLine.length > origLine.end ||
        walkSource.slice(origStart, origStart + dedentedLine.length) !== dedentedLine
      ) {
        return null;
      }
      map.push({ srcStart: srcCursor, srcEnd: srcCursor + dedentedLine.length, origStart });
    }
    srcCursor += dedentedLine.length + 1;
  }
  return map;
}

function mapRecoveredOffset(map: readonly RecoveredLineMap[], offset: number): number | null {
  let low = 0;
  let high = map.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const line = map[mid]!;
    if (offset < line.srcStart) high = mid - 1;
    else if (offset > line.srcEnd) low = mid + 1;
    else return line.origStart + (offset - line.srcStart);
  }
  return null;
}

function collectIgnoredBlankLineRanges(
  node: Root | Element,
  ranges: Array<readonly [number, number]>,
): void {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.tagName === "pre" && child.position) {
      ranges.push([child.position.start.offset!, child.position.end.offset!]);
      continue;
    }
    if (child.tagName === "ul" || child.tagName === "ol") {
      const items = child.children.filter((part): part is Element => isElement(part, "li"));
      const firstStart = items[0]?.position?.start.offset;
      const lastEnd = items.at(-1)?.position?.end.offset;
      if (firstStart !== undefined && lastEnd !== undefined) {
        ranges.push([firstStart, lastEnd]);
        continue;
      }
    }
    collectIgnoredBlankLineRanges(child, ranges);
  }
}

function isRecoveredLoose(
  blocks: readonly ElementContent[],
  source: string,
  prefixLength: number,
  ignoredRanges: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (blocks.length < 2) return false;
  let offset = prefixLength;
  while (offset < source.length) {
    let lineEnd = offset;
    while (lineEnd < source.length && source[lineEnd] !== "\n" && source[lineEnd] !== "\r") {
      lineEnd++;
    }
    if (
      offset > prefixLength &&
      lineEnd < source.length &&
      /^[ \t]*$/.test(source.slice(offset, lineEnd)) &&
      !ignoredRanges.some(([start, end]) => start <= offset && lineEnd <= end)
    ) {
      return true;
    }
    if (lineEnd >= source.length) break;
    offset = source[lineEnd] === "\r" && source[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1;
  }
  return false;
}

function hasBlankLineAfterRecoveredCode(
  item: Element,
  codeIndex: number,
  walkSource: string,
  codeEnd: number | undefined,
): boolean {
  if (codeEnd === undefined) return false;
  const nextBlock = item.children.slice(codeIndex + 1).find(isElementNode);
  if (!nextBlock) return false;
  const nextStart =
    nextBlock.position?.start.offset ??
    (isElement(nextBlock, "ul") || isElement(nextBlock, "ol")
      ? nextBlock.children.find(isElementNode)?.position?.start.offset
      : undefined);
  if (nextStart !== undefined) {
    return /(?:\r\n|\r(?!\n)|\n)[ \t>]*[\r\n]/.test(walkSource.slice(codeEnd, nextStart));
  }
  return /^[ \t]*(?:\r\n|\r(?!\n)|\n)[ \t>]*[\r\n]/.test(walkSource.slice(codeEnd));
}

function wrapInlineRunsInParagraphs(item: Element) {
  const next: ElementContent[] = [];
  let inline: ElementContent[] = [];
  const flush = () => {
    if (inline.length === 0) return;
    const hasContent = inline.some((node) => node.type !== "text" || node.value.trim() !== "");
    if (!hasContent) {
      next.push(...inline);
      inline = [];
      return;
    }
    const first = inline[0];
    if (first?.type === "text") {
      const trimmed = first.value.replace(/^[ \t\r\n]+/, "");
      if (trimmed !== first.value) {
        const lead = first.value.slice(0, first.value.length - trimmed.length);
        if (lead) next.push({ type: "text", value: lead });
        if (trimmed) inline[0] = { ...first, value: trimmed };
        else inline.shift();
      }
    }
    const last = inline.at(-1);
    let trail = "";
    if (last?.type === "text") {
      const trimmed = last.value.replace(/[ \t\r\n]+$/, "");
      if (trimmed !== last.value) {
        trail = last.value.slice(trimmed.length);
        if (trimmed) inline[inline.length - 1] = { ...last, value: trimmed };
        else inline.pop();
      }
    }
    if (inline.length > 0) {
      next.push({ type: "element", tagName: "p", properties: {}, children: inline });
    }
    if (trail) next.push({ type: "text", value: trail });
    inline = [];
  };
  for (const child of item.children) {
    if (isBlockElement(child)) {
      flush();
      next.push(child);
    } else {
      inline.push(child);
    }
  }
  flush();
  item.children = next;
}

/**
 * remarkNormalizeListItemIndentation: four spaces after a list marker make indented code, but
 * agents mean wide indentation, so code starting on the marker's line is Markdown again.
 */
function recoverIndentedCode(
  item: Element,
  loose: () => boolean,
  walk: Walk,
  inLink: boolean,
  inCode: boolean,
): "tight" | "loose" | false {
  const code = item.children.find((child) => child.type === "element");
  const start = code?.position?.start.offset;
  const codeEnd = code?.position?.end.offset;
  const itemStart = item.position?.start.offset;
  if (!isElement(code, "pre") || start === undefined || itemStart === undefined) return false;
  const rawValue = textOf(code);
  if (!/^[\t ]/.test(rawValue)) return false;
  if (/[\r\n]/.test(walk.source.slice(itemStart, start)) || /[`~]/.test(walk.source[start]!)) {
    return false;
  }
  const expanded = expandIndentedCodeTabs(rawValue, walk.source, itemStart);
  const value = dedentIndentedCode(expanded);
  // The prefix keeps block syntax at the start, such as `#`, from opening a block.
  const prefix = `${walk.definitions(value)}${INLINE_PREFIX}`;
  const source = `${prefix}${value}`;
  const recovered = walk.render(source);
  const block = recovered.children.find((child) => child.type === "element");
  if (!block || !/^(?:p|h[1-6])$/.test(block.tagName)) return false;
  const first = block.children[0];
  if (first?.type !== "text" || !first.value.startsWith(INLINE_PREFIX)) return false;
  first.value = first.value.slice(INLINE_PREFIX.length);
  if (first.value === "") block.children.shift();
  const mathBefore = walk.math.size;
  const recoveredWalk: Walk = { ...walk, source, mathEntries: [] };
  transform(recovered, recoveredWalk, inLink, inCode);
  // Search text is read at offsets into `source`, so before they are mapped below.
  if (recoveredWalk.mathEntries.length > 0) populateMathSearchText(recoveredWalk);
  const ignoredBlankLineRanges: Array<readonly [number, number]> = [];
  collectIgnoredBlankLineRanges(recovered, ignoredBlankLineRanges);
  // Map stashed math offsets from `source` back into `walk.source`; strip if unmappable.
  if (walk.math.size > mathBefore) {
    const offsetMap =
      codeEnd === undefined
        ? null
        : buildRecoveredOffsetMap(expanded, value, prefix.length, walk.source, start, codeEnd);
    for (let index = mathBefore; index < walk.math.size; index++) {
      const svg = walk.math.get(`${walk.mathKey}-${index}`)?.svg;
      if (!svg) continue;
      const svgStart = svg.position?.start.offset;
      const svgEnd = svg.position?.end.offset;
      if (svgStart !== undefined && svgEnd !== undefined) {
        ignoredBlankLineRanges.push([svgStart, svgEnd]);
      }
      const mappedStart =
        offsetMap && svgStart !== undefined ? mapRecoveredOffset(offsetMap, svgStart) : null;
      const mappedEnd =
        offsetMap && svgEnd !== undefined ? mapRecoveredOffset(offsetMap, svgEnd) : null;
      if (mappedStart !== null && mappedEnd !== null && mappedStart <= mappedEnd) {
        svg.children.forEach(stripPositions);
        svg.position = {
          start: { line: 1, column: mappedStart + 1, offset: mappedStart },
          end: { line: 1, column: mappedEnd + 1, offset: mappedEnd },
        };
      } else {
        stripPositions(svg);
      }
    }
  }
  transform(item, walk, inLink, inCode);
  let blocks = recovered.children.filter(
    (child) => !(child.type === "text" && child.value.trim() === ""),
  ) as ElementContent[];
  let at = item.children.indexOf(code);
  const recoveredLoose =
    isRecoveredLoose(blocks, source, prefix.length, ignoredBlankLineRanges) ||
    hasBlankLineAfterRecoveredCode(item, at, walk.source, codeEnd);
  // Their positions point into `source`, not the message.
  blocks.forEach(stripPositions);
  let remove = 1;
  if (!loose() && !recoveredLoose) {
    // A tight item shows its text bare, as remark-rehype unwraps its paragraphs.
    blocks = blocks.flatMap((block, index) => [
      ...(index > 0 ? [{ type: "text", value: "\n" } as Text] : []),
      ...(isElement(block, "p") ? block.children : [block]),
    ]);
    if (block.tagName === "p") {
      const isBlank = (node: ElementContent | undefined) =>
        node?.type === "text" && node.value.trim() === "";
      if (at === 1 && isBlank(item.children[0])) [at, remove] = [0, 2];
      if (at + remove === item.children.length - 1 && isBlank(item.children.at(-1))) remove++;
    }
  } else if (recoveredLoose) {
    blocks = blocks.flatMap((child, index) =>
      index > 0 ? [{ type: "text", value: "\n" } as Text, child] : [child],
    );
    if (at > 0 && item.children[at - 1]?.type === "text") {
      const prev = item.children[at - 1] as Text;
      if (prev.value.trim() === "") prev.value = "\n";
    }
  }
  item.children.splice(at, remove, ...blocks);
  return recoveredLoose ? "loose" : "tight";
}

/** remark-rehype's listLoose: a blank line between items, or an item Words wrote as paragraphs. */
function isLooseList(list: Root | Element, source: string): boolean {
  const items = (list.children as ElementContent[]).filter((child): child is Element =>
    isElement(child, "li"),
  );
  return items.some(
    (item, index) =>
      item.children.some((child) => isElement(child, "p")) ||
      (index > 0 &&
        /(?:\r\n|\r(?!\n)|\n)[ \t>]*[\r\n]/.test(
          source.slice(
            items[index - 1]!.position?.end.offset ?? 0,
            item.position?.start.offset ?? 0,
          ),
        )),
  );
}

const WRITTEN_NUMBER = /[ \t]*(\d{1,9})[.)]/y;

function keepListNumbers(list: Element, source: string) {
  let expected = Number(list.properties.start ?? 1);
  for (const item of list.children) {
    if (!isElement(item, "li")) continue;
    const offset = item.position?.start.offset;
    WRITTEN_NUMBER.lastIndex = offset ?? 0;
    const digits = offset === undefined ? undefined : WRITTEN_NUMBER.exec(source)?.[1];
    const value = digits === undefined ? expected : Number(digits);
    if (value !== expected) item.properties.value = String(value);
    expected = value + 1;
  }
}

/** What the chat's remark plugins add that Words does not. */
const link = (href: string, label: string, properties: Element["properties"] = {}): Element => ({
  type: "element",
  tagName: "a",
  properties: { href, ...properties },
  children: [{ type: "text", value: label }],
});

/** Links in text: absolute file paths (remarkLinkAbsoluteFilePaths), then a change request's references. */
function linkText(value: string, walk: Walk): ElementContent[] | null {
  let parts: ElementContent[] = [];
  let offset = 0;
  const paths = walk.options.localFileLinks === false ? [] : absoluteFilePathMatches(value);
  for (const { index, path } of paths) {
    if (index > offset) parts.push({ type: "text", value: value.slice(offset, index) });
    // A path in prose holds no escapes: `%20` in it is part of the file's name.
    const href = path.replaceAll("%", "%25");
    // A drive path links as a Markdown link to it does; ChatMarkdown keeps it text on a host
    // that cannot open drive paths.
    parts.push(
      isWindowsDrivePath(path)
        ? link(driveFileUrl(href), path, { dataBareDrivePath: "" })
        : link(href, path),
    );
    offset = index + path.length;
  }
  if (offset < value.length) parts.push({ type: "text", value: value.slice(offset) });
  const autolinks = walk.options.extensions.changeRequest?.autolinks;
  if (autolinks) {
    parts = parts.flatMap((part) => {
      if (part.type !== "text") return [part];
      const found = autolinks(part.value);
      if (found.length === 0) return [part];
      const linked: ElementContent[] = [];
      let start = 0;
      for (const reference of found) {
        if (start < reference.index) {
          linked.push({ type: "text", value: part.value.slice(start, reference.index) });
        }
        linked.push(
          link(reference.url, reference.label, { dataPullRequestAutolink: reference.kind }),
        );
        start = reference.index + reference.text.length;
      }
      if (start < part.value.length) linked.push({ type: "text", value: part.value.slice(start) });
      return linked;
    });
  }
  return parts.length === 1 && parts[0]!.type === "text" ? null : parts;
}

// Copy untouched runs only when the next expansion arrives, so intervening edits stay visible.
function expandChildren(children: ElementContent[]) {
  const output: ElementContent[] = [];
  let next = 0;
  function copyUntil(end: number) {
    while (next < end) output.push(children[next++]!);
  }
  return {
    replace(index: number, parts: ElementContent[]) {
      copyUntil(index);
      next = index + 1;
      for (const part of parts) output.push(part);
    },
    finish() {
      copyUntil(children.length);
      return output;
    },
  };
}

function transform(node: Root | Element, walk: Walk, inLink: boolean, inCode: boolean) {
  let loose: boolean | undefined;
  let becameLoose = false;
  const listIsLoose = () => (loose ??= isLooseList(node, walk.source));
  const children = node.children as ElementContent[];
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === "text") {
      if (inCode) continue;
      if (walk.options.extensions.githubEmoji && child.value.includes(":")) {
        child.value = expandGithubEmojiAliases(child.value);
      }
      if (inLink) continue;
      const parts = linkText(child.value, walk);
      if (!parts) continue;
      if (parts.length === 1) children[index] = parts[0]!;
      else (expanded ??= expandChildren(children)).replace(index, parts);
      continue;
    }
    if (child.type !== "element") continue;
    // Words gives what it generates a source position; raw HTML that copies its attributes has none.
    if (child.properties.dataDirective !== undefined && child.position) {
      children[index] = codexDirective(child, walk, inLink);
      index--;
      continue;
    }
    const { tagName, properties: props } = child;
    if (tagName === "svg") {
      // Sanitizing drops SVG, so math waits under a placeholder until after it.
      const clean = walk.mathEnabled && child.position ? sanitizeMath(child) : null;
      if (clean) {
        const entry: StashedMath = { svg: clean, searchText: "" };
        walk.mathEntries.push(entry);
        const key = `${walk.mathKey}-${walk.math.size}`;
        walk.math.set(key, entry);
        children[index] = {
          type: "element",
          tagName: "span",
          properties: { id: key },
          children: [],
        };
      }
      continue;
    }
    if (tagName === "a" && props.dataFootnoteRef !== undefined) {
      // remark-rehype's footnote markup, before rehype-sanitize prefixes ids again.
      props.href = `#user-content-${String(props.href).slice(1)}`;
      props.id = `user-content-${String(props.id)}`;
      props.ariaDescribedBy = ["footnote-label"];
    } else if (tagName === "a" && props.dataFootnoteBackref !== undefined) {
      const { href, ariaLabel } = props;
      child.properties = {
        href: `#user-content-${String(href).slice(1)}`,
        dataFootnoteBackref: "",
        ariaLabel,
        className: ["data-footnote-backref"],
      };
    } else if (tagName === "li" && typeof props.id === "string" && props.id.startsWith("fn-")) {
      props.id = `user-content-${props.id}`;
    } else if (tagName === "section" && props.dataFootnotes !== undefined) {
      child.properties = { dataFootnotes: "", className: ["footnotes"] };
      child.children.unshift({
        type: "element",
        tagName: "h2",
        properties: { className: ["sr-only"], id: "footnote-label" },
        children: [{ type: "text", value: "Footnotes" }],
      });
    } else if (tagName === "a" && typeof props.href === "string") {
      // remarkNormalizeLinksAndTagInlineCode: a Windows drive path links as a file URL.
      const path = windowsPath(props.href);
      const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
      const href = page ? resolveChangeRequestMediaUrl(props.href, page) : props.href;
      props.href = path ? driveFileUrl(path) : normalizeUri(href);
      if (child.position) props.href = restoreIpv6Host(props.href);
    } else if (tagName === "img" && typeof props.src === "string") {
      const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
      const src = page ? resolveChangeRequestMediaUrl(props.src, page) : props.src;
      props.src = windowsPath(src) ?? normalizeUri(src);
    } else if (tagName === "code" && isElement(node, "pre")) {
      if (props.dataMeta !== undefined) {
        props.dataCodeMeta = props.dataMeta;
        delete props.dataMeta;
      }
    } else if (tagName === "code" && !inLink) {
      props.dataInlineCode = "";
    } else if (tagName === "ol" && walk.options.extensions.userMessage) {
      keepListNumbers(child, walk.source);
    } else if (tagName === "li") {
      // A block directive can become a paragraph during transform, making a tight list loose.
      if (
        loose !== undefined &&
        child.children.some(
          (part) => isElementNode(part) && part.properties.dataDirective !== undefined,
        )
      ) {
        loose = undefined;
      }
      const firstBlock = child.children.find(isElementNode);
      if (isElement(firstBlock, "pre")) {
        const recovered = recoverIndentedCode(child, listIsLoose, walk, inLink, inCode);
        if (recovered) {
          if (recovered === "loose") {
            loose = true;
            becameLoose = true;
          }
          continue;
        }
      }
      // Tight items put the checkbox directly in `<li>`, loose ones inside its first `<p>`.
      const checkbox = isElement(child.children[0], "input")
        ? child.children[0]
        : isElement(firstBlock, "p") && isElement(firstBlock.children[0], "input")
          ? firstBlock.children[0]
          : undefined;
      if (checkbox) {
        props.className = ["task-list-item"];
        const { checked } = checkbox.properties;
        checkbox.properties = { type: "checkbox", checked, disabled: true };
        // Only the generated checkbox owns the marker, not raw HTML inputs in the same item.
        const start = child.position?.start.offset;
        const marker = start === undefined ? null : taskListMarkerOffset(walk.source, start);
        if (marker !== null) {
          checkbox.position = {
            start: { line: 1, column: marker + 1, offset: marker },
            end: { line: 1, column: marker + 4, offset: marker + 3 },
          };
        }
        if (node.type === "element") node.properties.className = ["contains-task-list"];
      }
      if (child.position) breakLines(child, walk.options.breaks);
    } else if (tagName === "p" && Object.keys(child.properties).length === 0) {
      // Words writes a Markdown paragraph bare; one with attributes is raw HTML, which keeps its
      // lines as written, as remark-breaks never touched raw HTML.
      breakLines(child, walk.options.breaks);
    } else if ((tagName === "h1" || tagName === "h2") && walk.breakHeadings) {
      // An underlined heading can span lines; a raw HTML one keeps its lines as written.
      breakLines(child, true);
    } else if (tagName === "blockquote") {
      // remarkGithubAlerts
      const paragraph = child.children.find((item) => item.type === "element");
      if (isElement(paragraph, "p")) {
        const leadingSpace =
          isElement(paragraph.children[0], "span") &&
          "dataLeadingWhitespace" in paragraph.children[0].properties
            ? 1
            : 0;
        const first = paragraph.children[leadingSpace];
        const text = first?.type === "text" ? first.value : "";
        const insight = leadingSpace === 0 ? walk.insightMarker?.exec(text) : null;
        const alert = insight ? null : GITHUB_ALERT_MARKER.exec(text);
        const hardBreak =
          alert !== null &&
          !/[\r\n]$/.test(alert[0]) &&
          isMarkdownHardBreak(paragraph.children[leadingSpace + 1]);
        // An alert marker followed by more inline content on its line is text, as remarkGithubAlerts reads it.
        const match = insight
          ? ([insight[0], "insight"] as const)
          : alert &&
              !escapedAlertQuotes.has(child) &&
              (hardBreak ||
                (leadingSpace === 0 &&
                  (alert[0].endsWith("\n") || paragraph.children.length === 1)))
            ? alert
            : null;
        if (match && first?.type === "text") {
          if (hardBreak) {
            paragraph.children.splice(0, leadingSpace + 2);
            const next = paragraph.children[0];
            if (next?.type === "text") {
              next.value = next.value.replace(/^\r?\n/, "");
              if (next.value === "") paragraph.children.shift();
            }
          } else {
            first.value = first.value.slice(match[0].length);
            if (first.value === "") paragraph.children.shift();
          }
          if (paragraph.children.length === 0) {
            const at = child.children.indexOf(paragraph);
            const next = child.children[at + 1];
            // The line ending after it goes too, as remark leaves none for a removed paragraph.
            const blank = next?.type === "text" && next.value.trim() === "" ? 2 : 1;
            child.children.splice(at, blank);
          }
          props.dataAlert = match[1]!.toLowerCase();
        }
      }
    }
    transform(
      child,
      walk,
      inLink || tagName === "a",
      inCode || tagName === "code" || tagName === "pre",
    );
  }
  if (expanded) node.children = expanded.finish();
  if (becameLoose) {
    for (const child of node.children) {
      if (isElement(child, "li")) wrapInlineRunsInParagraphs(child);
    }
  }
}

/**
 * remark-breaks puts a `<br>` before every soft line ending, and remarkBreakAroundImageLines
 * before those next to a Markdown image. Both keep the line ending after it.
 */
/** A Markdown image alone on its line: nothing but a line ending (or the paragraph's edge) around it. */
function imageOwnsLine(items: ElementContent[], at: number): boolean {
  if (!isMarkdownImage(items[at])) return false;
  const before = items[at - 1];
  const after = items[at + 1];
  const startsLine =
    before === undefined ||
    (before.type === "text" && /\n[ \t]*$/.test(before.value)) ||
    isElement(before, "br");
  const endsLine = after === undefined || (after.type === "text" && /^[ \t]*\n/.test(after.value));
  return startsLine && endsLine;
}

const isBlockElement = (node: ElementContent | undefined) =>
  node?.type === "element" && CLOSES_PARAGRAPH.has(node.tagName);

/** Where the images that end a paragraph after its text start: a caption, then its screenshots. */
function trailingImagesStart(items: ElementContent[]): number | undefined {
  let start: number | undefined;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at]!;
    if (isMarkdownImage(item)) start = at;
    else if (!isElement(item, "br") && !(item.type === "text" && !item.value.trim())) return start;
  }
  return undefined;
}

function breakLines(paragraph: Element, breaks: boolean) {
  const items = paragraph.children;
  // Inline elements recurse here under `breaks`; only a paragraph's own end is a caption's end.
  const trailing =
    paragraph.tagName === "p" || paragraph.tagName === "li"
      ? trailingImagesStart(items)
      : undefined;
  const trailingImage = trailing === undefined ? undefined : items[trailing];
  const beforeTrailing = trailing === undefined ? undefined : items[trailing - 1];
  // A line ending before the images breaks below; kept indentation already starts a line.
  if (
    trailing !== undefined &&
    beforeTrailing &&
    !(
      beforeTrailing.type === "element" &&
      (beforeTrailing.tagName === "br" ||
        (beforeTrailing.tagName === "span" && "dataLeadingWhitespace" in beforeTrailing.properties))
    ) &&
    !(beforeTrailing.type === "text" && /\n[ \t]*$/.test(beforeTrailing.value))
  ) {
    items.splice(trailing, 0, BREAK, { type: "text", value: "\n" });
    if (beforeTrailing.type === "text") {
      beforeTrailing.value = beforeTrailing.value.replace(/[ \t]+$/, "");
      if (!beforeTrailing.value) items.splice(trailing - 1, 1);
    }
  }
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let at = 0; at < items.length; at++) {
    const item = items[at]!;
    if (
      item.type === "element" &&
      breaks &&
      item.tagName !== "code" &&
      !CLOSES_PARAGRAPH.has(item.tagName)
    ) {
      breakLines(item, breaks);
    }
    if (item.type !== "text" || !item.value.includes("\n")) continue;
    const afterImage = imageOwnsLine(items, at - 1);
    const beforeImage =
      imageOwnsLine(items, at + 1) ||
      (trailingImage !== undefined && items[at + 1] === trailingImage);
    const afterBlock = isBlockElement(items[at - 1]) || (at === 0 && paragraph.tagName === "li");
    const beforeBlock =
      isBlockElement(items[at + 1]) || (at === items.length - 1 && paragraph.tagName === "li");
    const lines = item.value.split("\n");
    const parts: ElementContent[] = [];
    lines.forEach((line, index) => {
      // A hard break's own line ending follows its <br>, and adds no second one;
      // structural line endings around a list item's block children stay breaks between blocks.
      const afterHardBreak = index === 1 && lines[0] === "" && isElement(items[at - 1], "br");
      const blockBoundary =
        (index === 1 && lines[0] === "" && afterBlock) ||
        (index === lines.length - 1 && line === "" && beforeBlock);
      const breaksHere =
        index > 0 &&
        !afterHardBreak &&
        !blockBoundary &&
        (breaks || (index === 1 && afterImage) || (index === lines.length - 1 && beforeImage));
      if (index > 0) {
        if (breaksHere) {
          const previous = parts.at(-1);
          if (previous?.type === "text") previous.value = previous.value.replace(/[ \t]+$/, "");
          parts.push(BREAK);
        }
        parts.push({ type: "text", value: `\n${line}` });
      } else if (line) {
        parts.push({ type: "text", value: line });
      }
    });
    // Rejoin text that did not break, so the tree matches remark's text nodes.
    const merged: ElementContent[] = [];
    for (const part of parts) {
      const previous = merged.at(-1);
      if (part.type === "text" && previous?.type === "text") previous.value += part.value;
      else merged.push(part);
    }
    if (merged.length === 1) items[at] = merged[0]!;
    else (expanded ??= expandChildren(items)).replace(at, merged);
  }
  if (expanded) paragraph.children = expanded.finish();
}

/**
 * The wrapper copying reads (markdownClipboard's MATH_SELECTOR): the formula's TeX, as the source
 * Words drew it from, so copying any part of a formula copies the whole of it.
 */
// A formula wider than its block scrolls, with room for the glyphs that reach past its box; in a
// table it keeps its width and the table scrolls.
const MATH_SCROLL = [
  "max-w-full",
  "overflow-x-auto",
  "overflow-y-hidden",
  "py-0.75",
  "in-[.chat-markdown-table-container]:max-w-none",
  "in-[.chat-markdown-table-container]:overflow-visible",
];

const THREAD_FIND_MATH_SEGMENT_SEPARATOR = "\u001e";
const MATH_SEARCH_MARKDOWN_SYNTAX = /[\\*_~&<`[\]!@:|\r\n]|www\./i;
// Non-CJK Unicode Po punctuation keeps CommonMark/GFM/CJK flanking identical to `$`, `\`, `)`, `]`.
const MATH_MARKER_BOUND = "\u205c";
const MATH_MARKER_OPEN = "\u205d";
const MATH_MARKER_CLOSE = "\u205e";
const MATH_MARKER_DIGITS = ["\u2058", "\u2059", "\u205a", "\u205b"] as const;

function encodeMathMarker(fence: string, kind: string, index: number): string {
  let digits = "";
  let value = index;
  do {
    digits = MATH_MARKER_DIGITS[value % 4]! + digits;
    value = Math.floor(value / 4);
  } while (value > 0);
  return `${fence}${kind}${digits}${fence}`;
}

function decodeMathMarkerIndex(digits: string): number {
  let value = 0;
  for (let index = 0; index < digits.length; index++) {
    value = value * 4 + (digits.charCodeAt(index) - 0x2058);
  }
  return value;
}

interface MathSearchTarget {
  readonly entry: StashedMath;
  readonly start: number;
  readonly end: number;
  readonly raw: string;
}

/** Search text normalized as ordinary Markdown without math, matching `threadFindText.ts`. */
function populateMathSearchText(walk: Walk): void {
  const targets: MathSearchTarget[] = [];
  let needsParse = false;
  for (const entry of walk.mathEntries) {
    const tex = String(entry.svg.properties.ariaLabel ?? "").trim();
    const start = entry.svg.position?.start.offset;
    const end = entry.svg.position?.end.offset;
    if (start === undefined || end === undefined || start >= end) {
      entry.searchText = tex;
      continue;
    }
    const raw = walk.source.slice(start, end);
    if (/^(?:`{3,}|~{3,})/.test(raw)) {
      entry.searchText = tex;
      continue;
    }
    entry.searchText = raw;
    if (MATH_SEARCH_MARKDOWN_SYNTAX.test(raw)) needsParse = true;
    targets.push({ entry, start, end, raw });
  }
  if (!needsParse || !walk.options.mathSearch) return;

  targets.sort((left, right) => left.start - right.start);
  const disjoint: MathSearchTarget[] = [];
  let prevEnd = 0;
  for (const target of targets) {
    if (target.start < prevEnd) continue;
    disjoint.push(target);
    prevEnd = target.end;
  }

  let fence = MATH_MARKER_BOUND;
  while (walk.source.includes(fence)) fence += MATH_MARKER_BOUND;

  let marked = "";
  let cursor = 0;
  for (let index = 0; index < disjoint.length; index++) {
    const target = disjoint[index]!;
    marked += walk.source.slice(cursor, target.start);
    marked += encodeMathMarker(fence, MATH_MARKER_OPEN, index);
    marked += target.raw;
    marked += encodeMathMarker(fence, MATH_MARKER_CLOSE, index);
    cursor = target.end;
  }
  marked += walk.source.slice(cursor);

  const plain = sanitizeChatHast(
    tokenize(
      decoder.decode(
        renderToHtml(marked, {
          ...walk.renderOptions,
          math: false,
          texDelimiters: false,
          leadingWhitespace: false,
        }),
      ),
      () => 0,
    ).root,
  );

  const markerRe = new RegExp(`${fence}([\u205d\u205e])([\u2058-\u205b]+)${fence}`, "g");
  const results: Array<string | undefined> = Array.from({ length: disjoint.length });
  const sawOpen = new Uint8Array(disjoint.length);
  const sawClose = new Uint8Array(disjoint.length);
  const breaks = walk.options.breaks;
  let active = -1;
  let segments: string[] = [];
  let text = "";
  let crossedBlock = false;

  const resetActive = () => {
    active = -1;
    segments = [];
    text = "";
    crossedBlock = false;
  };
  const flushActive = () => {
    if (active < 0) return;
    crossedBlock = true;
    if (text.trim()) segments.push(text);
    text = "";
  };
  const appendText = (chunk: string, inPre: boolean) => {
    if (active < 0 || chunk.length === 0) return;
    if (inPre) {
      text += chunk;
    } else if (breaks && /[\r\n]/.test(chunk)) {
      const [first, ...rest] = chunk.split(/\r\n|\r|\n/);
      text += first!;
      for (const line of rest) {
        flushActive();
        text = ` ${line}`;
      }
    } else {
      text += chunk.replace(/\r\n|\r|\n/g, " ");
    }
  };

  const visit = (current: Root | Root["children"][number], inPre: boolean) => {
    if (current.type === "text") {
      const value = current.value;
      if (!value.includes(fence)) {
        appendText(value, inPre);
        return;
      }
      markerRe.lastIndex = 0;
      let offset = 0;
      for (const match of value.matchAll(markerRe)) {
        const matchIndex = match.index;
        if (matchIndex > offset) appendText(value.slice(offset, matchIndex), inPre);
        const idx = decodeMathMarkerIndex(match[2]!);
        if (idx < disjoint.length) {
          if (match[1] === MATH_MARKER_OPEN) {
            sawOpen[idx] = 1;
            resetActive();
            active = idx;
          } else {
            sawClose[idx] = 1;
            if (active === idx) {
              if (crossedBlock ? text.trim() : text.length > 0) segments.push(text);
              results[idx] = segments.join(THREAD_FIND_MATH_SEGMENT_SEPARATOR);
            }
            resetActive();
          }
        }
        offset = matchIndex + match[0].length;
      }
      if (offset < value.length) appendText(value.slice(offset), inPre);
      return;
    }
    if (current.type !== "element") return;
    const className = current.properties.className;
    if (Array.isArray(className) && className.includes("sr-only")) return;
    const block = THREAD_FIND_BLOCK_TAGS.has(current.tagName);
    if (block) flushActive();
    const outer = active;
    for (const child of current.children) visit(child, inPre || current.tagName === "pre");
    if (block) flushActive();
    // An unescaped pipe splits cells, and a row drops extra cells, closing marker included.
    if (current.tagName === "tr" && active >= 0 && active !== outer) {
      results[active] = segments.join(THREAD_FIND_MATH_SEGMENT_SEPARATOR);
      resetActive();
    }
  };

  for (const child of plain.children) visit(child, false);

  for (let index = 0; index < disjoint.length; index++) {
    const result = results[index];
    const target = disjoint[index]!;
    if (result !== undefined) {
      target.entry.searchText = result;
    } else if (!sawOpen[index] && !sawClose[index]) {
      target.entry.searchText = "";
    }
  }
}

function mathWrapper(svg: Element, searchText?: string): Element {
  const tex = String(svg.properties.ariaLabel ?? "").trim();
  const display = /display:\s*block/.test(String(svg.properties.style ?? ""));
  // Read aloud tints the formula whose words it is saying by this markdown range.
  const source = svg.position && {
    dataMathStart: svg.position.start.offset,
    dataMathEnd: svg.position.end.offset,
  };
  return {
    type: "element",
    tagName: "span",
    properties: {
      ...source,
      dataThreadFindMath: searchText ?? tex,
      // An inherited rtl direction misplaces and clips the SVG's glyphs.
      dir: "ltr",
      ...(display
        ? {
            className: ["chat-markdown-math-display", "block", "px-0.5", ...MATH_SCROLL],
            dataMarkdownMath: "display",
            dataMarkdownCopy: `\\[\n${tex}\n\\]\n\n`,
          }
        : {
            // Fallback math fonts can overhang Words' SVG by ~0.2em, especially in headings.
            className: ["inline-block", "align-middle", "px-[0.25em]", ...MATH_SCROLL],
            dataMarkdownMath: "inline",
            dataMarkdownCopy: `\\(${tex}\\)`,
          }),
    },
    children: [svg],
  };
}

function restoreMath(node: Root | Element, math: Map<string, StashedMath>) {
  const children = node.children as ElementContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    const id = child.properties.id;
    const entry = typeof id === "string" ? math.get(id.replace(/^user-content-/, "")) : undefined;
    if (entry) children[index] = mathWrapper(entry.svg, entry.searchText);
    else restoreMath(child, math);
  }
}

const addHeadingIds = rehypeHeadingIds();
const addTextDirection = rehypeTextDirection();
const preserveImageSourceMeta = rehypePreserveImageSourceMeta();
const normalizeLocalFileLinks = rehypeNormalizeLocalFileLinks();
const groupChipPunctuation = rehypeChipPunctuation();

const INSIGHT_OPENING = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSING = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;

interface InsightSource {
  readonly source: string;
  readonly tree: Root;
  readonly marker: RegExp;
  /** The offset in the message for an offset in `source`. */
  readonly toOriginal: (offset: number) => number;
}

/**
 * remarkAssistantInsights: a `★ Insight ───` line opens a quoted insight block, which a `───` line
 * at the same indentation closes; the end of the text closes one that never does. Lines in code
 * neither open nor close one, and an opening Words does not read as a quote's first line, as in
 * an HTML block or a quote's lazy line, stays text.
 */
function insightSource(text: string, options: RenderOptions): InsightSource | null {
  if (!text.includes("★ Insight")) return null;
  const code: Array<readonly [number, number]> = [];
  const findCode = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "pre" && child.position) {
        code.push([child.position.start.offset!, child.position.end.offset!]);
      } else findCode(child);
    }
  };
  findCode(parse(text, options));
  const nonce = Math.random().toString(36).slice(2);
  const marker = new RegExp(String.raw`^\[!T3-INSIGHT-${nonce}-(\d+)\](?:\r?\n)?`);
  const anywhere = new RegExp(String.raw`\[!T3-INSIGHT-${nonce}-(\d+)\]`, "g");
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/u);
  const skipped = new Set<number>();
  for (;;) {
    const unopened = new Set<number>();
    // Each line's offset in the message and in the source, and how much longer it got.
    const offsets: Array<{ original: number; source: number; length: number; delta: number }> = [];
    let original = 0;
    let rewritten = 0;
    let opened = 0;
    let indent: string | undefined;
    const source = lines
      .map((line, lineIndex) => {
        const value = line.replace(/[\r\n]+$/u, "");
        const ending = line.slice(value.length);
        const inCode = code.some(([start, end]) => original >= start && original < end);
        let output = line;
        if (indent === undefined) {
          const opening = inCode
            ? null
            : INSIGHT_OPENING.exec(lineIndex === 0 ? value.replace(/^\uFEFF/u, "") : value);
          if (opening && !skipped.has(lineIndex)) {
            indent = opening[1] ?? "";
            opened++;
            unopened.add(lineIndex);
            output = `> [!T3-INSIGHT-${nonce}-${lineIndex}]${ending}`;
          }
        } else {
          const closing = inCode ? null : INSIGHT_CLOSING.exec(value);
          if (closing && closing[1] === indent) {
            indent = undefined;
            output = ending;
          } else output = `> ${line}`;
        }
        offsets.push({
          original,
          source: rewritten,
          length: line.length,
          delta: output.length - line.length,
        });
        original += line.length;
        rewritten += output.length;
        return output;
      })
      .join("");
    if (opened === 0) return null;
    const tree = parse(source, options);
    let stranded = false;
    const visit = (node: Root | Element, quoteStart: Text | undefined) => {
      for (const child of node.children) {
        if (child.type === "text") {
          for (const found of child.value.matchAll(anywhere)) {
            if (child === quoteStart && found.index === 0) {
              unopened.delete(Number(found[1]));
              continue;
            }
            skipped.add(Number(found[1]));
            stranded = true;
          }
        } else if (child.type === "element") {
          const paragraph =
            child.tagName === "blockquote" ? child.children.find(isElementNode) : undefined;
          const first = isElement(paragraph, "p") ? paragraph.children[0] : undefined;
          visit(child, first?.type === "text" ? first : quoteStart);
        }
      }
    };
    visit(tree, undefined);
    // A marker the parser dropped, as in an HTML comment, opened no quote.
    for (const lineIndex of unopened) skipped.add(lineIndex);
    if (stranded || unopened.size > 0) continue;
    return {
      source,
      tree,
      marker,
      toOriginal: (offset) => {
        let low = 0;
        let high = offsets.length - 1;
        while (low < high) {
          const mid = (low + high + 1) >>> 1;
          if (offsets[mid]!.source <= offset) low = mid;
          else high = mid - 1;
        }
        const line = offsets[low]!;
        return (
          line.original + Math.min(Math.max(offset - line.source - line.delta, 0), line.length)
        );
      },
    };
  }
}

/** Positions that point into an insight's rewritten source, moved back into the message. */
function restorePositions(node: Root | Element, toOriginal: (offset: number) => number) {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.position) {
      const start = toOriginal(child.position.start.offset!);
      const end = toOriginal(child.position.end.offset!);
      child.position = {
        start: { line: 1, column: start + 1, offset: start },
        end: { line: 1, column: end + 1, offset: end },
      };
    }
    restorePositions(child, toOriginal);
  }
}

const PREVIEW_SEPARATED = new Set([
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
]);

/** remarkThoughtPreview: the message as one line of text, keeping math, cut at `maxLength`. */
function flattenPreview(tree: Root, preview: NonNullable<MarkdownExtensions["preview"]>): Root {
  const children: ElementContent[] = [];
  let remaining = preview.maxLength;
  let fragments: string[] = [];
  const flush = () => {
    if (fragments.length === 0) return;
    children.push({ type: "text", value: fragments.join("").replace(/\s+/g, " ") });
    fragments = [];
  };
  const take = (value: string) => {
    const text = value.slice(0, remaining);
    remaining = text.length < value.length ? 0 : remaining - text.length;
    // A cut must not leave half a surrogate pair.
    return text.replace(/[\uD800-\uDBFF]$/, "");
  };
  const visit = (node: Root | ElementContent) => {
    if (remaining === 0) return;
    if (node.type === "text") {
      fragments.push(take(node.value));
      return;
    }
    if (
      node.type === "element" &&
      (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
    ) {
      return;
    }
    if (node.type === "element" && node.properties.dataMarkdownMath !== undefined) {
      flush();
      // One line has no room for display math, which a preview shows inline.
      const svg = node.children[0];
      children.push(
        node.properties.dataMarkdownMath === "display" && svg?.type === "element"
          ? mathWrapper(
              {
                ...svg,
                properties: {
                  ...svg.properties,
                  style: "display:inline;vertical-align:middle;overflow:visible",
                },
              },
              typeof node.properties.dataThreadFindMath === "string"
                ? node.properties.dataThreadFindMath
                : undefined,
            )
          : node,
      );
      return;
    }
    if (node.type === "element" && node.tagName === "img") {
      fragments.push(take(String(node.properties.alt ?? "")));
      return;
    }
    if (node.type === "element" && node.tagName === "br") {
      fragments.push(take(" "));
      return;
    }
    if (node.type !== "root" && node.type !== "element") return;
    const separates = node.type === "root" || PREVIEW_SEPARATED.has(node.tagName);
    let first = true;
    for (const child of node.children as ElementContent[]) {
      if (remaining === 0) break;
      if (child.type === "text" && child.value.trim() === "" && separates) continue;
      if (!first && separates) fragments.push(take(" "));
      first = false;
      visit(child);
    }
  };
  visit(tree);
  flush();
  const head = children[0];
  const tail = children.at(-1);
  if (head?.type === "text") head.value = head.value.trimStart();
  if (tail?.type === "text") tail.value = tail.value.trimEnd();
  const visible = children.some((child) => child.type !== "text" || child.value);
  return {
    type: "root",
    children: visible ? children : [{ type: "text", value: preview.fallback }],
  };
}

/** Links become their text, images their alt text, inline code plain text, Mermaid plain code. */
function makeInert(node: Root | Element) {
  const children = node.children as ElementContent[];
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    if (child.tagName === "a") {
      makeInert(child);
      if (child.children.length === 1) children[index] = child.children[0]!;
      else (expanded ??= expandChildren(children)).replace(index, child.children);
      continue;
    }
    if (child.tagName === "img") {
      children[index] = { type: "text", value: String(child.properties.alt ?? "") };
      continue;
    }
    if (child.tagName === "code" && child.properties.dataInlineCode !== undefined) {
      children[index] = { type: "text", value: textOf(child) };
      continue;
    }
    if (
      child.tagName === "code" &&
      String(child.properties.className ?? "").includes("language-mermaid")
    ) {
      child.properties.className = ["language-text"];
    }
    makeInert(child);
  }
  if (expanded) node.children = expanded.finish();
}

function isFootnotesSection(node: Root["children"][number]): boolean {
  return (
    node.type === "element" &&
    node.tagName === "section" &&
    node.properties.dataFootnotes !== undefined
  );
}

function isFootnoteSeedParagraph(node: Root["children"][number]): boolean {
  if (node.type !== "element" || node.tagName !== "p") return false;
  let hasRef = false;
  for (const child of node.children) {
    if (child.type === "text") {
      if (child.value.trim() !== "") return false;
      continue;
    }
    if (
      child.type === "element" &&
      child.tagName === "sup" &&
      child.children.length === 1 &&
      child.children[0]?.type === "element" &&
      child.children[0].tagName === "a" &&
      child.children[0].properties.dataFootnoteRef !== undefined
    ) {
      hasRef = true;
      continue;
    }
    return false;
  }
  return hasRef;
}

function applyFootnoteMode(hast: Root, mode: NonNullable<MarkdownExtensions["footnotes"]>) {
  if (mode === "only") {
    hast.children = hast.children.filter(isFootnotesSection);
    return;
  }
  let droppedSeed = mode !== "omit-seeded";
  const kept: Root["children"] = [];
  for (const child of hast.children) {
    if (isFootnotesSection(child)) continue;
    if (!droppedSeed && isFootnoteSeedParagraph(child)) {
      droppedSeed = true;
      continue;
    }
    if (kept.length === 0 && child.type === "text" && child.value.trim() === "") continue;
    kept.push(child);
  }
  while (kept.length > 0) {
    const tail = kept.at(-1);
    if (tail?.type === "text" && tail.value.trim() === "") kept.pop();
    else break;
  }
  hast.children = kept;
}

/** ChatMarkdown's sanitized hast for `text`, rendered by Words. */
export function wordsHast(markdown: string, options: WordsHastOptions): Root {
  const { extensions } = options;
  const text = options.questions === true ? blankCodexQuestionFences(markdown) : markdown;
  const mathEnabled = options.math && !extensions.userMessage;
  const renderOptions: RenderOptions = {
    math: mathEnabled,
    // llm-math's `\(…\)` and `\[…\]`, which agents write as often as `$`. Forges read them as
    // escaped brackets, so change request bodies keep them as text.
    texDelimiters: mathEnabled && !extensions.changeRequest,
    autolinkBoundaries: true,
    // CommonMark's flanking rules leave `**文本。**后续` unclosed; this lets CJK emphasis close.
    cjk: true,
    singleTilde: !extensions.userMessage,
    leadingWhitespace: extensions.leadingWhitespace === true,
    windowsPaths: true,
    codeMeta: true,
    directives: CODEX_DIRECTIVES,
    // Previews and inert Markdown drop raw HTML, as their remark plugins dropped html nodes.
    ...(extensions.preview?.html === "text"
      ? { escapeHtml: true }
      : extensions.preview || extensions.inert
        ? { skipHtml: true }
        : { escapeHtml: options.escapeHtml }),
  };
  const insights = options.insights ? insightSource(text, renderOptions) : null;
  const source = insights?.source ?? text;
  const tree = insights?.tree ?? parse(source, renderOptions);
  let documentDefinitions: string[] | undefined;
  const walk: Walk = {
    definitions: (markdown) =>
      [
        ...markdownReferenceDefinitions(markdown),
        ...(documentDefinitions ??= markdownReferenceDefinitions(source)),
      ]
        .map((definition) => `${definition}\n\n`)
        .join(""),
    render: (markdown) => parse(markdown, renderOptions),
    source,
    options,
    renderOptions,
    mathEnabled,
    math: new Map(),
    mathEntries: [],
    mathKey: `t3-math-${Math.random().toString(36).slice(2)}`,
    insightMarker: insights?.marker ?? null,
    breakHeadings: options.breaks && !hasRawHeading(source, renderOptions),
  };
  transform(tree, walk, false, false);
  if (walk.mathEntries.length > 0) populateMathSearchText(walk);
  preserveImageSourceMeta(tree as never);
  normalizeLocalFileLinks(tree as never);
  const hast = sanitizeChatHast(tree);
  if (insights) {
    restorePositions(hast, insights.toOriginal);
    // Stashed math sits outside the tree, and its wrapper copies the offsets when restored.
    restorePositions(
      { type: "root", children: [...walk.math.values()].map((entry) => entry.svg) },
      insights.toOriginal,
    );
  }
  if (walk.math.size > 0) restoreMath(hast, walk.math);
  if (extensions.footnotes) applyFootnoteMode(hast, extensions.footnotes);
  if (extensions.inert) makeInert(hast);
  if (extensions.preview) return flattenPreview(hast, extensions.preview);
  addHeadingIds(hast);
  addTextDirection(hast as never);
  groupChipPunctuation(hast as never);
  return hast;
}

export interface CodexDirectiveSource {
  readonly name: string;
  readonly attributes: Record<string, string>;
  /** UTF-16 offsets of the whole directive in the source. */
  readonly start: number;
  readonly end: number;
  /** The label's text as written. */
  readonly label: string;
  /** Inside a link, where a file citation stays text. */
  readonly inLink: boolean;
}

/** The Codex directives in `markdown`, as Words reads them. */
export function codexDirectiveSources(markdown: string): CodexDirectiveSource[] {
  const found: CodexDirectiveSource[] = [];
  const visit = (node: Root | Element, inLink: boolean) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const name = child.properties.dataDirective;
      if (typeof name === "string" && child.position) {
        const { start, end } = child.position;
        const attributes = directiveAttributes(child);
        const hasLabel = textOf(child).trim().length > 0;
        found.push({
          name,
          attributes,
          start: start.offset!,
          end: end.offset!,
          label: hasLabel ? directiveLabel(markdown, child) : "",
          inLink,
        });
        if (name === "codex-followup" && (!hasLabel || !attributes.prompt?.trim())) continue;
      }
      visit(child, inLink || child.tagName === "a");
    }
  };
  visit(
    parse(markdown, {
      windowsPaths: true,
      autolinkBoundaries: true,
      directives: CODEX_DIRECTIVES,
    }),
    false,
  );
  return found;
}

/** The label of a directive as written, `:name[label]{…}`: brackets nest in it, and `\` escapes. */
function directiveLabel(markdown: string, directive: Element): string {
  const written = markdown.slice(directive.position!.start.offset, directive.position!.end.offset);
  const open = written.indexOf("[");
  if (open < 0) return "";
  // A nested link's destination can hold `]`, so skip each positioned descendant whole.
  const childEnds = new Map<number, number>();
  const offset = directive.position!.start.offset!;
  const collect = (node: Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (!child.position) collect(child);
      else
        childEnds.set(child.position.start.offset! - offset, child.position.end.offset! - offset);
    }
  };
  collect(directive);
  let depth = 0;
  for (let index = open; index < written.length; index++) {
    const character = written[index];
    if (index > open && childEnds.has(index)) index = childEnds.get(index)! - 1;
    else if (character === "\\") index++;
    else if (character === "[") depth++;
    else if (character === "]" && --depth === 0) return written.slice(open + 1, index);
  }
  return "";
}

/**
 * Words' HTML for `markdown` as hast, unsanitized and without the chat's additions. Code blocks,
 * links, list items and math carry source positions.
 */
export function markdownTree(
  markdown: string,
  options: { skipHtml?: boolean; escapeHtml?: boolean; singleTilde?: boolean; math?: boolean } = {},
): Root {
  return parse(markdown, {
    windowsPaths: true,
    autolinkBoundaries: true,
    cjk: true,
    skipHtml: options.skipHtml === true,
    escapeHtml: options.escapeHtml === true,
    singleTilde: options.singleTilde !== false,
    math: options.math === true,
    texDelimiters: options.math === true,
  });
}

/** The formulas Words reads in `text`, as source offsets, for editors that keep math as source. */
export function markdownMathRanges(text: string): Array<{ start: number; end: number }> {
  if (!/[$\\]|(?:(?<!`)`{3,}|(?<!~)~{3,})[ \t]*math\b/.test(text)) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "svg") {
        if (child.position) {
          ranges.push({ start: child.position.start.offset!, end: child.position.end.offset! });
        }
        continue;
      }
      visit(child);
    }
  };
  visit(parse(text, { math: true, texDelimiters: true }));
  return ranges;
}

// Backslashes before a `*` are doubled too, or `\\*` would leave the `*` unescaped.
// The lookbehind starts each match at a run's first backslash, keeping long runs linear.
const escapeAsterisks = (text: string) => text.replace(/(?<!\\)(\\*)\*/g, "$1$1\\*");

/** Text whose emphasis is already resolved, for a Markdown preview: `*` stays literal, formulas stay math. */
export function escapeAsterisksOutsideMath(text: string): string {
  if (!text.includes("*")) return text;
  let escaped = "";
  let from = 0;
  for (const { start, end } of markdownMathRanges(text)) {
    escaped += escapeAsterisks(text.slice(from, start)) + text.slice(start, end);
    from = end;
  }
  return escaped + escapeAsterisks(text.slice(from));
}

/** The HTML comments Words reads as raw HTML in `markdown`, not as code or text, as source offsets. */
export function markdownHtmlComments(markdown: string): Array<{ start: number; end: number }> {
  const openers = [...markdown.matchAll(/<!--(?!-?>)/g)].map((match) => match.index);
  if (openers.length === 0) return [];
  // A mark after each opener keeps a comment a comment; Words writes only real ones unescaped.
  let marked = "";
  let from = 0;
  for (const [index, at] of openers.entries()) {
    marked += `${markdown.slice(from, at + 4)}\uE000${index}\uE001`;
    from = at + 4;
  }
  const html = decoder.decode(renderToHtml(marked + markdown.slice(from), { windowsPaths: true }));
  return [...html.matchAll(/<!--\uE000(\d+)\uE001/g)].map((match) => {
    const start = openers[Number(match[1])]!;
    const close = markdown.indexOf("-->", start + 4);
    return { start, end: close < 0 ? markdown.length : close + 3 };
  });
}

const footnoteRefAnchor = (node: Element) => {
  const [sup] = node.children;
  return isElement(sup, "sup") && isElement(sup.children[0], "a") ? sup.children[0] : undefined;
};

/** Labels of the footnotes `markdown` defines, in quotes and lists too, as Words reads them. */
export function markdownFootnoteLabels(markdown: string): string[] {
  const candidates = new Map<string, string>();
  for (const match of markdown.matchAll(/\[\^((?:[^\s\\[\]]|\\.)+)\]:/g)) {
    const key = match[1]!.toLowerCase();
    if (!candidates.has(key)) candidates.set(key, match[1]!);
  }
  const labels = [...candidates.values()];
  if (labels.length === 0) return [];
  // Each label is cited in its own paragraph ahead of the text; it links only when defined.
  const probe = `${labels.map((label) => `[^${label}]`).join("\n\n")}\n\n`;
  const paragraphs = parse(probe + markdown.replace(/^\uFEFF/, ""), { windowsPaths: true })
    .children.filter((child) => isElement(child, "p"))
    .slice(0, labels.length);
  return labels.filter((_, index) => {
    const paragraph = paragraphs[index];
    return (
      paragraph !== undefined &&
      footnoteRefAnchor(paragraph)?.properties.dataFootnoteRef !== undefined
    );
  });
}

/** The labels `markdown` cites, in order and once per citation, when `labels` are defined. */
export function markdownFootnoteCitations(markdown: string, labels: readonly string[]): string[] {
  if (labels.length === 0 || !markdown.includes("[^")) return [];
  const stubs = labels.map((label, index) => `[^${label}]: ${index}`).join("\n");
  const tree = parse(`${stubs}\n\n<!-- -->\n\n${markdown}`, { windowsPaths: true });
  const numbers: string[] = [];
  const labelByNumber = new Map<string, string>();
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const id = typeof child.properties.id === "string" ? child.properties.id : "";
      if (child.tagName === "a" && child.properties.dataFootnoteRef !== undefined) {
        numbers.push(String(child.properties.href).replace(/^#fn-/, ""));
      } else if (child.tagName === "li" && id.startsWith("fn-")) {
        const text = child.children.find((item) => isElement(item, "p"))?.children[0];
        const label = text?.type === "text" ? labels[Number(text.value.trim())] : undefined;
        if (label !== undefined) labelByNumber.set(id.slice(3), label);
      } else visit(child);
    }
  };
  visit(tree);
  return numbers.flatMap((number) => labelByNumber.get(number) ?? []);
}

/**
 * The first definition of each label in `markdown`, as one line of Markdown. Words decides which
 * `[label]:` text defines one: each label is looked up before the text so an unclosed trailing
 * block cannot consume the lookups.
 */
export function markdownReferenceDefinitions(markdown: string): string[] {
  const labels = new Map<string, string>();
  for (const match of markdown.matchAll(/\[((?:[^\\[\]]|\\.){1,999})\]:/g)) {
    // A label wrapped inside a blockquote continues after `>` prefixes, which may also be text.
    for (const raw of [match[1]!, match[1]!.replace(/(\r\n?|\n)(?:[ \t]*>)+/g, "$1")]) {
      const label = raw.replace(/[ \t\r\n\f\v]+/g, " ");
      const key = label.replace(/^ | $/g, "").toLowerCase();
      if (key !== "" && !labels.has(key)) labels.set(key, label);
    }
  }
  if (labels.size === 0) return [];
  let probe = "";
  const lookups = new Map<number, string>();
  for (const label of labels.values()) {
    lookups.set(probe.length, label);
    probe += `[${label}]\n\n`;
  }
  probe += markdown.replace(/^\uFEFF/, "");
  const definitions: string[] = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const label = lookups.get(child.position?.start.offset ?? -1);
      if (
        child.tagName === "a" &&
        label !== undefined &&
        child.properties.dataFootnoteRef === undefined
      ) {
        const href = String(child.properties.href ?? "")
          .replace(/&/g, "&amp;")
          .replace(/[<>\\\n]/g, encodeURIComponent);
        const title = child.properties.title;
        definitions.push(
          `[${label}]: <${href}>${typeof title === "string" ? ` "${title.replace(/\s+/g, " ").replace(/["\\]/g, "\\$&").replace(/&/g, "&amp;")}"` : ""}`,
        );
      } else visit(child);
    }
  };
  visit(parse(probe, { windowsPaths: true }));
  return definitions;
}

// Copy and paste ask Words where a bare URL ends: a trailing "?" stays outside, but "?q" joins it.
setBareLinkMeasure((text) => {
  const [paragraph] = markdownTree(text, { singleTilde: false }).children;
  const link = paragraph?.type === "element" ? paragraph.children[0] : undefined;
  return link?.type === "element" && link.tagName === "a" ? link.position?.end.offset : undefined;
});

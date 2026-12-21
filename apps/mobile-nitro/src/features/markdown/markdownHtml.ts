const MAX_CACHED = 256;

function cached<T>(compute: (markdown: string) => T) {
  const cache = new Map<string, T>();
  return (markdown: string): T => {
    let value = cache.get(markdown);
    if (value === undefined) {
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
      value = compute(markdown);
      cache.set(markdown, value);
    }
    return value;
  };
}

// Known HTML tag names handled outside code blocks/spans. Explicit allowlist avoids stripping
// Markdown autolinks (`<https://...>`, `<user@example.com>`) or TypeScript generics (`<T>`).
const HTML_TAG_SET = new Set([
  "a",
  "abbr",
  "article",
  "aside",
  "b",
  "blockquote",
  "br",
  "center",
  "cite",
  "code",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "main",
  "mark",
  "nav",
  "ol",
  "p",
  "picture",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "section",
  "small",
  "source",
  "span",
  "strike",
  "strong",
  "sub",
  "summary",
  "sup",
  "time",
  "u",
  "ul",
  "var",
]);

const BLOCK_TAG_SET = new Set([
  "article",
  "aside",
  "blockquote",
  "center",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "ul",
]);

const INLINE_STRIP_SET = new Set([
  "picture",
  "source",
  "sup",
  "sub",
  "span",
  "small",
  "u",
  "ins",
  "mark",
  "abbr",
  "cite",
  "q",
  "samp",
  "var",
  "time",
]);

const HTML_TAG_NAMES = Array.from(HTML_TAG_SET).join("|");
const MAY_HOLD_HTML = new RegExp(`<!--|<\\/?(?:${HTML_TAG_NAMES})(?=[\\s/>])`, "i");
const MEDIA_TAG = /<(?:img|video)\b/i;
const TABLE_SEP_RE = /^\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?\s*)?\|?$/;
const HTML_ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const SAFE_HREF = /^(?:https?|mailto):/i;
const BLOCK_HTML_TAG = new RegExp(
  `<\\/?(?:${Array.from(BLOCK_TAG_SET).join("|")})(?=[\\s/>])`,
  "i",
);

interface ParsedTag {
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly attrs: string;
}

/**
 * Parses one HTML tag starting at `openIdx` (`text[openIdx] === "<"`) in strict O(n) linear time
 * with zero regex backtracking, honoring quoted attribute values.
 */
function parseHtmlTagAt(text: string, openIdx: number): ParsedTag | null {
  if (text[openIdx] !== "<") return null;
  let pos = openIdx + 1;
  let closing = false;
  if (text[pos] === "/") {
    closing = true;
    pos += 1;
  }
  const nameStart = pos;
  while (pos < text.length && /[A-Za-z0-9]/.test(text[pos]!)) pos += 1;
  if (pos === nameStart) return null;
  const name = text.slice(nameStart, pos).toLowerCase();
  if (!HTML_TAG_SET.has(name)) return null;
  const delim = text[pos];
  if (
    delim !== undefined &&
    delim !== ">" &&
    delim !== "/" &&
    delim !== " " &&
    delim !== "\t" &&
    delim !== "\n" &&
    delim !== "\r"
  ) {
    return null;
  }

  let quote: string | null = null;
  let afterEquals = false;
  for (let i = pos; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === ">") {
      const end = i + 1;
      if (closing) {
        if (text.slice(pos, i).trim() !== "") return null;
        return { start: openIdx, end, name, closing: true, selfClosing: false, attrs: "" };
      }
      const rawAttrs = text.slice(pos, i);
      const trimmedAttrs = rawAttrs.trimEnd();
      const selfClosing = trimmedAttrs.endsWith("/");
      const attrs = selfClosing ? trimmedAttrs.slice(0, -1) : rawAttrs;
      return { start: openIdx, end, name, closing: false, selfClosing, attrs };
    } else if ((ch === '"' || ch === "'") && afterEquals) {
      quote = ch;
    } else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      afterEquals = ch === "=";
    }
  }
  return null;
}

/** Finds the matching closing tag `</name>` starting at or after `from` in O(n) time. */
function findClosingTag(
  text: string,
  name: string,
  from: number,
): { readonly start: number; readonly end: number } | null {
  let pos = from;
  while (pos < text.length) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) return null;
    if (text[lt + 1] === "/") {
      const parsed = parseHtmlTagAt(text, lt);
      if (parsed !== null && parsed.closing && parsed.name === name) {
        return { start: parsed.start, end: parsed.end };
      }
    }
    pos = lt + 1;
  }
  return null;
}

/** Replaces every matching opening+closing tag pair in linear time (no regex backtracking). */
function replacePairedTags(
  text: string,
  names: ReadonlySet<string>,
  replacer: (tag: ParsedTag, inner: string, closeEnd: number, source: string) => string,
): string {
  if (!text.includes("<")) return text;
  let out = "";
  let cursor = 0;
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) break;
    const tag = parseHtmlTagAt(text, lt);
    if (tag !== null && !tag.closing && !tag.selfClosing && names.has(tag.name)) {
      const close = findClosingTag(text, tag.name, tag.end);
      if (close !== null) {
        out += text.slice(cursor, tag.start);
        out += replacer(tag, text.slice(tag.end, close.start), close.end, text);
        cursor = close.end;
        pos = close.end;
        continue;
      }
      pos = tag.end;
      continue;
    }
    pos = lt + 1;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

/** Replaces standalone/individual tags matching `names` in linear time. */
function replaceTags(
  text: string,
  names: ReadonlySet<string>,
  replacer: (tag: ParsedTag, source: string) => string,
  options?: { readonly openingOnly?: boolean },
): string {
  if (!text.includes("<")) return text;
  let out = "";
  let cursor = 0;
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) break;
    const tag = parseHtmlTagAt(text, lt);
    if (tag !== null && names.has(tag.name) && (!options?.openingOnly || !tag.closing)) {
      out += text.slice(cursor, tag.start);
      out += replacer(tag, text);
      cursor = tag.end;
      pos = tag.end;
      continue;
    }
    pos = lt + 1;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function stripKnownTags(text: string): string {
  return replaceTags(text, HTML_TAG_SET, () => "");
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|amp|apos|gt|lt|nbsp|quot);/gi,
    (entity, dec: string | undefined, hex: string | undefined) => {
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
      }
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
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

function parseAttributes(attrs: string): Map<string, string> {
  const result = new Map<string, string>();
  HTML_ATTR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_ATTR.exec(attrs)) !== null) {
    const name = match[1]!.toLowerCase();
    const raw = match[2] ?? match[3] ?? match[4] ?? "";
    if (!result.has(name)) result.set(name, decodeHtmlEntities(raw));
  }
  return result;
}

/** Keep pipes inside table cells and leave URL ampersands literal for the Android renderer. */
function markdownDestination(url: string): string {
  const cleaned = url
    .trim()
    .replace(/[\r\n]/g, "")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\|/g, "%7C");
  return `<${cleaned}>`;
}

function escapeLinkLabel(label: string): string {
  return label
    .replace(/\\*[[\]|]/g, (match) =>
      match.length % 2 === 0 ? match : `${match.slice(0, -1)}\\${match.slice(-1)}`,
    )
    .replace(/\\+$/, (slashes) => (slashes.length % 2 ? `${slashes}\\` : slashes));
}

function escapeImageAlt(alt: string): string {
  return alt.replace(/[\\[\]&|]/g, "\\$&");
}

function inlineCodeSpan(raw: string): string {
  const decoded = decodeHtmlEntities(raw).replace(/\r?\n/g, " ");
  let maxTicks = 0;
  for (const match of decoded.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  const needsPad =
    decoded.startsWith("`") ||
    decoded.endsWith("`") ||
    (decoded.length > 0 && decoded.trim().length === 0);
  return needsPad ? `${fence} ${decoded} ${fence}` : `${fence}${decoded}${fence}`;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function chooseSentinelPrefix(text: string): string {
  let prefix = "\uE000T3CODE";
  while (text.includes(prefix)) prefix += "_";
  return prefix;
}

interface MaskedCode {
  readonly masked: string;
  readonly chunks: ReadonlyArray<string>;
  readonly prefix: string;
  readonly pushCode: (slice: string) => string;
}

function blockquoteDepth(prefix: string): number {
  let count = 0;
  for (const ch of prefix) if (ch === ">") count += 1;
  return count;
}

function nextLineStart(text: string, lineEnd: number): number {
  if (lineEnd >= text.length) return text.length;
  return text[lineEnd] === "\r" && text[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1;
}

/**
 * Masks fenced code blocks (including inside blockquotes), CommonMark indented code blocks
 * (including internal blank lines), and inline backtick spans with private-use sentinels, while
 * stripping HTML comments outside code in a single left-to-right scan so backticks inside HTML
 * comments never break inline-code pairing.
 */
function maskCodeAndStripComments(
  markdown: string,
  stripComments: boolean,
  preservePreBlocks = false,
): MaskedCode {
  const prefix = chooseSentinelPrefix(markdown);
  const chunks: string[] = [];
  const pushCode = (slice: string) => {
    const id = chunks.length;
    chunks.push(slice);
    return `${prefix}_${id}\uE001`;
  };

  let out = "";
  let i = 0;
  let atLineStart = true;
  let lineHasOnlyQuoteAndSpace = true;
  let canStartIndentedCode = true;
  const len = markdown.length;

  while (i < len) {
    if (atLineStart) {
      let lineEnd = i;
      while (lineEnd < len && markdown[lineEnd] !== "\n" && markdown[lineEnd] !== "\r") {
        lineEnd += 1;
      }
      const line = markdown.slice(i, lineEnd);
      const fenceOpen = /^((?:[ \t]*>)*)[ \t]{0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
      if (fenceOpen !== null) {
        const quoteDepth = blockquoteDepth(fenceOpen[1]!);
        const marker = fenceOpen[2]!;
        const markerChar = marker[0]!;
        const markerLen = marker.length;
        const fenceStart = i;
        let scan = nextLineStart(markdown, lineEnd);
        let fenceEnd = len;
        let endedAtLineStart = false;
        while (scan < len) {
          let nextEnd = scan;
          while (nextEnd < len && markdown[nextEnd] !== "\n" && markdown[nextEnd] !== "\r") {
            nextEnd += 1;
          }
          const candidate = markdown.slice(scan, nextEnd);
          const candidateQuote = /^((?:[ \t]*>)*)/.exec(candidate)![1]!;
          const candidateDepth = blockquoteDepth(candidateQuote);
          if (quoteDepth > 0 && candidateDepth < quoteDepth) {
            fenceEnd = scan;
            endedAtLineStart = true;
            break;
          }
          const afterQuote = candidate.slice(candidateQuote.length);
          const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(afterQuote);
          if (
            candidateDepth === quoteDepth &&
            closeMatch !== null &&
            closeMatch[1]![0] === markerChar &&
            closeMatch[1]!.length >= markerLen
          ) {
            fenceEnd = nextEnd;
            break;
          }
          scan = nextLineStart(markdown, nextEnd);
        }
        out += pushCode(markdown.slice(fenceStart, fenceEnd));
        i = fenceEnd;
        atLineStart = endedAtLineStart;
        lineHasOnlyQuoteAndSpace = endedAtLineStart;
        canStartIndentedCode = true;
        continue;
      }

      // CommonMark indented code block: save the entire contiguous block including internal blank
      // lines between indented code lines so later newline collapsing never alters code spacing.
      const quotePrefix = /^((?:[ \t]*>[ \t]?)*)/.exec(line)![1]!;
      const quoteDepth = blockquoteDepth(quotePrefix);
      const afterQuote = line.slice(quotePrefix.length);
      if (canStartIndentedCode && /^(?: {4}|\t)/.test(afterQuote) && afterQuote.trim() !== "") {
        const blockStart = i;
        let blockEnd = lineEnd;
        let scan = nextLineStart(markdown, lineEnd);
        while (scan < len) {
          let nextEnd = scan;
          while (nextEnd < len && markdown[nextEnd] !== "\n" && markdown[nextEnd] !== "\r") {
            nextEnd += 1;
          }
          const candidate = markdown.slice(scan, nextEnd);
          const candidateQuote = /^((?:[ \t]*>[ \t]?)*)/.exec(candidate)![1]!;
          if (blockquoteDepth(candidateQuote) !== quoteDepth) break;
          const candidateRest = candidate.slice(candidateQuote.length);
          if (/^(?: {4}|\t)/.test(candidateRest) && candidateRest.trim() !== "") {
            blockEnd = nextEnd;
            scan = nextLineStart(markdown, nextEnd);
            continue;
          }
          if (candidateRest.trim() === "") {
            scan = nextLineStart(markdown, nextEnd);
            continue;
          }
          break;
        }
        out += pushCode(markdown.slice(blockStart, blockEnd));
        i = blockEnd;
        atLineStart = false;
        lineHasOnlyQuoteAndSpace = false;
        canStartIndentedCode = true;
        continue;
      }

      canStartIndentedCode = afterQuote.trim() === "";
      atLineStart = false;
      lineHasOnlyQuoteAndSpace = true;
    }

    const ch = markdown[i]!;
    if (ch === "\n") {
      out += ch;
      i += 1;
      atLineStart = true;
      lineHasOnlyQuoteAndSpace = true;
      continue;
    }
    if (ch === "\r") {
      if (markdown[i + 1] === "\n") {
        out += "\r\n";
        i += 2;
      } else {
        out += "\r";
        i += 1;
      }
      atLineStart = true;
      lineHasOnlyQuoteAndSpace = true;
      continue;
    }

    // Inline code span: exact CommonMark backtick matching within the same paragraph.
    if (ch === "`" && !isEscaped(markdown, i)) {
      let ticks = 1;
      while (i + ticks < len && markdown[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      let search = i + ticks;
      let close = -1;
      while (search < len) {
        const candidate = markdown.indexOf(delim, search);
        if (candidate < 0) break;
        const beforeOk = candidate === i + ticks || markdown[candidate - 1] !== "`";
        const afterOk = markdown[candidate + ticks] !== "`";
        if (beforeOk && afterOk) {
          if (!/\r?\n[ \t>]*\r?\n/.test(markdown.slice(i + ticks, candidate))) {
            close = candidate;
          }
          break;
        }
        search = candidate + 1;
      }
      if (close >= 0) {
        const spanEnd = close + ticks;
        out += pushCode(markdown.slice(i, spanEnd));
        i = spanEnd;
        lineHasOnlyQuoteAndSpace = false;
        continue;
      }
      out += delim;
      i += ticks;
      lineHasOnlyQuoteAndSpace = false;
      continue;
    }

    // Raw HTML `<pre>...</pre>` blocks: keep their bodies intact for `<pre>` conversion so backticks
    // inside `<pre>` never open an unmatched Markdown fence or inline code span.
    if (preservePreBlocks && ch === "<" && !isEscaped(markdown, i)) {
      const preTag = parseHtmlTagAt(markdown, i);
      if (preTag !== null && !preTag.closing && !preTag.selfClosing && preTag.name === "pre") {
        const preClose = findClosingTag(markdown, "pre", preTag.end);
        if (preClose !== null) {
          out += markdown.slice(i, preClose.end);
          i = preClose.end;
          atLineStart = false;
          lineHasOnlyQuoteAndSpace = false;
          canStartIndentedCode = false;
          continue;
        }
      }
    }

    // HTML comment outside fenced/indented/inline code.
    if (stripComments && ch === "<" && !isEscaped(markdown, i) && markdown.startsWith("<!--", i)) {
      const close = markdown.indexOf("-->", i + 4);
      if (close >= 0) {
        i = close + 3;
        continue;
      }
      // CommonMark HTML block type 2: an unterminated block-position `<!--` consumes to end of body.
      if (lineHasOnlyQuoteAndSpace) {
        i = len;
        break;
      }
    }

    if (ch !== " " && ch !== "\t" && ch !== ">") {
      lineHasOnlyQuoteAndSpace = false;
    }
    out += ch;
    i += 1;
  }

  return { masked: out, chunks, prefix, pushCode };
}

function restoreCode(masked: string, state: MaskedCode): string {
  if (state.chunks.length === 0) return masked;
  const pattern = new RegExp(`${state.prefix}_(\\d+)\uE001`, "g");
  return masked.replace(pattern, (_match, index: string) => state.chunks[Number(index)] ?? "");
}

function parseDimension(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(raw);
  return match ? Number.parseFloat(match[1]!) : null;
}

function isTinyIconImage(attrs: ReadonlyMap<string, string>, src: string): boolean {
  const width = parseDimension(attrs.get("width"));
  const height = parseDimension(attrs.get("height"));
  if ((width !== null && width <= 24) || (height !== null && height <= 24)) return true;
  const align = attrs.get("align")?.trim().toLowerCase();
  const isSvg = /\.svg(?:[?#]|$)/i.test(src);
  if (
    (align === "absmiddle" || align === "middle") &&
    (isSvg || width !== null || height !== null)
  ) {
    return (width ?? 0) <= 32 && (height ?? 0) <= 32;
  }
  return false;
}

/** Whether an `<img>` inside `<a>` is a button/badge icon (like CodeRabbit's SVG button) vs a photo/screenshot. */
function isLinkedBadgeImage(attrs: ReadonlyMap<string, string>, src: string): boolean {
  if (isTinyIconImage(attrs, src)) return true;
  const height = parseDimension(attrs.get("height"));
  if (/\.svg(?:[?#]|$)/i.test(src)) return true;
  return height !== null && height <= 40;
}

function convertImgTag(attrsText: string, insideLink: boolean): string {
  const attrs = parseAttributes(attrsText);
  const src = attrs.get("src")?.trim() ?? "";
  const alt = (attrs.get("alt") ?? attrs.get("title") ?? "").trim();
  if (!src) return alt;
  if (insideLink ? isLinkedBadgeImage(attrs, src) : isTinyIconImage(attrs, src)) {
    return alt;
  }
  return `![${escapeImageAlt(alt)}](${markdownDestination(src)})`;
}

function wrapDelimiter(inner: string, delimiter: string, beforeChar = "", afterChar = ""): string {
  const trimmed = inner.trim();
  if (!trimmed) return "";
  const leading = /^\s+/.test(inner) && beforeChar !== "" && !/\s/.test(beforeChar) ? " " : "";
  const trailing = /\s+$/.test(inner) && afterChar !== "" && !/\s/.test(afterChar) ? " " : "";
  if (
    trimmed.startsWith(delimiter) &&
    trimmed.endsWith(delimiter) &&
    trimmed.length > delimiter.length * 2
  ) {
    return `${leading}${trimmed}${trailing}`;
  }
  return `${leading}${delimiter}${trimmed}${delimiter}${trailing}`;
}

const IMG_TAG_SET = new Set(["img"]);
const BR_TAG_SET = new Set(["br"]);
const CODE_TAG_SET = new Set(["code", "kbd"]);
const STRONG_TAG_SET = new Set(["strong", "b"]);
const EM_TAG_SET = new Set(["em", "i"]);
const DEL_TAG_SET = new Set(["del", "s", "strike"]);
const RUBY_TAG_SET = new Set(["ruby"]);
const RT_TAG_SET = new Set(["rt"]);
const RP_TAG_SET = new Set(["rp"]);
const PRE_TAG_SET = new Set(["pre"]);
const ANCHOR_TAG_SET = new Set(["a"]);
const SUMMARY_TAG_SET = new Set(["summary"]);
const HEADING_TAG_SET = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const HR_TAG_SET = new Set(["hr"]);
const LI_TAG_SET = new Set(["li"]);

function unwrapWholeStrong(html: string): string | null {
  const trimmed = html.trim();
  const open = parseHtmlTagAt(trimmed, 0);
  if (open === null || open.closing || open.selfClosing || !STRONG_TAG_SET.has(open.name)) {
    return null;
  }
  const close = findClosingTag(trimmed, open.name, open.end);
  if (close === null || close.end !== trimmed.length) return null;
  return trimmed.slice(open.end, close.start);
}

function convertAnchor(attrsText: string, innerHtml: string): string {
  const attrs = parseAttributes(attrsText);
  const href = attrs.get("href")?.trim();
  const safeHref = href && SAFE_HREF.test(href) ? href : null;

  // Detect whether the anchor wraps solely bold formatting so we can place `**` outside `[label](url)`
  // (Android's native Markdown parser treats `**` inside a link label as literal text).
  const strongInner = unwrapWholeStrong(innerHtml);
  const body = strongInner ?? innerHtml;

  // Preserve linked content images (e.g. `<a href="full.png"><img src="preview.png" width="600"></a>`)
  // as visible Markdown images instead of dropping them; replace SVG/button badges with alt text.
  const contentImages: string[] = [];
  let label = replaceTags(
    body,
    IMG_TAG_SET,
    (tag) => {
      const imgAttrs = parseAttributes(tag.attrs);
      const src = imgAttrs.get("src")?.trim() ?? "";
      if (src && !isLinkedBadgeImage(imgAttrs, src)) {
        const alt = (imgAttrs.get("alt") ?? imgAttrs.get("title") ?? "").trim();
        contentImages.push(`![${escapeImageAlt(alt)}](${markdownDestination(src)})`);
        return "";
      }
      return convertImgTag(tag.attrs, true);
    },
    { openingOnly: true },
  );
  label = replaceTags(label, BR_TAG_SET, () => " ");
  label = stripKnownTags(label);
  label = decodeHtmlEntities(label).replace(/\s+/g, " ").trim();

  if (!label) {
    return contentImages.join("\n\n");
  }
  if (!safeHref) {
    const text = strongInner !== null ? wrapDelimiter(label, "**") : label;
    return contentImages.length > 0 ? `${contentImages.join("\n\n")}\n\n${text}` : text;
  }

  const link = `[${escapeLinkLabel(label)}](${markdownDestination(safeHref)})`;
  const formattedLink = strongInner !== null ? `**${link}**` : link;
  return contentImages.length > 0
    ? `${contentImages.join("\n\n")}\n\n${formattedLink}`
    : formattedLink;
}

function convertInlineHtml(
  text: string,
  inTableRow: boolean,
  quotePrefix: string,
  state: MaskedCode,
): string {
  let out = text;

  // Convert `<a ...>...</a>` (including linked `<picture>`/`<img>` badges).
  out = replacePairedTags(out, ANCHOR_TAG_SET, (tag, inner) => convertAnchor(tag.attrs, inner));

  // Convert inline `<code>` and `<kbd>`: restore any pre-masked backtick spans inside `inner` first
  // so `inlineCodeSpan` picks a longer fence and no placeholder leaks, then protect the result.
  out = replacePairedTags(out, CODE_TAG_SET, (_tag, inner) =>
    state.pushCode(inlineCodeSpan(restoreCode(inner, state))),
  );

  // Convert standalone `<img>` tags (stripping decorative icons, preserving content images).
  out = replaceTags(out, IMG_TAG_SET, (tag) => convertImgTag(tag.attrs, false), {
    openingOnly: true,
  });

  // Strip `<picture>`, `<source>`, `<sup>`, `<sub>`, `<span>`, `<small>`, `<u>`, `<ins>`, `<mark>`
  // before paired formatting tags so whitespace inside `<strong><picture>...</picture> Text</strong>`
  // is cleanly trimmed.
  out = replaceTags(out, INLINE_STRIP_SET, () => "");

  // Ruby annotations: keep `<rt>` reading in parentheses when no `<rp>` fallback is present.
  out = replacePairedTags(out, RUBY_TAG_SET, (_tag, inner) => {
    const hasRp = /<rp(?=[\s/>])/i.test(inner);
    const withReadings = replacePairedTags(inner, RT_TAG_SET, (_rtTag, reading) =>
      hasRp ? reading : `(${reading})`,
    );
    return replaceTags(withReadings, RP_TAG_SET, () => "");
  });

  // Paired inline emphasis tags.
  out = replacePairedTags(out, STRONG_TAG_SET, (tag, inner, closeEnd, source) =>
    wrapDelimiter(inner, "**", source[tag.start - 1] ?? "", source[closeEnd] ?? ""),
  );
  out = replacePairedTags(out, EM_TAG_SET, (tag, inner, closeEnd, source) =>
    wrapDelimiter(inner, "*", source[tag.start - 1] ?? "", source[closeEnd] ?? ""),
  );
  out = replacePairedTags(out, DEL_TAG_SET, (tag, inner, closeEnd, source) =>
    wrapDelimiter(inner, "~~", source[tag.start - 1] ?? "", source[closeEnd] ?? ""),
  );

  // Line breaks: table cells use `&#10;` (decoded by both Android and iOS without breaking rows).
  out = replaceTags(out, BR_TAG_SET, (tag, source) => {
    if (inTableRow) return "&#10;";
    const before = source.slice(0, tag.start);
    const after = source.slice(tag.end);
    const lineBefore = before.slice(before.lastIndexOf("\n") + 1);
    const nextNl = after.indexOf("\n");
    const lineAfter = nextNl < 0 ? after : after.slice(0, nextNl);
    if (lineBefore.replace(/^[ \t>]+/, "").trim() === "" && lineAfter.trim() === "") {
      return "";
    }
    return quotePrefix ? `  \n${quotePrefix}` : "  \n";
  });

  return out;
}

function findTableLineIndices(lines: ReadonlyArray<string>): Set<number> {
  const tableLines = new Set<number>();
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.replace(/^(?:[ \t]*>)+/, "").trim();
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1]!.replace(/^(?:[ \t]*>)+/, "").trim())
    ) {
      tableLines.add(i);
      tableLines.add(i + 1);
      i += 2;
      while (i < lines.length) {
        const row = lines[i]!.replace(/^(?:[ \t]*>)+/, "").trim();
        if (!row || !row.includes("|")) break;
        tableLines.add(i);
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return tableLines;
}

function unwrapInnerCodeBlock(html: string): { readonly lang: string; readonly body: string } {
  const trimmed = html.trim();
  const open = parseHtmlTagAt(trimmed, 0);
  if (open === null || open.closing || open.selfClosing || open.name !== "code") {
    return { lang: "", body: html };
  }
  const close = findClosingTag(trimmed, "code", open.end);
  if (close === null || close.end !== trimmed.length) {
    return { lang: "", body: html };
  }
  const cls = parseAttributes(open.attrs).get("class") ?? "";
  const langMatch = /(?:^|\s)language-([a-z0-9_+-]+)/i.exec(cls);
  return { lang: langMatch?.[1] ?? "", body: trimmed.slice(open.end, close.start) };
}

function convertHtmlToMarkdown(markdown: string): string {
  const state = maskCodeAndStripComments(markdown, true, true);
  let text = state.masked;

  // 1. `<pre>...</pre>` blocks (optionally wrapping `<code class="language-...">`).
  // Mask the generated fenced block immediately so later HTML stripping never alters its body.
  text = replacePairedTags(text, PRE_TAG_SET, (_tag, inner) => {
    const { lang, body } = unwrapInnerCodeBlock(inner);
    const decoded = decodeHtmlEntities(restoreCode(body, state))
      .replace(/^\r?\n/, "")
      .replace(/\r?\n$/, "");
    let maxTicks = 0;
    for (const tickMatch of decoded.matchAll(/`+/g)) {
      if (tickMatch[0].length > maxTicks) maxTicks = tickMatch[0].length;
    }
    const fence = "`".repeat(Math.max(3, maxTicks + 1));
    return `\n\n${state.pushCode(`${fence}${lang}\n${decoded}\n${fence}`)}\n\n`;
  });

  // 2. Paired `<a ...>...</a>` (including multiline anchors and linked `<picture>`/`<img>` badges).
  text = replacePairedTags(text, ANCHOR_TAG_SET, (tag, inner) =>
    convertAnchor(tag.attrs, inner.replace(/\r?\n(?:[ \t]*>[ \t]?)+/g, " ")),
  );

  // 3. `<summary>...</summary>`: unwrap nested `<strong>`/`<b>` and render cleanly as bold heading.
  text = replacePairedTags(text, SUMMARY_TAG_SET, (tag, inner, closeEnd, source) => {
    const normalized = stripKnownTags(convertInlineHtml(inner, false, "", state)).trim();
    if (!normalized) return "";
    const heading = wrapDelimiter(normalized, "**");
    const lineStart = source.lastIndexOf("\n", tag.start) + 1;
    const lineEndIdx = source.indexOf("\n", closeEnd);
    const afterOnLine = stripKnownTags(
      source.slice(closeEnd, lineEndIdx < 0 ? source.length : lineEndIdx),
    ).trim();
    const quoteMatch = /^((?:[ \t]*>[ \t]?)+)/.exec(source.slice(lineStart, tag.start));
    const quotePrefix = quoteMatch ? quoteMatch[1]! : "";
    if (afterOnLine) {
      return quotePrefix
        ? `${heading}\n${quotePrefix.trimEnd()}\n${quotePrefix}`
        : `${heading}\n\n`;
    }
    return heading;
  });

  // 4. Single-line HTML headings `<h1>...</h1>`..`<h6>...</h6>` that don't wrap block elements.
  text = replacePairedTags(text, HEADING_TAG_SET, (tag, inner) => {
    if (BLOCK_HTML_TAG.test(inner) || inner.includes("\n")) return inner;
    const normalized = stripKnownTags(convertInlineHtml(inner, false, "", state)).trim();
    if (!normalized) return "";
    return `${"#".repeat(Number(tag.name[1]))} ${normalized}`;
  });

  // 5. HTML `<hr>` tags -> Markdown horizontal rules.
  text = replaceTags(text, HR_TAG_SET, () => "\n\n---\n\n", { openingOnly: true });

  // 6. HTML list items `<li>...</li>` -> Markdown bullet lines.
  text = replacePairedTags(text, LI_TAG_SET, (_tag, inner) => {
    const normalized = stripKnownTags(convertInlineHtml(inner, false, "", state)).trim();
    return normalized ? `\n- ${normalized}` : "";
  });

  // 7. Line-aware conversion for inline HTML, table cells (`<br>` -> `&#10;`), and block wrappers.
  const lines = text.split(/\r?\n/);
  const tableLines = findTableLineIndices(lines);
  const outputLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const inTable = tableLines.has(i);
    const quoteMatch = /^((?:[ \t]*>[ \t]?)+)/.exec(rawLine);
    const quotePrefix = quoteMatch ? quoteMatch[1]! : "";
    const content = quotePrefix ? rawLine.slice(quotePrefix.length) : rawLine;

    const hadHtml = MAY_HOLD_HTML.test(content);
    let next = hadHtml ? convertInlineHtml(content, inTable, quotePrefix, state) : content;

    if (hadHtml || next.includes("<")) {
      next = replaceTags(next, HTML_TAG_SET, (tag, source) => {
        if (inTable) return "";
        // If a block tag separates visible text on the same line (e.g. `<p>A</p><p>B</p>`), keep a break.
        if (BLOCK_TAG_SET.has(tag.name)) {
          const before = stripKnownTags(source.slice(0, tag.start)).trim();
          const after = stripKnownTags(source.slice(tag.end)).trim();
          if (before && after) return quotePrefix ? `\n${quotePrefix}\n${quotePrefix}` : "\n\n";
        }
        return "";
      });
    }

    // Normalize task-list spacing left behind when an inline HTML comment was stripped
    // (e.g. `- [ ] <!-- {"checkboxId":"..."} --> Trigger review`).
    if (/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]{2,}/.test(next)) {
      next = next.replace(/^([ \t]*[-*+][ \t]+\[[ xX]\])[ \t]+/, "$1 ");
    }

    // Drop lines that were purely stripped HTML wrappers/comments so bot blocks don't leave
    // tall empty gaps.
    const becameEmpty = hadHtml && next.trim() === "" && content.trim() !== "";
    if (becameEmpty) {
      if (quotePrefix) {
        const prev = outputLines.at(-1);
        const normalizedBlankQuote = quotePrefix.trimEnd();
        if (prev !== undefined && prev.trim() !== normalizedBlankQuote) {
          outputLines.push(normalizedBlankQuote);
        }
      } else if (outputLines.length > 0 && outputLines.at(-1) !== "") {
        outputLines.push("");
      }
      continue;
    }

    // Collapse runs of empty blockquote lines (`>` / `> `).
    if (quotePrefix && next.trim() === "") {
      const normalizedBlankQuote = quotePrefix.trimEnd();
      if (outputLines.at(-1)?.trim() === normalizedBlankQuote) continue;
      outputLines.push(normalizedBlankQuote);
      continue;
    }

    outputLines.push(quotePrefix ? `${quotePrefix}${next}` : next);
  }

  // Collapse 3+ consecutive newlines and trim leading/trailing blank lines caused by stripped tags.
  let collapsed = outputLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");

  // Drop trailing blank blockquote lines right before a non-quoted block or end of document.
  collapsed = collapsed.replace(/(\n[ \t]*>[ \t]*)+(?=\n[^>\s]|$)/g, "");

  return restoreCode(collapsed, state);
}

/**
 * Strips HTML comments outside fenced code blocks, indented code blocks, and inline code spans,
 * leaving all other Markdown and HTML tags (such as media `<table>` / `<video>`) intact.
 */
export const stripHtmlComments = cached((markdown: string): string => {
  if (!markdown.includes("<!--")) return markdown;
  const state = maskCodeAndStripComments(markdown, true);
  return restoreCode(state.masked.replace(/\n{3,}/g, "\n\n").trim(), state);
});

/**
 * Converts raw HTML commonly emitted by GitHub bots and PR templates (`<!-- ... -->`, `<a>`,
 * `<picture>`, `<source>`, `<img>`, `<details>`, `<summary>`, `<dl>`, `<dd>`, `<strong>`,
 * `<code>`, `<sup>`, `<br>`, etc.) into clean Markdown for Nitro's native Markdown views without
 * pulling remark/unified into the mobile bundle.
 */
export const forgeMarkdownWithHtml = cached((markdown: string): string => {
  if (!markdown.includes("<") || !MAY_HOLD_HTML.test(markdown)) return markdown;
  return convertHtmlToMarkdown(markdown);
});

/**
 * Whether a PR/issue comment body has visible content once hidden HTML comments and empty wrapper
 * tags are removed. Keeps media-only (`<img>`/`<video>`) comments visible.
 */
export function hasVisibleForgeMarkdown(markdown: string): boolean {
  if (markdown.trim() === "") return false;
  if (!markdown.includes("<")) return true;
  const withoutComments = stripHtmlComments(markdown);
  if (withoutComments.trim() === "") return false;
  if (MEDIA_TAG.test(withoutComments)) return true;
  return forgeMarkdownWithHtml(markdown).trim() !== "";
}

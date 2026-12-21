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
const HTML_TAG_NAMES =
  "a|abbr|article|aside|b|blockquote|br|center|cite|code|dd|del|details|div|dl|dt|em|figcaption|figure|footer|h[1-6]|header|hr|i|img|ins|kbd|li|main|mark|nav|ol|p|picture|pre|q|rp|rt|ruby|s|samp|section|small|source|span|strike|strong|sub|summary|sup|time|u|ul|var";

const MAY_HOLD_HTML = new RegExp(`<!--|<\\/?(?:${HTML_TAG_NAMES})(?=[\\s/>])`, "i");
const MEDIA_TAG = /<(?:img|video)\b/i;
const TABLE_SEP_RE = /^\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?\s*)?\|?$/;
const HTML_ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const SAFE_HREF = /^(?:https?|mailto):/i;
const BLOCK_HTML_TAG =
  /<\/?(?:article|aside|blockquote|center|dd|details|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|ul)(?=[\s/>])/i;
const STANDALONE_WRAPPER_TAG = new RegExp(
  `<\\/?(?:${HTML_TAG_NAMES})(?:\\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\\s*\\/?>`,
  "gi",
);
const STRIP_WRAPPER_TAGS = new RegExp(STANDALONE_WRAPPER_TAG.source, "gi");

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

/**
 * Masks fenced code blocks (including inside blockquotes), CommonMark indented code blocks, and
 * inline backtick spans with private-use sentinels, while stripping HTML comments outside code in
 * a single left-to-right scan so backticks inside HTML comments never break inline-code pairing.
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
  let canStartIndentedCode = true;
  const len = markdown.length;

  while (i < len) {
    if (atLineStart) {
      let lineEnd = i;
      while (lineEnd < len && markdown[lineEnd] !== "\n" && markdown[lineEnd] !== "\r")
        lineEnd += 1;
      const line = markdown.slice(i, lineEnd);
      const fenceOpen = /^((?:[ \t]*>)*)[ \t]{0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
      if (fenceOpen !== null) {
        const quoteDepth = blockquoteDepth(fenceOpen[1]!);
        const marker = fenceOpen[2]!;
        const markerChar = marker[0]!;
        const markerLen = marker.length;
        const fenceStart = i;
        let scan =
          lineEnd < len
            ? markdown[lineEnd] === "\r" && markdown[lineEnd + 1] === "\n"
              ? lineEnd + 2
              : lineEnd + 1
            : len;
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
          const afterNewline =
            nextEnd < len
              ? markdown[nextEnd] === "\r" && markdown[nextEnd + 1] === "\n"
                ? nextEnd + 2
                : nextEnd + 1
              : len;
          if (
            candidateDepth === quoteDepth &&
            closeMatch !== null &&
            closeMatch[1]![0] === markerChar &&
            closeMatch[1]!.length >= markerLen
          ) {
            fenceEnd = nextEnd;
            break;
          }
          scan = afterNewline;
        }
        out += pushCode(markdown.slice(fenceStart, fenceEnd));
        i = fenceEnd;
        atLineStart = endedAtLineStart;
        canStartIndentedCode = true;
        continue;
      }

      const quotePrefix = /^((?:[ \t]*>[ \t]?)*)/.exec(line)![1]!;
      const afterQuote = line.slice(quotePrefix.length);
      if (canStartIndentedCode && /^(?: {4}|\t)/.test(afterQuote) && afterQuote.trim() !== "") {
        out += pushCode(line);
        i = lineEnd;
        atLineStart = false;
        canStartIndentedCode = true;
        continue;
      }
      canStartIndentedCode = afterQuote.trim() === "";
      atLineStart = false;
    }

    const ch = markdown[i]!;
    if (ch === "\n") {
      out += ch;
      i += 1;
      atLineStart = true;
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
          // Do not match across a blank line so an unclosed tick cannot swallow the document.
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
        continue;
      }
      out += delim;
      i += ticks;
      continue;
    }

    // Raw HTML `<pre>...</pre>` blocks: keep their bodies intact for `<pre>` conversion so backticks
    // inside `<pre>` never open an unmatched Markdown fence or inline code span.
    if (preservePreBlocks && ch === "<" && !isEscaped(markdown, i)) {
      const preOpen = /^<pre(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>/i.exec(markdown.slice(i));
      if (preOpen !== null) {
        const rest = markdown.slice(i + preOpen[0].length);
        const preClose = /<\/pre\s*>/i.exec(rest);
        if (preClose !== null) {
          const preEnd = i + preOpen[0].length + preClose.index + preClose[0].length;
          out += markdown.slice(i, preEnd);
          i = preEnd;
          atLineStart = false;
          canStartIndentedCode = false;
          continue;
        }
      }
    }

    // HTML comment outside fenced/inline code.
    if (stripComments && ch === "<" && !isEscaped(markdown, i) && markdown.startsWith("<!--", i)) {
      const close = markdown.indexOf("-->", i + 4);
      if (close >= 0) {
        i = close + 3;
        continue;
      }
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

function convertImgTag(attrsText: string, insideLink: boolean): string {
  const attrs = parseAttributes(attrsText);
  const src = attrs.get("src")?.trim() ?? "";
  const alt = (attrs.get("alt") ?? attrs.get("title") ?? "").trim();
  if (!src) return alt;
  if (insideLink || isTinyIconImage(attrs, src)) {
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

function convertAnchor(attrsText: string, innerHtml: string): string {
  const attrs = parseAttributes(attrsText);
  const href = attrs.get("href")?.trim();
  const safeHref = href && SAFE_HREF.test(href) ? href : null;

  // Detect whether the anchor wraps solely bold formatting so we can place `**` outside `[label](url)`
  // (Android's native Markdown parser treats `**` inside a link label as literal text).
  const trimmedInner = innerHtml.trim();
  const wholeStrong =
    /^<(?:strong|b)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/(?:strong|b)\s*>$/i.exec(
      trimmedInner,
    );
  const body = wholeStrong ? wholeStrong[1]! : innerHtml;

  // Replace images inside the link with their alt/title text so linked SVG badges (e.g. CodeRabbit's
  // "Explain Change →") become clean tappable links instead of broken nested `[![...](...)](...)`.
  let label = body
    .replace(/<img\b((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/gi, (_m, imgAttrs: string) =>
      convertImgTag(imgAttrs, true),
    )
    .replace(/<\/?br(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>/gi, " ")
    .replace(STANDALONE_WRAPPER_TAG, "");
  label = decodeHtmlEntities(label).replace(/\s+/g, " ").trim();

  if (!label) return "";
  if (!safeHref) return wholeStrong ? wrapDelimiter(label, "**") : label;

  const link = `[${escapeLinkLabel(label)}](${markdownDestination(safeHref)})`;
  return wholeStrong ? `**${link}**` : link;
}

function convertInlineHtml(
  text: string,
  inTableRow: boolean,
  quotePrefix: string,
  pushCode: (slice: string) => string,
): string {
  let out = text;

  // Convert `<a ...>...</a>` (including linked `<picture>`/`<img>` badges).
  out = out.replace(
    /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi,
    (_match, attrs: string, inner: string) => convertAnchor(attrs, inner),
  );

  // Convert inline `<code>` and `<kbd>` and mask immediately so later HTML stripping never touches
  // literal tags inside the generated code span (e.g. `<code><span></code>`).
  out = out.replace(
    /<(?:code|kbd)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/(?:code|kbd)\s*>/gi,
    (_match, inner: string) => pushCode(inlineCodeSpan(inner)),
  );

  // Convert standalone `<img>` tags (stripping decorative icons, preserving content images).
  out = out.replace(/<img\b((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/gi, (_match, attrs: string) =>
    convertImgTag(attrs, false),
  );

  // Strip `<picture>`, `<source>`, `<sup>`, `<sub>`, `<span>`, `<small>`, `<u>`, `<ins>`, `<mark>`
  // before paired formatting tags so whitespace inside `<strong><picture>...</picture> Text</strong>`
  // is cleanly trimmed.
  out = out.replace(
    /<\/?(?:picture|source|sup|sub|span|small|u|ins|mark|abbr|cite|q|samp|var|time)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>/gi,
    "",
  );

  // Ruby annotations: keep `<rt>` reading in parentheses when no `<rp>` fallback is present.
  out = out.replace(/<ruby\b[^>]*>([\s\S]*?)<\/ruby\s*>/gi, (_match, inner: string) => {
    const hasRp = /<rp\b/i.test(inner);
    return inner
      .replace(/<rt\b[^>]*>([\s\S]*?)<\/rt\s*>/gi, (_m, reading: string) =>
        hasRp ? reading : `(${reading})`,
      )
      .replace(/<\/?rp\b[^>]*>/gi, "");
  });

  // Paired inline emphasis tags (innermost-first safe via non-nesting passes).
  out = out.replace(
    /<(?:strong|b)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/(?:strong|b)\s*>/gi,
    (match, inner: string, offset: number, source: string) =>
      wrapDelimiter(inner, "**", source[offset - 1] ?? "", source[offset + match.length] ?? ""),
  );
  out = out.replace(
    /<(?:em|i)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/(?:em|i)\s*>/gi,
    (match, inner: string, offset: number, source: string) =>
      wrapDelimiter(inner, "*", source[offset - 1] ?? "", source[offset + match.length] ?? ""),
  );
  out = out.replace(
    /<(?:del|s|strike)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/(?:del|s|strike)\s*>/gi,
    (match, inner: string, offset: number, source: string) =>
      wrapDelimiter(inner, "~~", source[offset - 1] ?? "", source[offset + match.length] ?? ""),
  );

  // Line breaks: table cells use `&#10;` (decoded by both Android and iOS without breaking rows).
  out = out.replace(
    /<\/?br(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>/gi,
    (match, offset: number, source: string) => {
      if (inTableRow) return "&#10;";
      const before = source.slice(0, offset);
      const after = source.slice(offset + match.length);
      const lineBefore = before.slice(before.lastIndexOf("\n") + 1);
      const nextNl = after.indexOf("\n");
      const lineAfter = nextNl < 0 ? after : after.slice(0, nextNl);
      if (lineBefore.replace(/^[ \t>]+/, "").trim() === "" && lineAfter.trim() === "") {
        return "";
      }
      return quotePrefix ? `  \n${quotePrefix}` : "  \n";
    },
  );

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

function convertHtmlToMarkdown(markdown: string): string {
  const state = maskCodeAndStripComments(markdown, true, true);
  let text = state.masked;

  // 1. `<pre>...</pre>` blocks (optionally wrapping `<code class="language-...">`).
  // Mask the generated fenced block immediately so later HTML stripping never alters its body.
  text = text.replace(
    /<pre(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/pre\s*>/gi,
    (_match, inner: string) => {
      const codeMatch =
        /^\s*<code(?:\s+((?:[^>"']|"[^"]*"|'[^']*')*))?>([\s\S]*?)<\/code\s*>\s*$/i.exec(inner);
      let lang = "";
      let body = inner;
      if (codeMatch) {
        const cls = parseAttributes(codeMatch[1] ?? "").get("class") ?? "";
        const langMatch = /(?:^|\s)language-([a-z0-9_+-]+)/i.exec(cls);
        lang = langMatch?.[1] ?? "";
        body = codeMatch[2]!;
      }
      const decoded = decodeHtmlEntities(body)
        .replace(/^\r?\n/, "")
        .replace(/\r?\n$/, "");
      let maxTicks = 0;
      for (const tickMatch of decoded.matchAll(/`+/g)) {
        if (tickMatch[0].length > maxTicks) maxTicks = tickMatch[0].length;
      }
      const fence = "`".repeat(Math.max(3, maxTicks + 1));
      return `\n\n${state.pushCode(`${fence}${lang}\n${decoded}\n${fence}`)}\n\n`;
    },
  );

  // 2. Paired `<a ...>...</a>` (including multiline anchors and linked `<picture>`/`<img>` badges).
  text = text.replace(
    /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi,
    (_match, attrs: string, inner: string) =>
      convertAnchor(attrs, inner.replace(/\r?\n(?:[ \t]*>[ \t]?)+/g, " ")),
  );

  // 3. `<summary>...</summary>`: unwrap nested `<strong>`/`<b>` and render cleanly as bold heading.
  text = text.replace(
    /<summary(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/summary\s*>/gi,
    (match, inner: string, offset: number, source: string) => {
      const normalized = convertInlineHtml(inner, false, "", state.pushCode)
        .replace(STRIP_WRAPPER_TAGS, "")
        .trim();
      if (!normalized) return "";
      const heading = wrapDelimiter(normalized, "**");
      const lineStart = source.lastIndexOf("\n", offset) + 1;
      const lineEndIdx = source.indexOf("\n", offset + match.length);
      const afterOnLine = source
        .slice(offset + match.length, lineEndIdx < 0 ? source.length : lineEndIdx)
        .replace(STRIP_WRAPPER_TAGS, "")
        .trim();
      const quoteMatch = /^((?:[ \t]*>[ \t]?)+)/.exec(source.slice(lineStart, offset));
      const quotePrefix = quoteMatch ? quoteMatch[1]! : "";
      if (afterOnLine) {
        return quotePrefix
          ? `${heading}\n${quotePrefix.trimEnd()}\n${quotePrefix}`
          : `${heading}\n\n`;
      }
      return heading;
    },
  );

  // 4. Single-line HTML headings `<h1>...</h1>`..`<h6>...</h6>` that don't wrap block elements.
  text = text.replace(
    /<h([1-6])(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/h\1\s*>/gi,
    (_match, level: string, inner: string) => {
      if (BLOCK_HTML_TAG.test(inner) || inner.includes("\n")) return inner;
      const normalized = convertInlineHtml(inner, false, "", state.pushCode)
        .replace(STRIP_WRAPPER_TAGS, "")
        .trim();
      if (!normalized) return "";
      return `${"#".repeat(Number(level))} ${normalized}`;
    },
  );

  // 5. HTML `<hr>` tags -> Markdown horizontal rules.
  text = text.replace(/<hr(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>/gi, "\n\n---\n\n");

  // 6. HTML list items `<li>...</li>` -> Markdown bullet lines.
  text = text.replace(
    /<li(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/li\s*>/gi,
    (_match, inner: string) => {
      const normalized = convertInlineHtml(inner, false, "", state.pushCode)
        .replace(STRIP_WRAPPER_TAGS, "")
        .trim();
      return normalized ? `\n- ${normalized}` : "";
    },
  );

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
    let next = hadHtml ? convertInlineHtml(content, inTable, quotePrefix, state.pushCode) : content;

    if (hadHtml || STANDALONE_WRAPPER_TAG.test(next)) {
      STANDALONE_WRAPPER_TAG.lastIndex = 0;
      next = next.replace(STANDALONE_WRAPPER_TAG, (tag, offset: number, source: string) => {
        if (inTable) return "";
        // If a block tag separates visible text on the same line (e.g. `<p>A</p><p>B</p>`), keep a break.
        if (BLOCK_HTML_TAG.test(tag)) {
          const before = source.slice(0, offset).replace(STRIP_WRAPPER_TAGS, "").trim();
          const after = source
            .slice(offset + tag.length)
            .replace(STRIP_WRAPPER_TAGS, "")
            .trim();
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
 * Strips HTML comments outside fenced code blocks and inline code spans, leaving all other
 * Markdown and HTML tags (such as media `<table>` / `<video>`) intact.
 */
export const stripHtmlComments = cached((markdown: string): string => {
  if (!markdown.includes("<!--")) return markdown;
  const state = maskCodeAndStripComments(markdown, true);
  return restoreCode(state.masked, state)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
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

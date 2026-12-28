import { Children, isValidElement, type ReactNode } from "react";
import { decodeHTMLStrict } from "entities";
import type { Element } from "hast";

import type { DiffThemeName } from "../../lib/diffRendering";

const CODE_FENCE_LANGUAGE_REGEX = /(?:^|\s)language-([^\s]+)/;

/** The fence's own language, which the block's label names. */
export function extractFenceLanguage(className: string | undefined): string {
  const match = className?.match(CODE_FENCE_LANGUAGE_REGEX);
  return match?.[1] ?? "text";
}

export function highlighterLanguageOf(language: string): string {
  // Shiki doesn't bundle a gitignore grammar; ini is a close match.
  return language === "gitignore" ? "ini" : language;
}

const FENCE_TITLE_ATTR_REGEX =
  /(?:^|\s)(?:title|file(?:name)?)=(?:"(?!\s*")([^"]+)"|'(?!\s*')([^']+)'|([^\s"']\S*))/i;
const FENCE_FILENAME_CHAR = String.raw`[\p{L}\p{M}\p{N}_@./+$\-]`;
// Brackets must pair up, and a signed or priced number is not a name, so prose like
// `(Next.js 15)` or `$1.5M` cannot hide the file name after it. A leading dot only
// opens a folder, as in `.github/workflows/ci.yml`.
const FENCE_FILENAME_TOKEN_REGEX = new RegExp(
  String.raw`^(?:~?\/|(?:\.{1,2}\/)*)(?!\.(?!\p{L}[\p{L}\p{M}\p{N}_.-]*\/)|[\/\-]|[+$]\$?\d+\.\d)` +
    String.raw`(?:${FENCE_FILENAME_CHAR}|\[${FENCE_FILENAME_CHAR}+\]|\[\[${FENCE_FILENAME_CHAR}+\]\]|\(${FENCE_FILENAME_CHAR}+\))+` +
    String.raw`\.[A-Za-z0-9]+$`,
  "u",
);
// Only when no ordinary file name is present, so a word like `.NET` cannot hide `app.cs`.
const FENCE_DOTFILE_TOKEN_REGEX = /^(?:~?\/|(?:\.{1,2}\/)*)\.[\p{L}][\p{L}\p{M}\p{N}_.-]*$/u;

// `C:\Program`, `src\My` or `\\server\share`, but not an option such as `regex=\d`.
const WINDOWS_PATH_START_REGEX = /^(?:[A-Za-z]:[\\/]|\\\\|[\p{L}\p{M}\p{N}_@.~+$()[\]/-]+\\)/u;

function fencePathToken(token: string): string {
  if (token.startsWith("\\")) return token;
  return token.replaceAll("\\", "/").replace(/^[A-Za-z]:(?=\/)/, "");
}

/** Drops the rest of a Windows path with spaces, such as `Files\app.ts` in `C:\Program Files\app.ts`. */
function withoutWindowsPathTails(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  const start = tokens.findIndex((token) => WINDOWS_PATH_START_REGEX.test(token));
  if (start === -1) return tokens;
  return tokens.filter((token, index) => index <= start || !token.includes("\\"));
}

export function extractFenceTitle(meta: string | undefined): string | null {
  if (!meta) return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(meta);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle) return attrTitle;
  const tokens = withoutWindowsPathTails(meta.split(/\s+/));
  return (
    tokens.find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(fencePathToken(candidate))) ??
    tokens.find((candidate) => FENCE_DOTFILE_TOKEN_REGEX.test(fencePathToken(candidate))) ??
    null
  );
}

const MARKDOWN_ESCAPE_REGEX = /\\([!-/:-@[-`{-~])/g;
// `C:\.env` or `..\.env` is a Windows path even when Markdown read every backslash as an escape.
const WINDOWS_PATH_PREFIX_REGEX = /^(?:[^\s=\\]+=)?["']?(?:[A-Za-z]:|\.{1,2})\\/;
// What such a path looks like once decoded: `C:.env`, `C:_My` or `...env`, but not `../src`.
const DECODED_WINDOWS_PATH_PREFIX_REGEX =
  /(?:^|[\s="'])(?:[A-Za-z]:[!-.:-@[-`{-~]|\.{1,2}[!-.:-@[-`{-~](?!\/))/;
const FENCE_OPENER_REGEX = /^(?:`{3,}|~{3,})[ \t]*\S*\s*/;
const QUOTED_ATTR_START_REGEX = /^[^\s=\\]+=(["'])/;

/** The word each metadata token was written as, or the token when the opening line does not say. */
function writtenFenceWords(tokens: ReadonlyArray<string>, info: string): ReadonlyArray<string> {
  const words = info.replace(FENCE_OPENER_REGEX, "").split(/\s+/);
  const unescaped = (word: string) => word.replace(MARKDOWN_ESCAPE_REGEX, "$1");
  const written: string[] = [];
  // Words pair up in order. One with an entity can decode to several tokens (`A&nbsp;B`), and
  // those stay as parsed.
  for (const word of words) {
    if (written.length === tokens.length) break;
    const withEntities = word.includes("&") ? decodeHTMLStrict(word) : word;
    const parsed = unescaped(withEntities).split(/\s+/).filter(Boolean);
    const expected = tokens.slice(written.length, written.length + parsed.length);
    if (parsed.length !== expected.length || parsed.some((part, i) => part !== expected[i])) break;
    const kept = !word.includes("\\\\") && unescaped(withEntities) === expected[0];
    written.push(...(kept ? [withEntities] : expected));
  }
  if (written.length === tokens.length) return written;
  // The line is not what was parsed from here on: only a word that kept a backslash is looked
  // up, by what it decodes to.
  const byDecoded = new Map(
    words
      .filter((word) => word.includes("\\") && !word.includes("\\\\"))
      .map((word) => [unescaped(word), word]),
  );
  for (const token of tokens.slice(written.length)) {
    written.push(token.includes("\\") ? (byDecoded.get(token) ?? token) : token);
  }
  return written;
}

// Markdown reads `\.` and `\_` as escapes, so `C:\repo\.env` arrives as `C:\repo.env`. A surviving
// backslash or a drive prefix marks a Windows path; a lone escape such as `a\_b.ts` and a doubled
// `C:\\a` stay decoded.
function restoreWindowsPaths(meta: string, info: string): string {
  const tokens = Array.from(meta.matchAll(/\S+/g));
  const written = writtenFenceWords(
    tokens.map(([token]) => token),
    info,
  );

  // A quoted title that starts as a Windows path is one path across its spaces.
  const title = FENCE_TITLE_ATTR_REGEX.exec(meta);
  const titleEnd = title ? title.index + title[0].length : 0;
  const titleStart = title ? tokens.findIndex((token) => token.index >= title.index) : -1;
  const titleIsPath =
    title !== null &&
    (WINDOWS_PATH_START_REGEX.test(title[1] ?? title[2] ?? title[3] ?? "") ||
      WINDOWS_PATH_PREFIX_REGEX.test(written[titleStart] ?? ""));

  let afterPathStart = false;
  let quote: string | undefined;
  let restored = "";
  let end = 0;
  tokens.forEach((match, index) => {
    const token = match[0];
    const word = written[index] ?? token;
    const opened = quote === undefined ? QUOTED_ATTR_START_REGEX.exec(token) : null;
    const quoted = quote !== undefined || opened !== null;
    if (opened) quote = token.indexOf(opened[1]!, opened[0].length) === -1 ? opened[1] : undefined;
    else if (quote !== undefined && token.includes(quote)) quote = undefined;

    const inPathTitle = titleIsPath && index >= titleStart && match.index < titleEnd;
    const isPath =
      inPathTitle ||
      (afterPathStart && !quoted) ||
      token.includes("\\") ||
      WINDOWS_PATH_PREFIX_REGEX.test(word);
    const next = isPath ? word : token;
    // The rest of an unquoted path with spaces: `Files\.env` after `C:\Program`. A quoted
    // attribute's path ends at its quote, so it cannot claim the file name after it, and an
    // explicit title is never such a rest.
    afterPathStart ||= !title && !quoted && WINDOWS_PATH_START_REGEX.test(next);
    restored += meta.slice(end, match.index) + next;
    end = match.index + token.length;
  });
  return restored;
}

export function extractPreCodeMeta(node: unknown, text: string): string | undefined {
  const pre = node as
    | {
        position?: Element["position"];
        children?: Array<{
          type?: string;
          tagName?: string;
          data?: { meta?: unknown };
          properties?: { dataCodeMeta?: unknown };
        }>;
      }
    | undefined;
  const codeNode = pre?.children?.find(
    (child) => child?.type === "element" && child.tagName === "code",
  );
  const meta = codeNode?.properties?.dataCodeMeta ?? codeNode?.data?.meta;
  if (typeof meta !== "string" || meta.trim().length === 0) return undefined;
  const start = pre?.position?.start.offset;
  if (
    start === undefined ||
    (!meta.includes("\\") && !DECODED_WINDOWS_PATH_PREFIX_REGEX.test(meta))
  ) {
    return meta.trim();
  }
  const lineBreak = /[\r\n]/g;
  lineBreak.lastIndex = start;
  const info = text.slice(start, lineBreak.exec(text)?.index);
  return info.includes("\\") ? restoreWindowsPaths(meta.trim(), info) : meta.trim();
}

function lineBreakCount(text: string) {
  const breaks = /\r\n?|\n/g;
  let count = 0;
  while (breaks.test(text)) count++;
  return count;
}

export function isClosedCodeFence(node: Element | undefined, text: string, code: string): boolean {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  const source = text.slice(start, end);
  const opening = /^(?:`{3,}|~{3,})/.exec(source)?.[0];
  // One class for the blockquote prefix: nested quantifiers here backtrack
  // exponentially on code lines that start with many `> ` markers.
  // Only the last line is searched: this runs on every update of a streaming fence.
  const lastLine = source.slice(source.lastIndexOf("\n") + 1);
  const closingMatch = /(?:^|\r)([ \t>]*)(`{3,}|~{3,})[ \t\r]*$/.exec(lastLine);
  const closing = closingMatch?.[2];
  let lineStart = start;
  while (lineStart > 0 && text[lineStart - 1] !== "\n" && text[lineStart - 1] !== "\r") {
    lineStart--;
  }
  // A closer must sit at the opener's blockquote depth; a shallower fence opens the next block.
  const quoteDepth = (prefix: string) => prefix.replace(/[^>]/g, "").length;
  return (
    opening !== undefined &&
    closing !== undefined &&
    quoteDepth(closingMatch?.[1] ?? "") === quoteDepth(text.slice(lineStart, start)) &&
    opening[0] === closing[0] &&
    closing.length >= opening.length &&
    // Only a real closer is omitted from parsed code. A CRLF stream cut after
    // CR must not count as an extra source line.
    lineBreakCount(source.replace(/\r$/, "")) > lineBreakCount(code)
  );
}

// Raw HTML code breaks its lines with <br>; only code blocks pass "\n" for it.
export function nodeToPlainText(node: ReactNode, brText = ""): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child) => nodeToPlainText(child, brText)).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return node.type === "br" ? brText : nodeToPlainText(node.props.children, brText);
  }
  return "";
}

export function extractCodeBlock(
  children: ReactNode,
): { className: string | undefined; code: string } | null {
  const childNodes = Children.toArray(children);
  if (childNodes.length !== 1) {
    return null;
  }

  const onlyChild = childNodes[0];
  if (
    !isValidElement<{ className?: string; children?: ReactNode; node?: { tagName?: string } }>(
      onlyChild,
    )
  ) {
    return null;
  }
  // With a custom `code` component the child's type is that component, not
  // the "code" tag — the hast node the renderer passes still names it.
  if (onlyChild.type !== "code" && onlyChild.props.node?.tagName !== "code") {
    return null;
  }

  return {
    className: onlyChild.props.className,
    code: nodeToPlainText(onlyChild.props.children, "\n"),
  };
}

// The key holds the code itself: a hash would let two different blocks share
// highlighted HTML. The length prefix keeps a language with ":" unambiguous.
export function createHighlightCacheKey(
  code: string,
  language: string,
  themeName: DiffThemeName,
): string {
  return `${language.length}:${language}:${themeName}:${code}`;
}

/** Approximate UTF-16 bytes for a cache entry, counting its key, which holds the code. */
export function estimateHighlightedSize(html: string, cacheKey: string): number {
  return (cacheKey.length + html.length) * 2;
}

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

const FENCE_OPENING_META_REGEX = /^[ \t]*(?:`{3,}|~{3,})[ \t]*\S+[ \t]+(.+)$/;
const FENCE_UNQUOTED_ATTR_VALUE_REGEX = /^[^\s="']+=(.*)$/;
const FENCE_INFO_ESCAPE_OR_ENTITY_REGEX =
  /\\([!-/:-@[-`{-~])|(&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});)/g;
const QUOTE_ENTITY_REGEX = /^&(?:quot|apos|#0{0,5}(?:34|39)|#[xX]0{0,4}(?:22|27));/i;
const WINDOWS_PATH_PREFIX_REGEX = /^(?:[A-Za-z]:|\.{1,2})\\/;
const SURVIVING_BACKSLASH_REGEX = /\\(?![!-/:-@[-`{-~]|$)/;

function decodeFenceEntity(entity: string): string {
  if (!entity.startsWith("&#")) return decodeHTMLStrict(entity);
  const isHex = entity[2] === "x" || entity[2] === "X";
  const codePoint = Number.parseInt(entity.slice(isHex ? 3 : 2, -1), isHex ? 16 : 10);
  if (
    !Number.isFinite(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return "\uFFFD";
  }
  return String.fromCodePoint(codePoint);
}

function decodeFenceInfo(raw: string, keepBackslashEscapes = false): string {
  return raw.replace(
    FENCE_INFO_ESCAPE_OR_ENTITY_REGEX,
    (match, escaped: string | undefined, entity: string | undefined) => {
      if (escaped !== undefined) return keepBackslashEscapes ? match : escaped;
      if (entity !== undefined) return decodeFenceEntity(entity);
      return match;
    },
  );
}

function matchQuoteDelimiter(
  raw: string,
  index: number,
): { quote: '"' | "'"; length: number } | null {
  const ch = raw[index];
  if (ch === '"' || ch === "'") return { quote: ch, length: 1 };
  if (ch !== "&") return null;
  const match = QUOTE_ENTITY_REGEX.exec(raw.slice(index, index + 10));
  if (!match) return null;
  const decoded = decodeFenceEntity(match[0]);
  return decoded === '"' || decoded === "'" ? { quote: decoded, length: match[0].length } : null;
}

function isWindowsPathValue(value: string): boolean {
  if (!value.includes("\\") || value.includes("\\\\")) return false;
  return (
    WINDOWS_PATH_PREFIX_REGEX.test(value) ||
    (WINDOWS_PATH_START_REGEX.test(value) && SURVIVING_BACKSLASH_REGEX.test(value))
  );
}

function findQuotedAttrUnit(
  raw: string,
  start: number,
): { valStart: number; closeStart: number; end: number } | null {
  let eq = start;
  while (eq < raw.length) {
    const ch = raw[eq];
    if (ch === "=") break;
    if (ch === " " || ch === "\t" || ch === '"' || ch === "'") return null;
    eq++;
  }
  if (eq === start || eq >= raw.length) return null;
  const open = matchQuoteDelimiter(raw, eq + 1);
  if (!open) return null;
  const valStart = eq + 1 + open.length;
  for (let j = valStart; j < raw.length; j++) {
    if (raw[j] === "\\" && (raw[j + 1] === "\\" || raw[j + 1] === "&")) {
      j++;
      continue;
    }
    const close = matchQuoteDelimiter(raw, j);
    if (close && close.quote === open.quote) {
      return { valStart, closeStart: j, end: j + close.length };
    }
  }
  return null;
}

function isCompleteWindowsPathToken(token: string): boolean {
  const normalized = fencePathToken(token);
  return FENCE_FILENAME_TOKEN_REGEX.test(normalized) || FENCE_DOTFILE_TOKEN_REGEX.test(normalized);
}

function restoreQuotedLabel(value: string, suffix: string): string {
  let trailingBackslashes = 0;
  while (
    suffix.length === 1 &&
    trailingBackslashes < value.length &&
    value[value.length - 1 - trailingBackslashes] === "\\"
  ) {
    trailingBackslashes++;
  }
  const hasTrailingEscape = trailingBackslashes % 2 === 1;
  let inWindowsPath = false;
  let prevWasWindowsPath = false;
  let keepTrailingBackslash = false;
  let out = "";
  let cursor = 0;
  for (const match of value.matchAll(/\S+/g)) {
    const start = match.index;
    const word = match[0];
    const isLastAtEnd = start + word.length === value.length;
    out += value.slice(cursor, start);
    const keepBackslashes =
      isWindowsPathValue(word) ||
      (inWindowsPath && word.includes("\\") && !word.includes("\\\\")) ||
      (prevWasWindowsPath &&
        word.includes("\\.") &&
        !word.includes("\\\\") &&
        isCompleteWindowsPathToken(word));
    if (keepBackslashes) {
      inWindowsPath = !isCompleteWindowsPathToken(word);
      prevWasWindowsPath = true;
      if (isLastAtEnd && hasTrailingEscape) keepTrailingBackslash = true;
    } else {
      prevWasWindowsPath = false;
    }
    const wordToDecode =
      isLastAtEnd && hasTrailingEscape && !keepTrailingBackslash ? word.slice(0, -1) : word;
    out += decodeFenceInfo(wordToDecode, keepBackslashes);
    cursor = start + word.length;
  }
  out += value.slice(cursor);
  const tail = hasTrailingEscape && !keepTrailingBackslash ? `\\${suffix}` : suffix;
  return out + decodeFenceInfo(tail);
}

// Markdown reads `\.` and `\_` as escapes, so `C:\repo\.env` and `title="C:\Program Files\.env"`
// arrive without those backslashes. Restore single backslashes in Windows path units while
// leaving lone escapes such as `a\_b.ts` and doubled `C:\\a` decoded.
function restoreWindowsPaths(meta: string, info: string): string {
  const rawMeta = FENCE_OPENING_META_REGEX.exec(info)?.[1]?.trim();
  if (!rawMeta || !rawMeta.includes("\\")) return meta;
  if (decodeFenceInfo(rawMeta).trim() !== meta) return meta;
  let afterUnquotedWindowsPath = false;
  let out = "";
  let i = 0;
  while (i < rawMeta.length) {
    const ch = rawMeta[i];
    if (ch === " " || ch === "\t") {
      out += ch;
      i++;
      continue;
    }
    const quoted = findQuotedAttrUnit(rawMeta, i);
    if (quoted) {
      afterUnquotedWindowsPath = false;
      const prefix = rawMeta.slice(i, quoted.valStart);
      const value = rawMeta.slice(quoted.valStart, quoted.closeStart);
      const suffix = rawMeta.slice(quoted.closeStart, quoted.end);
      out += decodeFenceInfo(prefix) + restoreQuotedLabel(value, suffix);
      i = quoted.end;
      continue;
    }
    let end = i;
    while (end < rawMeta.length && rawMeta[end] !== " " && rawMeta[end] !== "\t") end++;
    const unit = rawMeta.slice(i, end);
    const unquotedAttr = FENCE_UNQUOTED_ATTR_VALUE_REGEX.exec(unit);
    const isAttr = unquotedAttr !== null;
    const value = unquotedAttr?.[1] ?? unit;
    const keepBackslashes =
      isWindowsPathValue(value) ||
      (afterUnquotedWindowsPath && !isAttr && value.includes("\\") && !value.includes("\\\\"));
    if (isAttr) {
      afterUnquotedWindowsPath = false;
    } else if (
      keepBackslashes &&
      (afterUnquotedWindowsPath || WINDOWS_PATH_START_REGEX.test(value))
    ) {
      afterUnquotedWindowsPath = !isCompleteWindowsPathToken(value);
    }
    out += decodeFenceInfo(unit, keepBackslashes);
    i = end;
  }
  return out.trim();
}

function lineEndOffset(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) return i;
  }
  return text.length;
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
  const trimmedMeta = meta.trim();
  const start = pre?.position?.start.offset;
  if (start === undefined) return trimmedMeta;
  const info = text.slice(start, lineEndOffset(text, start));
  if (!info.includes("\\")) return trimmedMeta;
  return restoreWindowsPaths(trimmedMeta, info);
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

import { Children, isValidElement, type ReactNode } from "react";
import { decodeHTMLStrict } from "entities";
import type { Element } from "hast";
import {
  INLINE_CODE_POSITION_PATTERN,
  inlineCodeFilePathCandidate,
} from "@t3tools/shared/markdownLinks";

import type { DiffThemeName } from "../../lib/diffRendering";

const CODE_FENCE_LANGUAGE_REGEX = /(?:^|\s)language-([^\s]+)/;

/** The fence's own language, which the block's label names. */
export function extractFenceLanguage(className: string | undefined): string {
  const match = className?.match(CODE_FENCE_LANGUAGE_REGEX);
  return match?.[1] ?? "text";
}

/** The languages whose highlighter colors index.css overrides with the inherited one. */
export function isPlainTextFence(language: string): boolean {
  return /^(?:text|txt|plain|plaintext)$/i.test(language);
}

export function highlighterLanguageOf(language: string): string {
  const normalized = language.toLowerCase();
  // Shiki doesn't bundle a gitignore grammar; ini is a close match.
  return normalized === "gitignore" ? "ini" : normalized;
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
    // Last, so a plain name wins. Without a folder, `example.com:8080` may be a host and port.
    tokens.find((token) => {
      const name = fencePathToken(token.replace(INLINE_CODE_POSITION_PATTERN, ""));
      const isFile = FENCE_FILENAME_TOKEN_REGEX.test(name) || FENCE_DOTFILE_TOKEN_REGEX.test(name);
      return isFile && (name.includes("/") || inlineCodeFilePathCandidate(token) !== null);
    }) ??
    // VitePress and Nuxt write the name in brackets, as in `ts [nuxt.config.ts]`.
    tokens
      .map((token) => /^\[(.+)\]$/.exec(token)?.[1] ?? "")
      .find((token) => {
        const name = fencePathToken(token);
        return FENCE_FILENAME_TOKEN_REGEX.test(name) || FENCE_DOTFILE_TOKEN_REGEX.test(name);
      }) ??
    null
  );
}

const FENCE_LANGUAGE_PREFIX_REGEX = /^(?:`{3,}|~{3,})[ \t]*\S+/;
const FENCE_ESCAPE_REGEX = /\\([!-/:-@[-`{-~])|&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]*);/g;
const FENCE_WORD_PREFIX_REGEX = /^(?:[^\s="'\\]+=)?(["']?)/;
const WINDOWS_ROOT_REGEX = /^(?:[A-Za-z]:|\.{1,2})\\/;
const SURVIVING_BACKSLASH_REGEX = /\\(?![!-/:-@[-`{-~])/;
const FILE_EXTENSION_END_REGEX = /\.[A-Za-z0-9]+$/;

function decodeFenceText(raw: string, keepBackslashes: boolean): string {
  return raw.replace(FENCE_ESCAPE_REGEX, (match, escaped: string | undefined) =>
    escaped === undefined ? decodeHTMLStrict(match) : keepBackslashes ? match : escaped,
  );
}

// Markdown reads `\.` and `\_` as escapes, so `C:\repo\.env` arrives as `C:\repo.env`. A drive or dot
// root, or a backslash Markdown leaves alone, marks a Windows path. One that opens a quote runs to the
// closing quote; any other runs on over spaces until a file extension. A lone escape such as `a\_b.ts`
// and a doubled `C:\\a` stay decoded.
function restoreWindowsPaths(meta: string, info: string): string {
  const language = FENCE_LANGUAGE_PREFIX_REGEX.exec(info)?.[0];
  if (!language) return meta;
  let quote = "";
  let quotedPath = false;
  let inPath = false;
  let restored = "";
  let end = 0;
  for (const [word] of info.slice(language.length).matchAll(/\S+/g)) {
    const text = decodeHTMLStrict(word);
    const [prefix = "", mark = ""] = FENCE_WORD_PREFIX_REGEX.exec(text) ?? [];
    const value = text.slice(prefix.length);
    const opens = quote === "" && prefix !== "";
    if (opens) inPath = false;
    const single = value.includes("\\") && !value.includes("\\\\");
    const rooted = single && WINDOWS_ROOT_REGEX.test(value);
    const survives = single && SURVIVING_BACKSLASH_REGEX.test(value);
    const continues = single && inPath && !value.includes("/");
    inPath ||= rooted || (survives && WINDOWS_PATH_START_REGEX.test(value));
    if (opens) {
      quote = mark;
      quotedPath = mark !== "" && inPath;
    }
    const closes = quote === "" ? opens : (opens ? value : text).includes(quote);
    if (closes) quote = "";
    if (closes || (!quotedPath && FILE_EXTENSION_END_REGEX.test(value))) inPath = false;
    if (closes) quotedPath = false;
    if (!rooted && !survives && !continues) continue;
    const parsed = decodeFenceText(word, false);
    const start = meta.indexOf(parsed, end);
    if (start === -1) continue;
    restored += meta.slice(end, start) + decodeFenceText(word, true);
    end = start + parsed.length;
  }
  return restored + meta.slice(end);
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
  if (start === undefined) return meta.trim();
  const lineEnd = /[\r\n]|$/g;
  lineEnd.lastIndex = start;
  const info = text.slice(start, lineEnd.exec(text)?.index);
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

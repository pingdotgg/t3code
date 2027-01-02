import { decodeHTMLStrict } from "entities";
import { INLINE_CODE_POSITION_PATTERN, inlineCodeFilePathCandidate } from "./markdownLinks.ts";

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

/** A code fence's title: its `title=` (or `file=`), else a file name in its info. */
export function extractFenceTitle(meta: string | null | undefined): string | null {
  const trimmed = meta?.trim();
  if (!trimmed) return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(trimmed);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle) return attrTitle;
  const tokens = withoutWindowsPathTails(trimmed.split(/\s+/));
  return (
    tokens.find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(fencePathToken(candidate))) ??
    tokens.find((candidate) => FENCE_DOTFILE_TOKEN_REGEX.test(fencePathToken(candidate))) ??
    // Last, so a plain name wins. Without a folder, `example.com:8080` may be a host and port.
    tokens.find((token) => {
      const name = fencePathToken(token.replace(INLINE_CODE_POSITION_PATTERN, ""));
      const isFile = FENCE_FILENAME_TOKEN_REGEX.test(name) || FENCE_DOTFILE_TOKEN_REGEX.test(name);
      return isFile && (name.includes("/") || inlineCodeFilePathCandidate(token) !== null);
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

/** The fence's opening line in `text`, from `start` to the first line break. */
export function fenceOpeningLine(text: string, start: number): string {
  const lineEnd = /[\r\n]|$/g;
  lineEnd.lastIndex = start;
  return text.slice(start, lineEnd.exec(text)?.index);
}

/**
 * `meta` with its Windows paths as written on the opening line `info`: Markdown decodes `\.`, so
 * `C:\repo\.env` arrives as `C:\repo.env`. A drive or dot root, or a surviving backslash, starts a
 * path; quoted it runs to the closing quote, else over spaces to a file extension.
 */
export function restoreFenceMetaWindowsPaths(meta: string, info: string): string {
  if (!info.includes("\\")) return meta;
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

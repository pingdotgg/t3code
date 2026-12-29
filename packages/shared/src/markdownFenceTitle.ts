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

/**
 * A fence's parsed `meta` with its Windows paths as written on its opening line `info`. Markdown
 * reads `\.` and `\_` as escapes, so `C:\repo\.env` arrives as `C:\repo.env`. A backslash that
 * survived marks a Windows path; a lone escape such as `a\_b.ts` and a doubled `C:\\a` stay decoded.
 */
export function restoreFenceMetaWindowsPaths(meta: string, info: string): string {
  if (!meta.includes("\\")) return meta;
  const written = new Map(
    info
      .split(/\s+/)
      .filter((token) => token.includes("\\") && !token.includes("\\\\"))
      .map((token) => [token.replace(/\\([!-/:-@[-`{-~])/g, "$1"), token]),
  );
  return meta.replace(/\S+/g, (token) =>
    token.includes("\\") ? (written.get(token) ?? token) : token,
  );
}
